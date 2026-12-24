import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import type { AuthedUser } from "../../auth.js";
import { HttpError } from "../../authz.js";
import { withSystemTx, type Tx } from "../../db.js";
import { requireMayConnect } from "../../remote-hosts/staff.js";
import { SECURITY_STREAM_AUTHORITY, securityStreamAuthority, securityStreamParameters } from "../../security-events.js";
import { processLeaseLive } from "../process-lease.js";
import { CLOUD_V2_CREATOR_ACCESS_SQL, CLOUD_V2_LIVE_ACCESS, cloudV2ActorAccess } from "../workspace-access.js";
import type { CloudExecutionContexts } from "../execution/store.js";
import type { DeviceSyncConnectionsReply, SyncFlags } from "../workspace-sync/contract.js";
import { DEVICE_LIVENESS_FEATURE, LOCAL_COMMANDS_FEATURE, LOCAL_COMMANDS_REASON_FEATURE, type ConnectedMac, type LocalDevice, type LocalDeviceBinding, type LocalDevicePresence, type LocalDeviceRegistration } from "./contract.js";
import { localCommandDiagnostic } from "./diagnostics.js";
import { commandLinkLive, syncLinkLive } from "./connection-window.js";
import { machinePresenceSql } from "./machine-links.js";
import { deviceSignInLive, livePass, MACHINE_SIGN_IN_RENEWABLE } from "./machine-sign-in.js";

export const DEVICE_HEARTBEAT_MS = 25_000;
export const DEVICE_LIVENESS_HEARTBEAT_MS = 300_000;
/** Named only to an opted-in stream the process lease holds: its reachability does not depend on the heartbeat. */
export const DEVICE_HELD_HEARTBEAT_MS = 1_800_000;
export const DEVICE_LEASE_MS = 65_000;
export const notFound = () => new HttpError(404, "not_found", "Local command resource not found");
const changed = () => new HttpError(409, "device_registration_changed", "This desktop registration is no longer current");
const mirrorEnded = () => new HttpError(409, "mirror_ended", "This mirror was disconnected or replaced");
export const limited = () => new HttpError(429, "local_commands_limited", "Local command capacity is temporarily full");
export type DeviceRow = { cli_mirror_workspace_id: string | null; user_id: string; device_id: string; provider_session_id: string; registration_id: string; instance_id: string;
  registration_request_id: string; registration_hash: Buffer; name: string; revoked_at: Date | null; reachable_until: Date | null;
  presence_required: boolean; has_requests: boolean; checked_at: Date; reason_instance_id: string | null;
  liveness_instance_id: string | null; liveness_stream_id: string | null; machine_id: string | null; online_until: Date | null;
  presence_lease_until: Date | null;
  /** A paired machine's command registration (machines.ts): never a Mac, so never listed, connected or replaced as one. */
  machine_ref: string | null;
  /** Its instance, while this registration is an app's that answers for commands in other workspaces. */
  workspace_commands_instance_id: string | null };
type MacRow = { device_id: string; name: string; connected: boolean; sync_connected: boolean; active: boolean; reachable: boolean; expires_at: Date | null;
  syncing: boolean | null; sync_wanted: boolean | null; machine_id: string | null; online_lease: boolean; device_reachable: boolean };
export const DEVICE_CAP = 20;
/** A CLI mirror device `d` that is still current: its link is live for sync (which covers the command window), or it
 * enrolled within 7 days. Only current mirrors count toward the cap or are listed, so a lapsed one never fills either
 * and a churned one still counts for a week. */
const MIRROR_CURRENT = `(d.updated_at>clock_timestamp()-interval '7 days'
  OR EXISTS (SELECT 1 FROM cloud_v2_connected_macs m WHERE m.user_id=d.user_id AND m.device_id=d.device_id
    AND m.workspace_id=d.cli_mirror_workspace_id AND ${syncLinkLive("m", "d.registration_id")}))`;
/** Live registrations of the person other than device $2: the cap counts these. */
const OTHER_LIVE = `FROM local_command_devices d
  JOIN auth_sessions s ON s.provider='workos' AND s.provider_session_id=d.provider_session_id AND s.user_id=d.user_id
  WHERE d.user_id=$1 AND d.device_id<>$2 AND d.revoked_at IS NULL AND ${deviceSignInLive("s", "d")}
    AND (d.cli_mirror_workspace_id IS NULL OR ${MIRROR_CURRENT})
    AND EXISTS (SELECT 1 FROM user_identities i WHERE i.user_id=d.user_id AND i.provider='workos' AND i.provider_sub=s.provider_sub AND i.status='active')`;
export const OTHER_LIVE_DEVICES = `SELECT count(*) ${OTHER_LIVE}`;
/** The device's current stream is held by a live process lease (CLOUD_V2_DEVICE_PRESENCE_LEASE): reachable without
 * renewing reachable_until. Replacing or closing the stream, revocation, or the lease lapsing ends it at once. */
const DEVICE_LEASE_HELD = `(d.revoked_at IS NULL AND d.presence_stream_id=d.liveness_stream_id AND ${processLeaseLive("d.presence_process_id")})`;
/** Every reader of reachability uses this, whatever its own flags: a lease-held device stays reachable on any process. */
export const DEVICE_REACHABLE = `(d.reachable_until>clock_timestamp() OR ${DEVICE_LEASE_HELD})`;
/** It holds a stream, whether or not a connection lets it take commands now. */
export const DEVICE_ONLINE = `(coalesce(d.online_until>clock_timestamp(),false) OR coalesce(${DEVICE_REACHABLE},false))`;
/** A device a new registration at the cap may evict: no open stream, nothing it has not acknowledged, unseen for 7 days. */
const IDLE = `(d.online_until IS NULL OR d.online_until<=clock_timestamp()) AND NOT coalesce(${DEVICE_REACHABLE},false)
  AND greatest(d.updated_at,d.online_until)<clock_timestamp()-interval '7 days'
  AND NOT EXISTS (SELECT 1 FROM local_command_requests r WHERE r.sender_user_id=d.user_id AND r.target_device_id=d.device_id
    AND r.target_registration_id=d.registration_id AND r.device_ack_at IS NULL)`;
const connectionLive = commandLinkLive("c", "d.registration_id");
const syncLive = syncLinkLive("c", "d.registration_id");
const macPresenceSql = `EXISTS (SELECT 1 FROM cloud_v2_connected_macs c JOIN cloud_v2_workspaces w ON w.id=c.workspace_id
  WHERE c.user_id=d.user_id AND c.device_id=d.device_id AND ${connectionLive} AND w.state NOT IN ('deleting','deleted')
    AND ${CLOUD_V2_LIVE_ACCESS} AND EXISTS (SELECT 1 FROM organization_members m WHERE m.org_id=w.org_id AND m.user_id=d.user_id))`;
