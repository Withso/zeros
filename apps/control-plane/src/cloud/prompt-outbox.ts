import type { CloudV2TargetedStopReply } from "./prompt-contract.js";
import type { BotCompletion } from "./bot-conversations.js";
import { createHash } from "node:crypto";
import { assertPromptWake, PROMPT_WAKE_FEATURE, STOP_COUNT_SQL } from "./prompt-wake.js";
import { workspaceRootPath } from "./workspace-layout.js";
import type pg from "pg";
import { offerCloudChatEdits } from "./chat-edits.js";
import { nextAgentHandOn, type AgentHandOn } from "./agent-hand-ons.js";
import type { AuthedUser } from "../auth.js";
import { HttpError } from "../authz.js";
import { AGENT_HANDOVER_OVER_ACTION, AGENT_HANDOVER_OVER_LABEL } from "../remote-hosts/handover-contract.js";
import { withSystemTx, type Tx } from "../db.js";
import { securityStreamAuthority } from "../security-events.js";
import { openingWords } from "./opening-words.js";
import { hashCloudV2Token } from "./tokens.js";
import { CloudLocalDevices } from "./local-commands/devices.js";
import type { LocalDeviceBinding } from "./local-commands/contract.js";
import { CLOUD_V2_LIVE_ACCESS, CLOUD_V2_LIVE_ACCESS_SQL, CLOUD_V2_PERSONAL_PRO_ENDED } from "./workspace-access.js";
import { sql } from "../sql-fragment.js";
import { botStaff } from "./bot-access.js";
import * as prompts from "./prompt-contract.js";
import type { CloudV2Prompt, CloudV2PromptReceipt, CloudV2PromptCancelCause, CloudV2PromptPullReply, CloudV2PromptState, CloudV2PromptStatus } from "./prompt-contract.js";
import type { PromptStatusFields } from "./prompt-status-query.js";

import type { CloudExecutionContexts, PromptExecutionAdmission } from "./execution/store.js";
import { executionIntentAuthority } from "./execution/authority.js";
import { workspaceCommandWaits } from "./local-commands/workspace-targets.js";
import type { OrganizationLimits } from "../organization-limits.js";
import { memberOnHoldSql } from "../organization-seats.js";
import { assertNoExecutionTransition } from "./execution/activation-state.js";
import { returnSteer } from "./execution/declined-steer.js";
import { ExecutionActive } from "./execution/errors.js";
import { CLOUD_RECOVERY_TURN_HOLD, assertRecoveryTurnReady } from "./recovery-state.js";
import { cacheCounter } from "./history-cache.js";

export type CloudApiPrompt = {
  strictReplay?: boolean | undefined;
  chatId: string; userMessageId: string; agentId: CloudV2Prompt["agentId"];
  message: string; model?: string | undefined; effort?: string | undefined; startedAt?: number | undefined;
  mode?: "steer" | undefined; sessionName?: string | undefined;
  createdBySessionId?: string | null | undefined;
  senderCredential?: { kind: "api_key" | "workspace_token"; credentialId: string; contextId?: string | undefined; workspaceId?: string | undefined } | undefined;
  /** Work an agent on one of the person's computers handed over, already decided (agent-handovers.ts). Its number is the sender. */
  handedOver?: HandedOver | undefined;
  /** Zeros tells the chat that work it handed elsewhere is over (remote-hosts/handover-results.ts). It runs in the chat's own
   * mode: nobody sent it, so it changes nothing that the person chose. */
  over?: AgentHandOn | undefined;
};
/** `digest`: of the whole document, so that its number stands for exactly this work. `computerId`: where the agent that sent it works. */
export type HandedOver = { id: string; digest: string; computerId: string; planOnly: boolean; handOn: AgentHandOn };

type StopReply = { chatId: string; epoch: string; result?: CloudV2TargetedStopReply["result"] };
const PENDING = "('queued','inboxed','dispatching','accepted')";
const CAN_TAKE_BACK = `p.state IN ('queued','inboxed') AND p.begun_at IS NULL AND NOT p.cancel_requested
  AND p.sender_credential_kind IS NULL AND p.payload IS NOT NULL AND p.payload->>'mode' IS DISTINCT FROM 'steer'
  AND p.payload->'planReview' IS NULL AND p.payload->'bubble'->'autoAction' IS NULL AND p.user_message_id NOT LIKE 'edit-v1-%'`;
/** On `p`: a message that ended before any agent had it, unless a person stopped it. Its text is then nowhere else. */
const UNSENT = "(p.state<>'completed' AND p.begun_at IS NULL AND p.cancel_cause IS DISTINCT FROM 'user')";
/** On `p`: a finished message whose text goes. The transcript has what an agent got, so 7 days are enough. Unsent text stays
 * for 45, so that its writer finds it on opening the chat, or for 7 from when the chat went on after it, if that's sooner. */
const TEXT_EXPIRED = `p.payload IS NOT NULL AND p.terminal_at<clock_timestamp()-interval '7 days' AND (NOT ${UNSENT}
  OR p.terminal_at<clock_timestamp()-interval '45 days' OR EXISTS (SELECT 1 FROM cloud_v2_prompt_outbox later
    WHERE later.workspace_id=p.workspace_id AND later.chat_id=p.chat_id AND later.sequence>p.sequence
      AND later.begun_at<clock_timestamp()-interval '7 days'))`;
export const CLOUD_V2_PROMPT_LIMITS = { pending: 128, bytes: 32 * 1024 * 1024, chats: 10_000, leaseMs: 30_000, readBytes: 14 * 1024 * 1024 };
type Limits = typeof CLOUD_V2_PROMPT_LIMITS;
type ReceiptCache = { userId: string; queueRevision?: number | undefined };
type Workspace = { id: string; org_id: string; repository: string; state: CloudV2PromptReceipt["workspaceState"]; archived_at: Date | null; person_stopped_at?: Date | null;
  access_epoch: string; worker_boot_id: string | null; execution_mode: string; checkout_path?: string | null; folder?: string | null; previous?: Row };
type Row = { withdrawn?: boolean; take_back?: CloudV2PromptStatus["takeBack"]; user_message_id: string; chat_id: string; creator_user_id: string; sequence: string; epoch: string; access_epoch: string;
  payload_hash: string; payload: CloudV2Prompt | null; receipt: CloudV2PromptReceipt; state: CloudV2PromptState;
  created_by_session_id: string | null;
  cancel_requested: boolean; delivery_id: string | null; worker_boot_id: string | null; dispatch_id: string | null; execution_parent_context_id?: string | null; start_failed?: boolean;
  cancel_cause?: CloudV2PromptCancelCause | null; stopped_by_user_id?: string | null; begun?: boolean; model_overloaded?: boolean | null };
type WorkerSnapshot = Workspace & { expiredBot: boolean; org_id: string; bot_parent: { id: string; chatId: string } | null; handoff: boolean; recoveryHeld: boolean; prompt?: Row; chatEpoch: string | null; chatDeleted: boolean };
const notFound = () => new HttpError(404, "not_found", "Cloud workspace not found");
const unauthorized = () => new HttpError(401, "worker_unauthorized", "Worker authorization is no longer current");
const conflict = () => new HttpError(409, "prompt_conflict", "This message id was already used for a different send");
const terminal = (state: CloudV2PromptState) => !["queued", "inboxed", "dispatching", "accepted"].includes(state);
const status = (row: Row): CloudV2PromptStatus => ({ receipt: row.receipt, state: row.state, payload: row.payload, cancelRequested: row.cancel_requested,
  ...(row.take_back ? { takeBack: row.take_back } : {}),
  ...(row.start_failed ? { startFailed: true as const } : {}), ...(row.cancel_cause ? { cancelCause: row.cancel_cause } : {}),
  ...(row.stopped_by_user_id !== undefined ? { stoppedByUserId: row.stopped_by_user_id } : {}),
  ...(row.begun ? { begun: true as const } : {}), ...(row.model_overloaded ? { modelOverloaded: true as const } : {}) });
export type CloudV2PromptOutcomeInput = { userMessageId: string; dispatchId?: string | undefined; deliveryId?: string | undefined;
  state: "accepted" | "completed" | "failed" | "cancelled" | "interrupted"; modelOverloaded?: true; botFailureReason?: "auth-required" };
const notify = (tx: Tx, id: string) => tx.query("SELECT pg_notify('zeros_cloud_v2_prompts', $1)", [id]);

/** No VM or provider I/O under these transactions. Workspace-row locking gives
 * enqueue, claims, Stop and the existing authority triggers one ordering. The
 * original receipt/hash survives terminal payload compaction: retries never
 * become new executions merely because a retention window ended. */
/** A stopped workspace whose committed explicit work asked to wake it (CloudV2PromptOutbox.wakePending, on `w`). */
export const cloudV2PromptWakePending = (previewBotHomes = false) => sql`w.id IN (SELECT workspace_id FROM cloud_v2_prompt_outbox WHERE wake_after_stop AND state IN ('queued','inboxed'))
  AND w.state='stopped' AND ${CLOUD_V2_LIVE_ACCESS_SQL}
  AND (w.bot_parent IS NULL OR EXISTS (SELECT 1 FROM users u WHERE u.id=w.creator_user_id AND ${botStaff(previewBotHomes)}))
  AND EXISTS (SELECT 1 FROM cloud_v2_prompt_outbox p
    WHERE p.workspace_id=w.id AND p.wake_after_stop AND p.state IN ('queued','inboxed') AND p.access_epoch=w.access_epoch AND NOT p.cancel_requested)`;

