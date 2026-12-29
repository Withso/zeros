// Native-ID mirror reads. Keep the window rules in parity with the worker's
// sessions/chat-history.ts; the CP deploys without that package at runtime.
import { createHash } from "node:crypto";
import { z } from "zod";
import type { AuthedUser } from "../auth.js";
import type { LocalDeviceBinding } from "./local-commands/contract.js";
import { HttpError } from "../authz.js";
import type { Tx } from "../db.js";
import { CloudV2HistoryStateSchema, type CloudV2HistoryState, type CloudV2MessageRow } from "./contract.js";
import type { CloudV2Store } from "./store.js";
import { MessageSearchError } from "./message-search.js";
import { AGENT_HANDOVER_OVER_ACTION } from "../remote-hosts/handover-contract.js";

export type MessageSenders = Record<string, { userId: string } | null>;
export type MessageWindow = { messages: CloudV2MessageRow[]; turnOpening?: CloudV2MessageRow; historyState?: CloudV2HistoryState; senders?: MessageSenders };
export type WindowOptions = { limit?: number; before?: number; beforeMsgId?: string; includeSenders?: boolean; includeResults?: boolean };
type Row = { interaction_result?: Pick<CloudV2MessageRow, "result" | "permission"> | null; ord: string; msg_id: string; kind: string; payload: string; created_at_ms: string };
const columns = "ord, msg_id, kind, payload, created_at_ms, interaction_result";
export const persisted = (row: Row, includeResults = false): CloudV2MessageRow => ({
  ...(includeResults && row.interaction_result ? row.interaction_result : {}), msgId: row.msg_id, kind: row.kind, payload: row.payload, createdAt: Number(row.created_at_ms) });
export const isUserMessage = (row: Pick<Row, "kind" | "payload">, openingOnly = false): boolean => {
  if (row.kind !== "text") return false;
  try { const value = JSON.parse(row.payload); return value?.role === "user" && (!openingOnly || value.steeredTurnId == null); }
  catch { return false; }
};

export async function mirrorMessageWindow(tx: Tx, workspaceId: string, chatId: string, options: WindowOptions): Promise<MessageWindow> {
  const saved = await tx.query<{ state: unknown }>("SELECT row->'historyState' AS state FROM cloud_v2_chats WHERE workspace_id=$1 AND chat_id=$2 AND deleted_at IS NULL", [workspaceId, chatId]);
  const parsed = CloudV2HistoryStateSchema.safeParse(saved.rows[0]?.state);
  const state = parsed.success ? { historyState: parsed.data } : {};
  const result = { ...await mirrorMessageRows(tx, workspaceId, chatId, options), ...state };
  if (!options.includeSenders) return result;
  const ids = [...result.messages, ...(result.turnOpening ? [result.turnOpening] : [])].filter(row => isUserMessage(row)).map(row => row.msgId);
  return { ...result, senders: await mirrorMessageSenders(tx, workspaceId, chatId, ids) };
}

export async function mirrorMessageSenders(tx: Tx, workspaceId: string, chatId: string, ids: string[]): Promise<MessageSenders> {
  // Receipts precede worker mirroring and outlive prompt payload compaction.
  // No receipt means unknown; payloads and the current Creator cannot fill it.
  const keys = [...new Set(ids)];
  const readable = chatId.includes("\0") ? [] : keys.filter(id => !id.includes("\0"));
  const rows = readable.length ? (await tx.query<{ user_message_id: string; creator_user_id: string }>(
    `SELECT user_message_id,creator_user_id FROM cloud_v2_prompt_outbox
     WHERE workspace_id=$1 AND chat_id=$2 AND user_message_id=ANY($3::text[])`, [workspaceId, chatId, readable])).rows : [];
  const senders = new Map(rows.map(row => [row.user_message_id, { userId: row.creator_user_id }]));
  return Object.fromEntries(keys.map(id => [id, senders.get(id) ?? null]));
}