/** A Mac's live connection, or a paired machine's live workspace link (machine-links.ts). */
export const presenceSql = `(${macPresenceSql} OR ${machinePresenceSql})`;
const streamLiveness = (row: DeviceRow) => row.liveness_instance_id === row.instance_id && row.reason_instance_id === row.instance_id;
const device = (row: DeviceRow): LocalDevice => ({ deviceId: row.device_id, registrationId: row.registration_id, instanceId: row.instance_id,
  name: row.name, capabilities: streamLiveness(row) ? [LOCAL_COMMANDS_FEATURE, LOCAL_COMMANDS_REASON_FEATURE, DEVICE_LIVENESS_FEATURE]
    : row.reason_instance_id === row.instance_id
    ? [LOCAL_COMMANDS_FEATURE, LOCAL_COMMANDS_REASON_FEATURE] : [LOCAL_COMMANDS_FEATURE] });
const presence = (row: DeviceRow): LocalDevicePresence => {
  const until = [row.reachable_until, row.presence_lease_until].filter(value => value !== null && value !== undefined)
    .sort((a, b) => b.getTime() - a.getTime())[0];
  return { presenceRequired: row.presence_required, reachableUntil: row.presence_required ? until?.toISOString() ?? null : null };
};
/** The registration reply's views, shared with a paired machine's registration (machines.ts). */
export const localDeviceView = device, localPresenceView = presence;

/** A paired machine's pass is refused here; only localMachineAuthority takes one. */
export async function localUserAuthority(tx: Tx, user: AuthedUser, desktop = false): Promise<void> {
  if (user.authentication?.machinePass) throw new HttpError(401, "unauthorized", "A signed-in desktop session is required");
  if (desktop && (user.authentication?.clientKind !== "desktop" || !user.authentication.sessionId))
    throw new HttpError(401, "unauthorized", "A signed-in desktop session is required");
  if (!await securityStreamAuthority(tx, user)) throw new HttpError(401, "session_revoked", "Authentication is no longer current");
}

/** A desktop sign-in, or the pass of the machine `machineId` itself. */
export async function localMachineAuthority(tx: Tx, user: AuthedUser, machineId: string | null): Promise<void> {
  const pass = user.authentication?.machinePass;
  if (!pass) await localUserAuthority(tx, user, true);
  else if (pass.machineId !== machineId || !await livePass(tx, pass.sha256))
    throw new HttpError(401, "session_revoked", "Authentication is no longer current");
  if (machineId !== null) await requireMayConnect(tx, user.id);
}

export async function localWorkspace(tx: Tx, workspaceId: string, userId: string, lock = false): Promise<void> {
  const row = await tx.query(`SELECT id FROM cloud_v2_workspaces w WHERE id=$1 AND ${cloudV2ActorAccess("$2")}
    AND state NOT IN ('deleting','deleted') AND ${CLOUD_V2_LIVE_ACCESS} ${lock ? "FOR UPDATE OF w" : ""}`, [workspaceId, userId]);
  if (!row.rowCount) throw notFound();
  if (lock && !(await tx.query(`SELECT id FROM cloud_v2_workspaces w WHERE id=$1 AND ${cloudV2ActorAccess("$2")} AND ${CLOUD_V2_LIVE_ACCESS}`, [workspaceId,userId])).rowCount) throw notFound();
}

/** A paired machine's request `r` of person $1 that nobody has answered yet. */
export const WAITS_FOR_ANSWER = "r.sender_user_id=$1 AND r.target_kind='machine' AND r.phase='pending' AND r.device_challenge IS NOT NULL AND r.approval_decision IS NULL";
/** Whether the app on device $2 may answer it: the machine pinned its key. */
export const ANSWERED_HERE = `EXISTS (SELECT 1 FROM cloud_v2_machine_approver_pins i JOIN cloud_v2_approver_keys k ON k.user_id=i.user_id AND k.key_id=i.key_id
  WHERE i.user_id=$1 AND i.machine_id=r.target_machine_id AND k.device_id=$2 AND k.revoked_at IS NULL)`;

/** Device identity is account/session authority. Connection expiry is a
 * separate fact: a channel heartbeat cannot make a workspace connection live. */
export class CloudLocalDevices {
  execution?: CloudExecutionContexts;
  /** What else a person's apps are asked (remote-hosts/handover-delivery.ts): another text whenever that changed. */
  alsoWaiting?: (tx: Tx, userId: string) => Promise<string>;
  constructor(readonly pool: pg.Pool) {}

  private async workspace<T>(user: AuthedUser, workspaceId: string, action: (tx: Tx) => Promise<T>, read = false): Promise<T> {
    const proof = this.execution && await this.execution.active(workspaceId)
      ? await this.execution.deps.authority.admit(workspaceId, user.id, { user }) : undefined;
    return withSystemTx(this.pool, async tx => {
      if (proof) await this.execution!.deps.authority.assert(proof, tx);
      const result = await action(tx);
      if (proof) await this.execution!.deps.authority.assert(proof, tx);
      return result;
    }, { consistentRead: read && !proof });
  }

  async verify(tx: Tx, user: AuthedUser, binding: LocalDeviceBinding, lock = false, syncWorkspace?: string): Promise<DeviceRow> {
    const row = (await tx.query<DeviceRow>(`SELECT d.*,clock_timestamp() AS checked_at,${presenceSql} AS presence_required,
      CASE WHEN ${DEVICE_LEASE_HELD} THEN (SELECT l.expires_at FROM cloud_control_plane_leases l WHERE l.process_id=d.presence_process_id) END
        AS presence_lease_until,
      EXISTS (SELECT 1 FROM local_command_requests r WHERE r.sender_user_id=d.user_id AND r.target_device_id=d.device_id
        AND r.target_registration_id=d.registration_id AND r.device_ack_at IS NULL) AS has_requests FROM local_command_devices d
      WHERE user_id=$1 AND device_id=$2 ${lock ? "FOR UPDATE OF d" : ""}`, [user.id, binding.deviceId])).rows[0];
    if (!row) throw notFound();
    await localMachineAuthority(tx, user, row.machine_ref);
    if (row.cli_mirror_workspace_id && row.cli_mirror_workspace_id !== syncWorkspace) throw changed();
    if (row.revoked_at || row.provider_session_id !== user.authentication.sessionId || row.registration_id !== binding.registrationId || row.instance_id !== binding.instanceId) throw changed();
    return row;
  }

