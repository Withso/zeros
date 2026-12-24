import { createHash, createPublicKey, randomBytes, randomUUID, verify } from "node:crypto";
import type pg from "pg";
import type { AuthedUser } from "../../auth.js";
import { HttpError } from "../../authz.js";
import { withSystemTx, type Tx } from "../../db.js";
import { DEVICE_CAP, DEVICE_HEARTBEAT_MS, DEVICE_ONLINE, OTHER_LIVE_DEVICES, limited, localDeviceView, localMachineAuthority, localPresenceView, localUserAuthority, notFound, presenceSql,
  type DeviceRow } from "./devices.js";
import { localCommandDiagnostic } from "./diagnostics.js";
import { DEVICE_APPROVAL_LIMITS, DEVICE_MACHINE_LIMITS, deviceMachineProofMessage, type DeviceMachine, type DeviceMachineChallengeReply, type DeviceMachineProof,
  type DeviceMachineRegistrationRequest, type DeviceMachineSessionRequest } from "./machine-contract.js";

const SPKI_ED25519 = Buffer.from("302a300506032b6570032100", "hex");
export const proofInvalid = () => new HttpError(403, "machine_proof_invalid", "This machine's key did not sign the request");
const sessionChanged = () => new HttpError(409, "machine_session_changed", "This machine is signed in with another login");
const registrationChanged = () => new HttpError(409, "device_registration_changed", "This desktop registration is no longer current");
const challengeNeeded = () => new HttpError(409, "machine_challenge_required", "Ask for a new registration challenge, then register again");

/** A registration renews the paired machine. Changing its executor needs a new pairing. */
export function requireMachineExecutor(input: Pick<DeviceMachine, "platform" | "shell">,
  paired?: Pick<DeviceMachine, "platform" | "shell">): void {
  if (input.shell !== (input.platform === "win32" ? "powershell" : "posix") ||
      (paired && (paired.platform !== input.platform || paired.shell !== input.shell)))
    throw new HttpError(409, "device_registration_conflict", "The platform or shell changed. Pair this computer again.");
}

type MachineRow = { id: string; user_id: string; public_key: string; hardware_hash: string | null; name: string;
  platform: DeviceMachine["platform"]; shell: DeviceMachine["shell"]; provider_session_id: string; created_at: Date;
  last_seen_at: Date | null; revoked_at: Date | null; session_expires_at?: Date | null; registration_challenge: string | null;
  registration_challenge_used_by: string | null; always_allow: boolean; ask_each_time_at: Date | null };
export type DeviceMachineInput = { publicKey: string; name: string; platform: DeviceMachine["platform"]; shell: DeviceMachine["shell"];
  hardwareHash: string | null };

/** The command registration of a machine has one device id per person and machine, so a new login reuses it. A caller
 * cannot choose it, and no Mac app id (a random UUID it keeps) can collide with it in practice. */
export function machineDeviceId(userId: string, machineId: string): string {
  const hex = createHash("sha256").update(JSON.stringify(["zeros.machine-commands.v1", userId, machineId])).digest("hex");
  return [hex.slice(0, 8), hex.slice(8, 12), "4" + hex.slice(13, 16), "8" + hex.slice(17, 20), hex.slice(20, 32)].join("-");
}

/** Verifies an Ed25519 signature over the proof message. The message is rebuilt here from fields this server holds (the
 * caller, its current login, the machine row and the request it is answering); signed bytes are never taken from the
 * request, so a signature for any other field set fails. */
export function proven(publicKey: string, proof: DeviceMachineProof, signature: string): boolean {
  return ed25519Verified(publicKey, deviceMachineProofMessage(proof), signature);
}
/** A raw Ed25519 key (unpadded base64url) signed `message`. Never throws: a malformed key or signature is not a proof. */
export function ed25519Verified(publicKey: string, message: Uint8Array, signature: string): boolean {
  try {
    const key = createPublicKey({ key: Buffer.concat([SPKI_ED25519, Buffer.from(publicKey, "base64url")]), format: "der", type: "spki" });
    return verify(null, message, key, Buffer.from(signature, "base64url"));
  } catch { return false; }
}

