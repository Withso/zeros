import { HttpError } from "../authz.js";
import type { Tx } from "../db.js";
import { CloudV2HistoryStateSchema, type CloudV2HistoryState, type CloudV2MessageRow } from "./contract.js";
import { persisted, isUserMessage, mirrorMessageSenders, mirrorTurnOpening, type MessageSenders } from "./history.js";

export type IndexedMessage = CloudV2MessageRow & { index: number };
export type HistoryRange = { revision: number; messageCount: number; fromIndex: number; toIndex: number;
  rows: IndexedMessage[]; historyState?: CloudV2HistoryState; turnOpening?: CloudV2MessageRow; senders?: MessageSenders };
export type HistoryDelta = { resync: true; revision: number; messageCount: number }
  | { resync: false; fromRevision: number; revision: number; messageCount: number; rows: IndexedMessage[]; historyState?: CloudV2HistoryState; senders?: MessageSenders };
type Message = { interaction_result?: Pick<CloudV2MessageRow, "result" | "permission"> | null; ord: string; msg_id: string; kind: string; payload: string; created_at_ms: string };
const indexed = (row: Message, index: number, includeResults: boolean): IndexedMessage => ({ index, ...persisted(row, includeResults) });

export function cacheCounter(value: string): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0) throw new HttpError(503, "history_unavailable", "History is temporarily unavailable");
  return number;
}

/**
 * Every read counts the chat's rows up to one more than this and checks its stored count against them: exactly for a
 * chat of at most this many rows, and as "more than this" for a longer one, whose count only the page and delta reads'
 * own bounds check. The check follows the rows, so a stored count past it never lets a shorter chat skip it.
 */
export const HISTORY_COUNT_CHECK_ROWS = 1000;
let countMismatches = 0, countMismatchWarned = 0;

/**
 * Positions come from the stored count, so a count that disagrees with the chat's rows would shift every index the
 * reply carries. Refuse the read instead. The read transaction cannot repair the count: only the cache triggers write it.
 */
function historyCountMismatch(): HttpError {
  countMismatches++;
  if (Date.now() - countMismatchWarned > 60_000) {
    countMismatchWarned = Date.now();
    console.warn(`[cloud-v2] a chat's stored message count disagrees with its rows; its history reads refuse (${countMismatches} so far)`);
  }
  return new HttpError(503, "history_unavailable", "History is temporarily unavailable");
}

/** `checked`: the chat's rows counted up to HISTORY_COUNT_CHECK_ROWS + 1, which the stored count must match as far. */
export function countMismatch(messageCount: string, checked: string): boolean {
  return Math.min(cacheCounter(messageCount), HISTORY_COUNT_CHECK_ROWS + 1) !== cacheCounter(checked);
}

/**
 * The chat's counters, read first in each history read's transaction. Its stored count is checked against its rows,
 * counted up to HISTORY_COUNT_CHECK_ROWS + 1 (`checked`): equal for a chat of at most that many rows, and both past it
 * otherwise.
 *
 * It also turns off sorting, and JIT, for the transaction's later statements: they read cloud_v2_messages in
 * (ord,msg_id) order, which cloud_v2_messages_position gives without a sort. RLS's row estimate puts a chat at a small
 * fraction of its rows, so the planner would otherwise sort a whole chat, read on any index, rather than stop at an
 * OFFSET or LIMIT. A sort no plan can avoid still runs; before PostgreSQL 18 its disabled cost could cross the JIT
 * thresholds. Without that index the reads are the same, only slower.
 */