  /** `approves`: also which paired machines' commands wait for this app's answer. */
  snapshot(user: AuthedUser, binding: LocalDeviceBinding, streamId?: string, approves = false) {
    return withSystemTx(this.pool, async tx => {
      const row = await this.verify(tx, user, binding, streamId !== undefined);
      if (streamId !== undefined) {
        if (!streamLiveness(row) || row.liveness_stream_id !== streamId) throw changed();
        if (row.presence_required && !row.presence_lease_until) {
          const updated = await tx.query<{ reachable_until: Date }>(`UPDATE local_command_devices d
            SET reachable_until=clock_timestamp()+interval '65 seconds',updated_at=clock_timestamp()
            WHERE user_id=$1 AND device_id=$2 AND registration_id=$3 AND instance_id=$4 AND liveness_stream_id=$5
              AND revoked_at IS NULL AND ${presenceSql} AND ${DEVICE_LEASE_HELD} IS NOT TRUE
              AND (reachable_until IS NULL OR reachable_until<clock_timestamp()+interval '50 seconds') RETURNING reachable_until`,
          [user.id, binding.deviceId, binding.registrationId, binding.instanceId, streamId]);
          if (updated.rows[0]) row.reachable_until = updated.rows[0].reachable_until;
        }
      }
      const askEachTime = !!row.machine_ref && (await tx.query<{ asked: boolean }>("SELECT ask_each_time_at IS NOT NULL AS asked FROM cloud_v2_device_machines WHERE user_id=$1 AND id=$2",
        [user.id, row.machine_ref])).rows[0]?.asked === true;
      const commands = !approves || row.machine_ref ? "" : (await tx.query<{ ids: string | null }>(`SELECT string_agg(r.request_id::text,',' ORDER BY r.request_id) AS ids
        FROM local_command_requests r WHERE ${WAITS_FOR_ANSWER} OR r.sender_user_id=$1 AND r.target_kind='workspace' AND r.phase='pending'`, [user.id])).rows[0]?.ids ?? "";
      const waiting = commands + (row.machine_ref ? "" : await this.alsoWaiting?.(tx, user.id) ?? "");
      return { device: device(row), presence: presence(row), hasRequests: row.has_requests, askEachTime, waiting, checkedAt: row.checked_at.toISOString() };
    }, { consistentRead: streamId === undefined });
  }

  /** One heartbeat's presence renewal for the stream that owns the device's liveness, in one keyed statement: the same
   * binding, stream, session authority and presence checks as `snapshot`, without its locked read. A lease with more than
   * 50 seconds left is returned untouched. Null when nothing matches (the row, stream, binding, presence or authority
   * changed): the caller reads the full snapshot, which reports or ends it. */
  async renewPresence(user: AuthedUser, binding: LocalDeviceBinding, streamId: string): Promise<string | null> {
    if (user.authentication.machinePass) return null;
    const current = `d.user_id=$1 AND d.device_id=$7 AND d.registration_id=$8 AND d.instance_id=$9 AND d.liveness_stream_id=$10
      AND d.provider_session_id=$5 AND d.revoked_at IS NULL AND d.liveness_instance_id=d.instance_id AND d.reason_instance_id=d.instance_id
      AND ${presenceSql} AND (${SECURITY_STREAM_AUTHORITY})`;
    return withSystemTx(this.pool, async tx => {
      // The outer read sees the row as the statement began; a concurrent replacement fails the UPDATE's recheck, so
      // at worst this returns the unextended lease, and the next heartbeat falls back.
      const { rows } = await tx.query<{ reachable_until: Date | null }>(`WITH renewed AS (
          UPDATE local_command_devices d SET reachable_until=clock_timestamp()+interval '65 seconds',updated_at=clock_timestamp()
          WHERE ${current} AND (d.reachable_until IS NULL OR d.reachable_until<clock_timestamp()+interval '50 seconds')
          RETURNING d.reachable_until)
        SELECT coalesce((SELECT reachable_until FROM renewed),d.reachable_until) AS reachable_until FROM local_command_devices d WHERE ${current}`,
      [...securityStreamParameters(user), binding.deviceId, binding.registrationId, binding.instanceId, streamId]);
      return rows[0]?.reachable_until?.toISOString() ?? null;
    });
  }

  /** `processId`: this process's lease (CLOUD_V2_DEVICE_PRESENCE_LEASE). The new stream is held by it only while the
   * database still has it live; `leased` reports whether it was. `candidate`: the stream id, so the caller can register
   * its hold before this commits. `abandoned`: asked after the write, with the row locked; true rolls it back, as the
   * caller's stream ended meanwhile and a newer stream may already hold the row. */
  openStream(user: AuthedUser, binding: LocalDeviceBinding, processId: string | null = null, candidate: string = randomUUID(),
    abandoned?: () => boolean) {
    return withSystemTx(this.pool, async tx => {
      const row = await this.verify(tx, user, binding, true);
      const streamId = streamLiveness(row) ? candidate : null;
      // Online needs no renewal: a stream ends just before its access token
      // and the Mac reopens it at once, so a stream that never closed (a
      // crashed control plane, a Mac without liveness) stops counting soon after.
      const updated = await tx.query<{ leased: boolean }>(`UPDATE local_command_devices SET liveness_stream_id=coalesce($3,liveness_stream_id),
        online_until=coalesce(to_timestamp($4::double precision),clock_timestamp()+interval '15 minutes')+interval '2 minutes'
        ${processId ? `,presence_process_id=CASE WHEN $3::uuid IS NOT NULL AND ${processLeaseLive("$5::uuid")} THEN $5::uuid END,
        presence_stream_id=CASE WHEN $3::uuid IS NOT NULL AND ${processLeaseLive("$5::uuid")} THEN $3::uuid END` : ""}
        WHERE user_id=$1 AND device_id=$2 RETURNING presence_process_id IS NOT NULL AND presence_stream_id=$3::uuid AS leased`,
      [user.id, binding.deviceId, streamId, user.authentication.tokenExpiresAt, ...(processId ? [processId] : [])]);
      if (abandoned?.()) throw new HttpError(503, "device_stream_abandoned", "The stream ended while it opened");
      return { streamId, checkedAt: row.checked_at.toISOString(), leased: updated.rows[0]?.leased === true };
    });
  }

  closeStream(user: AuthedUser, binding: LocalDeviceBinding, streamId: string) {
    // A replaced stream can finish after its successor has acquired the row.
    return withSystemTx(this.pool, tx => tx.query(`UPDATE local_command_devices SET liveness_stream_id=NULL,
      reachable_until=NULL,online_until=NULL,presence_process_id=NULL,presence_stream_id=NULL,updated_at=clock_timestamp() WHERE user_id=$1 AND device_id=$2 AND registration_id=$3
      AND instance_id=$4 AND liveness_stream_id=$5 AND provider_session_id=$6`,
    [user.id, binding.deviceId, binding.registrationId, binding.instanceId, streamId, user.authentication.sessionId]));
  }