const view = (row: MachineRow, sessionId: string | null | undefined): DeviceMachine => ({ machineId: row.id, name: row.name, platform: row.platform,
  shell: row.shell, hardwareHash: row.hardware_hash, current: !!sessionId && row.provider_session_id === sessionId,
  sessionExpiresAt: row.session_expires_at?.toISOString() ?? null, createdAt: row.created_at.toISOString(), lastSeenAt: row.last_seen_at?.toISOString() ?? null });
const SELECT_MACHINE = `SELECT m.*,(SELECT s.provider_session_expires_at FROM auth_sessions s WHERE s.provider='workos'
  AND s.provider_session_id=m.provider_session_id AND s.user_id=m.user_id) AS session_expires_at FROM cloud_v2_device_machines m`;

/** A new machine bound to `sessionId`, in the caller's transaction, which this orders by the account row. */
export async function insertMachine(tx: Tx, userId: string, sessionId: string, input: DeviceMachineInput): Promise<string> {
  await tx.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [userId]);
  const live = (await tx.query<{ count: number }>("SELECT count(*)::int AS count FROM cloud_v2_device_machines WHERE user_id=$1 AND revoked_at IS NULL",
    [userId])).rows[0]!.count;
  if (live >= DEVICE_MACHINE_LIMITS.listed) throw limited();
  const id = randomUUID();
  requireMachineExecutor(input);
  const inserted = await tx.query(`INSERT INTO cloud_v2_device_machines(id,user_id,public_key,hardware_hash,name,platform,shell,provider_session_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (user_id,public_key) DO NOTHING`,
  [id, userId, input.publicKey, input.hardwareHash, input.name, input.platform, input.shell, sessionId]);
  if (!inserted.rowCount) throw new HttpError(409, "machine_key_reused", "This machine key is already paired; pair it under its machine id");
  return id;
}

/**
 * One identity per paired machine (a CLI on Linux, Windows or a Mac). The machine holds an Ed25519 key; this row holds
 * its public half and the one login the machine is signed in with. Workspace links and the machine's command
 * registration hang off it. A Mac app's own registration is a separate device and never a machine.
 */
export class CloudDeviceMachines {
  constructor(readonly pool: pg.Pool) {}

  /** Tests create a machine for the caller's current login; pairing uses `insertMachine` in its own transaction. */
  create(user: AuthedUser, input: DeviceMachineInput): Promise<string> {
    return withSystemTx(this.pool, async tx => {
      await localUserAuthority(tx, user, true);
      return insertMachine(tx, user.id, user.authentication!.sessionId!, input);
    });
  }

  private async locked(tx: Tx, user: AuthedUser, machineId: string): Promise<MachineRow> {
    const row = (await tx.query<MachineRow>("SELECT * FROM cloud_v2_device_machines WHERE user_id=$1 AND id=$2 FOR UPDATE", [user.id, machineId])).rows[0];
    if (!row || row.revoked_at) throw notFound();
    return row;
  }

  /** A one-time value for the machine's next registration, for its current login only. It replaces any earlier one, so
   * an earlier registration can no longer be replayed. */
  challenge(user: AuthedUser, machineId: string): Promise<DeviceMachineChallengeReply> {
    return withSystemTx(this.pool, async tx => {
      await localMachineAuthority(tx, user, machineId);
      const machine = await this.locked(tx, user, machineId);
      if (machine.provider_session_id !== user.authentication!.sessionId) throw sessionChanged();
      const challenge = randomBytes(32).toString("base64url");
      const { rows } = await tx.query<{ expires_at: Date }>(`UPDATE cloud_v2_device_machines SET registration_challenge=$3,
          registration_challenge_expires_at=clock_timestamp()+$4*interval '1 second',registration_challenge_used_by=NULL,updated_at=clock_timestamp()
        WHERE user_id=$1 AND id=$2 RETURNING registration_challenge_expires_at AS expires_at`,
      [user.id, machineId, challenge, DEVICE_MACHINE_LIMITS.challengeSeconds]);
      return { challenge, expiresAt: rows[0]!.expires_at.toISOString() };
    });
  }