/** Who the person-facing prompt reads and writes answer (`owned`), on `w`, with `person` the parameter naming them.
 * The account stream grants receipts by this same condition (account-stream-authority.ts). */
export function cloudV2PromptAccessSql(person: string, parent = false): string {
  return `${parent ? "w.bot_parent->>'chatId'=$3" : "w.bot_parent IS NULL"} AND (w.creator_user_id=${person} OR w.execution_mode='active' AND EXISTS (
    SELECT 1 FROM organization_members m JOIN users u ON u.id=m.user_id WHERE m.org_id=w.org_id AND m.user_id=${person}
      AND u.auth_status='active' AND u.deleted_at IS NULL AND NOT ${memberOnHoldSql("m.org_id", "m.user_id")}))
    AND w.state NOT IN ('deleting','deleted') AND (w.private_owner_user_id IS NULL OR w.private_owner_user_id=${person})
    AND ${CLOUD_V2_LIVE_ACCESS}`;
}

export class CloudV2PromptOutbox {
  private readonly localDevices: CloudLocalDevices;
  execution?: CloudExecutionContexts;
  constructor(private readonly pool: pg.Pool, private readonly limits: Limits = CLOUD_V2_PROMPT_LIMITS,
    private readonly organizationLimits?: OrganizationLimits, private readonly previewBotHomes = false) {
    this.localDevices = new CloudLocalDevices(pool);
  }

  private async owned(tx: Tx, id: string, userId: string, lock: boolean, messageId?: string, parentChatId?: string): Promise<Workspace> {
    const { rows } = await tx.query<Workspace>(`SELECT id, org_id, repository, state, archived_at, person_stopped_at, access_epoch::text, worker_boot_id, execution_mode, checkout_path, folder
      FROM cloud_v2_workspaces w WHERE id=$1 AND ${cloudV2PromptAccessSql("$2", !!parentChatId)} ${lock ? "FOR UPDATE OF w" : ""}`, parentChatId ? [id, userId, parentChatId] : [id, userId]);
    if (!rows[0]) throw notFound();
    // READ COMMITTED can wait on the workspace row after evaluating a member
    // subquery in its old statement snapshot. Use a fresh statement after the
    // lock; the authority trigger cannot commit a later revocation behind us.
    if (!lock) return rows[0];
    const current = (await tx.query<Row & { live: boolean }>(`SELECT p.*,${CLOUD_V2_LIVE_ACCESS} AS live
      FROM cloud_v2_workspaces w LEFT JOIN cloud_v2_prompt_outbox p ON p.workspace_id=w.id AND p.user_message_id=$2
      WHERE w.id=$1`, [id, messageId ?? null])).rows[0];
    if (!current?.live) throw notFound();
    return { ...rows[0], ...(current.user_message_id ? { previous: current } : {}) };
  }

  private async worker(tx: Tx, token: string, bootId: string, messageId?: string, terminalReport = false): Promise<WorkerSnapshot> {
    // Expiry bars new work. The current boot may still close its own Bot dispatch.
    const allowed = terminalReport ? `(${CLOUD_V2_LIVE_ACCESS} OR (w.bot_parent IS NOT NULL AND ${CLOUD_V2_PERSONAL_PRO_ENDED}))` : CLOUD_V2_LIVE_ACCESS;
    const { rows } = await tx.query<Workspace & Pick<WorkerSnapshot, "org_id" | "bot_parent">>(`SELECT id, org_id, bot_parent, repository, state, archived_at, access_epoch::text, worker_boot_id, execution_mode
      FROM cloud_v2_workspaces w WHERE worker_token_hash=$1 AND worker_boot_id=$2
        AND state IN ('running','stopping') AND ${allowed} FOR UPDATE OF w`, [hashCloudV2Token(token), bootId]);
    if (!rows[0]) throw unauthorized();
    const current = (await tx.query<Row & { live: boolean; expired: boolean; handoff: boolean; recovery_held: boolean; chat_epoch: string | null; chat_deleted: boolean }>(
      `SELECT p.*,${CLOUD_V2_LIVE_ACCESS} AS live,
        ${terminalReport ? CLOUD_V2_PERSONAL_PRO_ENDED : "false"} AS expired,
        (${CLOUD_RECOVERY_TURN_HOLD}) AS recovery_held,
        EXISTS (SELECT 1 FROM cloud_worker_runtime_handoffs WHERE workspace_id=w.id AND state IN ('committed','activating','rolling_back')) AS handoff,
        c.epoch::text AS chat_epoch,h.deleted_at IS NOT NULL AS chat_deleted
      FROM cloud_v2_workspaces w
      LEFT JOIN cloud_v2_prompt_outbox p ON p.workspace_id=w.id AND p.user_message_id=$2
      LEFT JOIN cloud_v2_prompt_chats c ON c.workspace_id=w.id AND c.chat_id=p.chat_id
      LEFT JOIN cloud_v2_chats h ON h.workspace_id=w.id AND h.chat_id=p.chat_id
      WHERE w.id=$1`, [rows[0].id, messageId ?? null])).rows[0];
    if (!current || (!current.live && !(current.expired && rows[0].bot_parent && rows[0].bot_parent.chatId === current.chat_id &&
        current.worker_boot_id === bootId && current.access_epoch === rows[0].access_epoch))) throw unauthorized();
    return { ...rows[0], expiredBot: !current.live, handoff: current.handoff, recoveryHeld: current.recovery_held, ...(current.user_message_id ? { prompt: current } : {}),
      chatEpoch: current.chat_epoch, chatDeleted: current.chat_deleted };
  }

  /** The caller must hold the workspace row lock, also used by deletion and Stop. */
  async ensureChat(tx: Tx, id: string, chatId: string) {
    // Stop can arrive before the first send. Bound those empty fence records,
    // too, rather than allowing arbitrary chat IDs to grow a second queue.
    const current = (await tx.query<{ deleted: boolean; at_capacity: boolean; epoch: string | null; next_sequence: string | null; stopped_by_person: boolean | null }>(
      `WITH existing AS MATERIALIZED (
        SELECT epoch,next_sequence,stopped_by_person FROM cloud_v2_prompt_chats WHERE workspace_id=$1 AND chat_id=$2),
      capacity AS MATERIALIZED (SELECT
        EXISTS (SELECT 1 FROM cloud_v2_chats WHERE workspace_id=$1 AND chat_id=$2 AND deleted_at IS NOT NULL) AS deleted,
        CASE WHEN EXISTS (SELECT 1 FROM existing) THEN false ELSE
          (SELECT count(*) >= $3 FROM (SELECT 1 FROM cloud_v2_prompt_chats WHERE workspace_id=$1 LIMIT $3) bounded) END AS at_capacity),
      created AS (INSERT INTO cloud_v2_prompt_chats(workspace_id,chat_id)
        SELECT $1,$2 FROM capacity WHERE NOT deleted AND NOT at_capacity AND NOT EXISTS (SELECT 1 FROM existing)
        ON CONFLICT DO NOTHING RETURNING epoch,next_sequence,stopped_by_person)
      SELECT capacity.deleted,capacity.at_capacity,c.epoch::text,c.next_sequence::text,c.stopped_by_person FROM capacity
      LEFT JOIN (SELECT * FROM existing UNION ALL SELECT * FROM created) c ON true`, [id, chatId, this.limits.chats])).rows[0]!;
    if (current.deleted) throw new HttpError(409, "conversation_deleted", "This conversation was deleted");
    if (current.epoch !== null) return { epoch: current.epoch, next_sequence: current.next_sequence!, stopped_by_person: current.stopped_by_person! };
    if (current.at_capacity) throw new HttpError(429, "prompt_outbox_full", "The saved message queue is full");
    return (await tx.query<{ epoch: string; next_sequence: string; stopped_by_person: boolean }>(
      "SELECT epoch::text,next_sequence::text,stopped_by_person FROM cloud_v2_prompt_chats WHERE workspace_id=$1 AND chat_id=$2", [id, chatId])).rows[0]!;
  }