  // Derive a stable non-secret id per login and workspace. A caller cannot
  // select an existing desktop id or retire another login's mirror.
  private mirrorId(user: AuthedUser, workspaceId: string) {
    const hex = createHash("sha256").update(JSON.stringify(["zeros.cli-mirror.v1", user.id, user.authentication.sessionId, workspaceId])).digest("hex");
    return [hex.slice(0, 8), hex.slice(8, 12), "4" + hex.slice(13, 16), "8" + hex.slice(17, 20), hex.slice(20, 32)].join("-");
  }

  /** `takeover`: the previous registration of this login's mirror, kept sealed beside its folder. Proving it replaces a
   * mirror that is still in use (a crashed run) in this transaction, so its old process fails its next grant.
   * `relink`: a running mirror whose sync link lapsed renews it unattended, so it must not undo an end: only its own
   * current registration, still connected and never revoked, qualifies. After a new sign-in that is the one of the
   * sign-in before, once that ran out by itself. */
  async enrollMirror(user: AuthedUser, workspaceId: string, input: { requestId: string; platform: "darwin" | "linux" | "win32";
    takeover?: { registrationId: string; instanceId: string } | undefined; relink?: boolean | undefined }) {
    const deviceId = this.mirrorId(user, workspaceId);
    const name = { darwin: "Mac", linux: "Linux", win32: "Windows" }[input.platform] + " CLI";
    return this.workspace(user, workspaceId, async tx => {
      await localUserAuthority(tx, user, true);
      await tx.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [user.id]);
      await localWorkspace(tx, workspaceId, user.id, true);
      const previous = (await tx.query<DeviceRow & { connected: boolean; open: boolean }>(`SELECT d.*,coalesce(${syncLive},false) AS connected,
        coalesce(c.disconnected_at IS NULL AND c.registration_id=d.registration_id,false) AS open
        FROM local_command_devices d LEFT JOIN cloud_v2_connected_macs c ON c.device_id=d.device_id AND c.user_id=d.user_id
          AND c.workspace_id=d.cli_mirror_workspace_id WHERE d.user_id=$1 AND d.device_id=$2 FOR UPDATE OF d`, [user.id, deviceId])).rows[0];
      await localUserAuthority(tx, user, true);
      if (previous) {
        if (previous.cli_mirror_workspace_id !== workspaceId || previous.provider_session_id !== user.authentication.sessionId) throw changed();
        // A replay returns the registration that request made while it is unrevoked, even after its link lapsed (a
        // computer off past the sync window): the reply grants nothing, and the next grant still checks the link.
        if (previous.registration_request_id === input.requestId) {
          if (previous.revoked_at || previous.name !== name) throw changed();
          return { deviceId, registrationId: previous.registration_id, instanceId: previous.instance_id };
        }
      }
      const held = previous && !previous.revoked_at ? previous : undefined;
      const proven = !!held && input.takeover?.registrationId === held.registration_id && input.takeover.instanceId === held.instance_id;
      if (input.relink && !(held ? proven && held.open : await this.takeOver(tx, user.id, workspaceId, deviceId, input.takeover!))) throw mirrorEnded();
      if (held?.connected && !proven) throw new HttpError(409, "mirror_in_use", "Disconnect the existing mirror first");
      if (Number((await tx.query(`SELECT (${OTHER_LIVE_DEVICES}) AS count`, [user.id, deviceId])).rows[0].count) >= DEVICE_CAP) throw limited();
      const registrationId = randomUUID(), instanceId = randomUUID();
      await tx.query(`INSERT INTO local_command_devices
        (user_id,device_id,provider_session_id,registration_id,instance_id,registration_request_id,registration_hash,name,cli_mirror_workspace_id)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
        ON CONFLICT(user_id,device_id) DO UPDATE SET registration_id=EXCLUDED.registration_id,instance_id=EXCLUDED.instance_id,
        registration_request_id=EXCLUDED.registration_request_id,registration_hash=EXCLUDED.registration_hash,
        name=EXCLUDED.name,revoked_at=NULL,updated_at=clock_timestamp()`,
      [user.id, deviceId, user.authentication.sessionId, registrationId, instanceId, input.requestId,
        createHash("sha256").update(name).digest(), name, workspaceId]);
      await tx.query(`INSERT INTO cloud_v2_connected_macs(workspace_id,user_id,device_id,registration_id,syncing,sync_wanted)
        VALUES($1,$2,$3,$4,true,true) ON CONFLICT(workspace_id,user_id,device_id) DO UPDATE SET
        registration_id=EXCLUDED.registration_id,connected_at=clock_timestamp(),disconnected_at=NULL,syncing=true,sync_wanted=true`,
      [workspaceId, user.id, deviceId, registrationId]);
      return { deviceId, registrationId, instanceId };
    });
  }

  /** Ends the person's open mirror with exactly these numbers, which only its folder's sealed record holds, if it was made
   * by a sign-in that ran out and that nobody ended. The caller holds the account row, so one of two succeeds. */
  private async takeOver(tx: Tx, userId: string, workspaceId: string, deviceId: string, proof: { registrationId: string; instanceId: string }) {
    const { rows } = await tx.query<{ device_id: string }>(`UPDATE local_command_devices d SET revoked_at=clock_timestamp(),updated_at=clock_timestamp()
      FROM auth_sessions s,cloud_v2_connected_macs c,cloud_v2_workspaces w
      WHERE d.user_id=$1 AND d.cli_mirror_workspace_id=$2 AND d.device_id<>$3 AND d.registration_id=$4 AND d.instance_id=$5 AND d.revoked_at IS NULL
        AND s.provider='workos' AND s.provider_session_id=d.provider_session_id AND s.user_id=d.user_id
        AND s.provider_session_expires_at<=clock_timestamp() AND ${MACHINE_SIGN_IN_RENEWABLE("s")}
        AND c.user_id=d.user_id AND c.device_id=d.device_id AND c.workspace_id=$2 AND c.registration_id=d.registration_id AND c.disconnected_at IS NULL
        AND w.id=$2 AND w.archived_at IS NULL
      RETURNING d.device_id`, [userId, workspaceId, deviceId, proof.registrationId, proof.instanceId]);
    if (rows[0]) await tx.query(`UPDATE cloud_v2_connected_macs SET disconnected_at=coalesce(disconnected_at,clock_timestamp()),syncing=false,sync_wanted=false
      WHERE user_id=$1 AND device_id=$2 AND workspace_id=$3`, [userId, rows[0].device_id, workspaceId]);
    return !!rows[0];
  }

  async endMirror(user: AuthedUser, workspaceId: string, requestId?: string) {
    const deviceId = this.mirrorId(user, workspaceId);
    // Revocation must still work after the workspace or membership is gone.
    await withSystemTx(this.pool, async tx => {
      await localUserAuthority(tx, user, true);
      const row = (await tx.query<DeviceRow>("SELECT * FROM local_command_devices WHERE user_id=$1 AND device_id=$2 FOR UPDATE",
        [user.id, deviceId])).rows[0];
      if (!row || row.revoked_at) return;
      if (row.cli_mirror_workspace_id !== workspaceId || row.provider_session_id !== user.authentication.sessionId ||
          (requestId && row.registration_request_id !== requestId)) throw changed();
      await tx.query("UPDATE local_command_devices SET revoked_at=clock_timestamp(),updated_at=clock_timestamp() WHERE user_id=$1 AND device_id=$2",
        [user.id, deviceId]);
      await tx.query(`UPDATE cloud_v2_connected_macs SET disconnected_at=clock_timestamp(),syncing=false,sync_wanted=false
        WHERE user_id=$1 AND device_id=$2 AND workspace_id=$3`, [user.id, deviceId, workspaceId]);
    });
  }

  async register(user: AuthedUser, deviceId: string, input: LocalDeviceRegistration, machineId: string | null = null, workspaceCommands = false) {
    let replayed = false, evicted: string | null = null;
    const result = await withSystemTx(this.pool, async tx => {
      await localUserAuthority(tx, user, true);
      // A Mac at the cap retries for as long as it runs: refuse it before the account row lock and the second
      // authority read. The locked count below still decides every registration this lets through.
      const early = (await tx.query<{ replay: boolean; full: boolean; evictable: boolean }>(`SELECT EXISTS (SELECT 1 FROM local_command_devices
        WHERE user_id=$1 AND device_id=$2 AND registration_request_id=$3) AS replay,(${OTHER_LIVE_DEVICES})>=${DEVICE_CAP} AS full,
        EXISTS (SELECT 1 ${OTHER_LIVE} AND ${IDLE}) AS evictable`,
      [user.id, deviceId, input.requestId])).rows[0]!;
      if (early.full && !early.replay && !early.evictable) throw limited();
      // The account row orders concurrent new installs against the device cap.
      await tx.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [user.id]);
      const old = (await tx.query<DeviceRow>("SELECT * FROM local_command_devices WHERE user_id=$1 AND device_id=$2 FOR UPDATE", [user.id, deviceId])).rows[0];
      await localUserAuthority(tx, user, true);
      if (old?.cli_mirror_workspace_id || old?.machine_ref) throw changed();
      const hash = createHash("sha256").update(JSON.stringify([input.name, input.capabilities])).digest();
      if (old?.registration_request_id === input.requestId) {
        if (old.revoked_at || old.provider_session_id !== user.authentication.sessionId) throw changed();
        if (!old.registration_hash.equals(hash)) throw new HttpError(409, "device_registration_conflict", "This registration request was already used");
        replayed = true;
      } else {
        if (Number((await tx.query(`SELECT (${OTHER_LIVE_DEVICES}) AS count`, [user.id, deviceId])).rows[0].count) >= DEVICE_CAP) {
          evicted = await this.evict(tx, user.id, deviceId, machineId);
          if (!evicted) throw limited();
        }
        const registrationId = old && !old.revoked_at && old.provider_session_id === user.authentication.sessionId ? old.registration_id : randomUUID();
        const instanceId = randomUUID();
        await tx.query(`INSERT INTO local_command_devices(user_id,device_id,provider_session_id,registration_id,instance_id,registration_request_id,registration_hash,name,reason_instance_id,liveness_instance_id,machine_id,workspace_commands_instance_id)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT(user_id,device_id) DO UPDATE SET provider_session_id=EXCLUDED.provider_session_id,
            registration_id=EXCLUDED.registration_id,instance_id=EXCLUDED.instance_id,registration_request_id=EXCLUDED.registration_request_id,
            registration_hash=EXCLUDED.registration_hash,name=EXCLUDED.name,reason_instance_id=EXCLUDED.reason_instance_id,
            liveness_instance_id=EXCLUDED.liveness_instance_id,liveness_stream_id=NULL,machine_id=EXCLUDED.machine_id,workspace_commands_instance_id=EXCLUDED.workspace_commands_instance_id,
            revoked_at=NULL,reachable_until=NULL,online_until=NULL,presence_process_id=NULL,presence_stream_id=NULL,updated_at=clock_timestamp()`,
        [user.id, deviceId, user.authentication.sessionId, registrationId, instanceId, input.requestId, hash, input.name,
          input.capabilities.some(value => value === LOCAL_COMMANDS_REASON_FEATURE) ? instanceId : null,
          input.capabilities.some(value => value === DEVICE_LIVENESS_FEATURE) ? instanceId : null, machineId, workspaceCommands ? instanceId : null]);
      }
      const row = (await tx.query<DeviceRow>(`SELECT d.*,${presenceSql} AS presence_required FROM local_command_devices d WHERE user_id=$1 AND device_id=$2`, [user.id, deviceId])).rows[0]!;
      return { device: device(row), presence: presence(row), heartbeatIntervalMs: DEVICE_HEARTBEAT_MS };
    });
    if (evicted) localCommandDiagnostic({ event: "device_evicted", userId: user.id, deviceId: evicted });
    localCommandDiagnostic({ event: "device_registered", outcome: replayed ? "replayed" : "new", userId: user.id,
      deviceId, registrationId: result.device.registrationId, instanceId: result.device.instanceId });
    return result;
  }

  /**
   * Revokes, as unregister does, the one idle device a registration at the cap
   * may replace: on the same machine first, then the least recently seen.
   * Callers hold the account row, so concurrent registrations never choose the
   * same device. A request or heartbeat holding a candidate's row skips it, and
   * the revoke re-checks idleness after its lock, in a newer snapshot.
   */
  private async evict(tx: Tx, userId: string, deviceId: string, machineId: string | null): Promise<string | null> {
    const candidate = (await tx.query<{ device_id: string }>(`SELECT d.device_id ${OTHER_LIVE} AND ${IDLE}
      ORDER BY coalesce(d.machine_id=$3,false) DESC,greatest(d.updated_at,d.online_until),d.device_id
      LIMIT 1 FOR UPDATE OF d SKIP LOCKED`, [userId, deviceId, machineId])).rows[0];
    if (!candidate) return null;
    const revoked = await tx.query(`UPDATE local_command_devices d SET revoked_at=clock_timestamp(),reachable_until=NULL,online_until=NULL,
      presence_process_id=NULL,presence_stream_id=NULL,updated_at=clock_timestamp() WHERE d.user_id=$1 AND d.device_id=$2 AND d.revoked_at IS NULL AND ${IDLE}`, [userId, candidate.device_id]);
    return revoked.rowCount ? candidate.device_id : null;
  }

  /** A NotifyUser hint reaches every live registration of the person. It
   * carries no text, and neither connections nor presence grant this delivery. */
  async notifyUser(tx: Tx, userId: string, workspaceId: string, notificationId: string): Promise<void> {
    await tx.query(`SELECT pg_notify('zeros_local_commands',json_build_object('userId',d.user_id,'deviceId',d.device_id,
      'registrationId',d.registration_id,'instanceId',d.instance_id,'workspaceId',$2::uuid,'notificationId',$3::uuid)::text)
      FROM local_command_devices d
      JOIN auth_sessions s ON s.provider='workos' AND s.provider_session_id=d.provider_session_id AND s.user_id=d.user_id
      WHERE d.user_id=$1 AND d.revoked_at IS NULL AND s.status='active' AND s.revoked_at IS NULL
        AND (s.provider_session_expires_at IS NULL OR s.provider_session_expires_at>clock_timestamp())
        AND EXISTS (SELECT 1 FROM user_identities i WHERE i.user_id=d.user_id AND i.provider='workos'
          AND i.provider_sub=s.provider_sub AND i.status='active') LIMIT 20`,[userId,workspaceId,notificationId]);
  }

  unregister(user: AuthedUser, binding: LocalDeviceBinding) {
    return withSystemTx(this.pool, async tx => {
      await this.verify(tx, user, binding, true);
      await tx.query(`UPDATE local_command_devices SET revoked_at=clock_timestamp(),reachable_until=NULL,online_until=NULL,
        presence_process_id=NULL,presence_stream_id=NULL,updated_at=clock_timestamp() WHERE user_id=$1 AND device_id=$2`, [user.id, binding.deviceId]);
    });
  }

  heartbeat(user: AuthedUser, binding: LocalDeviceBinding) {
    return withSystemTx(this.pool, async tx => {
      const row = await this.verify(tx, user, binding);
      if (!row.presence_required) return presence(row);
      await tx.query(`UPDATE local_command_devices d SET reachable_until=clock_timestamp()+interval '65 seconds',updated_at=clock_timestamp()
        WHERE user_id=$1 AND device_id=$2 AND registration_id=$3 AND instance_id=$4 AND revoked_at IS NULL
          AND ${presenceSql} AND ${DEVICE_LEASE_HELD} IS NOT TRUE AND (reachable_until IS NULL OR reachable_until<clock_timestamp()+interval '50 seconds')`,
      [user.id, binding.deviceId, binding.registrationId, binding.instanceId]);
      return presence(await this.verify(tx, user, binding));
    });
  }

  /** A CLI mirror is listed only in the one workspace it mirrors, only to a reader that understands sync, and only
   * while it counts toward the cap, so old mirrors never push a Mac off the list. */
  private async macRows(tx: Tx, userId: string, workspaceId: string, mirrors = true): Promise<MacRow[]> {
    const { rows } = await tx.query<MacRow>(
      `WITH devices AS (SELECT d.device_id,d.name,d.machine_id,coalesce(d.online_until>clock_timestamp(),false) AS online_lease,coalesce(${connectionLive},false) AS connected,
        coalesce(${syncLive},false) AS sync_connected,
        coalesce(${connectionLive} AND c.is_latest_sender,false) AS active,coalesce(${DEVICE_REACHABLE},false) AS device_reachable,c.syncing,
        (c.registration_id=d.registration_id AND c.disconnected_at IS NULL AND c.sync_wanted) AS sync_wanted,
        CASE WHEN ${connectionLive} AND NOT c.is_latest_sender THEN greatest(c.connected_at,c.last_used_at)+interval '12 hours' END AS expires_at
        FROM local_command_devices d JOIN auth_sessions s ON s.provider='workos' AND s.provider_session_id=d.provider_session_id AND s.user_id=d.user_id
        LEFT JOIN cloud_v2_connected_macs c ON c.user_id=d.user_id AND c.device_id=d.device_id AND c.workspace_id=$2
        WHERE d.user_id=$1 AND d.revoked_at IS NULL AND d.machine_ref IS NULL AND s.status='active' AND s.revoked_at IS NULL
          AND (s.provider_session_expires_at IS NULL OR s.provider_session_expires_at>clock_timestamp())
          AND (d.cli_mirror_workspace_id IS NULL OR ($3 AND d.cli_mirror_workspace_id=$2 AND ${MIRROR_CURRENT})))
       SELECT *,connected AND device_reachable AS reachable FROM devices ORDER BY active DESC,name,device_id LIMIT 20`, [userId, workspaceId, mirrors]);
    return rows;
  }

  /** Records a sync grant attempt by this exact registration on a still-live sync link; a lapsed or ended link is
   * never revived. Written in the grant's own transaction, also while the workspace is stopped. */
  async checkInSync(tx: Tx, user: AuthedUser, binding: LocalDeviceBinding, workspaceId: string): Promise<void> {
    await tx.query(`INSERT INTO cloud_v2_sync_check_ins(workspace_id,user_id,device_id,registration_id)
      SELECT c.workspace_id,c.user_id,c.device_id,c.registration_id FROM cloud_v2_connected_macs c
        JOIN local_command_devices d ON d.user_id=c.user_id AND d.device_id=c.device_id
      WHERE c.workspace_id=$1 AND c.user_id=$2 AND c.device_id=$3 AND d.registration_id=$4 AND d.instance_id=$5
        AND d.provider_session_id=$6 AND d.revoked_at IS NULL AND ${syncLive}
      ON CONFLICT (workspace_id,user_id,device_id) DO UPDATE SET registration_id=EXCLUDED.registration_id,checked_at=clock_timestamp()`,
    [workspaceId, user.id, binding.deviceId, binding.registrationId, binding.instanceId, user.authentication.sessionId]);
  }

  /** `connected`, `active`, `reachable` and `expiresAt` describe the command window; `syncing` the sync link. */
  async macs(tx: Tx, userId: string, workspaceId: string, includeSync = false, includeWanted = false, includeMachines = false,
    rows?: MacRow[]): Promise<ConnectedMac[]> {
    return (rows ?? await this.macRows(tx, userId, workspaceId)).map(row => ({ deviceId: row.device_id, name: row.name, connected: row.connected, active: row.active,
      reachable: row.reachable, expiresAt: row.expires_at?.toISOString() ?? null,
      ...(includeSync ? { syncing: row.sync_connected && row.syncing === true } : {}),
      ...(includeWanted ? { syncWanted: row.sync_wanted === true } : {}),
      // A lease-held stream (the device topic's, which no token end reopens) is online without online_until; a route
      // stream rewrites online_until at each open, so this adds nothing for it.
      ...(includeMachines ? { machineId: row.machine_id, online: row.online_lease || row.device_reachable } : {}) }));
  }

  /** The devices a local command may address, by default or by `mac` name: never a CLI mirror. */
  async commandTargets(tx: Tx, userId: string, workspaceId: string): Promise<ConnectedMac[]> {
    return this.macs(tx, userId, workspaceId, false, false, false, await this.macRows(tx, userId, workspaceId, false));
  }

  list(user: AuthedUser, workspaceId: string, includeSync = false, includeWanted = false, includeMachines = false) {
    return this.workspace(user, workspaceId, async tx => {
      await localUserAuthority(tx, user); await localWorkspace(tx, workspaceId, user.id);
      // A list without sync fields predates CLI mirrors and would show one as a Mac.
      return { macs: await this.macs(tx, user.id, workspaceId, includeSync, includeWanted, includeMachines,
        await this.macRows(tx, user.id, workspaceId, includeSync)) };
    }, true);
  }

  connections(user: AuthedUser, binding: LocalDeviceBinding, cursor: string | null, includeSync = false): Promise<DeviceSyncConnectionsReply> {
    return withSystemTx(this.pool, async tx => {
      await this.verify(tx, user, binding);
      const { rows } = await tx.query<{ workspace_id: string; repository: string; number: number | null; name: string; sync_wanted: boolean; syncing: boolean; execution_mode: string }>(
        // One organization admission covers its workspaces in this read snapshot.
        `WITH live_organizations AS MATERIALIZED (
           SELECT w.org_id FROM (SELECT org_id,user_id AS creator_user_id FROM organization_members WHERE user_id=$1) w
           WHERE ${CLOUD_V2_CREATOR_ACCESS_SQL.text})
         SELECT w.id AS workspace_id,w.repository,w.number,w.name,c.sync_wanted,c.syncing,w.execution_mode
         FROM cloud_v2_connected_macs c JOIN local_command_devices d ON d.user_id=c.user_id AND d.device_id=c.device_id
         JOIN cloud_v2_workspaces w ON w.id=c.workspace_id JOIN live_organizations allowed ON allowed.org_id=w.org_id
         WHERE c.user_id=$1 AND c.device_id=$2 AND c.registration_id=$3
           AND d.registration_id=$3 AND d.instance_id=$4 AND d.provider_session_id=$5 AND d.revoked_at IS NULL
           AND ${syncLive} AND (CASE WHEN w.creator_user_id=$1 THEN true
             ELSE w.execution_mode='active' AND ${CLOUD_V2_LIVE_ACCESS} END) AND w.state NOT IN ('deleting','deleted')
           AND ($6::uuid IS NULL OR c.workspace_id>$6) ORDER BY c.workspace_id LIMIT 201`,
      [user.id, binding.deviceId, binding.registrationId, binding.instanceId, user.authentication.sessionId, cursor]);
      const page = rows.slice(0, 200);
      const allowed = [];
      for (const row of page) {
        if (row.execution_mode === "active") {
          if (!this.execution) throw new HttpError(503, "cloud_sync_unavailable", "Sync discovery is temporarily unavailable");
          try { await this.execution.deps.authority.cached(tx, row.workspace_id, user.id); }
          catch (error) { if (error instanceof HttpError && [403,404].includes(error.status)) continue; throw error; }
        }
        allowed.push(row);
      }
      await this.verify(tx, user, binding);
      return { connections: allowed.map(row => ({ workspaceId: row.workspace_id, repository: row.repository, number: row.number,
        // Legacy workspace names can be 200 characters; this opt-in wire is bounded to 120.
        name: row.name.slice(0, 120), syncWanted: row.sync_wanted, ...(includeSync ? { syncing: row.syncing } : {}) })),
      nextCursor: rows.length > 200 ? page.at(-1)!.workspace_id : null };
    });
  }

  private async connectRow(tx: Tx, user: AuthedUser, workspaceId: string, binding: LocalDeviceBinding, appMessage: boolean) {
    if ((await this.verify(tx, user, binding, true)).machine_ref)
      throw new HttpError(409, "device_not_a_mac", "A paired machine is linked to a workspace from its own commands");
    if (appMessage) await tx.query(`UPDATE cloud_v2_connected_macs SET is_latest_sender=false
      WHERE workspace_id=$1 AND user_id=$2 AND device_id<>$3 AND is_latest_sender`, [workspaceId, user.id, binding.deviceId]);
    await tx.query(`INSERT INTO cloud_v2_connected_macs(workspace_id,user_id,device_id,registration_id,is_latest_sender)
      VALUES($1,$2,$3,$4,$5) ON CONFLICT(workspace_id,user_id,device_id) DO UPDATE SET registration_id=EXCLUDED.registration_id,
        syncing=CASE WHEN ${syncLinkLive("cloud_v2_connected_macs", "EXCLUDED.registration_id")} THEN cloud_v2_connected_macs.syncing ELSE false END,
        disconnected_at=NULL,connected_at=CASE WHEN $5 THEN cloud_v2_connected_macs.connected_at ELSE clock_timestamp() END,
        last_used_at=CASE WHEN $5 THEN clock_timestamp() ELSE cloud_v2_connected_macs.last_used_at END,
        is_latest_sender=$5 OR (cloud_v2_connected_macs.registration_id=EXCLUDED.registration_id AND cloud_v2_connected_macs.is_latest_sender)`,
    [workspaceId, user.id, binding.deviceId, binding.registrationId, appMessage]);
    await tx.query(`UPDATE local_command_devices SET reachable_until=clock_timestamp()+interval '65 seconds',updated_at=clock_timestamp()
      WHERE user_id=$1 AND device_id=$2`, [user.id, binding.deviceId]);
  }

  connect(user: AuthedUser, workspaceId: string, targetId: string, binding: LocalDeviceBinding, includeSync = false, includeWanted = false) {
    return this.workspace(user, workspaceId, async tx => {
      await localWorkspace(tx, workspaceId, user.id, true);
      if (targetId !== binding.deviceId) throw new HttpError(409, "device_mismatch", "Connect must be requested on that Mac");
      await this.connectRow(tx, user, workspaceId, binding, false);
      const mac = (await this.macs(tx, user.id, workspaceId, includeSync, includeWanted)).find(row => row.deviceId === targetId);
      if (!mac) throw notFound();
      return { mac, presence: presence(await this.verify(tx, user, binding)) };
    });
  }

  async connectMessage(tx: Tx, user: AuthedUser, workspaceId: string, binding: LocalDeviceBinding): Promise<void> {
    await this.connectRow(tx, user, workspaceId, binding, true);
  }

  disconnect(user: AuthedUser, workspaceId: string, targetId: string, binding: LocalDeviceBinding, includeSync = false, includeWanted = false) {
    return this.workspace(user, workspaceId, async tx => {
      await localWorkspace(tx, workspaceId, user.id, true);
      await this.verify(tx, user, binding);
      if (!(await tx.query("SELECT device_id FROM local_command_devices WHERE user_id=$1 AND device_id=$2 AND revoked_at IS NULL FOR UPDATE", [user.id, targetId])).rowCount) throw notFound();
      await this.verify(tx, user, binding);
      await tx.query("UPDATE cloud_v2_connected_macs SET disconnected_at=clock_timestamp(),syncing=false WHERE workspace_id=$1 AND user_id=$2 AND device_id=$3", [workspaceId, user.id, targetId]);
      await tx.query(`UPDATE local_command_requests SET phase='terminal',outcome='cancelled',terminal_at=clock_timestamp(),updated_at=clock_timestamp(),
        reserved_output_bytes=0,result_summary=jsonb_strip_nulls(jsonb_build_object('outcome','cancelled','mac',target_name))
        WHERE workspace_id=$1 AND sender_user_id=$2 AND target_device_id=$3 AND phase IN ('pending','claimed')`, [workspaceId, user.id, targetId]);
      // A device this workspace does not list, such as another workspace's mirror, is not this workspace's to disconnect.
      const mac = (await this.macs(tx, user.id, workspaceId, includeSync, includeWanted)).find(row => row.deviceId === targetId);
      if (!mac) throw notFound();
      return { mac };
    });
  }

  setSync(user: AuthedUser, workspaceId: string, targetId: string, binding: LocalDeviceBinding, input: SyncFlags, includeWanted = false) {
    return this.workspace(user, workspaceId, async tx => {
      await localWorkspace(tx, workspaceId, user.id);
      const caller = await this.verify(tx, user, binding);
      if (input.syncing !== undefined && targetId !== binding.deviceId) throw new HttpError(409, "device_mismatch", "Sync must be requested on that Mac");
      const target = targetId === binding.deviceId ? caller : (await tx.query<{ registration_id: string }>(
        "SELECT registration_id FROM local_command_devices WHERE user_id=$1 AND device_id=$2 AND revoked_at IS NULL", [user.id, targetId])).rows[0];
      if (!target) throw notFound();
      await tx.query("SELECT workspace_id FROM cloud_v2_connected_macs WHERE workspace_id=$1 AND user_id=$2 AND device_id=$3 FOR UPDATE", [workspaceId, user.id, targetId]);
      await localWorkspace(tx, workspaceId, user.id);
      await this.verify(tx, user, binding);
      if (!(await tx.query("SELECT device_id FROM local_command_devices WHERE user_id=$1 AND device_id=$2 AND registration_id=$3 AND revoked_at IS NULL",
        [user.id, targetId, target.registration_id])).rowCount) throw changed();
      const rows = await this.macRows(tx, user.id, workspaceId), row = rows.find(value => value.device_id === targetId);
      const current = (await this.macs(tx, user.id, workspaceId, true, includeWanted, false, rows)).find(value => value.deviceId === targetId);
      if (!row || !current) throw notFound();
      if ((input.syncing || input.wanted !== undefined) && !row.sync_connected) throw new HttpError(403, "mac_not_connected", "Connect this Mac to the workspace before syncing");
      // The connection lock fences its fields, but membership and an unconnected caller can change during the reads.
      const admission = await tx.query<{ live: boolean }>(`WITH authority AS MATERIALIZED (
        SELECT ${SECURITY_STREAM_AUTHORITY}
          AND EXISTS (SELECT 1 FROM cloud_v2_workspaces w WHERE w.id=$7 AND ${cloudV2ActorAccess("$1")}
            AND w.state NOT IN ('deleting','deleted') AND ${CLOUD_V2_LIVE_ACCESS})
          AND EXISTS (SELECT 1 FROM local_command_devices d WHERE d.user_id=$1 AND d.device_id=$9 AND d.registration_id=$10
            AND d.instance_id=$11 AND d.provider_session_id=$5 AND d.revoked_at IS NULL)
          AND EXISTS (SELECT 1 FROM local_command_devices d
            JOIN auth_sessions s ON s.provider='workos' AND s.provider_session_id=d.provider_session_id AND s.user_id=d.user_id
            LEFT JOIN cloud_v2_connected_macs c ON c.user_id=d.user_id AND c.device_id=d.device_id AND c.workspace_id=$7
            WHERE d.user_id=$1 AND d.device_id=$8 AND d.registration_id=$12 AND d.revoked_at IS NULL
              AND s.status='active' AND s.revoked_at IS NULL AND (s.provider_session_expires_at IS NULL OR s.provider_session_expires_at>clock_timestamp())
              AND (($13::boolean IS NOT TRUE AND $14::boolean IS NULL) OR ${syncLive})) AS live
        ), changed AS (UPDATE cloud_v2_connected_macs SET syncing=coalesce($13::boolean,syncing),sync_wanted=coalesce($14::boolean,sync_wanted)
          WHERE workspace_id=$7 AND user_id=$1 AND device_id=$8 AND (SELECT live FROM authority)
            AND (($13::boolean IS NOT NULL AND syncing IS DISTINCT FROM $13) OR ($14::boolean IS NOT NULL AND sync_wanted IS DISTINCT FROM $14))
          RETURNING 1)
        SELECT live FROM authority`,
      [...securityStreamParameters(user), workspaceId, targetId, binding.deviceId, binding.registrationId, binding.instanceId,
        target.registration_id, input.syncing ?? null, input.wanted ?? null]);
      if (!admission.rows[0]?.live) {
        await localWorkspace(tx, workspaceId, user.id); await this.verify(tx, user, binding);
        const latest = (await this.macRows(tx, user.id, workspaceId)).find(value => value.device_id === targetId);
        if (!latest) throw notFound();
        if (!latest.sync_connected) throw new HttpError(403, "mac_not_connected", "Connect this Mac to the workspace before syncing");
        throw changed();
      }
      return { mac: { ...current, ...(input.syncing === undefined ? {} : { syncing: input.syncing }),
        ...(includeWanted && input.wanted !== undefined ? { syncWanted: input.wanted } : {}) } };
    });
  }
}