async function mirrorMessageRows(tx: Tx, workspaceId: string, chatId: string, options: WindowOptions): Promise<MessageWindow> {
  const limit = options.limit ?? 200;
  const cap = Number.isFinite(limit) ? limit < 0 ? 1000 : Math.min(1000, Math.floor(limit)) : 200;
  if (!cap) return { messages: [] };
  let before: string | undefined;
  const paged = options.beforeMsgId !== undefined || Boolean(options.before);
  if (options.beforeMsgId !== undefined) {
    before = (await tx.query<{ ord: string }>(
      "SELECT ord FROM cloud_v2_messages WHERE workspace_id=$1 AND chat_id=$2 AND msg_id=$3",
      [workspaceId, chatId, options.beforeMsgId])).rows[0]?.ord;
    if (!before) return { messages: [] };
  } else if (options.before) {
    if (options.before <= 1) return { messages: [] };
    // Worker ordinals are per-chat positions, not the mirror's global identity
    // sequence (which also has gaps after upserts).
    before = (await tx.query<{ ord: string }>(
      "SELECT ord FROM cloud_v2_messages WHERE workspace_id=$1 AND chat_id=$2 ORDER BY ord OFFSET $3 LIMIT 1",
      [workspaceId, chatId, Math.min(Number.MAX_SAFE_INTEGER, Math.ceil(options.before) - 1)])).rows[0]?.ord;
  }
  const newest = async (count: number, cursor?: string) => (await tx.query<Row>(
    `SELECT ${columns} FROM cloud_v2_messages WHERE workspace_id=$1 AND chat_id=$2
     ${cursor ? "AND ord<$4" : ""} ORDER BY ord DESC LIMIT $3`, [workspaceId, chatId, count, ...(cursor ? [cursor] : [])])).rows;
  const rows = await newest(cap, before);
  let oldest = rows.at(-1);
  if (!paged && oldest && !isUserMessage(oldest) && rows.length < 1000) {
    const extra = await newest(1000 - rows.length, oldest.ord);
    let opening = extra.findIndex(row => isUserMessage(row, true));
    if (opening < 0) opening = extra.findIndex(row => isUserMessage(row));
    if (opening >= 0) rows.push(...extra.slice(0, opening + 1));
    oldest = rows.at(-1);
  }
  const result: MessageWindow = { messages: rows.map(row => persisted(row, options.includeResults)).reverse() };
  if (!paged && oldest && !isUserMessage(oldest)) {
    // A turn larger than the 1,000-row budget keeps a separate opening.
    const opening = await mirrorTurnOpening(tx, workspaceId, chatId, oldest.ord);
    if (opening) result.turnOpening = opening;
  }
  return result;
}

export async function mirrorTurnOpening(tx: Tx, workspaceId: string, chatId: string, before: string): Promise<CloudV2MessageRow | undefined> {
  for (const openingOnly of [true, false]) {
    let cursor = before;
    let limit = 1;
    for (;;) {
      // Native JSON can exceed jsonb's Unicode or numeric domain. Keep those
      // candidates opaque; after the one-row fast path, classify them in batches
      // so exceptional non-user rows do not each cost a database round trip.
      const { rows } = await tx.query<Row>(
        `SELECT ${columns} FROM cloud_v2_messages WHERE workspace_id=$1 AND chat_id=$2 AND ord<$3 AND kind='text'
         AND CASE WHEN pg_input_is_valid(payload,'jsonb') THEN
           payload::jsonb->>'role'='user' ${openingOnly ? "AND payload::jsonb->>'steeredTurnId' IS NULL" : ""}
         ELSE payload IS JSON OBJECT END
         ORDER BY ord DESC LIMIT $4`, [workspaceId, chatId, cursor, limit]);
      const anchor = rows.find(row => isUserMessage(row, openingOnly));
      if (anchor) return persisted(anchor);
      if (rows.length < limit) break;
      cursor = rows.at(-1)!.ord;
      limit = 128;
    }
  }
}

/** Parity with the Local engine's listChatPromptIndex (desktop db/messages.ts): the same rows, cap and text length. */
export const PROMPT_INDEX_MAX_ROWS = 2000;
export const PROMPT_INDEX_TEXT_CHARS = 200;
export type PromptIndexEntry = { msgId: string; text: string; createdAt: number };

/** Every prompt the desktop's checkpoint rail lists, oldest-first, as id, time and opening text. Only rows naming
 * "user" are parsed, so long agent output is not. Rows whose native JSON jsonb cannot hold are skipped; they still
 * show once their page is loaded. */
export async function mirrorPromptIndex(tx: Tx, workspaceId: string, chatId: string): Promise<{ prompts: PromptIndexEntry[] }> {
  const { rows } = await tx.query<{ msg_id: string; created_at_ms: string; text: string | null }>(
    `SELECT msg_id, created_at_ms, left(p->>'text', $3) AS text FROM (
       SELECT ord, msg_id, created_at_ms, CASE WHEN pg_input_is_valid(payload,'jsonb') THEN payload::jsonb END AS p
       FROM cloud_v2_messages WHERE workspace_id=$1 AND chat_id=$2 AND kind='text' AND strpos(payload,'"user"')>0) m
     WHERE p->>'role'='user' AND jsonb_typeof(p->'localNote') IS DISTINCT FROM 'object'
       AND (p->'resumeBoundary') IS DISTINCT FROM 'true'::jsonb AND p->>'autoAction' IS DISTINCT FROM $5
     ORDER BY ord DESC LIMIT $4`, [workspaceId, chatId, PROMPT_INDEX_TEXT_CHARS, PROMPT_INDEX_MAX_ROWS, AGENT_HANDOVER_OVER_ACTION]);
  return { prompts: rows.reverse().map(row => ({ msgId: row.msg_id, text: row.text ?? "", createdAt: Number(row.created_at_ms) })) };
}