  /** The machine's command registration under its current login, proven by its key over this server's current
   * challenge. Only the request that used the challenge may replay, and only until the challenge expires; a new request
   * keeps the registration and starts a new instance, as a Mac's restart does. */
  async register(user: AuthedUser, machineId: string, input: DeviceMachineRegistrationRequest) {
    const deviceId = machineDeviceId(user.id, machineId);
    let replayed = false;
    const result = await withSystemTx(this.pool, async tx => {
      await localMachineAuthority(tx, user, machineId);
      // The account row orders this against other registrations at the device cap and against a move or revoke.
      await tx.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [user.id]);
      const machine = await this.locked(tx, user, machineId), sessionId = user.authentication!.sessionId!;
      const live = (await tx.query<{ live: boolean }>(`SELECT coalesce(registration_challenge_expires_at>clock_timestamp(),false) AS live
        FROM cloud_v2_device_machines WHERE user_id=$1 AND id=$2`, [user.id, machineId])).rows[0]!.live;
      if (!live || !machine.registration_challenge) throw challengeNeeded();
      if (!proven(machine.public_key, { action: "register", userId: user.id, machineId, sessionId, requestId: input.requestId,
        name: input.name, platform: input.platform, shell: input.shell, challenge: machine.registration_challenge }, input.signature)) throw proofInvalid();
      if (machine.provider_session_id !== sessionId) throw sessionChanged();
      requireMachineExecutor(input, machine);
      // One registration per challenge: another request id needs a new one.
      if (machine.registration_challenge_used_by !== null && machine.registration_challenge_used_by !== input.requestId) throw challengeNeeded();
      const old = (await tx.query<DeviceRow & { machine_ref: string | null }>("SELECT * FROM local_command_devices WHERE user_id=$1 AND device_id=$2 FOR UPDATE",
        [user.id, deviceId])).rows[0];
      await localMachineAuthority(tx, user, machineId);
      if (old && (old.machine_ref !== machineId || old.cli_mirror_workspace_id)) throw registrationChanged();
      const hash = createHash("sha256").update(JSON.stringify(["zeros.machine-registration.v1", input.name, input.platform, input.shell])).digest();
      if (old?.registration_request_id === input.requestId) {
        if (old.revoked_at || old.provider_session_id !== sessionId) throw registrationChanged();
        if (!old.registration_hash.equals(hash)) throw new HttpError(409, "device_registration_conflict", "This registration request was already used");
        if (machine.registration_challenge_used_by !== input.requestId) throw challengeNeeded();
        replayed = true;
      } else {
        if (Number((await tx.query(`SELECT (${OTHER_LIVE_DEVICES}) AS count`, [user.id, deviceId])).rows[0].count) >= DEVICE_CAP) throw limited();
        const registrationId = old && !old.revoked_at && old.provider_session_id === sessionId ? old.registration_id : randomUUID();
        const instanceId = randomUUID();
        // Liveness and reason are always on: a machine's executor speaks the current device stream from its first release.
        await tx.query(`INSERT INTO local_command_devices(user_id,device_id,provider_session_id,registration_id,instance_id,registration_request_id,
            registration_hash,name,reason_instance_id,liveness_instance_id,machine_ref)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$5,$5,$9) ON CONFLICT(user_id,device_id) DO UPDATE SET provider_session_id=EXCLUDED.provider_session_id,
            registration_id=EXCLUDED.registration_id,instance_id=EXCLUDED.instance_id,registration_request_id=EXCLUDED.registration_request_id,
            registration_hash=EXCLUDED.registration_hash,name=EXCLUDED.name,reason_instance_id=EXCLUDED.reason_instance_id,
            liveness_instance_id=EXCLUDED.liveness_instance_id,liveness_stream_id=NULL,revoked_at=NULL,reachable_until=NULL,online_until=NULL,
            presence_process_id=NULL,presence_stream_id=NULL,updated_at=clock_timestamp()`,
        [user.id, deviceId, sessionId, registrationId, instanceId, input.requestId, hash, input.name, machineId]);
        await tx.query(`UPDATE cloud_v2_device_machines SET name=$3,registration_challenge_used_by=$4,
            last_seen_at=clock_timestamp(),updated_at=clock_timestamp() WHERE user_id=$1 AND id=$2`,
        [user.id, machineId, input.name, input.requestId]);
      }
      const row = (await tx.query<DeviceRow>(`SELECT d.*,${presenceSql} AS presence_required FROM local_command_devices d WHERE user_id=$1 AND device_id=$2`,
        [user.id, deviceId])).rows[0]!;
      return { machineId, device: localDeviceView(row), presence: localPresenceView(row), heartbeatIntervalMs: DEVICE_HEARTBEAT_MS };
    });
    localCommandDiagnostic({ event: "device_registered", outcome: replayed ? "replayed" : "new", userId: user.id,
      deviceId, registrationId: result.device.registrationId, instanceId: result.device.instanceId });
    return result;
  }

  /** Moves the machine to the caller's login (`zeros login` again, or a renewed sign-in). The key signs the login it
   * leaves, so a proof made before an earlier move cannot pull the machine back. Registrations of other logins end. */
  async rebind(user: AuthedUser, machineId: string, input: DeviceMachineSessionRequest): Promise<{ machine: DeviceMachine }> {
    return withSystemTx(this.pool, async tx => {
      await localUserAuthority(tx, user, true);
      await tx.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [user.id]);
      const machine = await this.locked(tx, user, machineId), sessionId = user.authentication!.sessionId!;
      if (!proven(machine.public_key, { action: "session", userId: user.id, machineId, from: input.from, sessionId, requestId: input.requestId },
        input.signature)) throw proofInvalid();
      if (machine.provider_session_id !== sessionId) {
        // A valid proof that leaves another login than the bound one is a stale proof, not a move.
        if (input.from !== machine.provider_session_id) throw proofInvalid();
        await tx.query("UPDATE cloud_v2_device_machines SET provider_session_id=$3,updated_at=clock_timestamp() WHERE user_id=$1 AND id=$2",
          [user.id, machineId, sessionId]);
        await this.endPasses(tx, user.id, machineId);
        await this.endRegistrations(tx, user.id, machineId, sessionId);
      }
      await localUserAuthority(tx, user, true);
      const row = (await tx.query<MachineRow>(`${SELECT_MACHINE} WHERE m.user_id=$1 AND m.id=$2`, [user.id, machineId])).rows[0]!;
      return { machine: view(row, sessionId) };
    });
  }

  /** What the machine itself says of its Always allow, and whether its person asked it to end it. */
  saysAlwaysAllow(user: AuthedUser, machineId: string, on: boolean): Promise<{ askEachTime: boolean }> {
    return withSystemTx(this.pool, async tx => {
      await localMachineAuthority(tx, user, machineId);
      const machine = await this.locked(tx, user, machineId);
      if (machine.provider_session_id !== user.authentication!.sessionId) throw sessionChanged();
      if (machine.always_allow !== on || !on && machine.ask_each_time_at)
        await tx.query(`UPDATE cloud_v2_device_machines SET always_allow=$3,ask_each_time_at=CASE WHEN $3 THEN ask_each_time_at END,updated_at=clock_timestamp()
          WHERE user_id=$1 AND id=$2`, [user.id, machineId, on]);
      return { askEachTime: on && machine.ask_each_time_at !== null };
    });
  }

  /** The person ends its Always allow, for all its workspaces, from any signed-in client. Only the machine can: it reads this
   * before its next command and confirms, so an offline one is refused rather than shown as changed. */
  askEachTime(user: AuthedUser, machineId: string): Promise<void> {
    return withSystemTx(this.pool, async tx => {
      await localUserAuthority(tx, user);
      const machine = await this.locked(tx, user, machineId);
      if (!machine.always_allow) return;
      const deviceId = machineDeviceId(user.id, machineId);
      const { rows } = await tx.query<{ online: boolean }>(`SELECT ${DEVICE_ONLINE} AS online FROM local_command_devices d
        WHERE user_id=$1 AND device_id=$2 AND machine_ref=$3 AND provider_session_id=$4 AND revoked_at IS NULL`,
      [user.id, deviceId, machineId, machine.provider_session_id]);
      if (!rows[0]?.online) throw new HttpError(409, "machine_offline", "This machine is offline");
      await tx.query("UPDATE cloud_v2_device_machines SET ask_each_time_at=clock_timestamp(),updated_at=clock_timestamp() WHERE user_id=$1 AND id=$2", [user.id, machineId]);
      await tx.query("SELECT pg_notify('zeros_local_commands',json_build_object('userId',$1::uuid,'deviceId',$2::uuid)::text)", [user.id, deviceId]);
    });
  }

  /** `presence`: also whether each is online, and when it last was. `always`: also what each says of its Always allow. */
  list(user: AuthedUser, presence = false, always = false): Promise<{ machines: DeviceMachine[] }> {
    return withSystemTx(this.pool, async tx => {
      await localUserAuthority(tx, user);
      const { rows } = await tx.query<MachineRow>(`${SELECT_MACHINE} WHERE m.user_id=$1 AND m.revoked_at IS NULL ORDER BY m.created_at,m.id LIMIT $2`,
        [user.id, DEVICE_MACHINE_LIMITS.listed]);
      const machines = rows.map(row => ({ ...view(row, user.authentication?.sessionId), ...(always && { alwaysAllowed: row.always_allow }) }));
      if (!presence) return { machines };
      const seen = new Map((await tx.query<{ id: string; online: boolean; at: Date }>(`SELECT machine_ref AS id,updated_at AS at,
          ${DEVICE_ONLINE} AS online
        FROM local_command_devices d WHERE user_id=$1 AND machine_ref IS NOT NULL AND revoked_at IS NULL`, [user.id])).rows.map(row => [row.id, row]));
      return { machines: machines.map(machine => {
        const row = seen.get(machine.machineId), last = row && row.at > new Date(machine.lastSeenAt ?? 0) ? row.at.toISOString() : machine.lastSeenAt;
        return { ...machine, lastSeenAt: last, online: row?.online ?? false };
      }) };
    }, { consistentRead: true });
  }

  /** The owner removes a machine from any signed-in client. Its registrations end at once and their streams are told. */
  /** The person's revoked approver keys, read by the machine under its own login. The machine only removes these pins:
   * nothing in this list can add or replace one. */
  revocations(user: AuthedUser, machineId: string): Promise<{ revoked: string[] }> {
    return withSystemTx(this.pool, async tx => {
      await localMachineAuthority(tx, user, machineId);
      const machine = (await tx.query<MachineRow>("SELECT * FROM cloud_v2_device_machines WHERE user_id=$1 AND id=$2", [user.id, machineId])).rows[0];
      if (!machine || machine.revoked_at) throw notFound();
      if (machine.provider_session_id !== user.authentication!.sessionId) throw sessionChanged();
      // Only keys this machine pinned: revoked, or whose row is gone with its app install. Newest pin first: a
      // machine holds at most 32 pins at a time, and ones it dropped long ago sort last.
      const { rows } = await tx.query<{ key_id: string }>(`SELECT p.key_id FROM cloud_v2_machine_approver_pins p
        LEFT JOIN cloud_v2_approver_keys k ON k.user_id=p.user_id AND k.key_id=p.key_id
        WHERE p.user_id=$1 AND p.machine_id=$2 AND (k.key_id IS NULL OR k.revoked_at IS NOT NULL)
        ORDER BY p.pinned_at DESC,p.key_id LIMIT $3`, [user.id, machineId, DEVICE_APPROVAL_LIMITS.revocations]);
      return { revoked: rows.map(row => row.key_id) };
    }, { consistentRead: true });
  }

  /** Revokes one of the person's approver keys (an app install's, or the Dev approver's). This server then refuses its
   * statements, and each paired machine removes the pin when it next reads its revocations. Revoking twice is a no-op. */
  revokeApprover(user: AuthedUser, keyId: string): Promise<void> {
    return withSystemTx(this.pool, async tx => {
      await localUserAuthority(tx, user, true);
      const { rowCount } = await tx.query(`UPDATE cloud_v2_approver_keys SET revoked_at=coalesce(revoked_at,clock_timestamp())
        WHERE user_id=$1 AND key_id=$2`, [user.id, keyId]);
      if (!rowCount) throw notFound();
    });
  }

  revoke(user: AuthedUser, machineId: string): Promise<void> {
    return withSystemTx(this.pool, async tx => {
      await localUserAuthority(tx, user);
      await tx.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [user.id]);
      const machine = (await tx.query<MachineRow>("SELECT * FROM cloud_v2_device_machines WHERE user_id=$1 AND id=$2 FOR UPDATE", [user.id, machineId])).rows[0];
      if (!machine) throw notFound();
      if (machine.revoked_at) return;
      await tx.query(`UPDATE cloud_v2_device_machines SET revoked_at=clock_timestamp(),revoked_reason='owner',updated_at=clock_timestamp()
        WHERE user_id=$1 AND id=$2`, [user.id, machineId]);
      await this.endPasses(tx, user.id, machineId);
      await this.endRegistrations(tx, user.id, machineId, null);
      await tx.query("UPDATE cloud_v2_machine_links SET disconnected_at=clock_timestamp() WHERE user_id=$1 AND machine_id=$2 AND disconnected_at IS NULL",
        [user.id, machineId]);
    });
  }

  private async endPasses(tx: Tx, userId: string, machineId: string): Promise<void> {
    await tx.query("DELETE FROM cloud_v2_machine_passes WHERE user_id=$1 AND machine_id=$2", [userId, machineId]);
  }

  /** Revokes the machine's registrations other than `keep`'s login. The revocation's own trigger (local_command_device_fence)
   * closes their workspace links, cancels their unfinished requests and wakes their streams, whose next read ends them;
   * this also clears the links' sync flags, so a closed link never reads as syncing. */
  private async endRegistrations(tx: Tx, userId: string, machineId: string, keep: string | null): Promise<void> {
    const { rows } = await tx.query<{ device_id: string }>(`UPDATE local_command_devices SET revoked_at=clock_timestamp(),reachable_until=NULL,
        online_until=NULL,presence_process_id=NULL,presence_stream_id=NULL,updated_at=clock_timestamp()
      WHERE user_id=$1 AND machine_ref=$2 AND revoked_at IS NULL AND ($3::text IS NULL OR provider_session_id<>$3) RETURNING device_id`,
    [userId, machineId, keep]);
    if (rows.length) await tx.query(`UPDATE cloud_v2_connected_macs SET disconnected_at=coalesce(disconnected_at,clock_timestamp()),syncing=false,sync_wanted=false
      WHERE user_id=$1 AND device_id=ANY($2::uuid[]) AND (syncing OR sync_wanted OR disconnected_at IS NULL)`, [userId, rows.map(row => row.device_id)]);
  }

}
