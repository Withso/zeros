import { createHash, randomInt, randomUUID } from "node:crypto";
import type pg from "pg";
import type { AuthedUser } from "../../auth.js";
import { HttpError } from "../../authz.js";
import { withSystemTx, type Tx } from "../../db.js";
import { sql } from "../../sql-fragment.js";
import { CLOUD_V2_LIVE_ACCESS, cloudV2ActorAccess } from "../workspace-access.js";
import type { LocalDeviceBinding } from "./contract.js";
import { DEVICE_ONLINE, DEVICE_REACHABLE, localUserAuthority, notFound, type CloudLocalDevices } from "./devices.js";
import { DEVICE_MACHINE_LIMITS, DEVICE_PAIRING_CODE_ALPHABET, DEVICE_PAIRING_LIMITS, deviceApproverProofMessage, devicePairingCommitmentMessage, formatDevicePairingCode,
  normalizeDevicePairingCode, type DevicePairingConfirmRequest, type DevicePairingIssueRequest, type DevicePairingNonceRequest, type DevicePairingRedeemRequest,
  type DevicePairingState } from "./machine-contract.js";
import { machineLinkLive } from "./machine-links.js";
import { deviceSignInLive } from "./machine-sign-in.js";
import { ed25519Verified, insertMachine, proven, requireMachineExecutor } from "./machines.js";

const machineProofInvalid = () => new HttpError(403, "machine_proof_invalid", "This machine's key did not sign the request");
const approverProofInvalid = () => new HttpError(403, "approver_proof_invalid", "This app's approver key did not sign the request");
const used = () => new HttpError(409, "pairing_used", "This pairing code was already used; ask for a new one");
const expired = () => new HttpError(409, "pairing_expired", "This pairing code expired; ask for a new one");
const cancelled = () => new HttpError(409, "pairing_cancelled", "This pairing was cancelled; ask for a new code");
const nonceSet = () => new HttpError(409, "pairing_nonce_set", "This pairing's nonce was already sent");
const nonceEarly = () => new HttpError(409, "pairing_nonce_early", "The other side of this pairing hasn't sent its nonce yet");
const pairingLimited = () => new HttpError(429, "device_pairing_limited", "Finish or cancel a pending device pairing first");

type PairingRow = { id: string; user_id: string; workspace_id: string; chat_id: string; approver_key_id: string; state: "pending" | "redeemed" | "confirmed" | "cancelled";
  live: boolean; expires_at: Date; redeem_request_id: string | null; redeem_session_id: string | null; machine_key: string | null; machine_name: string | null;
  machine_platform: "darwin" | "linux" | "win32" | null; machine_shell: "posix" | "powershell" | null; machine_hardware_hash: string | null;
  machine_ref: string | null; device_confirmed_at: Date | null; app_confirmed_at: Date | null; app_signature: string | null; failed_redeems: number;
  approver_key: string; approver_device_id: string; workspace_name: string;
  approver_commitment: string | null; machine_nonce: string | null; approver_nonce: string | null };
const SELECT_PAIRING = `SELECT p.*,p.expires_at>clock_timestamp() AS live,k.public_key AS approver_key,k.device_id AS approver_device_id,coalesce('w-'||w.number||coalesce(' · '||nullif(btrim(w.title),''),''),w.name) AS workspace_name
  FROM cloud_v2_device_pairings p JOIN cloud_v2_approver_keys k ON k.user_id=p.user_id AND k.key_id=p.approver_key_id
  JOIN cloud_v2_workspaces w ON w.id=p.workspace_id`;
const open = (row: PairingRow) => row.state === "pending" || row.state === "redeemed";
const stateOf = (row: PairingRow): DevicePairingState => open(row) && !row.live ? "expired" : row.state;

/** The code is never stored; its digest is, under a context of its own. */
const codeDigest = (body: string) => createHash("sha256").update(`zeros-device-pairing-code-v1\0${body}`).digest();
const newCode = () => Array.from({ length: DEVICE_PAIRING_LIMITS.codeChars }, () => DEVICE_PAIRING_CODE_ALPHABET[randomInt(32)]).join("");
const approverKeyId = (publicKey: string) => createHash("sha256").update(Buffer.from(publicKey, "base64url")).digest("hex");
/** Ended pairings are erased this long after their end (or expiry). */
export const DEVICE_PAIRING_ERASE_AT = sql`(SELECT coalesce(ended_at,expires_at)+interval '24 hours' AS at
  FROM cloud_v2_device_pairings ORDER BY coalesce(ended_at,expires_at) LIMIT 1)`;