export const HISTORY_OPS = ["chats.list", "messages.window", "messages.windowOlder", "messages.search", "messages.range", "messages.since",
  "messages.prompts"] as const;
const HistorySchema = z.object({ op: z.enum(HISTORY_OPS), params: z.record(z.string(), z.unknown()).default({}) }).strict();
const SharingHistorySchema = HistorySchema.extend({ op: z.enum([...HISTORY_OPS, "messages.senders"]) });
const id = z.string().min(1).max(256);
const cacheId = id.refine(value => !value.includes("\0"));
const counter = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const RangeSchema = z.object({ chatId: cacheId, fromIndex: counter, toIndex: counter }).strict()
  .refine(value => value.fromIndex <= value.toIndex && value.toIndex - value.fromIndex <= 500);
const TailSchema = z.object({ chatId: cacheId, tail: z.number().int().min(1).max(500) }).strict();
const SinceSchema = z.object({ chatId: cacheId, revision: counter }).strict();
const SendersSchema = z.object({ chatId: id, userMessageIds: z.array(id).min(1).max(200) }).strict();
export type HistoryDesktop = { user: AuthedUser; device: LocalDeviceBinding };

// This projection cannot admit a read. Both HTTP routes retain their final
// session and workspace check after the list and its registration are read.
export async function mirrorTranscriptOwner(tx: Tx, workspaceId: string, { user, device }: HistoryDesktop) {
  const { rows: [row] } = await tx.query<{
    org_id: string; is_personal: boolean; project_id: string; repository_id: string; revision: unknown;
  }>(`SELECT w.org_id, o.is_personal, w.project_id, r.repository_id,
      jsonb_build_array(w.access_epoch::text, w.creator_revision::text, m.role, m.created_at,
        m.authorization_revision::text, o.authorization_revision::text) revision
    FROM cloud_v2_workspaces w JOIN organizations o ON o.id=w.org_id
    JOIN organization_members m ON m.org_id=w.org_id AND m.user_id=$2
    JOIN cloud_v2_workspace_repositories r ON r.workspace_id=w.id AND r.position=0 AND r.repository=w.repository
    JOIN local_command_devices d ON d.user_id=m.user_id AND d.provider_session_id=$3
    JOIN auth_sessions s ON s.user_id=d.user_id AND s.provider='workos' AND s.provider_session_id=d.provider_session_id
    WHERE w.id=$1 AND w.project_id IS NOT NULL AND r.repository_id IS NOT NULL AND w.bot_parent IS NULL
      AND NOT EXISTS (SELECT 1 FROM cloud_v2_workspace_repositories WHERE workspace_id=w.id AND position>0)
      AND s.client_kind='desktop' AND s.status='active' AND d.revoked_at IS NULL
      AND d.device_id=$4 AND d.registration_id=$5 AND d.instance_id=$6`,
    [workspaceId,user.id,user.authentication.sessionId,device.deviceId,device.registrationId,device.instanceId]);
  if (!row) return undefined;
  const accessRevision = createHash("sha256").update(JSON.stringify([
    row.revision, user.accountRevision, device.registrationId, device.instanceId,
  ])).digest("hex");
  return { accountId: user.id, deviceId: device.deviceId, owner: row.is_personal ? "personal" : "organization",
    ownerId: row.org_id, projectId: row.project_id, repositoryId: row.repository_id, workspaceId, accessRevision };
}

export type HistoryStore = Pick<CloudV2Store, "listChats" | "messageWindow" | "searchMessages" | "messageRange" | "messageSince">
  & Partial<Pick<CloudV2Store, "messageTail" | "promptIndex">>;
/** `tailRange` (CLOUD_V2_HISTORY_TAIL_RANGE): messages.range also answers `{ chatId, tail }`. Off, that shape is an
 * invalid range, as on older control planes, which desktops treat as "fill with a probe and a page". */
type HistoryOptions = { includeResults?: boolean; contextCompact?: boolean; includeSenders?: boolean; includeClosedAt?: boolean; tailRange?: boolean; desktop?: () => HistoryDesktop | undefined };
export async function readCloudV2SharingHistory(store: HistoryStore & Pick<CloudV2Store, "messageSenders">,
  workspaceId: string, request: unknown, options: Pick<HistoryOptions, "tailRange" | "desktop" | "includeClosedAt" | "includeResults" | "contextCompact"> = {}): Promise<unknown> {
  const parsed = SharingHistorySchema.safeParse(request);
  if (!parsed.success) throw new HttpError(400, "invalid_request", "Unsupported history read");
  const { op, params } = parsed.data;
  if (op === "messages.senders") {
    const lookup = SendersSchema.safeParse(params);
    if (!lookup.success) throw new HttpError(400, "invalid_request", "Invalid sender lookup");
    return { senders: await store.messageSenders(workspaceId, lookup.data.chatId, lookup.data.userMessageIds) };
  }
  return readCloudV2History(store, workspaceId, parsed.data, { ...options, includeSenders: true });
}