async function snapshot(tx: Tx, workspaceId: string, chatId: string) {
  const row = (await tx.query<{ revision: string; resync_revision: string; message_count: string; checked: string; history_state: unknown }>(`
    SELECT coalesce(s.revision,0)::text AS revision,coalesce(s.resync_revision,0)::text AS resync_revision,
      coalesce(s.message_count,(SELECT count(*) FROM cloud_v2_messages m WHERE m.workspace_id=h.workspace_id AND m.chat_id=h.chat_id))::text AS message_count,
      (SELECT count(*) FROM (SELECT 1 FROM cloud_v2_messages m WHERE m.workspace_id=h.workspace_id AND m.chat_id=h.chat_id
        LIMIT $3+1) v)::text AS checked,
      h.row->'historyState' AS history_state,set_config('enable_sort','off',true) AS sort,set_config('jit','off',true) AS jit
    FROM cloud_v2_chats h LEFT JOIN cloud_v2_history_cache s USING(workspace_id,chat_id)
    WHERE h.workspace_id=$1 AND h.chat_id=$2 AND h.deleted_at IS NULL`, [workspaceId, chatId, HISTORY_COUNT_CHECK_ROWS])).rows[0];
  if (!row) throw new HttpError(404, "chat_not_found", "Conversation not found");
  if (countMismatch(row.message_count, row.checked)) throw historyCountMismatch();
  const state = CloudV2HistoryStateSchema.safeParse(row.history_state);
  return { revision: cacheCounter(row.revision), resyncRevision: cacheCounter(row.resync_revision),
    messageCount: cacheCounter(row.message_count), ...(state.success ? { historyState: state.data } : {}) };
}

export function mirrorMessageRange(tx: Tx, workspaceId: string, chatId: string, from: number, to: number, includeSenders = false, includeResults = false): Promise<HistoryRange> {
  return mirrorMessagePage(tx, workspaceId, chatId, count => [Math.min(from, count), Math.min(to, count)], includeSenders, includeResults);
}

/** The latest `tail` rows, bounded by the same snapshot's count: what a probe range(0,0) and then a page read return. */
export function mirrorMessageTail(tx: Tx, workspaceId: string, chatId: string, tail: number, includeSenders = false, includeResults = false): Promise<HistoryRange> {
  return mirrorMessagePage(tx, workspaceId, chatId, count => [Math.max(0, count - tail), count], includeSenders, includeResults);
}

async function mirrorMessagePage(tx: Tx, workspaceId: string, chatId: string, bounds: (messageCount: number) => [number, number],
  includeSenders: boolean, includeResults: boolean): Promise<HistoryRange> {
  const { revision, messageCount, historyState } = await snapshot(tx, workspaceId, chatId);
  const [fromIndex, toIndex] = bounds(messageCount);
  // Positions are dense in (ord,msg_id) order, the key of cloud_v2_messages_position. The page's keys are an index-only
  // OFFSET from whichever end of the chat is nearer, and its rows are read between the first and last key, so the read
  // never scans the whole chat. That needs the snapshot's count to equal this chat's rows in the same snapshot, which
  // the count trigger keeps; a page cut short by the chat's end says it does not.
  const backward = messageCount - toIndex < fromIndex;
  const rows = toIndex === fromIndex ? [] : (await tx.query<Message>(`WITH k AS (SELECT ord,msg_id FROM cloud_v2_messages
      WHERE workspace_id=$1 AND chat_id=$2 ORDER BY ${backward ? "ord DESC,msg_id DESC" : "ord,msg_id"} OFFSET $3 LIMIT $4)
    SELECT ord,msg_id,kind,payload,created_at_ms,interaction_result FROM cloud_v2_messages WHERE workspace_id=$1 AND chat_id=$2
      AND (ord,msg_id)>=(SELECT ord,msg_id FROM k ORDER BY ord,msg_id LIMIT 1)
      AND (ord,msg_id)<=(SELECT ord,msg_id FROM k ORDER BY ord DESC,msg_id DESC LIMIT 1)
    ORDER BY ord,msg_id`, [workspaceId, chatId, backward ? messageCount - toIndex : fromIndex, toIndex - fromIndex])).rows;
  if (rows.length !== toIndex - fromIndex) throw historyCountMismatch();
  const first = rows[0], opening = first && !isUserMessage(first, true) ? await mirrorTurnOpening(tx, workspaceId, chatId, first.ord) : undefined;
  const messages = rows.map((row, index) => indexed(row, fromIndex + index, includeResults));
  const ids = [...messages, ...(opening ? [opening] : [])].filter(row => isUserMessage(row)).map(row => row.msgId);
  return { revision, messageCount, fromIndex, toIndex, rows: messages,
    ...(historyState ? { historyState } : {}), ...(opening ? { turnOpening: opening } : {}),
    ...(includeSenders ? { senders: await mirrorMessageSenders(tx, workspaceId, chatId, ids) } : {}) };
}

