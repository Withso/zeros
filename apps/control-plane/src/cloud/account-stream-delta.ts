import type pg from "pg";
import { withSystemStatement } from "../db.js";
import { SqlFragment, sql } from "../sql-fragment.js";
import { ACCOUNT_STREAM_DELTA_LIMITS, type AccountStreamDelta } from "./account-stream-contract.js";
import { CloudV2HistoryStateSchema } from "./contract.js";
import { cacheCounter, HISTORY_COUNT_CHECK_ROWS } from "./history-cache.js";
import { isUserMessage } from "./history.js";

/** Cancels the read in PostgreSQL well inside the stream's own deadline (`deltaReadTimeoutMs`). */
export const ACCOUNT_STREAM_DELTA_STATEMENT_TIMEOUT_MS = 1_500;
type Row = { revision: string; resync_revision: string; message_count: string; checked: string | null; history_state: unknown; changes: string; payload_bytes: string;
  rows: Array<{ idx: string; msg_id: string; kind: string; payload: string; created_at_ms: string; sender: string | null }> };

/**
 * `messages.since` (history-cache.ts `mirrorMessageDelta`) as one statement in one round trip, for the account stream's
 * watched chats. It reads no access: the stream releases what it returns only under the proofs its notice needs. Null
 * wherever `messages.since` would answer `resync: true` or not find the chat; `too_large` without aggregating any
 * payload where the changed rows' payloads alone exceed `maxBytes`. Positions are counted back from the end to the earliest
 * changed row, as `messages.since` counts them.
 */
