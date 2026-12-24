import { createHash } from "node:crypto";
import type pg from "pg";
import { z } from "zod";
import type { AuthedUser } from "../../auth.js";
import { HttpError } from "../../authz.js";
import { withSystemStatement, withSystemTx, type Tx } from "../../db.js";
import { PERSON_MAY_CONNECT } from "../../remote-hosts/staff.js";
import { sql, type SqlFragment } from "../../sql-fragment.js";
import type { CloudAgentCredentialKeys } from "../../agent-credentials/agent-credential-envelope.js";
import { hashCloudV2Token } from "../tokens.js";
import { CLOUD_V2_LIVE_ACCESS } from "../workspace-access.js";
import { RUNTIME_HANDOFF_SESSION } from "../runtime-handoff-store.js";
import { cloudChatSender } from "../prompt-sender.js";
import { LocalCommandIdSchema, LocalCommandInputSchema, LocalCommandReasonSchema, StoredLocalCommandInputSchema, LocalMacResultSchema, type LocalCommandInput, type LocalCommandNotice,
  type LocalCommandOutcome, type LocalCommandReceipt, type LocalCommandResult, type LocalCommandTarget, type LocalDeviceBinding, type WorkspaceCommandTarget } from "./contract.js";
import { WORKSPACE_TARGET_COLUMNS, findWorkspaceTarget, listWorkspaceTargets, openWorkspaceCommands, workspaceCommandEnd, type WorkspaceCommandTargetFound,
  type WorkspaceTargetRow } from "./workspace-targets.js";
import { CloudLocalDevices, DEVICE_REACHABLE, ANSWERED_HERE, WAITS_FOR_ANSWER, limited, localUserAuthority, notFound } from "./devices.js";
import { openLocalInput, openLocalResult, sealLocalInput, sealLocalResult } from "./envelope.js";
import { localCommandDiagnostic, type LocalCommandDiagnostic, type LocalTargetReason } from "./diagnostics.js";
import { commandLinkLive } from "./connection-window.js";
import { machineLinkLive } from "./machine-links.js";
import { deviceSignInLive } from "./machine-sign-in.js";
import { ed25519Verified, proven } from "./machines.js";
import { DEVICE_APPROVAL_LIMITS, deviceApprovalInput, deviceApprovalInputMessage, deviceApprovalMessage, type DeviceApprovalStatement,
  type DeviceApprovalElsewhere, type DeviceApprovalView } from "./machine-contract.js";
import type { CloudExecutionContexts } from "../execution/store.js";
import { actorChanged } from "../execution/errors.js";
import { memberOnHoldSql } from "../../organization-seats.js";

export const NewLocalCommandSchema = z.object({ requestId: z.string().uuid(), chatId: LocalCommandIdSchema,
  executionId: LocalCommandIdSchema, input: LocalCommandInputSchema, contextId: z.uuid().optional() }).strict();
// An accepted N-1 body must still replay after bounds tighten. The store
// applies current bounds only after the exact existing-receipt hash check.
export const LocalCommandSubmissionSchema = NewLocalCommandSchema.extend({ input: StoredLocalCommandInputSchema });
export type NewLocalCommand = z.infer<typeof NewLocalCommandSchema>;
/** How long a worker's wait stays open after a restart ended its command, for the computer's word on whether it may have run. */
const RESTART_WORD_MS = 3_000;
type MacResult = z.infer<typeof LocalMacResultSchema>;
export const LOCAL_REQUEST_LIMITS = { chatRate: 10, deviceRate: 30, chatPending: 2, devicePending: 4,
  notices: 128, deviceBytes: 32*1024*1024, workspaceBytes: 64*1024*1024 };
const OUTPUT_RESERVATION = 2*1024*1024;
const conflict = () => new HttpError(409, "local_command_conflict", "This request id was already used with different input or output");
const notPending = () => new HttpError(409, "local_command_not_pending", "This local command can no longer accept that decision");
export const localUnavailable = () => new HttpError(503, "local_commands_unavailable", "Local commands are temporarily unavailable");
const unauthorized = () => new HttpError(401, "worker_unauthorized", "Worker authorization is no longer current");
const invalid = () => new HttpError(400, "invalid_request", "Invalid local command request");
const machineProofInvalid = () => new HttpError(403, "machine_proof_invalid", "This machine's key did not sign the request");
const notAnApp = () => new HttpError(409, "approver_not_an_app", "Approve device commands from the Zeros app");
const approverProofInvalid = () => new HttpError(403, "approver_proof_invalid", "This app's approver key did not sign the approval");
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest();
export const localResultDigest = digest;
const summary = (result: LocalCommandResult): LocalCommandResult => ({ outcome: result.outcome,
  ...(result.outcome === "failed" && result.error !== undefined ? { error: result.error } : {}), ...(result.workspaces === undefined ? {} : { workspaces: result.workspaces }),
  ...(result.mayHaveRun === undefined ? {} : { mayHaveRun: result.mayHaveRun }),
  ...(result.mac === undefined ? {} : { mac: result.mac }), ...(result.connectedMacs === undefined ? {} : { connectedMacs: result.connectedMacs }) });
export type LocalCommandWorker = { id: string; org_id: string; access_epoch: string; stop_generation: string; state: string;
  archived_at: Date | null; local_commands_allowed: boolean; execution_mode: string };
export type LocalRequestRow = {
  workspace_id: string; request_id: string; chat_id: string; sender_user_id: string | null; target_device_id: string | null;
  target_registration_id: string | null; target_instance_id: string | null; target_name: string | null; default_mac_name: string | null;
  is_default_target: boolean; worker_boot_id: string; execution_id: string; input_hash: Buffer; input_envelope: unknown;
  result_hash: Buffer | null; result_envelope: unknown; result_summary: LocalCommandResult | null;
  phase: "pending" | "claimed" | "terminal"; outcome: LocalCommandOutcome | null; timeout_ms: number;
  created_at: Date; delivery_deadline: Date; approval_deadline: Date; run_deadline: Date | null; delivered_at: Date | null;
  terminal_at: Date | null; device_ack_at: Date | null; output_ack_at: Date | null; updated_at: Date;
  checked_at: Date; fences_valid: boolean; enabled: boolean; reachable: boolean; instance_changed: boolean; reason_supported: boolean;
  workspace_name: string; workspace_title: string | null; chat_title: string; default_device_id: string | null;
  /** 0344: 'mac' for every row an older server wrote; 'machine' for a paired machine's (CLOUD_V2_DEVICE_COMMANDS). */
  target_kind: "mac" | "machine" | "workspace"; target_machine_id: string | null;
  /** The target machine's key and current login, for a 'machine' row's claim proof; its platform and shell, which an
   * approval's input digest covers. */
  machine_key: string | null; machine_session_id: string | null; machine_platform: "darwin" | "linux" | "win32" | null; machine_shell: "posix" | "powershell" | null;
  /** 0345, 'machine' rows only: the machine's challenge for this request and the first approver statement stored. */
  device_challenge: string | null; approval_decision: DeviceApprovalStatement["decision"] | null; approval_key_id: string | null;
  approval_issued_at: string | null; approval_signature: string | null; approved_via: "terminal" | "app" | "always" | null;
} & WorkspaceTargetRow;