/**
 * The rows changed after $3 with their positions, and how many changes there are (up to 501). A row's position is $4,
 * the snapshot's count, less the rows at or after it. Counting those backwards on cloud_v2_messages_position reads the
 * index only as far as the earliest changed row: an appended or streaming row costs a few index pages however long the
 * chat is, where numbering every row of the chat did not.
 */
const DELTA = `WITH ch AS MATERIALIZED (SELECT msg_id FROM cloud_v2_history_changes WHERE workspace_id=$1 AND chat_id=$2 AND revision>$3 LIMIT 501),
  c AS MATERIALIZED (SELECT m.ord,m.msg_id,m.kind,m.payload,m.created_at_ms,m.interaction_result FROM cloud_v2_messages m
    WHERE m.workspace_id=$1 AND m.chat_id=$2 AND m.msg_id IN (SELECT msg_id FROM ch) AND (SELECT count(*) FROM ch)<=500),
  pos AS (SELECT msg_id,idx FROM (SELECT msg_id,$4::bigint-row_number() OVER (ORDER BY ord DESC,msg_id DESC) AS idx FROM cloud_v2_messages
      WHERE workspace_id=$1 AND chat_id=$2 AND (ord,msg_id)>=(SELECT ord,msg_id FROM c ORDER BY ord,msg_id LIMIT 1)) a
    WHERE msg_id IN (SELECT msg_id FROM c))
  SELECT (SELECT count(*) FROM ch)::text AS changes,r.ord,r.msg_id,r.kind,r.payload,r.created_at_ms,r.interaction_result,r.idx::text AS index
  FROM (SELECT 1) one LEFT JOIN (SELECT c.*,p.idx FROM c JOIN pos p USING (msg_id)) r ON true ORDER BY r.idx`;

export async function mirrorMessageDelta(tx: Tx, workspaceId: string, chatId: string, fromRevision: number, includeSenders = false, includeResults = false): Promise<HistoryDelta> {
  const { revision, messageCount, resyncRevision, historyState } = await snapshot(tx, workspaceId, chatId);
  const resync = { resync: true as const, revision, messageCount };
  if (fromRevision > revision || fromRevision < resyncRevision) return resync;
  // Every change is recorded at a revision at most the snapshot's, so a reader already at it has nothing to read.
  const rows = fromRevision === revision ? []
    : (await tx.query<Message & { changes: string; index: string | null }>(DELTA, [workspaceId, chatId, fromRevision, messageCount])).rows;
  if (rows[0] && cacheCounter(rows[0].changes) > 500) return resync;
  // A count below the rows at or after the earliest change puts that change before the chat's first row.
  if (rows.some(row => row.index !== null && Number(row.index) < 0)) throw historyCountMismatch();
  const messages = rows.flatMap(row => row.index === null ? [] : [indexed(row, cacheCounter(row.index), includeResults)]);
  return { resync: false, fromRevision, revision, messageCount, rows: messages,
    ...(historyState ? { historyState } : {}),
    ...(includeSenders ? { senders: await mirrorMessageSenders(tx, workspaceId, chatId, messages.filter(row => isUserMessage(row)).map(row => row.msgId)) } : {}) };
}