export async function readAccountStreamDelta(pool: pg.Pool, workspaceId: string, chatId: string, fromRevision: number,
  senders: boolean, maxBytes: number = ACCOUNT_STREAM_DELTA_LIMITS.deltaBytes): Promise<AccountStreamDelta | "too_large" | null> {
  const workspace = SqlFragment.uuid(workspaceId.toLowerCase());
  // Chat IDs are arbitrary text; hex keeps the literal inside SqlFragment's closed character set. Without the column's
  // collation, convert_from's result is only a filter, not an index key, on every chat_id index.
  const chat = sql`(convert_from(decode(${SqlFragment.text(Buffer.from(chatId, "utf8").toString("hex"), /^[0-9a-f]+$/)},'hex'),'UTF8') COLLATE "default")`;
  const from = SqlFragment.integer(fromRevision, 0, Number.MAX_SAFE_INTEGER);
  const limit = SqlFragment.integer(maxBytes, 0, Number.MAX_SAFE_INTEGER);
  const check = SqlFragment.integer(HISTORY_COUNT_CHECK_ROWS, 0, Number.MAX_SAFE_INTEGER);
  const { rows } = await withSystemStatement<Row>(pool, sql`WITH s AS (
      SELECT coalesce(c.revision,0) AS revision,coalesce(c.resync_revision,0) AS resync_revision,
        coalesce(c.message_count,(SELECT count(*) FROM cloud_v2_messages m WHERE m.workspace_id=h.workspace_id AND m.chat_id=h.chat_id)) AS message_count,
        CASE WHEN c.message_count<=${check} THEN (SELECT count(*) FROM (SELECT 1 FROM cloud_v2_messages m
          WHERE m.workspace_id=h.workspace_id AND m.chat_id=h.chat_id LIMIT ${check}+1) v) END AS checked,
        h.row->'historyState' AS history_state
      FROM cloud_v2_chats h LEFT JOIN cloud_v2_history_cache c USING (workspace_id,chat_id)
      WHERE h.workspace_id=${workspace} AND h.chat_id=${chat} AND h.deleted_at IS NULL),
    ch AS MATERIALIZED (SELECT msg_id FROM cloud_v2_history_changes
      WHERE workspace_id=${workspace} AND chat_id=${chat} AND revision>${from} LIMIT 501),
    ok AS (SELECT 1 FROM s WHERE ${from} BETWEEN s.resync_revision AND s.revision AND (SELECT count(*) FROM ch)<=500),
    sz AS (SELECT coalesce(sum(octet_length(m.payload)),0) AS bytes FROM cloud_v2_messages m
      WHERE m.workspace_id=${workspace} AND m.chat_id=${chat} AND m.msg_id IN (SELECT msg_id FROM ch) AND EXISTS (SELECT 1 FROM ok)),
    pos AS (SELECT msg_id,idx FROM (SELECT msg_id,(SELECT message_count FROM s)-row_number() OVER (ORDER BY ord DESC,msg_id DESC) AS idx
      FROM cloud_v2_messages WHERE workspace_id=${workspace} AND chat_id=${chat} AND EXISTS (SELECT 1 FROM ok) AND (SELECT bytes FROM sz)<=${limit}
        AND (ord,msg_id)>=(SELECT m.ord,m.msg_id FROM cloud_v2_messages m WHERE m.workspace_id=${workspace} AND m.chat_id=${chat}
          AND m.msg_id IN (SELECT msg_id FROM ch) ORDER BY m.ord,m.msg_id LIMIT 1)) a
      WHERE msg_id IN (SELECT msg_id FROM ch)),
    r AS (SELECT p.idx,m.msg_id,m.kind,m.payload,m.created_at_ms,o.creator_user_id AS sender
      FROM pos p JOIN cloud_v2_messages m ON m.workspace_id=${workspace} AND m.chat_id=${chat} AND m.msg_id=p.msg_id
      LEFT JOIN cloud_v2_prompt_outbox o ON ${SqlFragment.boolean(senders)} AND o.workspace_id=${workspace} AND o.chat_id=${chat}
        AND o.user_message_id=m.msg_id
      WHERE p.msg_id IN (SELECT msg_id FROM ch))
    SELECT s.revision::text,s.resync_revision::text,s.message_count::text,s.checked::text,s.history_state,(SELECT count(*) FROM ch)::text AS changes,
      (SELECT bytes FROM sz)::text AS payload_bytes,
      (SELECT coalesce(json_agg(json_build_object('idx',r.idx::text,'msg_id',r.msg_id,'kind',r.kind,'payload',r.payload,
        'created_at_ms',r.created_at_ms::text,'sender',r.sender::text) ORDER BY r.idx),'[]'::json) FROM r) AS rows
    FROM s`, { timeoutMs: ACCOUNT_STREAM_DELTA_STATEMENT_TIMEOUT_MS });
  const row = rows[0];
  if (!row) return null;
  const revision = cacheCounter(row.revision), resyncRevision = cacheCounter(row.resync_revision);
  if (fromRevision > revision || fromRevision < resyncRevision || cacheCounter(row.changes) > 500) return null;
  if (cacheCounter(row.payload_bytes) > maxBytes) return "too_large";
  // As `messages.since`, which refuses these reads: a stored count that disagrees with the chat's rows.
  if ((row.checked !== null && row.checked !== row.message_count) || row.rows.some(item => Number(item.idx) < 0)) return null;
  const messages = row.rows.map(item => ({ index: cacheCounter(item.idx), msgId: item.msg_id, kind: item.kind, payload: item.payload,
    createdAt: Number(item.created_at_ms) }));
  const state = CloudV2HistoryStateSchema.safeParse(row.history_state);
  // As `mirrorMessageSenders`: user rows only, null where no receipt names a sender.
  const sent = new Map(row.rows.map(item => [item.msg_id, item.sender]));
  const named = [...new Set(messages.filter(message => isUserMessage(message)).map(message => message.msgId))];
  return { resync: false, fromRevision, revision, messageCount: cacheCounter(row.message_count), rows: messages,
    ...(state.success ? { historyState: state.data } : {}),
    ...(senders ? { senders: Object.fromEntries(named.map(id => {
      const userId = chatId.includes("\0") || id.includes("\0") ? null : sent.get(id) ?? null;
      return [id, userId ? { userId } : null];
    })) } : {}) };
}