// Project the provider's explicit terminal signal only. Token counts, maximum
// output, retries, and error text do not say the input filled the context.
function contextRow(row: CloudV2MessageRow) {
  if (row.kind !== "text" && row.kind !== "error_notice") return row;
  try {
    const value = JSON.parse(row.payload);
    const full = row.kind === "text"
      ? value?.role === "user" && value.turnSummary?.stopReason === "prompt_too_long" && value.turnSummary.status !== "cancelled"
      : value?.severity === "error" && value.recoverable !== true && !value.parentToolId &&
        typeof value.turnFailure?.turnId === "string" && value.turnFailure.turnId.length > 0 &&
        ["contextWindowExceeded", "context_length_exceeded", "prompt_too_long"].includes(value.code);
    if (full) return { ...row, contextFull: true as const };
  } catch { /* A damaged row keeps its original representation. */ }
  return row;
}

export async function readCloudV2History(store: HistoryStore,
  workspaceId: string, request: unknown, { desktop, contextCompact, ...options }: HistoryOptions = {}): Promise<unknown> {
  const page = async (read: Promise<MessageWindow | import("./history-cache.js").HistoryRange | import("./history-cache.js").HistoryDelta>) => {
    const value = await read;
    if (!contextCompact) return value;
    const opening = "turnOpening" in value && value.turnOpening ? { turnOpening: contextRow(value.turnOpening) } : {};
    if ("messages" in value) return { ...value, ...opening, messages: value.messages.map(contextRow) };
    return "rows" in value ? { ...value, ...opening, rows: value.rows.map(contextRow) } : value;
  };
  const parsed = HistorySchema.safeParse(request);
  if (!parsed.success) throw new HttpError(400, "invalid_request", "Unsupported history read");
  const { op, params } = parsed.data;
  if (op === "messages.search") {
    const scope = z.object({ chatId: id.optional(), folder: z.string().min(1).max(4096).optional() }).safeParse(params);
    if (!scope.success) throw new HttpError(400, "invalid_request", "Invalid search scope");
    try { return await store.searchMessages(workspaceId, { query: params.query, limit: params.limit, ...scope.data }); }
    catch (error) {
      if (error instanceof MessageSearchError) throw new HttpError(error.code === "SEARCH_LIMIT" ? 413 : 400, error.code, error.message);
      throw error;
    }
  }
  if (op === "chats.list") {
    const binding = params.transcript === true ? desktop?.() : undefined;
    return store.listChats(workspaceId, !!options.includeSenders, true, binding, options.includeClosedAt);
  }
  if (op === "messages.range") {
    const tail = options.tailRange && store.messageTail ? TailSchema.safeParse(params) : undefined;
    if (tail?.success) return page(store.messageTail!(workspaceId, tail.data.chatId, tail.data.tail, !!options.includeSenders, !!options.includeResults));
    const range = RangeSchema.safeParse(params);
    if (!range.success) throw new HttpError(400, "invalid_request", "Invalid message range");
    return page(store.messageRange(workspaceId, range.data.chatId, range.data.fromIndex, range.data.toIndex, !!options.includeSenders, !!options.includeResults));
  }
  if (op === "messages.since") {
    const since = SinceSchema.safeParse(params);
    if (!since.success) throw new HttpError(400, "invalid_request", "Invalid history revision");
    return page(store.messageSince(workspaceId, since.data.chatId, since.data.revision, !!options.includeSenders, !!options.includeResults));
  }
  const chatId = id.safeParse(params.chatId);
  if (!chatId.success) throw new HttpError(400, "invalid_request", "chatId is required");
  if (op === "messages.prompts") {
    if (!store.promptIndex) throw new HttpError(400, "invalid_request", "Unsupported history read");
    return store.promptIndex(workspaceId, chatId.data);
  }
  const limit = z.number().finite().catch(200).parse(params.limit);
  if (op === "messages.windowOlder") {
    const beforeMsgId = id.safeParse(params.beforeMsgId);
    if (!beforeMsgId.success) throw new HttpError(400, "invalid_request", "beforeMsgId is required");
    return page(store.messageWindow(workspaceId, chatId.data, { limit, beforeMsgId: beforeMsgId.data, ...options }));
  }
  const before = z.number().finite().catch(0).parse(params.before);
  return page(store.messageWindow(workspaceId, chatId.data, { limit, before, ...options }));
}