// The projection is shared by passive reads and locked mutations. Triggers
// bound N-1 writers, but this current snapshot is the execution authority.
export const LOCAL_REQUEST_SNAPSHOT = `SELECT r.*,${WORKSPACE_TARGET_COLUMNS},clock_timestamp() AS checked_at,o.local_commands_allowed AS enabled,mm.public_key AS machine_key,mm.provider_session_id AS machine_session_id,
  mm.platform AS machine_platform,mm.shell AS machine_shell,
  coalesce('w-'||w.number,w.name) AS workspace_name,w.title AS workspace_title,coalesce(h.row->>'title','') AS chat_title,p.sender_device_id AS default_device_id,
  coalesce(${DEVICE_REACHABLE},false) AS reachable,
  d.instance_id IS DISTINCT FROM r.target_instance_id AS instance_changed,
  coalesce(d.reason_instance_id=d.instance_id,false) AS reason_supported,
  coalesce(w.state='running' AND w.archived_at IS NULL AND w.access_epoch=r.access_epoch AND w.stop_generation=r.stop_generation
    AND w.worker_boot_id=r.worker_boot_id AND ${CLOUD_V2_LIVE_ACCESS}
    AND c.epoch=r.chat_epoch AND ((r.context_id IS NULL AND c.next_sequence=r.message_sequence AND c.local_command_generation=r.binding_generation)
      OR (r.context_id IS NOT NULL AND x.id=c.active_context_id AND x.state='active' AND x.expires_at>clock_timestamp()
        AND x.user_id=r.sender_user_id AND x.user_message_id=r.message_id AND x.chat_epoch=c.epoch AND x.sender_binding_generation=r.binding_generation))
    AND p.user_message_id=r.message_id AND p.creator_user_id=r.sender_user_id AND p.sender_device_id IS NOT NULL
    AND p.sender_binding_generation=r.binding_generation AND NOT p.cancel_requested AND h.deleted_at IS NULL
    AND u.auth_status='active' AND u.deleted_at IS NULL
    AND EXISTS (SELECT 1 FROM organization_members m WHERE m.org_id=w.org_id AND m.user_id=r.sender_user_id
      AND (r.context_id IS NULL OR NOT ${memberOnHoldSql("m.org_id", "m.user_id")}))
    -- A Mac's request needs its connection; a paired machine's, its own unrevoked machine under the registration's login
    -- and a live workspace link (machine-links.ts), never a connected-Macs row. Another workspace's needs no computer.
    AND CASE WHEN r.target_kind='workspace' THEN w.creator_user_id=r.sender_user_id AND w.bot_parent IS NULL
      ELSE d.registration_id=r.target_registration_id AND d.instance_id=r.target_instance_id AND d.revoked_at IS NULL
        AND ${deviceSignInLive("s", "d")}
        AND EXISTS (SELECT 1 FROM user_identities i WHERE i.user_id=d.user_id AND i.provider='workos' AND i.provider_sub=s.provider_sub AND i.status='active')
        AND CASE WHEN r.target_kind='machine' THEN d.machine_ref=r.target_machine_id AND mm.revoked_at IS NULL
          AND mm.provider_session_id=d.provider_session_id AND ${machineLinkLive("ml")}
          ELSE r.target_kind='mac' AND ${commandLinkLive("cm", "r.target_registration_id")} END END,false) AS fences_valid
  FROM local_command_requests r JOIN cloud_v2_workspaces w ON w.id=r.workspace_id JOIN organizations o ON o.id=w.org_id
  LEFT JOIN cloud_v2_prompt_chats c ON c.workspace_id=r.workspace_id AND c.chat_id=r.chat_id
  LEFT JOIN cloud_v2_prompt_outbox p ON p.workspace_id=r.workspace_id AND p.user_message_id=r.message_id
  LEFT JOIN cloud_v2_execution_contexts x ON x.id=r.context_id AND x.workspace_id=r.workspace_id
  LEFT JOIN cloud_v2_chats h ON h.workspace_id=r.workspace_id AND h.chat_id=r.chat_id
  LEFT JOIN local_command_devices d ON d.user_id=r.sender_user_id AND d.device_id=r.target_device_id
  LEFT JOIN auth_sessions s ON s.provider='workos' AND s.provider_session_id=d.provider_session_id AND s.user_id=d.user_id
  LEFT JOIN users u ON u.id=r.sender_user_id
  LEFT JOIN cloud_v2_connected_macs cm ON cm.workspace_id=r.workspace_id AND cm.user_id=r.sender_user_id AND cm.device_id=r.target_device_id
  LEFT JOIN cloud_v2_device_machines mm ON mm.user_id=r.sender_user_id AND mm.id=r.target_machine_id
  LEFT JOIN cloud_v2_machine_links ml ON ml.workspace_id=r.workspace_id AND ml.user_id=r.sender_user_id AND ml.machine_id=r.target_machine_id
  LEFT JOIN cloud_v2_workspaces tw ON tw.id=r.target_workspace_id`;

export function terminalOutcome(row: LocalRequestRow): LocalCommandOutcome | null {
  if (row.phase === "terminal") return row.outcome;
  if (!row.enabled) return "disabled";
  if (row.target_kind === "workspace") return workspaceCommandEnd(row)?.outcome ?? null;
  if (row.phase === "claimed" && row.instance_changed) return "interrupted";
  if (!row.fences_valid) return "cancelled";
  if (row.phase === "claimed") return row.run_deadline! <= row.checked_at ? "command_timed_out" : null;
  if (!row.delivered_at && row.delivery_deadline <= row.checked_at) return "mac_not_connected";
  return row.approval_deadline <= row.checked_at ? "approval_timed_out" : null;
}

const LOCAL_COMMAND_DUE_AT = [
  sql`(SELECT CASE WHEN phase='claimed' THEN run_deadline WHEN delivered_at IS NULL THEN delivery_deadline ELSE approval_deadline END AS at
    FROM local_command_requests WHERE phase IN ('pending','claimed') ORDER BY at LIMIT 1)`,
  sql`(SELECT terminal_at+interval '24 hours' FROM local_command_requests WHERE input_envelope IS NOT NULL OR result_envelope IS NOT NULL
    ORDER BY terminal_at LIMIT 1)`,
];

export class CloudLocalCommands {
  execution?: CloudExecutionContexts;
  /** CLOUD_V2_DEVICE_COMMANDS (with CLOUD_V2_DEVICE_PAIRING): a request may name a paired machine by
   * `device`, and that machine's claims and results are accepted. Off, both are refused as they always were. */
  machineTargets = false;
  /** CLOUD_V2_WORKSPACE_COMMANDS, with machineTargets: a request may name another workspace by `workspace`. */
  workspaceTargets = false;
  constructor(readonly pool: pg.Pool, private readonly keys: CloudAgentCredentialKeys, readonly devices: CloudLocalDevices,
    private readonly limits = LOCAL_REQUEST_LIMITS) {}