  enqueueApi(id: string, userId: string, input: CloudApiPrompt, tx?: Tx, authorize?: (tx: Tx) => Promise<void>, executionAdmission?: PromptExecutionAdmission) {
    const { chatId, userMessageId, agentId, model, effort, message, mode, over } = input;
    const payload: CloudV2Prompt = { chatId, userMessageId, agentId, startedAt: input.startedAt ?? Date.now(),
      prompt: [{ type: "text", text: message }], ...(model === undefined ? {} : { model }), ...(effort === undefined ? {} : { effort }),
      ...(mode === undefined ? {} : { mode }), ...(input.handedOver?.planOnly ? { permissionMode: "plan" as const } : {}),
      ...(over ? { bubble: { retryText: message, displayText: AGENT_HANDOVER_OVER_LABEL, autoAction: AGENT_HANDOVER_OVER_ACTION } } : {}) };
    // API retries carry text and an ID, not the producer's original timestamp.
    // This digest survives terminal payload compaction just like native receipts.
    // Preserve v0 receipts. New session creation also binds the selected provider and settings.
    const identity = input.handedOver ? ["agent-handover-v1", input.handedOver.digest] : input.strictReplay
      ? ["cloud-api-session-v1", chatId, message, agentId, model, effort, input.sessionName, input.createdBySessionId]
      : ["cloud-api-v0", chatId, message];
    const requestHash = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
    // Only a chat on screen asks for a name, and this one may never be opened. A chat that exists keeps its own.
    return this.enqueue(id, userId, payload, undefined, { tx, requestHash, apiSession: true, sessionName: input.sessionName ?? openingWords(message),
      createdBySessionId: input.createdBySessionId, senderCredential: input.senderCredential, handedOver: input.handedOver, over, authorize, ...(executionAdmission ? { executionAdmission } : {}) });
  }