/** The person's own workspace, which they created: a pairing links a machine only there (v1). */
async function ownWorkspace(tx: Tx, workspaceId: string, userId: string): Promise<void> {
  if (!(await tx.query(`SELECT 1 FROM cloud_v2_workspaces w WHERE w.id=$1 AND w.creator_user_id=$2 AND ${cloudV2ActorAccess("$2")}
    AND w.state NOT IN ('deleting','deleted') AND ${CLOUD_V2_LIVE_ACCESS}`, [workspaceId, userId])).rowCount) throw notFound();
}

/**
 * Pairing a machine from a Cloud chat. The app issues a single-use code bound to its approver key; `zeros connect <code>`
 * redeems it with the machine key; each side then shows a comparison code over both keys, and the person confirms on
 * both. Only then is the machine linked to the workspace. The server relays keys and signatures but cannot make either
 * side's confirmation: a key it swapped shows a different comparison code on the two screens.
 */
export class CloudDevicePairings {
  constructor(readonly pool: pg.Pool, readonly devices: CloudLocalDevices) {}

  /** From the app, on its own command registration (which this verifies), for a chat in the person's own workspace. */
  issue(user: AuthedUser, workspaceId: string, binding: LocalDeviceBinding, input: DevicePairingIssueRequest) {
    return withSystemTx(this.pool, async tx => {
      await localUserAuthority(tx, user, true);
      const app = await this.devices.verify(tx, user, binding, true);
      if (app.machine_ref) throw new HttpError(409, "approver_not_an_app", "Approve devices from the Zeros app");
      await ownWorkspace(tx, workspaceId, user.id);
      if (!ed25519Verified(input.approverKey, deviceApproverProofMessage({ action: "issue", userId: user.id, sessionId: user.authentication!.sessionId!,
        deviceId: binding.deviceId, workspaceId, chatId: input.chatId, approverKey: input.approverKey, approverCommitment: input.approverCommitment }),
      input.signature)) throw approverProofInvalid();
      await tx.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [user.id]);
      const keyId = approverKeyId(input.approverKey);
      await tx.query(`INSERT INTO cloud_v2_approver_keys(user_id,key_id,public_key,device_id) VALUES($1,$2,$3,$4) ON CONFLICT (user_id,key_id) DO NOTHING`,
        [user.id, keyId, input.approverKey, binding.deviceId]);
      const key = (await tx.query<{ device_id: string; revoked_at: Date | null }>("SELECT device_id,revoked_at FROM cloud_v2_approver_keys WHERE user_id=$1 AND key_id=$2",
        [user.id, keyId])).rows[0]!;
      if (key.revoked_at || key.device_id !== binding.deviceId) throw new HttpError(409, "approver_key_in_use", "This approver key belongs to another app install");
      // A new code for the chat replaces its pending one, expired or not.
      await tx.query(`UPDATE cloud_v2_device_pairings SET state='cancelled',ended_at=clock_timestamp()
        WHERE user_id=$1 AND workspace_id=$2 AND chat_id=$3 AND state IN ('pending','redeemed')`, [user.id, workspaceId, input.chatId]);
      const pending = (await tx.query<{ count: number }>(`SELECT count(*)::int AS count FROM cloud_v2_device_pairings
        WHERE user_id=$1 AND state IN ('pending','redeemed') AND expires_at>clock_timestamp()`, [user.id])).rows[0]!.count;
      if (pending >= DEVICE_PAIRING_LIMITS.pendingPerPerson) throw pairingLimited();
      const id = randomUUID(), body = newCode();
      const { rows } = await tx.query<{ expires_at: Date }>(`WITH clock AS (SELECT clock_timestamp() AS at)
        INSERT INTO cloud_v2_device_pairings(id,user_id,workspace_id,chat_id,code_digest,approver_key_id,approver_commitment,created_at,expires_at)
        SELECT $1,$2,$3,$4,$5,$6,$8,at,at+make_interval(secs => $7) FROM clock RETURNING expires_at`,
      [id, user.id, workspaceId, input.chatId, codeDigest(body), keyId, DEVICE_PAIRING_LIMITS.ttlSeconds, input.approverCommitment]);
      await localUserAuthority(tx, user, true);
      return { pairingId: id, code: formatDevicePairingCode(body), expiresAt: rows[0]!.expires_at.toISOString() };
    });
  }

  /** From the device (`zeros connect zc-…`). An unknown, expired, cancelled or another person's code is the same 404 and
   * changes nothing. A redeem without proof of the key it brings counts against the code, which ends at five. */
  async redeem(user: AuthedUser, input: DevicePairingRedeemRequest) {
    const body = normalizeDevicePairingCode(input.code);
    if (!body) throw notFound();
    const sessionId = user.authentication!.sessionId!;
    const outcome = await withSystemTx(this.pool, async tx => {
      await localUserAuthority(tx, user, true);
      const row = (await tx.query<PairingRow>(`${SELECT_PAIRING} WHERE p.code_digest=$1 AND p.user_id=$2 FOR UPDATE OF p`, [codeDigest(body), user.id])).rows[0];
      if (!row) throw notFound();
      if (row.state === "redeemed" || row.state === "confirmed") {
        if (row.redeem_request_id === input.requestId && row.redeem_session_id === sessionId) return { view: this.deviceView(row) };
        throw used();
      }
      // A pairing issued before commit-reveal has no commitment and is never redeemed.
      if (row.state !== "pending" || !row.live || !row.approver_commitment) throw notFound();
      if (!proven(input.machineKey, { action: "redeem", userId: user.id, sessionId, code: body, requestId: input.requestId, machineKey: input.machineKey,
        name: input.name, platform: input.platform, shell: input.shell, hardwareHash: input.hardwareHash, machineId: input.machineId }, input.signature))
        return { failed: await this.failed(tx, row) };
      requireMachineExecutor(input);
      if (input.machineId) {
        const machine = (await tx.query<{ public_key: string; provider_session_id: string } & Pick<DevicePairingRedeemRequest, "platform" | "shell">>(
          `SELECT public_key,provider_session_id,platform,shell FROM cloud_v2_device_machines
          WHERE user_id=$1 AND id=$2 AND revoked_at IS NULL`, [user.id, input.machineId])).rows[0];
        if (!machine) throw notFound();
        if (machine.public_key !== input.machineKey) return { failed: await this.failed(tx, row) };
        requireMachineExecutor(input, machine);
        if (machine.provider_session_id !== sessionId) throw new HttpError(409, "machine_session_changed", "This machine is signed in with another login");
      }
      await ownWorkspace(tx, row.workspace_id, user.id);
      await tx.query(`UPDATE cloud_v2_device_pairings SET state='redeemed',redeemed_at=clock_timestamp(),redeem_request_id=$2,redeem_session_id=$3,
        machine_key=$4,machine_name=$5,machine_platform=$6,machine_shell=$7,machine_hardware_hash=$8,machine_ref=$9 WHERE id=$1`,
      [row.id, input.requestId, sessionId, input.machineKey, input.name, input.platform, input.shell, input.hardwareHash, input.machineId]);
      await localUserAuthority(tx, user, true);
      return { view: this.deviceView(await this.read(tx, row.id)) };
    });
    // The count commits; the refusal is the reply.
    if ("failed" in outcome) throw machineProofInvalid();
    return outcome.view;
  }

  private async failed(tx: Tx, row: PairingRow): Promise<true> {
    await tx.query(`UPDATE cloud_v2_device_pairings SET failed_redeems=failed_redeems+1,
      state=CASE WHEN failed_redeems+1>=$2 THEN 'cancelled' ELSE state END,ended_at=CASE WHEN failed_redeems+1>=$2 THEN clock_timestamp() END
      WHERE id=$1`, [row.id, DEVICE_PAIRING_LIMITS.failedRedeems]);
    return true;
  }

  private async read(tx: Tx, id: string): Promise<PairingRow> {
    return (await tx.query<PairingRow>(`${SELECT_PAIRING} WHERE p.id=$1`, [id])).rows[0]!;
  }

  private deviceView(row: PairingRow) {
    const confirmed = row.state === "confirmed";
    return { pairingId: row.id, state: stateOf(row), workspace: { id: row.workspace_id, name: row.workspace_name.slice(0, 200) }, chatId: row.chat_id,
      approverKey: row.approver_key, approverCommitment: row.approver_commitment!, machineNonce: row.machine_nonce, approverNonce: row.approver_nonce,
      expiresAt: row.expires_at.toISOString(), deviceConfirmed: row.device_confirmed_at !== null,
      appSignature: confirmed ? row.app_signature : null, machineId: confirmed ? row.machine_ref : null };
  }

  private appView(row: PairingRow) {
    return { pairingId: row.id, state: stateOf(row), chatId: row.chat_id, expiresAt: row.expires_at.toISOString(),
      machine: row.machine_key ? { key: row.machine_key, name: row.machine_name!, platform: row.machine_platform!, shell: row.machine_shell!,
        hardwareHash: row.machine_hardware_hash } : null,
      machineNonce: row.machine_nonce, approverNonce: row.approver_nonce,
      deviceConfirmed: row.device_confirmed_at !== null, appConfirmed: row.app_confirmed_at !== null,
      machineId: row.state === "confirmed" ? row.machine_ref : null };
  }

  /** The redeeming login's pairing, locked. */
  private async redeemed(tx: Tx, user: AuthedUser, pairingId: string, lock: boolean): Promise<PairingRow> {
    const row = (await tx.query<PairingRow>(`${SELECT_PAIRING} WHERE p.id=$1 AND p.user_id=$2 AND p.redeem_session_id=$3 ${lock ? "FOR UPDATE OF p" : ""}`,
      [pairingId, user.id, user.authentication!.sessionId])).rows[0];
    if (!row) throw notFound();
    return row;
  }

  private async issued(tx: Tx, user: AuthedUser, workspaceId: string, pairingId: string, lock: boolean): Promise<PairingRow> {
    const row = (await tx.query<PairingRow>(`${SELECT_PAIRING} WHERE p.id=$1 AND p.user_id=$2 AND p.workspace_id=$3 ${lock ? "FOR UPDATE OF p" : ""}`,
      [pairingId, user.id, workspaceId])).rows[0];
    if (!row) throw notFound();
    return row;
  }

  readForDevice(user: AuthedUser, pairingId: string) {
    return withSystemTx(this.pool, async tx => {
      await localUserAuthority(tx, user, true);
      return this.deviceView(await this.redeemed(tx, user, pairingId, false));
    }, { consistentRead: true });
  }

  aboutForDevice(user: AuthedUser, pairingId: string): Promise<{ account: string; organization: string }> {
    return withSystemTx(this.pool, async tx => {
      await localUserAuthority(tx, user, true);
      const row = await this.redeemed(tx, user, pairingId, false);
      if (stateOf(row) !== "redeemed") throw notFound();
      return (await tx.query<{ account: string; organization: string }>(`SELECT u.email AS account,o.name AS organization
        FROM users u,cloud_v2_workspaces w JOIN organizations o ON o.id=w.org_id WHERE u.id=$1 AND w.id=$2`, [user.id, row.workspace_id])).rows[0]!;
    }, { consistentRead: true });
  }

  /** The paired computers this workspace may ask for commands. `others`: also the person's paired computers it may not, which `connect` changes. */
  machines(user: AuthedUser, workspaceId: string, others = false) {
    return withSystemTx(this.pool, async tx => {
      await localUserAuthority(tx, user);
      await ownWorkspace(tx, workspaceId, user.id);
      const { rows } = await tx.query<{ id: string; name: string; platform: "darwin" | "linux" | "win32"; reachable: boolean; expires_at: Date | null }>(
        `SELECT mm.id,mm.name,mm.platform,CASE WHEN ml.machine_id IS NOT NULL THEN greatest(ml.connected_at,ml.last_used_at)+interval '12 hours' END AS expires_at,
          CASE WHEN ml.machine_id IS NOT NULL THEN coalesce(${DEVICE_REACHABLE},false) ELSE ${DEVICE_ONLINE} END AS reachable
        FROM cloud_v2_device_machines mm
        LEFT JOIN cloud_v2_machine_links ml ON ml.workspace_id=$1 AND ml.user_id=mm.user_id AND ml.machine_id=mm.id AND ${machineLinkLive("ml")}
        LEFT JOIN local_command_devices d ON d.user_id=mm.user_id AND d.machine_ref=mm.id AND d.provider_session_id=mm.provider_session_id AND d.revoked_at IS NULL
        WHERE mm.user_id=$2 AND mm.revoked_at IS NULL AND ($4 OR ml.machine_id IS NOT NULL)
        ORDER BY ml.machine_id IS NULL,mm.name,mm.id LIMIT $3`, [workspaceId, user.id, DEVICE_MACHINE_LIMITS.listed, others]);
      return { machines: rows.map(row => ({ machineId: row.id, name: row.name, platform: row.platform, reachable: row.reachable,
        ...(row.expires_at && { expiresAt: row.expires_at.toISOString() }), ...(others && { connected: row.expires_at !== null }) })) };
    }, { consistentRead: true });
  }

  /** Connects a computer already paired with this person to one of their own workspaces for 12 hours, without a code. Every
   * command still asks: the computer trusts the app's key, not this. Only a sign-in of the person elsewhere may ask, so a
   * computer can't prolong its own access, and an offline one is refused, so no access waits for it. */
  connect(user: AuthedUser, workspaceId: string, machineId: string): Promise<{ expiresAt: string }> {
    return withSystemTx(this.pool, async tx => {
      await localUserAuthority(tx, user);
      await ownWorkspace(tx, workspaceId, user.id);
      const found = (await tx.query<{ online: boolean; device_id: string }>(`SELECT d.device_id,${DEVICE_ONLINE} AS online FROM cloud_v2_device_machines mm
        JOIN local_command_devices d ON d.user_id=mm.user_id AND d.machine_ref=mm.id AND d.provider_session_id=mm.provider_session_id AND d.revoked_at IS NULL
        JOIN auth_sessions s ON s.provider='workos' AND s.provider_session_id=mm.provider_session_id AND s.user_id=mm.user_id AND ${deviceSignInLive("s", "d")}
        WHERE mm.user_id=$1 AND mm.id=$2 AND mm.revoked_at IS NULL AND mm.provider_session_id IS DISTINCT FROM $3
        FOR UPDATE OF mm`, [user.id, machineId, user.authentication.sessionId])).rows[0];
      if (!found) throw notFound();
      if (!found.online) throw new HttpError(409, "machine_offline", "This machine is offline");
      const { rows } = await tx.query<{ expires_at: Date }>(`INSERT INTO cloud_v2_machine_links(workspace_id,user_id,machine_id) VALUES($1,$2,$3)
        ON CONFLICT (workspace_id,user_id,machine_id) DO UPDATE SET connected_at=clock_timestamp(),last_used_at=clock_timestamp(),disconnected_at=NULL
        RETURNING greatest(connected_at,last_used_at)+interval '12 hours' AS expires_at`, [workspaceId, user.id, machineId]);
      await tx.query("SELECT pg_notify('zeros_local_commands',json_build_object('userId',$1::uuid,'deviceId',$2::uuid)::text)", [user.id, found.device_id]);
      return { expiresAt: rows[0]!.expires_at.toISOString() };
    });
  }

  /** Ends one computer's link here, also after the person lost the workspace. Its other workspaces keep theirs. */
  disconnect(user: AuthedUser, workspaceId: string, machineId: string): Promise<void> {
    return withSystemTx(this.pool, async tx => {
      await localUserAuthority(tx, user);
      const { rowCount } = await tx.query(`UPDATE cloud_v2_machine_links SET disconnected_at=coalesce(disconnected_at,clock_timestamp())
        WHERE workspace_id=$1 AND user_id=$2 AND machine_id=$3`, [workspaceId, user.id, machineId]);
      if (!rowCount) throw notFound();
    });
  }

  readForApp(user: AuthedUser, workspaceId: string, pairingId: string) {
    return withSystemTx(this.pool, async tx => {
      await localUserAuthority(tx, user);
      return this.appView(await this.issued(tx, user, workspaceId, pairingId, false));
    }, { consistentRead: true });
  }

  /** A confirmation lands on a redeemed pairing before it expires; once both have, the pairing completes. Confirming a
   * completed pairing again changes nothing. */
  private gate(row: PairingRow): "confirmed" | "open" {
    if (row.state === "confirmed") return "confirmed";
    if (row.state === "cancelled") throw cancelled();
    if (!row.live) throw expired();
    if (row.state !== "redeemed") throw new HttpError(409, "pairing_not_redeemed", "Enter the code on the device first");
    return "open";
  }

  /** The device's nonce, once, after the redeem that gave it the app's commitment. */
  setMachineNonce(user: AuthedUser, pairingId: string, input: DevicePairingNonceRequest) {
    return withSystemTx(this.pool, async tx => {
      await localUserAuthority(tx, user, true);
      const row = await this.redeemed(tx, user, pairingId, true);
      if (this.gate(row) === "confirmed" || row.machine_nonce !== null) throw nonceSet();
      await tx.query("UPDATE cloud_v2_device_pairings SET machine_nonce=$2 WHERE id=$1 AND machine_nonce IS NULL", [pairingId, input.nonce]);
      return this.deviceView(await this.read(tx, pairingId));
    });
  }

  /** The app's nonce, once, after the device's is in, and only the one its commitment named. */
  revealApproverNonce(user: AuthedUser, workspaceId: string, pairingId: string, binding: LocalDeviceBinding, input: DevicePairingNonceRequest) {
    return withSystemTx(this.pool, async tx => {
      await localUserAuthority(tx, user, true);
      await this.devices.verify(tx, user, binding);
      const row = await this.issued(tx, user, workspaceId, pairingId, true);
      if (row.approver_device_id !== binding.deviceId) throw new HttpError(409, "approver_changed", "Confirm this pairing in the app that asked for it");
      if (this.gate(row) === "confirmed" || row.approver_nonce !== null) throw nonceSet();
      if (row.machine_nonce === null) throw nonceEarly();
      const digest = createHash("sha256").update(devicePairingCommitmentMessage(row.approver_key, input.nonce)).digest("hex");
      if (digest !== row.approver_commitment) throw new HttpError(403, "approver_commitment_invalid", "This nonce is not the one the app committed to");
      await tx.query("UPDATE cloud_v2_device_pairings SET approver_nonce=$2 WHERE id=$1 AND approver_nonce IS NULL", [pairingId, input.nonce]);
      return this.appView(await this.read(tx, pairingId));
    });
  }

  confirmDevice(user: AuthedUser, pairingId: string, input: DevicePairingConfirmRequest) {
    return withSystemTx(this.pool, async tx => {
      await localUserAuthority(tx, user, true);
      const row = await this.redeemed(tx, user, pairingId, true);
      if (this.gate(row) === "open") {
        if (row.approver_nonce === null) throw nonceEarly();
        // The machine signs the approver key and nonces it was shown, from the bytes this server rebuilds from its own row.
        if (!proven(row.machine_key!, { action: "confirm", userId: user.id, pairingId, sessionId: user.authentication!.sessionId!,
          approverKey: row.approver_key, approverNonce: row.approver_nonce, machineNonce: row.machine_nonce! }, input.signature)) throw machineProofInvalid();
        await tx.query(`UPDATE cloud_v2_device_pairings SET device_confirmed_at=coalesce(device_confirmed_at,clock_timestamp()),
          device_signature=coalesce(device_signature,$2) WHERE id=$1`, [pairingId, input.signature]);
        if (row.app_confirmed_at) await this.complete(tx, user, await this.read(tx, pairingId));
      }
      return this.deviceView(await this.read(tx, pairingId));
    });
  }

  confirmApp(user: AuthedUser, workspaceId: string, pairingId: string, binding: LocalDeviceBinding, input: DevicePairingConfirmRequest) {
    return withSystemTx(this.pool, async tx => {
      await localUserAuthority(tx, user, true);
      await this.devices.verify(tx, user, binding);
      const row = await this.issued(tx, user, workspaceId, pairingId, true);
      if (row.approver_device_id !== binding.deviceId) throw new HttpError(409, "approver_changed", "Confirm this pairing in the app that asked for it");
      if (this.gate(row) === "open") {
        if (row.approver_nonce === null) throw nonceEarly();
        if (!ed25519Verified(row.approver_key, deviceApproverProofMessage({ action: "confirm", userId: user.id, pairingId, workspaceId,
          chatId: row.chat_id, machineKey: row.machine_key!, approverNonce: row.approver_nonce, machineNonce: row.machine_nonce! }), input.signature))
          throw approverProofInvalid();
        await tx.query(`UPDATE cloud_v2_device_pairings SET app_confirmed_at=coalesce(app_confirmed_at,clock_timestamp()),
          app_signature=coalesce(app_signature,$2) WHERE id=$1`, [pairingId, input.signature]);
        if (row.device_confirmed_at) await this.complete(tx, user, await this.read(tx, pairingId));
      }
      return this.appView(await this.read(tx, pairingId));
    });
  }

  /** Both sides confirmed: the machine (new, bound to the login that redeemed, or the one it named) is linked to the
   * workspace, if the person still owns it and that login is still signed in. */
  private async complete(tx: Tx, user: AuthedUser, row: PairingRow): Promise<void> {
    await ownWorkspace(tx, row.workspace_id, user.id);
    const session = await tx.query(`SELECT 1 FROM auth_sessions WHERE provider='workos' AND provider_session_id=$1 AND user_id=$2
      AND status='active' AND revoked_at IS NULL AND (provider_session_expires_at IS NULL OR provider_session_expires_at>clock_timestamp())`,
    [row.redeem_session_id, user.id]);
    if (!session.rowCount) throw new HttpError(409, "machine_session_changed", "Sign in on the device again, then ask for a new code");
    let machineId = row.machine_ref;
    if (machineId) {
      const machine = await tx.query(`SELECT 1 FROM cloud_v2_device_machines WHERE user_id=$1 AND id=$2 AND revoked_at IS NULL AND public_key=$3
        AND provider_session_id=$4 AND platform=$5 AND shell=$6 FOR UPDATE`,
      [user.id, machineId, row.machine_key, row.redeem_session_id, row.machine_platform, row.machine_shell]);
      if (!machine.rowCount) throw new HttpError(409, "machine_session_changed", "This machine changed since the code was entered; ask for a new one");
    } else machineId = await insertMachine(tx, user.id, row.redeem_session_id!, { publicKey: row.machine_key!, name: row.machine_name!,
      platform: row.machine_platform!, shell: row.machine_shell!, hardwareHash: row.machine_hardware_hash });
    await tx.query(`INSERT INTO cloud_v2_machine_links(workspace_id,user_id,machine_id,pairing_id) VALUES($1,$2,$3,$4)
      ON CONFLICT (workspace_id,user_id,machine_id) DO UPDATE SET pairing_id=EXCLUDED.pairing_id,connected_at=clock_timestamp(),
        last_used_at=clock_timestamp(),disconnected_at=NULL`, [row.workspace_id, user.id, machineId, row.id]);
    // The machine pinned this approver key on its side; record it so its revocations can be listed per machine.
    await tx.query(`INSERT INTO cloud_v2_machine_approver_pins(user_id,machine_id,key_id) VALUES($1,$2,$3)
      ON CONFLICT (user_id,machine_id,key_id) DO NOTHING`, [user.id, machineId, row.approver_key_id]);
    await tx.query("UPDATE cloud_v2_device_pairings SET state='confirmed',ended_at=clock_timestamp(),machine_ref=$2 WHERE id=$1", [row.id, machineId]);
  }

  cancelForDevice(user: AuthedUser, pairingId: string): Promise<void> {
    return withSystemTx(this.pool, async tx => {
      await localUserAuthority(tx, user, true);
      await this.cancel(tx, await this.redeemed(tx, user, pairingId, true));
    });
  }

  cancelForApp(user: AuthedUser, workspaceId: string, pairingId: string): Promise<void> {
    return withSystemTx(this.pool, async tx => {
      await localUserAuthority(tx, user);
      await this.cancel(tx, await this.issued(tx, user, workspaceId, pairingId, true));
    });
  }

  private async cancel(tx: Tx, row: PairingRow): Promise<void> {
    if (open(row)) await tx.query("UPDATE cloud_v2_device_pairings SET state='cancelled',ended_at=clock_timestamp() WHERE id=$1", [row.id]);
  }

  /** Erases pairings a day after they ended or expired; returns how many. */
  sweep(): Promise<number> {
    return withSystemTx(this.pool, async tx => (await tx.query(`DELETE FROM cloud_v2_device_pairings WHERE id IN (
      SELECT id FROM cloud_v2_device_pairings WHERE coalesce(ended_at,expires_at)<=clock_timestamp()-interval '24 hours'
      ORDER BY coalesce(ended_at,expires_at) LIMIT 128 FOR UPDATE SKIP LOCKED)`)).rowCount ?? 0);
  }
}