  setting(user: AuthedUser, organizationId: string, enabled?: boolean) {
    return withSystemTx(this.pool, async tx => {
      if (enabled !== undefined) await tx.query(`SELECT id FROM organizations o WHERE id=$1 AND NOT is_personal AND deleted_at IS NULL
        AND EXISTS (SELECT 1 FROM organization_members m WHERE m.org_id=o.id AND m.user_id=$2) FOR UPDATE OF o`,[organizationId,user.id]);
      await localUserAuthority(tx,user);
      const row = (await tx.query<{ role: string; local_commands_allowed: boolean }>(`SELECT m.role,o.local_commands_allowed
        FROM organizations o JOIN organization_members m ON m.org_id=o.id AND m.user_id=$2
        WHERE o.id=$1 AND NOT o.is_personal AND o.deleted_at IS NULL`,[organizationId,user.id])).rows[0];
      if (!row) throw notFound();
      if (enabled === undefined) return { localCommandsEnabled: row.local_commands_allowed };
      if (row.role !== "owner" && row.role !== "admin") throw new HttpError(403,"forbidden","An organization owner or admin must change this setting");
      await tx.query("UPDATE organizations SET local_commands_allowed=$2 WHERE id=$1 AND local_commands_allowed IS DISTINCT FROM $2",[organizationId,enabled]);
      return { localCommandsEnabled: enabled };
    },{ consistentRead: enabled === undefined });
  }

  enabled(workspaceId: string, transaction?: Tx): Promise<boolean> {
    const read = async (tx: Tx) => Boolean((await tx.query(`SELECT 1 FROM cloud_v2_workspaces w
      JOIN organizations o ON o.id=w.org_id WHERE w.id=$1 AND o.local_commands_allowed AND w.archived_at IS NULL
        AND w.state IN ('creating','starting','running') AND ${CLOUD_V2_LIVE_ACCESS}`,[workspaceId])).rowCount);
    return transaction ? read(transaction) : withSystemTx(this.pool, read, { consistentRead: true });
  }

  /** What else this workspace's agents may name as a target. A person who can't connect computers is never told to pair one. */
  async offers(workspaceId: string): Promise<{ devices: boolean; workspaces: boolean }> {
    const offered = this.machineTargets && await withSystemTx(this.pool, async tx => !!(await tx.query(
      `SELECT 1 FROM cloud_v2_workspaces w WHERE w.id=$1 AND ${PERSON_MAY_CONNECT("w.creator_user_id")}`, [workspaceId])).rowCount, { consistentRead: true });
    return { devices: offered, workspaces: offered && this.workspaceTargets };
  }

  /** `commands`: this worker also runs commands approved for its workspace (workspace-commands-v1). */
  async advertise(token: string, bootId: string, supported: boolean, handoff?: string, transaction?: Tx, commands = false): Promise<boolean> {
    // Preserve the private candidate if a current-boot hello finishes later;
    // only the promoted boot can use the worker request routes.
    const boots = (column: string, named: string) => `${column}=ARRAY(
      SELECT DISTINCT id FROM unnest(${column} || CASE WHEN ${named} THEN ARRAY[$2::uuid] ELSE '{}'::uuid[] END) AS boots(id)
      WHERE (id=w.worker_boot_id OR id=$2::uuid OR ($3::uuid IS NULL AND id=(
        SELECT CASE WHEN h.state='rolling_back' THEN h.rollback_boot_id ELSE h.next_boot_id END
        FROM cloud_worker_runtime_handoffs h WHERE h.workspace_id=w.id AND h.old_boot_id=w.worker_boot_id
          AND h.token_hash=w.worker_token_hash AND h.state IN ('activating','rolling_back'))))
        AND (id<>$2::uuid OR ${named}))`;
    const advertise = (tx: Tx) => tx.query(`UPDATE cloud_v2_workspaces w SET ${boots("local_command_boot_ids", "$5::boolean")},${boots("workspace_command_boot_ids", "$6::boolean")}
      WHERE worker_token_hash=$1 AND state IN ('creating','starting','running') AND ${CLOUD_V2_LIVE_ACCESS}
        AND (($3::uuid IS NULL AND worker_boot_id=$2) OR ($3::uuid IS NOT NULL AND ${RUNTIME_HANDOFF_SESSION}))`,
    [hashCloudV2Token(token),bootId,handoff ?? null,null,supported,supported && commands]);
    const result = await (transaction ? advertise(transaction) : withSystemTx(this.pool, advertise));
    return Boolean(result.rowCount);
  }

  async worker(tx: Tx, token: string, bootId: string, lock = false): Promise<LocalCommandWorker> {
    const sql = `SELECT w.id,w.org_id,w.access_epoch::text,w.stop_generation::text,w.state,w.archived_at,o.local_commands_allowed,w.execution_mode
      FROM cloud_v2_workspaces w JOIN organizations o ON o.id=w.org_id WHERE w.worker_token_hash=$1 AND w.worker_boot_id=$2
        AND $2::uuid=ANY(w.local_command_boot_ids) AND w.state IN ('starting','running','stopping') AND ${CLOUD_V2_LIVE_ACCESS}`;
    const params = [hashCloudV2Token(token), bootId];
    if (lock && !(await tx.query(`${sql} FOR UPDATE OF w`, params)).rowCount) throw unauthorized();
    const row = (await tx.query<LocalCommandWorker>(sql, params)).rows[0];
    if (!row) throw unauthorized();
    return row;
  }

  async row(tx: Tx, workspaceId: string, requestId: string, lock = false): Promise<LocalRequestRow> {
    const row = (await tx.query<LocalRequestRow>(`${LOCAL_REQUEST_SNAPSHOT} WHERE r.workspace_id=$1 AND r.request_id=$2 ${lock ? "FOR UPDATE OF r" : ""}`, [workspaceId, requestId])).rows[0];
    if (!row) throw notFound();
    return row;
  }

  private async hints(tx: Tx, userId: string | null, workspaceId: string, defaultId: string | null) {
    if (!userId || !(await tx.query(`SELECT 1 FROM cloud_v2_workspaces w JOIN organization_members m ON m.org_id=w.org_id AND m.user_id=$2
      JOIN users u ON u.id=m.user_id AND u.auth_status='active' AND u.deleted_at IS NULL WHERE w.id=$1 AND ${CLOUD_V2_LIVE_ACCESS}`, [workspaceId,userId])).rowCount) return [];
    return (await this.devices.commandTargets(tx,userId,workspaceId)).filter(mac => mac.connected && mac.reachable)
      .map(mac => ({ name: mac.name, isDefault: mac.deviceId === defaultId }));
  }

  private async projectedResult(tx: Tx, row: LocalRequestRow, outcome: LocalCommandOutcome): Promise<LocalCommandResult> {
    return { outcome, ...(row.target_name === null ? {} : { mac: row.target_name }), ...(row.target_kind === "workspace" && row.phase !== "terminal" ? workspaceCommandEnd(row) : {}),
      ...(outcome === "no_target" || outcome === "mac_not_connected" ? { connectedMacs: await this.hints(tx,row.sender_user_id,row.workspace_id,row.default_device_id) } : {}) };
  }

  private async receipt(tx: Tx, row: LocalRequestRow): Promise<LocalCommandReceipt> {
    const outcome = terminalOutcome(row);
    const available = row.phase === "terminal" && row.result_envelope !== null && row.output_ack_at === null
      && row.terminal_at!.getTime()+24*60*60_000 > row.checked_at.getTime();
    let result: LocalCommandResult | null = null;
    if (outcome) {
      try { result = available ? openLocalResult(row.result_envelope,row,this.keys)
        : row.phase === "terminal" ? row.result_summary ?? await this.projectedResult(tx,row,outcome) : await this.projectedResult(tx,row,outcome); }
      catch { throw localUnavailable(); }
    }
    return { requestId: row.request_id, state: outcome ? "terminal" : row.phase, approvalDeadline: row.approval_deadline.toISOString(),
      runDeadline: row.run_deadline?.toISOString() ?? null, mac: row.target_name, result, outputAvailable: available };
  }