  async enqueue(id: string, userId: string, raw: CloudV2Prompt, authority?: AuthedUser,
    options?: { tx?: Tx | undefined; botParent?: true; botContinuation?: boolean; requestHash?: string; apiSession?: boolean; sessionName?: string | undefined;
      createdBySessionId?: string | null | undefined; device?: LocalDeviceBinding | undefined;
      /** The app sends this message by itself. The last Stop by a person that it knew of: null for none. */
      lastStop?: string | null | undefined; expectedStopCount?: string | undefined; speedReady?: boolean;
      senderCredential?: CloudApiPrompt["senderCredential"]; handedOver?: HandedOver | undefined; over?: CloudApiPrompt["over"]; executionAdmission?: PromptExecutionAdmission; authorize?: ((tx: Tx) => Promise<void>) | undefined }): Promise<{ receipt: CloudV2PromptReceipt; replay: boolean; createdBySessionId: string | null; steer: boolean }> {
    const parsed = prompts.CloudV2PromptSchema.safeParse(raw);
    if (!parsed.success) throw new HttpError(400, "invalid_request", "Invalid cloud prompt");
    const named = prompts.CloudV2SessionNameSchema.transform(value => value.trim()).optional().safeParse(options?.sessionName);
    if (!named.success) throw new HttpError(400, "invalid_request", "Invalid session name");
    const payload = parsed.data, encoded = JSON.stringify(payload), bytes = Buffer.byteLength(encoded);
    if (bytes > prompts.CLOUD_V2_MAX_PROMPT_BYTES) throw new HttpError(413, "payload_too_large", "Message is too large");
    const hash = options?.requestHash ?? createHash("sha256").update(encoded).digest("hex");
    let executionAdmission = options?.executionAdmission;
    const write = async (tx: Tx) => {
      // Admission reads come first, before the workspace lock below: they take no locks, so sharing this transaction
      // saves one without lengthening the lock, and assertPrompt still re-validates them under it.
      if (!executionAdmission && !options?.tx) executionAdmission = await this.execution?.preflightPrompt(id, userId, payload, authority, tx);
      const workspace = await this.owned(tx, id, userId, true, payload.userMessageId, options?.botParent ? payload.chatId : undefined);
      await assertNoExecutionTransition(tx, id);
      await options?.authorize?.(tx);
      if (workspace.execution_mode === "active") {
        if (!this.execution || !executionAdmission || executionAdmission.person.userId !== userId || executionAdmission.person.workspaceId !== id)
          throw new HttpError(503, "agent_credentials_unavailable", "Execution admission is required");
        await this.execution.assertPrompt(tx, executionAdmission, payload);
      }
      if (options?.apiSession) {
        if (workspace.archived_at) throw new HttpError(409, "workspace_archived", "Unarchive the workspace before sending a message");
        // API session URLs omit the workspace. Serialize same-ID creates so
        // two workspaces cannot make that URL ambiguous after both enqueue.
        await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0)) /* lock_purpose='cloud-api-session' */", [JSON.stringify([userId, payload.chatId])]);
        const duplicate = await tx.query(`SELECT 1 FROM cloud_v2_chats c JOIN cloud_v2_workspaces other ON other.id=c.workspace_id
          JOIN cloud_v2_workspaces target ON target.id=$1 AND target.org_id=other.org_id
          WHERE c.chat_id=$2 AND other.creator_user_id=$3 AND other.id<>$1 AND other.state<>'deleted'
            AND c.deleted_at IS NULL LIMIT 1`, [id, payload.chatId, userId]);
        if (duplicate.rowCount) throw new HttpError(409, "session_conflict", "This session id is already in use");
      }
      // An active workspace's assertPrompt above checked this same session in this transaction (its assert reads it).
      const sessionChecked = workspace.execution_mode === "active" && executionAdmission?.user === authority;
      if (authority && (authority.id !== userId || (authority.authentication && !sessionChecked && !await securityStreamAuthority(tx, authority))))
        throw new HttpError(401, "session_revoked", "Authentication is no longer current");
      const previous = workspace.previous;
      if (options?.device && (!authority || authority.id !== userId))
        throw new HttpError(401, "unauthorized", "A signed-in desktop session is required");
      if (previous) {
        if (options?.device) await this.localDevices.verify(tx, authority!, options.device);
        if (previous.creator_user_id !== userId || previous.payload_hash !== hash) throw conflict();
        return { receipt: previous.receipt, replay: true, createdBySessionId: previous.created_by_session_id, steer: previous.payload?.mode === "steer" };
      }
      if (options?.expectedStopCount !== undefined)
        await assertPromptWake(tx, id, { chatId: payload.chatId, expectedStopCount: options.expectedStopCount });
      if (payload.speed !== undefined && !options?.speedReady)
        throw new HttpError(503, "prompt_speed_unavailable", "Speed selection is unavailable. Try again after the worker update.");
      // The workspace lock orders this with a Stop from any device.
      if (options?.lastStop !== undefined && options.lastStop !== (workspace.person_stopped_at?.toISOString() ?? null))
        throw new HttpError(409, "workspace_stopped", "This workspace was stopped after this message was planned");
      if (workspace.state === "failed") throw new HttpError(409, "workspace_unavailable", "This cloud workspace is unavailable");
      const chat = await this.ensureChat(tx, id, payload.chatId), token = options?.senderCredential?.kind === "workspace_token", fromAgent = token || !!options?.handedOver || !!options?.over;
      if (fromAgent && chat.stopped_by_person)
        throw new HttpError(409, "stopped_by_person", "The user stopped that chat. Agents cannot restart it until the user sends a message there.");
      const handOn = options?.handedOver?.handOn ?? options?.over ?? (token ? await nextAgentHandOn(tx, { userId, workspaceId: options!.senderCredential!.workspaceId, contextId: options!.senderCredential!.contextId,
        chatId: options!.createdBySessionId }, { workspaceId: id, chatId: payload.chatId }) : null);
      const chain = handOn?.chain && "chatId" in handOn.chain ? handOn.chain : null;
      // Bound retained bytes as well as pending bytes. Terminal prompt bodies
      // may be compacted; their receipts may not.
      await tx.query(`UPDATE cloud_v2_prompt_outbox p SET payload=NULL,payload_bytes=0 WHERE p.workspace_id=$1 AND ${TEXT_EXPIRED}`, [id]);
      // Finished ones without their text are only receipts, and a workspace may have any number of them.
      const usage = (await tx.query<{ pending: number; bytes: number; retained: number }>(`SELECT count(*) FILTER (WHERE state IN ${PENDING})::int AS pending,
        coalesce(sum(payload_bytes) FILTER (WHERE state IN ${PENDING}),0)::int AS bytes,
        coalesce(sum(payload_bytes),0)::int AS retained
        FROM cloud_v2_prompt_outbox WHERE workspace_id=$1 AND (state IN ${PENDING} OR (payload IS NOT NULL AND terminal_at IS NOT NULL))`, [id])).rows[0]!;
      if (usage.pending >= this.limits.pending || usage.bytes + bytes > this.limits.bytes)
        throw new HttpError(429, "prompt_outbox_full", "The saved message queue is full. Wait for messages to finish");
      // Too much text: what the transcript has goes first, then the oldest unsent text, until the rest fits.
      if (usage.retained + bytes > this.limits.bytes * 2) await tx.query(`WITH unsent AS (
          SELECT p.user_message_id,sum(p.payload_bytes) OVER (ORDER BY p.terminal_at DESC,p.user_message_id) AS bytes FROM cloud_v2_prompt_outbox p
          WHERE p.workspace_id=$1 AND p.terminal_at IS NOT NULL AND p.payload IS NOT NULL AND ${UNSENT})
        UPDATE cloud_v2_prompt_outbox SET payload=NULL,payload_bytes=0 WHERE workspace_id=$1 AND terminal_at IS NOT NULL AND payload IS NOT NULL
          AND user_message_id NOT IN (SELECT user_message_id FROM unsent WHERE bytes<=$2)`, [id, this.limits.bytes * 2 - usage.bytes - bytes]);
      await this.organizationLimits?.ask(tx, workspace.org_id, "send");
      const sequence = (BigInt(chat.next_sequence) + 1n).toString();
      const receipt: CloudV2PromptReceipt = { workspaceId: id, chatId: payload.chatId, userMessageId: payload.userMessageId,
        sequence, epoch: chat.epoch, acceptedAt: new Date().toISOString(), workspaceState: workspace.state };
      // A new chat must be discoverable after app exit, even before its VM has
      // booted. Keep prompt bubbles in the outbox until the worker records them:
      // pre-inserting transcript rows would reorder a queued follow-up ahead of
      // the preceding turn's later tools/assistant rows.
      const chatRow = JSON.stringify({ id: payload.chatId, folder: workspaceRootPath({ repository: workspace.repository, folder: workspace.folder, checkoutFolder: workspace.checkout_path }),
          agentId: payload.agentId, agentName: { codex: "Codex", claude: "Claude", cursor: "Cursor" }[payload.agentId],
          title: named.data ?? "", model: payload.model ?? null, effort: payload.effort ?? "",
          ...(payload.speed !== undefined ? { speed: payload.speed, fast: payload.speed === "fast" } : {}), createdAt: payload.startedAt, updatedAt: payload.startedAt });
      if (options?.device) await this.localDevices.connectMessage(tx, authority!, id, options.device);
      if (workspace.execution_mode === "active" && options?.device) {
        await tx.query(`INSERT INTO cloud_v2_chat_sender_bindings(workspace_id,chat_id,user_id,device_id,registration_id,generation,access_epoch)
          VALUES($1,$2,$3,$4,$5,1,$6) ON CONFLICT(workspace_id,chat_id,user_id) DO UPDATE SET
          device_id=EXCLUDED.device_id,registration_id=EXCLUDED.registration_id,access_epoch=EXCLUDED.access_epoch,retired=false,
          generation=CASE WHEN cloud_v2_chat_sender_bindings.device_id=EXCLUDED.device_id
            AND cloud_v2_chat_sender_bindings.registration_id=EXCLUDED.registration_id AND cloud_v2_chat_sender_bindings.access_epoch=EXCLUDED.access_epoch
            AND NOT cloud_v2_chat_sender_bindings.retired THEN cloud_v2_chat_sender_bindings.generation ELSE cloud_v2_chat_sender_bindings.generation+1 END`,
        [id, payload.chatId, userId, options.device.deviceId, options.device.registrationId, workspace.access_epoch]);
      }
      // One explicit wake belongs to this committed send, not to its retries.
      // A send racing stopping remains pending until the stop has completed.
      // Chat Stop cancels a turn, not its Mac. Inheritance still respects the
      // person's identity, access epoch and explicit binding-retirement fence.
      // A phone session never inherits: a phone turn must not drive the Mac
      // that the same person last sent from on the desktop.
      await tx.query(`WITH sender AS (
        SELECT CASE WHEN $22 THEN b.device_id ELSE coalesce($16::uuid,p.sender_device_id) END AS device_id,
          CASE WHEN $22 THEN b.registration_id ELSE coalesce($17::uuid,p.sender_registration_id) END AS registration_id,
          CASE WHEN $22 THEN b.generation WHEN $16::uuid IS NOT NULL THEN c.local_command_generation ELSE p.sender_binding_generation END AS generation
        FROM cloud_v2_prompt_chats c LEFT JOIN cloud_v2_prompt_outbox p
          ON p.workspace_id=c.workspace_id AND p.chat_id=c.chat_id AND p.sequence=c.next_sequence
            AND p.creator_user_id=$4 AND p.access_epoch=$7 AND p.sender_binding_generation=c.local_command_generation AND NOT $24
        LEFT JOIN cloud_v2_chat_sender_bindings b ON $22 AND NOT $24 AND b.workspace_id=c.workspace_id AND b.chat_id=c.chat_id AND b.user_id=$4
          AND b.access_epoch=$7 AND NOT b.retired
        WHERE c.workspace_id=$1 AND c.chat_id=$3),
      inserted AS (
        INSERT INTO cloud_v2_prompt_outbox(workspace_id,user_message_id,chat_id,creator_user_id,sequence,epoch,access_epoch,payload_hash,payload,payload_bytes,receipt,wake_after_stop,session_name,created_by_session_id,
          sender_device_id,sender_registration_id,sender_binding_generation,sender_provider_session_id,sender_credential_kind,sender_credential_id,sender_context_id,execution_authority,sender_computer_id)
        SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,
          CASE WHEN NOT EXISTS (SELECT 1 FROM cloud_v2_chats WHERE workspace_id=$1 AND chat_id=$3) THEN $14 ELSE NULL END, $15,
          device_id,registration_id,generation,$18,$19,$20,$21,$23,$35 FROM sender RETURNING workspace_id),
      advanced AS (UPDATE cloud_v2_prompt_chats SET next_sequence=$5,stopped_by_person=stopped_by_person AND $26::boolean,
        -- Between two numbers the one with the later person counts: what an agent still sends for the round before must not
        -- undo what a person has just written. Of the same person's, a turn that a message joins keeps the higher one.
        (agent_hand_ons,person_wrote_at,chain_workspace_id,chain_chat_id,chain_computer)=(SELECT CASE WHEN later THEN agent_hand_ons+1 WHEN keeps THEN agent_hand_ons ELSE coalesce($27::int,0) END,
          CASE WHEN later OR keeps THEN person_wrote_at ELSE coalesce($28::timestamptz,clock_timestamp()) END,
          CASE WHEN later OR keeps THEN chain_workspace_id ELSE $29::uuid END,CASE WHEN later OR keeps THEN chain_chat_id ELSE $30 END,
          CASE WHEN later OR keeps THEN chain_computer ELSE $34 END
          FROM (SELECT $27::int IS NOT NULL AND coalesce(person_wrote_at>$28::timestamptz,false) AS later,
            $27::int IS NOT NULL AND coalesce(person_wrote_at=$28::timestamptz,false) AND agent_hand_ons>=$27 AND EXISTS (SELECT 1 FROM cloud_v2_prompt_outbox o
              WHERE o.workspace_id=$1 AND o.chat_id=$3 AND o.state IN ${PENDING}) AS keeps) joined),
        -- Who made it, and how deep, stay with the chat. One in which a person writes is theirs from then on.
        (agent_depth,maker_workspace_id,maker_chat_id)=(SELECT CASE WHEN $27::int IS NULL THEN 0 WHEN made THEN agent_depth ELSE $31::smallint END,
          CASE WHEN made THEN maker_workspace_id ELSE $32::uuid END,CASE WHEN made THEN maker_chat_id ELSE $33 END
          FROM (SELECT EXISTS (SELECT 1 FROM cloud_v2_chats WHERE workspace_id=$1 AND chat_id=$3) AS made) known)
        WHERE workspace_id=$1 AND chat_id=$3
        AND EXISTS (SELECT 1 FROM inserted) RETURNING workspace_id),
      discovered AS (INSERT INTO cloud_v2_chats(workspace_id,chat_id,row,created_by_session_id)
        SELECT $1,$3,$13,$15 FROM advanced ON CONFLICT DO NOTHING),
      woke AS (UPDATE cloud_v2_workspaces SET state=CASE WHEN state='stopped' THEN 'starting' ELSE state END,
        worker_token_hash=CASE WHEN state='stopped' THEN NULL ELSE worker_token_hash END,
        worker_boot_id=CASE WHEN state='stopped' THEN NULL ELSE worker_boot_id END,
        execution_initiator_user_id=CASE WHEN state='stopped' AND execution_mode='active' THEN $4 ELSE execution_initiator_user_id END,
        execution_intent_id=CASE WHEN state='stopped' AND execution_mode='active' THEN gen_random_uuid() ELSE execution_intent_id END,
        execution_intent_authority=CASE WHEN state='stopped' AND execution_mode='active' THEN $23::jsonb ELSE execution_intent_authority END,
        archived_at=NULL, active_at=clock_timestamp(),
        machine_person_activity_at=CASE WHEN $15::text IS NULL AND $19::text IS NULL AND NOT $25::boolean
          THEN clock_timestamp() ELSE machine_person_activity_at END,
        attempts=CASE WHEN state='stopped' THEN 0 ELSE attempts END,
        next_attempt_at=CASE WHEN state='stopped' THEN NULL ELSE next_attempt_at END,
        updated_at=CASE WHEN state='stopped' THEN clock_timestamp() ELSE updated_at END WHERE id=$1
        AND EXISTS (SELECT 1 FROM advanced) RETURNING id)
      SELECT pg_notify('zeros_cloud_v2_prompts', id::text) FROM woke`,
      [id, payload.userMessageId, payload.chatId, userId, sequence, chat.epoch, workspace.access_epoch, hash, encoded, bytes,
        JSON.stringify(receipt), workspace.state === "stopping", chatRow, named.data ?? null, options?.createdBySessionId ?? null,
        options?.device?.deviceId ?? null, options?.device?.registrationId ?? null,
        authority?.authentication?.sessionId ?? null, options?.handedOver ? "agent_handover" : options?.over ? "agent_result" : options?.senderCredential?.kind ?? null,
        options?.handedOver?.id ?? (options?.over ? payload.userMessageId : options?.senderCredential?.credentialId) ?? null,
        options?.senderCredential?.contextId ?? null, workspace.execution_mode === "active", executionAdmission ? executionIntentAuthority(executionAdmission) : null,
        authority?.authentication?.clientKind === "ios" || authority?.authentication?.clientKind === "android", options?.botParent === true && options.botContinuation === true, fromAgent, handOn?.count ?? null, handOn?.personAt ?? null,
        chain?.workspaceId ?? null, chain?.chatId ?? null, handOn?.depth ?? 0,
        handOn?.from?.workspaceId ?? null, handOn?.from?.chatId ?? null, handOn?.chain && "computer" in handOn.chain ? handOn.chain.computer : null, options?.handedOver?.computerId ?? null]);
      if (executionAdmission) await this.execution!.assertPrompt(tx, executionAdmission, payload);
      await options?.authorize?.(tx);
      return { receipt, replay: false, createdBySessionId: options?.createdBySessionId ?? null, steer: payload.mode === "steer" };
    };
    return options?.tx ? write(options.tx) : withSystemTx(this.pool, write);
  }

  async retireLocalSender(id: string, userId: string, accessEpoch: string, sessionId: string | null): Promise<void> {
    await withSystemTx(this.pool, async tx => {
      const workspace = await this.owned(tx, id, userId, true);
      if (workspace.access_epoch !== accessEpoch || !["creating","starting","running"].includes(workspace.state) || workspace.archived_at)
        throw new HttpError(401, "session_revoked", "Authentication is no longer current");
      if (sessionId && !(await tx.query(`SELECT 1 FROM auth_sessions WHERE provider='workos' AND provider_session_id=$1 AND user_id=$2
        AND status='active' AND revoked_at IS NULL AND (provider_session_expires_at IS NULL OR provider_session_expires_at>clock_timestamp())`, [sessionId, userId])).rowCount)
        throw new HttpError(401, "session_revoked", "Authentication is no longer current");
      // Legacy frames identify a native execution, whose chat mapping lives
      // only on the worker. Retiring every binding fails closed across replicas.
      await tx.query("UPDATE cloud_v2_prompt_chats SET local_command_generation=local_command_generation+1 WHERE workspace_id=$1", [id]);
    });
  }

  async list(id: string, userId: string, chatId: string, after = "0", limit = 100, includePayload = true, cache?: { queueRevision?: number | undefined },
    fields: PromptStatusFields = {}) {
    const result = await withSystemTx(this.pool, async tx => {
      const workspace = await this.owned(tx, id, userId, false);
      const page = await this.readStatuses(tx,id,chatId,after,limit,includePayload,cache ? { userId, ...cache } : undefined,{ ...fields, readerId: userId });
      // The cache-mode reader checks the workspace this read was authorized for instead of a separate detail read.
      return cache ? { ...page, workspace: { id: workspace.id, organizationId: workspace.org_id! } } : page;
    }, { consistentRead: true });
    if (cache) await withSystemTx(this.pool, tx => this.owned(tx, id, userId, false));
    return result;
  }

  /** Call after the reader's last access check, outside the page snapshot. A cached
   * member list on a device must never identify a person who has since left. */
  async confirmStoppers(id: string, items: CloudV2PromptStatus[]) {
    const ids = [...new Set(items.flatMap(item => item.stoppedByUserId ? [item.stoppedByUserId] : []))];
    if (!ids.length) return;
    const { rows } = await withSystemTx(this.pool, tx => tx.query<{ user_id: string }>(`
      SELECT m.user_id FROM cloud_v2_workspaces w JOIN organization_members m ON m.org_id=w.org_id
      JOIN users u ON u.id=m.user_id WHERE w.id=$1 AND m.user_id=ANY($2::uuid[])
        AND u.auth_status='active' AND u.deleted_at IS NULL AND NOT ${memberOnHoldSql("m.org_id", "m.user_id")}`, [id, ids]));
    const current = new Set(rows.map(row => row.user_id));
    for (const item of items) if (item.stoppedByUserId && !current.has(item.stoppedByUserId)) item.stoppedByUserId = null;
  }

  /** The team route confirms stopper membership after sharing.read rechecks the viewer. */
  async listForViewer(id: string, chatId: string, after: string, limit: number, includePayload: boolean, authorize: (tx: Tx) => Promise<void>, cache?: ReceiptCache,
    fields: PromptStatusFields = {}) {
    return withSystemTx(this.pool,async tx => {
      await authorize(tx);
      const result = await this.readStatuses(tx,id,chatId,after,limit,includePayload,cache,fields);
      await authorize(tx);
      return result;
    }, { consistentRead: !!cache });
  }

  /** fields: the optional status fields the reader opted in to (promptStatusFields). */
  private async readStatuses(tx: Tx, id: string, chatId: string, after: string, limit: number, includePayload: boolean, cache?: ReceiptCache,
    fields: PromptStatusFields = {}) {
      // Every reply carries the queue revision its rows were read at (prompt-receipts-v1 baselines on it).
      const guarded = fields.features?.has(PROMPT_WAKE_FEATURE);
      const chat = (await tx.query<{ epoch: string | null; next_sequence: string | null; revision: string; stop_count?: string }>(
        `SELECT c.epoch::text AS epoch,c.next_sequence::text AS next_sequence,
            coalesce(s.revision,0)::text AS revision
            ${guarded ? `,(SELECT ${STOP_COUNT_SQL} FROM cloud_v2_workspaces w WHERE w.id=$1) AS stop_count` : ""}
            FROM (VALUES(1)) seed(n)
            LEFT JOIN cloud_v2_prompt_chats c ON c.workspace_id=$1 AND c.chat_id=$2
            LEFT JOIN cloud_v2_prompt_cache s ON s.workspace_id=$1 AND s.chat_id=$2`, [id, chatId])).rows[0]!;
      const wake = guarded ? { stopCount: chat.stop_count } : {};
      const queueRevision = cacheCounter(chat.revision);
      if (cache?.queueRevision !== undefined && cache.queueRevision !== queueRevision)
        throw new HttpError(409, "queue_changed", "Message status changed while paging");
      const takeBack = fields.readerId && fields.features?.has(prompts.CLOUD_PROMPT_TAKE_BACK_FEATURE);
      const { rows } = await tx.query<Row>(`WITH candidates AS (
        SELECT user_message_id,sequence,CASE WHEN $6::boolean THEN payload_bytes ELSE 0 END AS payload_bytes FROM cloud_v2_prompt_outbox
        WHERE workspace_id=$1 AND chat_id=$2 AND sequence>$3 ${cache ? "AND creator_user_id=$7" : ""} ORDER BY sequence LIMIT $4),
        bounded AS (SELECT user_message_id,sum(payload_bytes) OVER (ORDER BY sequence) AS bytes FROM candidates)
        SELECT
          ${takeBack ? `CASE WHEN p.withdrawn THEN 'withdrawn' WHEN p.creator_user_id=$7 AND ${CAN_TAKE_BACK} THEN 'available' END AS take_back,` : ""}
          ${fields.features?.has(prompts.CLOUD_PROMPT_STOPPER_FEATURE) ? `CASE WHEN p.state='cancelled' AND p.cancel_cause='user' AND NOT p.start_failed THEN p.stopped_by_user_id END AS stopped_by_user_id,` : ""}
          p.receipt,p.state,p.cancel_requested,p.sequence,CASE WHEN $6::boolean THEN p.payload ELSE NULL END AS payload,
          ${fields.startFailed ? "p.state='cancelled' AND p.start_failed" : "false"} AS start_failed,
          ${fields.cancelCause ? "CASE WHEN p.state='cancelled' THEN p.cancel_cause END" : "NULL::text"} AS cancel_cause,
          ${fields.begun ? "p.state='failed' AND p.begun_at IS NOT NULL" : "false"} AS begun,
          ${fields.modelOverloaded ? "p.state='failed' AND p.model_overloaded" : "false"} AS model_overloaded
        FROM cloud_v2_prompt_outbox p JOIN bounded b USING(user_message_id)
        WHERE p.workspace_id=$1 AND b.bytes<=$5 ORDER BY p.sequence`, [id, chatId, after, limit, this.limits.readBytes, includePayload, ...(cache ? [cache.userId] : takeBack ? [fields.readerId] : [])]);
      // Released clients decode the whole payload strictly, even for messages sent on a newer device.
      if (!fields.features?.has(prompts.CLOUD_PROMPT_SPEED_FEATURE)) for (const row of rows) if (row.payload?.speed !== undefined) delete row.payload.speed;
      const last = rows.at(-1)?.sequence;
      if (cache) {
        const more = last && (await tx.query(`SELECT 1 FROM cloud_v2_prompt_outbox
          WHERE workspace_id=$1 AND chat_id=$2 AND creator_user_id=$3 AND sequence>$4 LIMIT 1`, [id, chatId, cache.userId, last])).rowCount;
        return { ...wake, epoch: chat.epoch ?? "0", items: rows.map(status), nextAfter: more ? last! : null, queueRevision };
      }
      return { ...wake, epoch: chat.epoch ?? "0", items: rows.map(status), nextAfter: last && BigInt(last) < BigInt(chat.next_sequence ?? "0") ? last : null, queueRevision };
  }

  async takeBack(id: string, user: AuthedUser, chatId: string, messageId: string): Promise<boolean> {
    return withSystemTx(this.pool, async tx => {
      // Begin and enqueue take the same workspace lock. Keep the receipt and hash for late same-id sends.
      const { previous } = await this.owned(tx, id, user.id, true, messageId);
      if (!previous || previous.chat_id !== chatId || previous.creator_user_id !== user.id) throw notFound();
      if (user.authentication && !await securityStreamAuthority(tx, user))
        throw new HttpError(401, "session_revoked", "Authentication is no longer current");
      if (previous.withdrawn) return true;
      const result = await tx.query(`UPDATE cloud_v2_prompt_outbox p SET state='cancelled',cancel_requested=true,
        cancel_cause='user',withdrawn=true,payload=NULL,payload_bytes=0,terminal_at=clock_timestamp(),updated_at=clock_timestamp()
        WHERE workspace_id=$1 AND chat_id=$2 AND user_message_id=$3 AND creator_user_id=$4 AND ${CAN_TAKE_BACK}`,
        [id, chatId, messageId, user.id]);
      if (!result.rowCount) return false;
      await notify(tx, id);
      return true;
    });
  }

  /** `by`: an agent's own stop leaves the chat open to agents, and isn't shown as the person's. */
  async stop(id: string, userId: string, chatId: string, throughEpoch: string, authority?: AuthedUser, by: "person" | "agent" = "person",
    /** Runs under the workspace's lock: no message can come between it and the stop. */
    first?: (tx: Tx) => Promise<void>, target?: { expectedSequence: string; expectedUserMessageId: string }
  ): Promise<StopReply> {
    let alreadyStopped = false;
    const reply = await withSystemTx<StopReply>(this.pool, async tx => {
      await this.owned(tx, id, userId, true);
      if (target) {
        // Pull lets a steer or an edit overtake a running message. A later completed receipt therefore
        // still belongs to that turn, even after compaction removes its payload. A retained turn
        // context also keeps its completed opening and any follow-ups stoppable until retirement.
        const current = (await tx.query<{ epoch: string; next_sequence: string; user_message_id: string | null;
          target_epoch: string | null; sequence: string | null }>(`SELECT c.epoch::text,c.next_sequence::text,
          target.user_message_id,target.epoch::text AS target_epoch,
          (SELECT p.sequence::text FROM cloud_v2_prompt_outbox p
           WHERE p.workspace_id=c.workspace_id AND p.chat_id=c.chat_id AND p.epoch=c.epoch
             AND NOT p.cancel_requested AND (p.state IN ${PENDING} OR p.state='completed')
             AND p.sequence>=coalesce((
               SELECT q.sequence FROM cloud_v2_prompt_outbox q
               WHERE q.workspace_id=c.workspace_id AND q.chat_id=c.chat_id AND q.epoch=c.epoch
                 AND q.state IN ${PENDING} AND NOT q.cancel_requested
               ORDER BY q.sequence DESC LIMIT 1),opening.sequence)
           ORDER BY p.sequence DESC LIMIT 1) AS sequence
          FROM cloud_v2_prompt_chats c
          LEFT JOIN cloud_v2_prompt_outbox target ON target.workspace_id=c.workspace_id AND target.chat_id=c.chat_id AND target.sequence=$3
          LEFT JOIN cloud_v2_execution_contexts e ON e.id=c.active_context_id AND e.workspace_id=c.workspace_id AND e.chat_id=c.chat_id
            AND e.chat_epoch=c.epoch AND e.kind='turn' AND e.state='active'
          LEFT JOIN cloud_v2_prompt_outbox opening ON opening.workspace_id=c.workspace_id AND opening.user_message_id=e.user_message_id
            AND opening.execution_context_id=e.id AND opening.epoch=c.epoch AND opening.state='completed'
          WHERE c.workspace_id=$1 AND c.chat_id=$2`, [id, chatId, target.expectedSequence])).rows[0];
        const epoch = current?.epoch ?? "0";
        // A deleted and restored chat can reuse both the epoch and the sequence.
        const replaced = current?.user_message_id != null && target.expectedUserMessageId !== current.user_message_id;
        if (replaced || (current?.sequence && BigInt(current.sequence) > BigInt(target.expectedSequence)))
          return { chatId, epoch, result: "newer_turn" };
        // An earlier Stop won. Let stopChat record a person's Stop only on the same receipt,
        // with no intervening send. Its old-epoch path never advances the epoch again.
        alreadyStopped = BigInt(throughEpoch) < BigInt(epoch) && current?.target_epoch === throughEpoch &&
          current.next_sequence === target.expectedSequence;
        if (!alreadyStopped && (throughEpoch !== epoch || current?.sequence !== target.expectedSequence))
          return { chatId, epoch, result: "already_finished" };
      }
      await first?.(tx);
      if (authority?.authentication && !await securityStreamAuthority(tx, authority))
        throw new HttpError(401, "session_revoked", "Authentication is no longer current");
      return this.stopChat(tx, id, chatId, throughEpoch, by === "person" ? "user" : null,
        by === "person" && authority?.id === userId ? userId : null);
    });
    if (!target || reply.result) return reply;
    return { ...reply, result: alreadyStopped ? "already_finished" : "stopped" };
  }

  /** `byPerson`: the person's Stop reached the machine; it also stops chats by itself. */
  async stopWorker(token: string, bootId: string, input: { chatId: string; throughEpoch: string; expectedSequence?: string | undefined; checkOnly?: boolean | undefined }, byPerson = false) {
    return withSystemTx(this.pool, async tx => {
      const workspace = await this.worker(tx, token, bootId);
      // The same workspace lock serializes submit and Stop. Include accepted prompts
      // even before the worker has received a delivery or published a chat row.
      if (input.expectedSequence !== undefined) {
        // During the first check the answer is still live. Do not advance the
        // epoch or publish a Stop that the worker could pull before it rechecks.
        const chat = (await tx.query<{ epoch: string; next_sequence: string }>(
          "SELECT epoch::text,next_sequence::text FROM cloud_v2_prompt_chats WHERE workspace_id=$1 AND chat_id=$2",
          [workspace.id, input.chatId])).rows[0];
        const changed = input.expectedSequence !== (chat?.next_sequence ?? "0");
        if (input.checkOnly || changed)
          return { chatId: input.chatId, epoch: chat?.epoch ?? "0", ...(changed ? { historyChanged: true } : {}) };
      }
      return this.stopChat(tx, workspace.id, input.chatId, input.throughEpoch, byPerson ? "user" : null);
    });
  }

  /** cause: recorded on what this Stop cancels first. A person's also closes the chat to agents. */
  async stopChat(tx: Tx, id: string, chatId: string, throughEpoch: string, cause: "user" | null = null,
    stoppedByUserId: string | null = null): Promise<{ chatId: string; epoch: string }> {
      const chat = await this.ensureChat(tx, id, chatId);
      if (BigInt(throughEpoch) > BigInt(chat.epoch)) throw new HttpError(409, "prompt_epoch_changed", "Conversation delivery changed");
      if (throughEpoch !== chat.epoch) {
        // Another stop came first. Unless something was sent since, the person's still counts.
        if (cause === "user") await tx.query(`UPDATE cloud_v2_prompt_chats SET stopped_by_person=true WHERE workspace_id=$1 AND chat_id=$2 AND NOT stopped_by_person
          AND NOT EXISTS (SELECT 1 FROM cloud_v2_prompt_outbox WHERE workspace_id=$1 AND chat_id=$2 AND epoch>$3)`, [id, chatId, throughEpoch]);
        return { chatId, epoch: chat.epoch };
      }
      const epoch = (BigInt(chat.epoch) + 1n).toString();
      await tx.query("UPDATE cloud_v2_prompt_chats SET epoch=$3,stopped_by_person=stopped_by_person OR $4 WHERE workspace_id=$1 AND chat_id=$2", [id, chatId, epoch, cause === "user"]);
      await tx.query(`UPDATE cloud_v2_prompt_outbox SET cancel_requested=true,
        state=CASE WHEN state IN ('queued','inboxed') THEN 'cancelled' ELSE state END,
        terminal_at=CASE WHEN state IN ('queued','inboxed') THEN clock_timestamp() ELSE terminal_at END,
        cancel_cause=CASE WHEN cancel_requested THEN cancel_cause ELSE $3::text END,
        stopped_by_user_id=CASE WHEN cancel_requested THEN stopped_by_user_id ELSE $4::uuid END,
        updated_at=clock_timestamp() WHERE workspace_id=$1 AND chat_id=$2 AND state IN ${PENDING}`, [id, chatId, cause, stoppedByUserId]);
      // Nor does the chat go on later by itself, when work that it handed elsewhere is over.
      await tx.query("UPDATE agent_handovers SET returns=false WHERE workspace_id=$1 AND chat_id=$2 AND returns AND told_at IS NULL", [id, chatId]);
      await this.execution?.ended(tx, id, chatId);
      await notify(tx, id);
      return { chatId, epoch };
  }

  /** `session` runs first in the pull's own transaction (the route's worker-session read, folded in).
   * `settle`: also report `settled`, true when this read found nothing and nothing it read can become deliverable without a
   * prompt notification: a held list (no lease expiry), a running workspace with no handoff or recovery hold, and no
   * unacknowledged chat edit (a due one is offered again after 30 s, without a notification). */
  async pull(token: string, bootId: string, held?: string[], options?: { chatEdits?: "new" | "due"; settle?: boolean; commands?: boolean },
    session?: (tx: Tx) => Promise<void>): Promise<CloudV2PromptPullReply & { settled?: boolean }> {
    return withSystemTx(this.pool, async tx => {
      await session?.(tx);
      const workspace = await this.worker(tx, token, bootId), id = workspace.id;
      if (workspace.state !== "running") return { prompts: [], stops: [] };
      if (workspace.handoff || workspace.recoveryHeld) return { prompts: [], stops: [] };
      // The old process might have passed a request to its provider. Only an
      // explicit new send can recover it: a new boot is never a replay permit.
      await tx.query(`UPDATE cloud_v2_prompt_outbox SET state=CASE WHEN cancel_requested THEN 'cancelled' ELSE 'interrupted' END,
        terminal_at=clock_timestamp(),updated_at=clock_timestamp()
        WHERE workspace_id=$1 AND state IN ('dispatching','accepted') AND worker_boot_id IS DISTINCT FROM $2`, [id, bootId]);
      const result = await tx.query<CloudV2PromptPullReply>(`WITH candidates AS (
        SELECT p.user_message_id,p.payload_bytes,p.created_at,p.chat_id,p.sequence FROM cloud_v2_prompt_outbox p
        JOIN cloud_v2_prompt_chats c USING(workspace_id,chat_id)
        WHERE p.workspace_id=$1 AND p.state IN ('queued','inboxed') AND p.epoch=c.epoch AND p.access_epoch=$2
          AND NOT p.cancel_requested AND p.payload IS NOT NULL
          AND ($5::text[] IS NOT NULL AND NOT p.user_message_id=ANY($5::text[]) OR $5::text[] IS NULL
            AND (p.worker_boot_id IS DISTINCT FROM $3 OR p.lease_until IS NULL OR p.lease_until<=clock_timestamp()))
          AND NOT EXISTS (SELECT 1 FROM cloud_v2_prompt_outbox older WHERE older.workspace_id=p.workspace_id
            AND older.chat_id=p.chat_id AND older.sequence<p.sequence AND older.state IN ${PENDING}
            -- A live edit can retire a running answer. Keep the same sender and FIFO guards as steering.
            AND ((p.payload->>'mode' IS DISTINCT FROM 'steer' AND p.user_message_id NOT LIKE 'edit-v1-%') OR older.state IN ('queued','inboxed')
              OR $7 AND older.creator_user_id<>p.creator_user_id))
        ORDER BY p.created_at,p.chat_id,p.sequence LIMIT 16),
        bounded AS (SELECT user_message_id,sum(payload_bytes) OVER (ORDER BY created_at,chat_id,sequence) AS bytes FROM candidates),
        delivered AS (UPDATE cloud_v2_prompt_outbox p SET
          delivery_id=CASE WHEN p.worker_boot_id=$3 AND p.delivery_id IS NOT NULL THEN p.delivery_id ELSE gen_random_uuid() END,
          worker_boot_id=$3,lease_until=clock_timestamp()+make_interval(secs=>$6::double precision/1000),updated_at=clock_timestamp()
          FROM bounded b WHERE p.workspace_id=$1 AND p.user_message_id=b.user_message_id AND b.bytes<=$4
          RETURNING p.receipt,p.payload,p.delivery_id,p.created_at,p.chat_id,p.sequence,p.session_name,p.creator_user_id,
            -- A private parent records owner input at enqueue. Delayed
            -- follow-ups must not restart its machine activity clock.
            (p.created_by_session_id IS NULL AND p.sender_credential_kind IS NULL AND NOT $8::boolean) AS person_activity)
        SELECT coalesce((SELECT jsonb_agg(jsonb_build_object('receipt',receipt,'payload',payload,'deliveryId',delivery_id)
          || CASE WHEN session_name IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('sessionName',session_name) END
          || CASE WHEN person_activity THEN '{}'::jsonb ELSE jsonb_build_object('personActivity',false) END
          -- senderName: 100 characters stays within the contract's 200 UTF-16 units.
          || CASE WHEN $7 THEN jsonb_build_object('senderUserId',creator_user_id) || coalesce((SELECT jsonb_build_object('senderName',left(name,100))
            FROM (SELECT coalesce(nullif(btrim(u.display_name),''),nullif(split_part(u.email::text,'@',1),'')) AS name FROM users u
              WHERE u.id=creator_user_id) sender WHERE name IS NOT NULL),'{}'::jsonb) ELSE '{}'::jsonb END
          ORDER BY created_at,chat_id,sequence) FROM delivered),'[]'::jsonb) AS prompts,
          coalesce((SELECT jsonb_agg(jsonb_build_object('chatId',chat_id,'epoch',epoch) ORDER BY chat_id)
            FROM (SELECT chat_id,epoch::text FROM cloud_v2_prompt_chats
              WHERE workspace_id=$1 AND stop_acked_epoch<epoch ORDER BY chat_id LIMIT 128) pending_stops),'[]'::jsonb) AS stops`,
        [id, workspace.access_epoch, bootId, this.limits.readBytes, held ?? null, this.limits.leaseMs, workspace.execution_mode === "active", !!workspace.bot_parent]);
      const reply = result.rows[0]!;
      if (reply.prompts.length) await this.organizationLimits?.ask(tx, workspace.org_id, "pull");
      const mode = options?.chatEdits === "due" || reply.prompts.length || reply.stops.length ? "due" : "new";
      const chatEdits = options?.chatEdits ? await offerCloudChatEdits(tx, id, bootId, mode) : undefined;
      const settled = !!options?.settle && held !== undefined && !reply.prompts.length && !reply.stops.length && !chatEdits?.length &&
        !(options.chatEdits && (await tx.query("SELECT 1 FROM cloud_v2_chat_edits WHERE workspace_id=$1 AND version>acknowledged_version LIMIT 1", [id])).rowCount);
      const commands = options?.commands === true && await workspaceCommandWaits(tx, id);
      return { ...reply, ...(chatEdits ? { chatEdits } : {}), ...(commands ? { commands } : {}), ...(settled ? { settled } : {}) };
    });
  }

  private row(workspace: WorkerSnapshot): Row {
    const row = workspace.prompt;
    if (!row) throw new HttpError(404, "prompt_not_found", "Saved message not found");
    return row;
  }

  async ack(token: string, bootId: string, input: { userMessageId: string; deliveryId: string; declinedDispatchId?: string | undefined }): Promise<{ state: CloudV2PromptState }> {
    return withSystemTx(this.pool, async tx => {
      const workspace = await this.worker(tx, token, bootId, input.userMessageId), row = this.row(workspace);
      if (terminal(row.state)) return { state: row.state };
      const declined = input.declinedDispatchId;
      // Taken back already, and its delivery is named after the declined dispatch: the answer was lost.
      if (declined && row.worker_boot_id === bootId && row.delivery_id === declined) return { state: row.state };
      if (row.worker_boot_id !== bootId || row.delivery_id !== input.deliveryId) throw conflict();
      // A steer that no turn has, or that is still linked to the one that declined it. One that began as a turn of its own stays.
      if (declined && !row.cancel_requested && (!row.dispatch_id || row.state === "dispatching" && row.dispatch_id === declined &&
          !!row.execution_parent_context_id && row.payload?.mode === "steer"))
        return { state: await returnSteer(tx, workspace.id, input.userMessageId, declined) };
      if (row.state === "queued") await tx.query(`UPDATE cloud_v2_prompt_outbox SET state='inboxed',updated_at=clock_timestamp()
        WHERE workspace_id=$1 AND user_message_id=$2`, [workspace.id, input.userMessageId]);
      return { state: row.state === "queued" ? "inboxed" : row.state };
    });
  }

  /** refuseActive: throw ExecutionActive, before any write, when the locked workspace is in active execution mode.
   * acknowledges: the worker advertised prompt-begin-ack-v1, so this begin also acknowledges a queued delivery of its own. */
  async begin(token: string, bootId: string, input: { userMessageId: string; deliveryId: string; dispatchId: string },
    options?: { refuseActive?: boolean; acknowledges?: boolean }): Promise<{ dispatch: boolean; state: CloudV2PromptState }> {
    return withSystemTx(this.pool, async tx => {
      const workspace = await this.worker(tx, token, bootId, input.userMessageId);
      if (options?.refuseActive && workspace.execution_mode === "active") throw new ExecutionActive();
      const row = this.row(workspace);
      assertRecoveryTurnReady(workspace.recoveryHeld);
      if (terminal(row.state)) return { dispatch: false, state: row.state };
      if (workspace.chatDeleted) throw new HttpError(409, "conversation_deleted", "This conversation was deleted");
      const chat = workspace.chatEpoch === null ? await this.ensureChat(tx, workspace.id, row.chat_id) : { epoch: workspace.chatEpoch };
      if (row.cancel_requested || row.epoch !== chat.epoch || row.access_epoch !== workspace.access_epoch || workspace.state !== "running")
        return { dispatch: false, state: "cancelled" };
      if (row.worker_boot_id !== bootId || row.delivery_id !== input.deliveryId) throw conflict();
      if (row.state === "dispatching" || row.state === "accepted") {
        if (row.dispatch_id !== input.dispatchId) throw conflict();
        return { dispatch: true, state: row.state };
      }
      if (row.state !== "inboxed" && !(options?.acknowledges && row.state === "queued"))
        throw new HttpError(409, "prompt_inbox_required", "Persist the message before dispatch");
      await tx.query(`UPDATE cloud_v2_prompt_outbox SET state='dispatching',dispatch_id=$3,begun_at=coalesce(begun_at,clock_timestamp()),updated_at=clock_timestamp()
        WHERE workspace_id=$1 AND user_message_id=$2`, [workspace.id, input.userMessageId, input.dispatchId]);
      return { dispatch: true, state: "dispatching" };
    });
  }

  async outcome(token: string, bootId: string, input: CloudV2PromptOutcomeInput, retiresBackground = false, completed?: (bot: BotCompletion) => void): Promise<{ state: CloudV2PromptState }> {
    return withSystemTx(this.pool, tx => this.outcomeIn(tx, token, bootId, input, retiresBackground, completed));
  }

  /** turn-events-v1: the same outcome inside the caller's transaction (a history batch). */
  async outcomeIn(tx: Tx, token: string, bootId: string, input: CloudV2PromptOutcomeInput, retiresBackground = false, completed?: (bot: BotCompletion) => void): Promise<{ state: CloudV2PromptState }> {
    {
      const workspace = await this.worker(tx, token, bootId, input.userMessageId, input.state !== "accepted"), row = this.row(workspace);
      // The current process may repair a saved terminal result from its old
      // boot. That is evidence from disk, never permission to call a provider.
      if (row.dispatch_id) {
        if (row.dispatch_id !== input.dispatchId) throw conflict();
        if (input.state === "accepted" && (row.worker_boot_id !== bootId || row.state === "interrupted")) throw conflict();
      } else if (row.worker_boot_id !== bootId || row.delivery_id !== input.deliveryId || input.state === "accepted") throw conflict();
      // Record an intent only. The caller may advance after the whole transaction
      // commits, including the retry of a lost acknowledgement.
      if (!workspace.expiredBot && workspace.bot_parent?.chatId === row.chat_id && input.state === "completed" && !row.cancel_requested &&
          row.worker_boot_id === bootId && (!terminal(row.state) || row.state === "completed"))
        completed?.({ id: workspace.bot_parent.id, org: workspace.org_id, user: row.creator_user_id,
          workspace: workspace.id, boot: bootId, messageId: row.user_message_id });
      if (workspace.expiredBot && input.state === "completed") {
        // A lost acknowledgement can replay after renewal. Cancel the continuation,
        // keeping the delivered answer and the owner's queued message intact.
        await tx.query("UPDATE cloud_v2_prompt_outbox SET cancel_requested=true WHERE workspace_id=$1 AND user_message_id=$2 AND NOT cancel_requested",
          [workspace.id, row.user_message_id]);
      }
      if (row.state === "accepted" && input.state === "accepted" || terminal(row.state) && row.state !== "interrupted") return { state: row.state };
      await tx.query(`UPDATE cloud_v2_prompt_outbox SET state=$3,updated_at=clock_timestamp(),
        terminal_at=CASE WHEN $3='accepted' THEN NULL ELSE clock_timestamp() END,
        model_overloaded=CASE WHEN $3='failed' AND $4 AND begun_at IS NOT NULL AND NOT cancel_requested THEN true END,
        bot_failure_reason=CASE WHEN $3='failed' AND $5 AND begun_at IS NOT NULL AND NOT cancel_requested THEN 'auth-required' END
        WHERE workspace_id=$1 AND user_message_id=$2`, [workspace.id, input.userMessageId, input.state, input.modelOverloaded === true,
        workspace.bot_parent?.chatId === row.chat_id && !!row.dispatch_id && input.botFailureReason === "auth-required"]);
      // A capable worker retires the lease when the driver and any remaining background work actually stop.
      if (input.state !== "accepted" && !(retiresBackground && row.worker_boot_id === bootId && input.state === "completed"))
        await this.execution?.ended(tx, workspace.id, row.chat_id, row.user_message_id);
      // A finished turn releases only the messages queued behind it in its chat (pull offers one turn per chat). With
      // none, a wake would cost the worker an empty pull and a fresh long poll, for nothing. Results of work that the chat
      // handed elsewhere wait for that turn's end too (handover-results.ts).
      if (input.state !== "accepted") {
        const { queued, over } = (await tx.query<{ queued: boolean; over: boolean }>(`SELECT EXISTS (SELECT 1 FROM cloud_v2_prompt_outbox WHERE workspace_id=$1 AND chat_id=$2
            AND state IN ('queued','inboxed') AND user_message_id<>$3) AS queued,
          EXISTS (SELECT 1 FROM agent_handovers WHERE workspace_id=$1 AND chat_id=$2 AND returns AND told_at IS NULL AND ended_at IS NOT NULL) AS over`,
        [workspace.id, row.chat_id, row.user_message_id])).rows[0]!;
        if (queued) await notify(tx, workspace.id);
        else if (over) await tx.query("SELECT pg_notify('zeros_agent_handover',$1)", [workspace.id]);
      }
      return { state: input.state };
    }
  }

  async ackStop(token: string, bootId: string, input: { chatId: string; epoch: string }): Promise<void> {
    await withSystemTx(this.pool, async tx => {
      const workspace = await this.worker(tx, token, bootId);
      await tx.query(`UPDATE cloud_v2_prompt_chats SET stop_acked_epoch=greatest(stop_acked_epoch,$3::bigint)
        WHERE workspace_id=$1 AND chat_id=$2 AND epoch>=$3`, [workspace.id, input.chatId, input.epoch]);
    });
  }

  /** Called by lifecycle, not a VM poll. Only previously committed explicit
   * work may wake a VM after its in-progress stop has actually finished. */
  async wakePending(): Promise<void> {
    await withSystemTx(this.pool, async tx => {
      const pending = cloudV2PromptWakePending(this.previewBotHomes);
      // Locked first, so that the update below sees what a Stop in the same moment has just cancelled.
      const { rows } = await tx.query<{ id: string; org_id: string }>(`SELECT w.id,w.org_id FROM cloud_v2_workspaces w WHERE ${pending.text} ORDER BY w.id FOR UPDATE OF w`);
      await this.organizationLimits?.askWaking(tx, rows.map(row => row.org_id));
      if (rows.length) await tx.query(`WITH woke AS (
      UPDATE cloud_v2_workspaces w SET state='starting',attempts=0,next_attempt_at=NULL,
        worker_token_hash=NULL,worker_boot_id=NULL,archived_at=NULL,updated_at=clock_timestamp(),
        execution_initiator_user_id=CASE WHEN execution_mode='active' THEN (SELECT p.creator_user_id FROM cloud_v2_prompt_outbox p
          WHERE p.workspace_id=w.id AND p.wake_after_stop AND p.state IN ('queued','inboxed') AND p.access_epoch=w.access_epoch AND NOT p.cancel_requested ORDER BY p.created_at,p.user_message_id LIMIT 1) ELSE execution_initiator_user_id END,
        execution_intent_id=CASE WHEN execution_mode='active' THEN gen_random_uuid() ELSE execution_intent_id END,
        execution_intent_authority=CASE WHEN execution_mode='active' THEN (SELECT p.execution_authority FROM cloud_v2_prompt_outbox p
          WHERE p.workspace_id=w.id AND p.wake_after_stop AND p.state IN ('queued','inboxed') AND p.access_epoch=w.access_epoch AND NOT p.cancel_requested
          ORDER BY p.created_at,p.user_message_id LIMIT 1) ELSE execution_intent_authority END
        WHERE w.id=ANY($1::uuid[]) AND ${pending.text}
        RETURNING w.id)
      UPDATE cloud_v2_prompt_outbox SET wake_after_stop=false WHERE workspace_id IN (SELECT id FROM woke) AND wake_after_stop`, [rows.map(row => row.id)]);
    });
  }

  /** Compaction retains the hash/receipt until erasure. Never forget a message
   * ID and thereby turn a late HTTP retry into a fresh provider execution. */
  async prune(): Promise<void> {
    // Different outbox rows share a per-chat revision. Take their workspace
    // fences first, and let foreground work keep every lock it already owns.
    await withSystemTx(this.pool, tx => tx.query(`WITH candidates AS MATERIALIZED (
      SELECT p.workspace_id,p.user_message_id FROM cloud_v2_prompt_outbox p WHERE ${TEXT_EXPIRED} ORDER BY p.terminal_at LIMIT 1000),
      workspaces AS MATERIALIZED (SELECT w.id FROM cloud_v2_workspaces w
        WHERE w.id IN (SELECT workspace_id FROM candidates) ORDER BY w.id FOR UPDATE OF w SKIP LOCKED)
      UPDATE cloud_v2_prompt_outbox p SET payload=NULL,payload_bytes=0
      FROM workspaces w WHERE p.workspace_id=w.id AND (p.workspace_id,p.user_message_id) IN (SELECT workspace_id,user_message_id FROM candidates)
        AND ${TEXT_EXPIRED}`));
  }
}