  notice(row: LocalRequestRow): LocalCommandNotice {
    const outcome = terminalOutcome(row);
    if (outcome) return { requestId: row.request_id, state: "terminal", outcome };
    let input: LocalCommandInput;
    try { input = openLocalInput(row.input_envelope,row,this.keys); } catch { throw localUnavailable(); }
    if (!row.reason_supported || (input.reason !== undefined && !LocalCommandReasonSchema.safeParse(input.reason).success)) {
      const { reason: _reason, ...legacy } = input;
      input = legacy;
    }
    return { requestId: row.request_id, state: row.phase as "pending" | "claimed", workspace: { id: row.workspace_id,
      name: row.workspace_name.slice(0,120), title: row.workspace_title?.slice(0,120) ?? null }, chat: { id: row.chat_id, title: row.chat_title.slice(0,4096) },
      input, mac: row.target_name!, defaultMac: row.default_mac_name, isDefaultTarget: row.is_default_target,
      createdAt: row.created_at.toISOString(), approvalDeadline: row.approval_deadline.toISOString(), runDeadline: row.run_deadline?.toISOString() ?? null,
      ...(row.target_kind === "machine" && row.approval_decision ? { approval: { decision: row.approval_decision, issuedAt: row.approval_issued_at!,
        approverKeyId: row.approval_key_id!, signature: row.approval_signature! } } : {}) };
  }

  async finish(tx: Tx, row: LocalRequestRow, result: LocalCommandResult, macResult?: MacResult): Promise<LocalRequestRow> {
    if (row.phase === "terminal") return row;
    let envelope;
    try { envelope = macResult ? sealLocalResult(result,row,this.keys) : null; }
    catch { throw localUnavailable(); }
    await tx.query(`UPDATE local_command_requests SET phase='terminal',outcome=$3,terminal_at=clock_timestamp(),updated_at=clock_timestamp(),
      result_summary=$4,result_hash=$5,result_envelope=$6,output_bytes=$7,reserved_output_bytes=0
      WHERE workspace_id=$1 AND request_id=$2 AND phase<>'terminal'`, [row.workspace_id,row.request_id,result.outcome,JSON.stringify(summary(result)),
      macResult ? digest(macResult) : null, envelope ? JSON.stringify(envelope) : null, Buffer.byteLength(result.stdout ?? "")+Buffer.byteLength(result.stderr ?? "")]);
    return this.row(tx,row.workspace_id,row.request_id);
  }
  async settle(tx: Tx, row: LocalRequestRow): Promise<LocalRequestRow> {
    const outcome = terminalOutcome(row);
    return outcome && row.phase !== "terminal" ? this.finish(tx,row,await this.projectedResult(tx,row,outcome)) : row;
  }

  async create(token: string, bootId: string, input: NewLocalCommand): Promise<{ receipt: LocalCommandReceipt; replay: boolean }> {
    const replay = input.contextId && this.execution ? await withSystemTx(this.pool, async tx => {
      const workspace = await this.worker(tx,token,bootId);
      return Boolean((await tx.query("SELECT 1 FROM local_command_requests WHERE workspace_id=$1 AND request_id=$2", [workspace.id,input.requestId])).rowCount);
    }) : false;
    const authority = input.contextId && this.execution && !replay ? await this.execution.authorizedContext({ token, bootId }, input.contextId, ["turn"]) : undefined;
    let diagnostic: LocalCommandDiagnostic | undefined;
    try { const result = await withSystemTx(this.pool, async tx => {
      const workspace = await this.worker(tx,token,bootId,true), hash = digest([input.chatId,input.executionId,input.input,...(input.contextId ? [input.contextId] : [])]);
      const existing = (await tx.query("SELECT input_hash FROM local_command_requests WHERE workspace_id=$1 AND request_id=$2", [workspace.id,input.requestId])).rows[0];
      if (existing) {
        if (!existing.input_hash.equals(hash)) throw conflict();
        return { receipt: await this.receipt(tx,await this.row(tx,workspace.id,input.requestId)), replay: true };
      }
      if (!NewLocalCommandSchema.safeParse(input).success) throw invalid();
      // Off, `device` is refused exactly as an unknown field always was.
      if (input.input.device !== undefined && !this.machineTargets || input.input.workspace !== undefined && !this.workspaceTargets) throw invalid();
      if (workspace.state !== "running" || workspace.archived_at) throw unauthorized();
      if (workspace.execution_mode === "active") {
        if (!authority || authority.context.chat_id !== input.chatId || authority.context.workspace_id !== workspace.id) throw actorChanged();
        await authority.check(tx);
      } else if (input.contextId) throw actorChanged();
      const sender = await cloudChatSender(tx,workspace,input.chatId,input.contextId);
      const userId = sender?.creator_user_id ?? null, defaultId = sender?.valid ? sender.sender_device_id : null;
      let outcome: LocalCommandOutcome | null = !workspace.local_commands_allowed ? "disabled" : !sender?.valid ? "no_target" : null;
      let reason: LocalTargetReason | undefined = outcome === "no_target" ? "sender_invalid" : undefined;
      let target: { device_id: string; registration_id: string; instance_id: string; name: string; machine_id?: string } | undefined;
      let other: WorkspaceCommandTargetFound | undefined, refusal: Pick<LocalCommandResult, "error" | "mac" | "workspaces"> | undefined;
      if (!outcome && userId && input.input.workspace !== undefined) {
        const found = await findWorkspaceTarget(tx, workspace, userId, input.input.workspace);
        if ("id" in found) other = found;
        else { outcome = "failed"; refusal = found; }
      } else
      if (!outcome && userId && input.input.device !== undefined) {
        // A paired machine of the sender with a live link to this workspace, by its registered name.
        const { rows } = await tx.query<{ device_id: string; registration_id: string; instance_id: string; name: string; machine_id: string; reachable: boolean }>(
          `SELECT d.device_id,d.registration_id,d.instance_id,d.name,mm.id AS machine_id,coalesce(${DEVICE_REACHABLE},false) AS reachable
          FROM cloud_v2_machine_links ml JOIN cloud_v2_device_machines mm ON mm.user_id=ml.user_id AND mm.id=ml.machine_id
          JOIN local_command_devices d ON d.user_id=mm.user_id AND d.machine_ref=mm.id AND d.provider_session_id=mm.provider_session_id
          JOIN auth_sessions s ON s.provider='workos' AND s.provider_session_id=d.provider_session_id AND s.user_id=d.user_id
          WHERE ml.workspace_id=$1 AND ml.user_id=$2 AND ${machineLinkLive("ml")} AND mm.revoked_at IS NULL AND d.revoked_at IS NULL
            AND ${deviceSignInLive("s", "d")}
            AND d.name=$3 ORDER BY d.device_id LIMIT 4 FOR UPDATE OF d`, [workspace.id, userId, input.input.device]);
        const matches = rows.filter(row => row.reachable);
        if (matches.length === 1) target = matches[0];
        else { outcome = "mac_not_connected"; reason = matches.length > 1 ? "ambiguous_name" : rows.length ? "not_reachable" : "not_connected"; }
      } else if (!outcome && userId) {
        const candidates = (await this.devices.commandTargets(tx,userId,workspace.id))
          .filter(mac => input.input.mac === undefined ? mac.deviceId === defaultId : mac.name === input.input.mac);
        const matches = candidates.filter(mac => mac.connected && mac.reachable);
        if (matches.length !== 1) reason = matches.length > 1 ? "ambiguous_name"
          : candidates.some(mac => mac.connected) ? "not_reachable" : "not_connected";
        if (matches.length === 1) target = (await tx.query(`SELECT d.device_id,d.registration_id,d.instance_id,d.name FROM local_command_devices d
          WHERE user_id=$1 AND device_id=$2 FOR UPDATE`, [userId,matches[0]!.deviceId])).rows[0];
        if (target) {
          const live = (await this.devices.commandTargets(tx,userId,workspace.id)).find(mac => mac.deviceId === target!.device_id);
          if (input.input.mac === undefined && target.registration_id !== sender!.sender_registration_id) reason = "registration_changed";
          else if (!live?.connected) reason = "not_connected";
          else if (!live.reachable) reason = "not_reachable";
          if (reason) target = undefined;
        }
        if (!target) { outcome = "mac_not_connected"; reason ??= "registration_changed"; }
      }
      // Workspace and target-device locks serialize budgets across API replicas
      // and across different workspaces addressing the same Mac.
      // Of the older ones only those count that are open or still hold their text; the rest are receipts, however many.
      const usage = (await tx.query(`SELECT count(*) FILTER(WHERE chat_id=$2 AND sender_user_id IS NOT DISTINCT FROM $3::uuid AND created_at>clock_timestamp()-interval '1 minute')::int AS rate,
        count(*) FILTER(WHERE chat_id=$2 AND phase IN ('pending','claimed'))::int AS pending,
        coalesce(sum(output_bytes+reserved_output_bytes),0)::bigint AS bytes FROM local_command_requests WHERE workspace_id=$1
          AND ((chat_id=$2 AND created_at>statement_timestamp()-interval '1 minute') OR phase IN ('pending','claimed')
            OR (input_envelope IS NOT NULL OR result_envelope IS NOT NULL))`, [workspace.id,input.chatId,userId])).rows[0];
      if (other && await openWorkspaceCommands(tx, other.id) >= this.limits.devicePending) throw limited();
      if (usage.rate >= this.limits.chatRate || (!outcome && (usage.pending >= this.limits.chatPending || Number(usage.bytes)+OUTPUT_RESERVATION > this.limits.workspaceBytes))) throw limited();
      if (target) {
        const usage = (await tx.query(`SELECT count(*) FILTER(WHERE created_at>clock_timestamp()-interval '1 minute')::int AS rate,
          count(*) FILTER(WHERE phase IN ('pending','claimed'))::int AS pending,
          count(*) FILTER(WHERE device_ack_at IS NULL AND target_registration_id=$3)::int AS notices,coalesce(sum(output_bytes+reserved_output_bytes),0)::bigint AS bytes
          FROM local_command_requests WHERE sender_user_id=$1 AND target_device_id=$2`, [userId,target.device_id,target.registration_id])).rows[0];
        if (usage.rate >= this.limits.deviceRate || usage.pending >= this.limits.devicePending || usage.notices >= this.limits.notices || Number(usage.bytes)+OUTPUT_RESERVATION > this.limits.deviceBytes) throw limited();
      }
      const kind = input.input.workspace !== undefined ? "workspace" : input.input.device === undefined ? "mac" : "machine";
      await this.worker(tx,token,bootId);
      const binding = { workspace_id: workspace.id,request_id: input.requestId,sender_user_id: userId };
      const terminal = outcome ? { outcome, ...refusal, ...(outcome === "no_target" || outcome === "mac_not_connected"
        ? { connectedMacs: await this.hints(tx,userId,workspace.id,defaultId) } : {}) } : null;
      let envelope;
      try { envelope = outcome ? null : sealLocalInput(input.input,binding,this.keys); }
      catch { throw localUnavailable(); }
      await tx.query(`WITH clock AS (SELECT clock_timestamp() AS at) INSERT INTO local_command_requests(
        workspace_id,request_id,chat_id,sender_user_id,target_device_id,target_registration_id,target_instance_id,target_name,default_mac_name,is_default_target,
        message_id,message_sequence,chat_epoch,binding_generation,access_epoch,stop_generation,worker_boot_id,execution_id,input_hash,input_envelope,input_bytes,
        phase,outcome,timeout_ms,result_summary,reserved_output_bytes,created_at,delivery_deadline,approval_deadline,terminal_at,context_id,
        target_kind,target_machine_id,target_workspace_id,delivered_at)
        SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,
          CASE WHEN $23::text IS NULL THEN 2097152 ELSE 0 END,at,at+interval '10 seconds',at+interval '120 seconds',CASE WHEN $23::text IS NOT NULL THEN at END,$26,
          $27,$28,$29,CASE WHEN $29::uuid IS NOT NULL THEN at END FROM clock`,
      [workspace.id,input.requestId,input.chatId,userId,target?.device_id ?? null,target?.registration_id ?? null,target?.instance_id ?? null,target?.name ?? other?.name ?? null,
        defaultId ? sender?.name ?? null : null,kind === "mac" && input.input.mac === undefined && target?.device_id === defaultId,sender?.user_message_id ?? null,sender?.sequence ?? null,
        sender?.epoch ?? null,sender?.local_command_generation ?? null,workspace.access_epoch,workspace.stop_generation,bootId,input.executionId,hash,
        envelope ? JSON.stringify(envelope) : null,envelope ? Buffer.byteLength(JSON.stringify(input.input)) : 0,outcome ? "terminal" : "pending",outcome,input.input.timeoutMs ?? 60_000,
        terminal ? JSON.stringify(terminal) : null,input.contextId ?? null,kind,target?.machine_id ?? null,other?.id ?? null]);
      await authority?.check(tx);
      if (!outcome) await tx.query("UPDATE cloud_v2_workspaces SET active_at=clock_timestamp() WHERE id=$1", [workspace.id]);
      diagnostic = { event: "request_created", workspaceId: workspace.id, requestId: input.requestId,
        userId, deviceId: target?.device_id ?? (kind === "mac" && input.input.mac === undefined ? defaultId : null), outcome: outcome ?? "pending", ...(reason ? { reason } : {}) };
      return { receipt: await this.receipt(tx,await this.row(tx,workspace.id,input.requestId)), replay: false };
    });
      if (diagnostic) localCommandDiagnostic(diagnostic);
      return result;
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "23505") throw conflict();
      throw error;
    }
  }

  read(token: string, bootId: string, requestId: string) {
    return withSystemTx(this.pool, async tx => {
      const workspace = await this.worker(tx,token,bootId);
      const row = await this.row(tx,workspace.id,requestId);
      // The fence ends it a moment before the restarted computer says whether the command may have run.
      const unsaid = this.machineTargets && row.target_kind !== "workspace" && row.outcome === "interrupted" && !row.result_hash && row.output_ack_at === null
        && row.terminal_at !== null && row.terminal_at.getTime()+RESTART_WORD_MS > row.checked_at.getTime();
      return { workspaceId: workspace.id, receipt: await this.receipt(tx,row), unsaid, wakeAt: unsaid ? row.terminal_at!.getTime()+RESTART_WORD_MS : (row.phase === "claimed"
        ? row.run_deadline! : row.delivered_at ? row.approval_deadline : row.delivery_deadline).getTime() };
    }, { consistentRead: true });
  }
  cancel(token: string, bootId: string, requestId: string) {
    return withSystemTx(this.pool, async tx => {
      const workspace = await this.worker(tx,token,bootId,true);
      const row = await this.settle(tx,await this.row(tx,workspace.id,requestId,true));
      return this.receipt(tx,await this.finish(tx,row,{ outcome: "cancelled", ...(row.target_name ? { mac: row.target_name } : {}) }));
    });
  }
  ack(token: string, bootId: string, requestId: string) {
    return withSystemTx(this.pool, async tx => {
      const workspace = await this.worker(tx,token,bootId,true);
      const row = await this.settle(tx,await this.row(tx,workspace.id,requestId,true));
      if (row.phase !== "terminal") throw notPending();
      await tx.query(`UPDATE local_command_requests SET input_envelope=NULL,input_bytes=0,result_envelope=NULL,output_bytes=0,
        output_ack_at=coalesce(output_ack_at,clock_timestamp()),updated_at=clock_timestamp() WHERE workspace_id=$1 AND request_id=$2
          AND (input_envelope IS NOT NULL OR result_envelope IS NOT NULL OR output_ack_at IS NULL)`, [workspace.id,requestId]);
    });
  }
  /** ListCommandTargets: the Macs and paired computers this chat's latest sender could run a command on now, by the
   * names the person gave them. None for an invalid sender, or while the organization has local commands off. Paired
   * computers appear only while machine targets are on. At most 20. */
  async targets(token: string, bootId: string, chatId: string, contextId?: string, others = false): Promise<{ targets: Array<LocalCommandTarget | WorkspaceCommandTarget> }> {
    const authority = contextId && this.execution ? await this.execution.authorizedContext({ token, bootId }, contextId, ["turn"]) : undefined;
    return withSystemTx(this.pool, async tx => {
      const workspace = await this.worker(tx,token,bootId);
      if (workspace.state !== "running" || workspace.archived_at) throw unauthorized();
      if (workspace.execution_mode === "active") {
        if (!authority || authority.context.chat_id !== chatId || authority.context.workspace_id !== workspace.id) throw actorChanged();
        await authority.check(tx);
      } else if (contextId) throw actorChanged();
      if (!workspace.local_commands_allowed) return { targets: [] };
      const sender = await cloudChatSender(tx,workspace,chatId,contextId);
      if (!sender?.valid || !sender.creator_user_id) return { targets: [] };
      const userId = sender.creator_user_id;
      const macs: LocalCommandTarget[] = (await this.devices.commandTargets(tx,userId,workspace.id)).filter(mac => mac.connected)
        .map(mac => ({ kind: "mac", name: mac.name, platform: "darwin", shell: "posix", reachable: mac.reachable, isDefault: mac.deviceId === sender.sender_device_id }));
      // The same live-link rule a `device` request resolves by, without its name.
      const machines: LocalCommandTarget[] = this.machineTargets ? (await tx.query<{ name: string; platform: "darwin" | "linux" | "win32"; shell: "posix" | "powershell"; reachable: boolean }>(
        `SELECT d.name,mm.platform,mm.shell,coalesce(${DEVICE_REACHABLE},false) AS reachable
        FROM cloud_v2_machine_links ml JOIN cloud_v2_device_machines mm ON mm.user_id=ml.user_id AND mm.id=ml.machine_id
        JOIN local_command_devices d ON d.user_id=mm.user_id AND d.machine_ref=mm.id AND d.provider_session_id=mm.provider_session_id
        JOIN auth_sessions s ON s.provider='workos' AND s.provider_session_id=d.provider_session_id AND s.user_id=d.user_id
        WHERE ml.workspace_id=$1 AND ml.user_id=$2 AND ${machineLinkLive("ml")} AND mm.revoked_at IS NULL AND d.revoked_at IS NULL
          AND ${deviceSignInLive("s", "d")}
        ORDER BY d.name,d.device_id LIMIT 20`, [workspace.id,userId])).rows.map(row => ({ kind: "device", ...row, isDefault: false })) : [];
      return { targets: [...[...macs, ...machines].slice(0, 20), ...(others && this.workspaceTargets ? await listWorkspaceTargets(tx, workspace, userId) : [])] };
    });
  }

  retireSender(token: string, bootId: string, chatId: string) {
    return withSystemTx(this.pool, async tx => {
      const workspace = await this.worker(tx,token,bootId,true);
      await tx.query("UPDATE cloud_v2_prompt_chats SET local_command_generation=local_command_generation+1 WHERE workspace_id=$1 AND chat_id=$2", [workspace.id,chatId]);
    });
  }

  private async deviceRow(tx: Tx, user: AuthedUser, binding: LocalDeviceBinding, requestId: string, lock: boolean) {
    const identity = (await tx.query<{ workspace_id: string }>(`SELECT workspace_id FROM local_command_requests WHERE sender_user_id=$1
      AND request_id=$2 AND target_device_id=$3 AND target_registration_id=$4`, [user.id,requestId,binding.deviceId,binding.registrationId])).rows[0];
    if (!identity) throw notFound();
    if (lock) await tx.query("SELECT id FROM cloud_v2_workspaces WHERE id=$1 FOR UPDATE", [identity.workspace_id]);
    await this.devices.verify(tx,user,binding,lock);
    const row = await this.row(tx,identity.workspace_id,requestId,lock);
    if (row.sender_user_id !== user.id || row.target_device_id !== binding.deviceId || row.target_registration_id !== binding.registrationId) throw notFound();
    return row;
  }
  deviceRead(user: AuthedUser, binding: LocalDeviceBinding, requestId: string) {
    return withSystemTx(this.pool, async tx => this.notice(await this.deviceRow(tx,user,binding,requestId,false)), { consistentRead: true });
  }
  notices(user: AuthedUser, binding: LocalDeviceBinding) {
    return withSystemTx(this.pool, async tx => {
      await this.devices.verify(tx,user,binding);
      const { rows } = await tx.query<LocalRequestRow>(`${LOCAL_REQUEST_SNAPSHOT} WHERE r.sender_user_id=$1 AND r.target_device_id=$2
        AND r.target_registration_id=$3 AND r.device_ack_at IS NULL ORDER BY r.created_at,r.request_id LIMIT 128`, [user.id,binding.deviceId,binding.registrationId]);
      return rows.map(row => this.notice(row));
    }, { consistentRead: true });
  }
  /** `challenge`: a paired machine's fresh value for this request, which an approver's statement must name. Set once; a
   * different one later is refused. Never on a Mac's request. */
  async received(user: AuthedUser, binding: LocalDeviceBinding, requestId: string, challenge?: string) {
    let diagnostic: LocalCommandDiagnostic | undefined;
    const result = await withSystemTx(this.pool, async tx => {
      let row = await this.settle(tx,await this.deviceRow(tx,user,binding,requestId,true));
      if (challenge !== undefined) {
        if (row.target_kind !== "machine") throw invalid();
        if (row.device_challenge !== null && row.device_challenge !== challenge)
          throw new HttpError(409, "device_challenge_set", "This request already has this machine's challenge");
        if (row.device_challenge === null && row.phase === "pending") {
          await tx.query("UPDATE local_command_requests SET device_challenge=$3,updated_at=clock_timestamp() WHERE workspace_id=$1 AND request_id=$2 AND device_challenge IS NULL",
            [row.workspace_id,requestId,challenge]);
          row = await this.row(tx,row.workspace_id,requestId);
        }
      }
      if (row.phase === "pending" && !row.delivered_at) {
        await tx.query("UPDATE local_command_requests SET delivered_at=clock_timestamp(),updated_at=clock_timestamp() WHERE workspace_id=$1 AND request_id=$2", [row.workspace_id,requestId]);
        row = await this.row(tx,row.workspace_id,requestId);
        diagnostic = { event: "received", workspaceId: row.workspace_id, requestId, userId: user.id, deviceId: binding.deviceId };
      }
      return this.notice(row);
    });
    if (diagnostic) localCommandDiagnostic(diagnostic);
    return result;
  }
  /** `signature`: a paired machine's key over this decision, required for a 'machine' request and refused for any other.
   * `approvedVia`: who decided on that machine, unsigned and only shown. */
  async claim(user: AuthedUser, binding: LocalDeviceBinding, requestId: string, decision: "approve" | "deny", signature?: string,
    approvedVia?: "terminal" | "app" | "always") {
    let diagnostic: LocalCommandDiagnostic | undefined;
    const result = await withSystemTx(this.pool, async tx => {
      const row = await this.settle(tx,await this.deviceRow(tx,user,binding,requestId,true));
      if (row.target_kind === "machine") {
        // Only the machine's own key decides: a copy of its login, even holding the binding, cannot claim its commands.
        if (!signature || !row.machine_key || !row.target_machine_id || !proven(row.machine_key, { action: "claim", userId: user.id,
          machineId: row.target_machine_id, sessionId: user.authentication.sessionId!, deviceId: binding.deviceId,
          registrationId: binding.registrationId, instanceId: binding.instanceId, requestId, decision }, signature)) throw machineProofInvalid();
      } else if (signature !== undefined || approvedVia !== undefined) throw invalid();
      if (row.phase !== "pending" || !row.reachable || row.target_instance_id !== binding.instanceId) return null;
      diagnostic = { event: "claimed", workspaceId: row.workspace_id, requestId, userId: user.id, deviceId: binding.deviceId, decision };
      if (decision === "deny") return this.notice(await this.finish(tx,row,{ outcome: "denied", denied: true, mac: row.target_name! }));
      await tx.query(`UPDATE local_command_requests SET phase='claimed',delivered_at=coalesce(delivered_at,clock_timestamp()),claimed_at=clock_timestamp(),
        run_deadline=least(clock_timestamp()+timeout_ms*interval '1 millisecond',approval_deadline+timeout_ms*interval '1 millisecond'),updated_at=clock_timestamp()
        WHERE workspace_id=$1 AND request_id=$2`, [row.workspace_id,requestId]);
      if (row.target_kind === "machine") {
        await tx.query(`UPDATE cloud_v2_machine_links SET last_used_at=clock_timestamp()
          WHERE workspace_id=$1 AND user_id=$2 AND machine_id=$3`, [row.workspace_id,user.id,row.target_machine_id]);
        if (approvedVia) await tx.query("UPDATE local_command_requests SET approved_via=$3 WHERE workspace_id=$1 AND request_id=$2", [row.workspace_id,requestId,approvedVia]);
      }
      else await tx.query("UPDATE cloud_v2_connected_macs SET last_used_at=clock_timestamp() WHERE workspace_id=$1 AND user_id=$2 AND device_id=$3", [row.workspace_id,user.id,binding.deviceId]);
      return this.notice(await this.row(tx,row.workspace_id,requestId));
    });
    if (!result) throw notPending();
    if (diagnostic) localCommandDiagnostic(diagnostic);
    return result;
  }
  result(user: AuthedUser, binding: LocalDeviceBinding, requestId: string, value: MacResult) {
    return withSystemTx(this.pool, async tx => {
      let row = await this.settle(tx,await this.deviceRow(tx,user,binding,requestId,true));
      // A result is not key-signed, on purpose. deviceRow requires the binding's registration and instance ids, which are
      // random, sent only in the reply to a registration (no listing or stream returns them), and for a paired machine that
      // registration signed a fresh challenge with the machine key; the claim before this was key-signed as well. A copy of
      // the login without the key cannot learn a machine's binding, so it cannot report a result for it.
      if (row.phase === "terminal") {
        if (row.result_hash && !row.result_hash.equals(digest(value))) throw conflict();
        // A computer's restart ends its claimed request as interrupted the moment it registers again (the device fence
        // trigger), before it reads its journal. Its report then only adds whether the command may have started.
        if (!row.result_hash && row.outcome === "interrupted" && value.outcome === "interrupted"
          && value.mayHaveRun !== undefined && row.output_ack_at === null) {
          const summarized: LocalCommandResult = { ...(row.result_summary ?? { outcome: "interrupted" }), outcome: "interrupted", mayHaveRun: value.mayHaveRun };
          await tx.query(`UPDATE local_command_requests SET result_summary=$3,result_hash=$4,updated_at=clock_timestamp()
            WHERE workspace_id=$1 AND request_id=$2 AND result_hash IS NULL AND outcome='interrupted'`,
          [row.workspace_id,row.request_id,JSON.stringify(summary(summarized)),digest(value)]);
        }
        return { outcome: row.outcome! };
      }
      if (row.target_instance_id !== binding.instanceId || (row.phase === "pending" && !["denied","approval_timed_out","interrupted"].includes(value.outcome))) throw notPending();
      row = await this.finish(tx,row,{ ...value, mac: row.target_name! },value);
      return { outcome: row.outcome! };
    });
  }
  async deviceAck(user: AuthedUser, binding: LocalDeviceBinding, requestId: string) {
    const completed = await withSystemTx(this.pool, async tx => {
      const row = await this.settle(tx,await this.deviceRow(tx,user,binding,requestId,true));
      if (row.phase !== "terminal") return false;
      await tx.query("UPDATE local_command_requests SET device_ack_at=clock_timestamp(),updated_at=clock_timestamp() WHERE workspace_id=$1 AND request_id=$2 AND device_ack_at IS NULL", [row.workspace_id,requestId]);
      return true;
    });
    if (!completed) throw notPending();
  }

  /** An approver app's list (or the Dev approver's): the person's own paired-machine requests waiting for a decision, each
   * with the machine's challenge and its input in full, exactly as the machine's notice has it. Only from an app's own
   * command registration, never a machine's, and only to an app whose key that machine pinned: it ignores every other. */
  approvals(user: AuthedUser, binding: LocalDeviceBinding, elsewhere = false): Promise<{ approvals: DeviceApprovalView[]; elsewhere?: DeviceApprovalElsewhere[] }> {
    return withSystemTx(this.pool, async tx => {
      await localUserAuthority(tx,user,true);
      if ((await this.devices.verify(tx,user,binding)).machine_ref) throw notAnApp();
      const waiting = async (here: string) => (await tx.query<LocalRequestRow>(`${LOCAL_REQUEST_SNAPSHOT} WHERE ${WAITS_FOR_ANSWER} AND ${here}
        ORDER BY r.created_at,r.request_id LIMIT $3`, [user.id,binding.deviceId,DEVICE_APPROVAL_LIMITS.listed])).rows;
      const rows = await waiting(ANSWERED_HERE);
      const approvals: DeviceApprovalView[] = [];
      for (const row of rows) {
        if (terminalOutcome(row) || !row.target_machine_id || !row.machine_platform || !row.machine_shell) continue;
        const notice = this.notice(row);
        if (notice.state === "terminal") continue;
        approvals.push({ requestId: row.request_id, workspace: notice.workspace, chat: notice.chat, input: notice.input,
          machine: { id: row.target_machine_id, name: row.target_name!, platform: row.machine_platform, shell: row.machine_shell },
          challenge: row.device_challenge!, createdAt: notice.createdAt, approvalDeadline: notice.approvalDeadline });
      }
      if (!elsewhere) return { approvals };
      return { approvals, elsewhere: (await waiting(`NOT ${ANSWERED_HERE}`)).flatMap(row => terminalOutcome(row) || !row.target_machine_id ? []
        : [{ requestId: row.request_id, workspaceId: row.workspace_id, chatId: row.chat_id, machine: { id: row.target_machine_id, name: row.target_name! },
          approvalDeadline: row.approval_deadline.toISOString() }]) };
    }, { consistentRead: true });
  }

  /** One approver statement on a paired machine's request, from the app registration whose key signed it. It is checked
   * here so a malformed or foreign one never reaches the machine, and the first is stored; storing it grants nothing,
   * since this server holds no approver key and the machine verifies it again against the request it holds. */
  approve(user: AuthedUser, binding: LocalDeviceBinding, workspaceId: string, requestId: string, statement: DeviceApprovalStatement) {
    return withSystemTx(this.pool, async tx => {
      await localUserAuthority(tx,user,true);
      if ((await this.devices.verify(tx,user,binding,true)).machine_ref) throw notAnApp();
      await tx.query("SELECT id FROM cloud_v2_workspaces WHERE id=$1 FOR UPDATE", [workspaceId]);
      const found = (await tx.query<LocalRequestRow>(`${LOCAL_REQUEST_SNAPSHOT} WHERE r.workspace_id=$1 AND r.request_id=$2 FOR UPDATE OF r`, [workspaceId,requestId])).rows[0];
      if (!found || found.sender_user_id !== user.id || found.target_kind !== "machine") throw notFound();
      const row = await this.settle(tx,found);
      if (row.approval_decision !== null) {
        if (row.approval_decision === statement.decision && row.approval_key_id === statement.approverKeyId
          && row.approval_issued_at === statement.issuedAt && row.approval_signature === statement.signature) return { requestId, decision: statement.decision };
        throw new HttpError(409, "approval_decided", "This request already has an approver's decision");
      }
      if (row.phase !== "pending") throw notPending();
      if (!row.device_challenge || !row.target_machine_id || !row.machine_platform || !row.machine_shell)
        throw new HttpError(409, "approval_not_ready", "The machine hasn't received this request yet");
      // A key the machine never pinned would be ignored there, and storing its answer would shut out the app that may answer.
      const key = (await tx.query<{ public_key: string }>(`SELECT k.public_key FROM cloud_v2_approver_keys k
        JOIN cloud_v2_machine_approver_pins i ON i.user_id=k.user_id AND i.key_id=k.key_id AND i.machine_id=$4
        WHERE k.user_id=$1 AND k.key_id=$2 AND k.device_id=$3 AND k.revoked_at IS NULL`,
      [user.id,statement.approverKeyId,binding.deviceId,row.target_machine_id])).rows[0];
      if (!key) throw approverProofInvalid();
      const issued = Date.parse(statement.issuedAt), skew = DEVICE_APPROVAL_LIMITS.skewMs;
      if (!(issued >= row.created_at.getTime()-skew && issued <= row.approval_deadline.getTime()+skew && issued <= row.checked_at.getTime()+skew))
        throw new HttpError(403, "approval_out_of_time", "This approval was signed outside the request's time");
      const notice = this.notice(row);
      if (notice.state === "terminal") throw notPending();
      const inputDigest = createHash("sha256").update(deviceApprovalInputMessage(deviceApprovalInput(notice.input,
        { platform: row.machine_platform, shell: row.machine_shell }))).digest("hex");
      if (!ed25519Verified(key.public_key, deviceApprovalMessage({ decision: statement.decision, userId: user.id, machineId: row.target_machine_id,
        requestId, workspaceId, chatId: row.chat_id, inputDigest, challenge: row.device_challenge, issuedAt: statement.issuedAt }), statement.signature))
        throw approverProofInvalid();
      await tx.query(`UPDATE local_command_requests SET approval_decision=$3,approval_key_id=$4,approval_issued_at=$5,approval_signature=$6,
        approval_at=clock_timestamp(),updated_at=clock_timestamp() WHERE workspace_id=$1 AND request_id=$2 AND approval_decision IS NULL`,
      [workspaceId,requestId,statement.decision,statement.approverKeyId,statement.issuedAt,statement.signature]);
      return { requestId, decision: statement.decision };
    });
  }

  async sweep(): Promise<number> {
    return withSystemTx(this.pool, async tx => {
      const expired = await tx.query<LocalRequestRow>(`${LOCAL_REQUEST_SNAPSHOT} WHERE r.phase IN ('pending','claimed') AND
        CASE WHEN r.phase='claimed' THEN r.run_deadline WHEN r.delivered_at IS NULL THEN r.delivery_deadline ELSE r.approval_deadline END <= clock_timestamp()
        ORDER BY CASE WHEN r.phase='claimed' THEN r.run_deadline WHEN r.delivered_at IS NULL THEN r.delivery_deadline ELSE r.approval_deadline END
        LIMIT 128 FOR UPDATE OF r SKIP LOCKED`);
      for (const row of expired.rows) await this.settle(tx,row);
      const erased = await tx.query(`WITH due AS MATERIALIZED (SELECT workspace_id,request_id FROM local_command_requests
        WHERE terminal_at<=clock_timestamp()-interval '24 hours' AND (input_envelope IS NOT NULL OR result_envelope IS NOT NULL)
        ORDER BY terminal_at LIMIT 128 FOR UPDATE SKIP LOCKED)
        UPDATE local_command_requests r SET input_envelope=NULL,input_bytes=0,result_envelope=NULL,output_bytes=0,updated_at=clock_timestamp()
        FROM due WHERE r.workspace_id=due.workspace_id AND r.request_id=due.request_id`);
      return expired.rows.length+(erased.rowCount ?? 0);
    });
  }
  /** The delay until the earliest local command deadline or any `also` subquery's `at`, in one statement. */
  async nextDue(also: readonly SqlFragment[] = []): Promise<number | null> {
    const due = [...LOCAL_COMMAND_DUE_AT, ...also].reduce((all, next) => sql`${all} UNION ALL ${next}`);
    const row = (await withSystemStatement<{ delay: string | null }>(this.pool,
      sql`SELECT extract(epoch FROM (min(at)-clock_timestamp()))*1000 AS delay FROM (${due}) due`)).rows[0];
    return row?.delay == null ? null : Number(row.delay);
  }
}
