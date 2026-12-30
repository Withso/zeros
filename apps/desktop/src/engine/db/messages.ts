import { searchableMessageText as extractContent, literalMessageSearch } from "@zeros/protocol/agent-messages";
// ──────────────────────────────────────────────────────────
// Chat transcripts — chat_messages in the unified Zeros DB
// ──────────────────────────────────────────────────────────
//
// The engine persists agent messages here AS IT STREAMS them (the persist hook
// in apps/desktop/src/engine/zeros-engine.ts folds chunks with the shared applyUpdate coalescer and
// upserts the changed messages; a Local engine buffers streamed rows for a few
// milliseconds, see "Streaming write coalescing" below). It's the source —
// works even when no client is attached (for example, after a relay
// disconnects). Clients read them over the bridge (`messages.window`).
//
// Wire shape = PersistedMessage (mirrors the renderer's PersistedMessageWire:
// msgId / kind / payload=JSON(AgentMessage) / createdAt). Storage/ordering mirror
// the retired electron/db.ts agent_messages exactly (upsert by (chat_id, msg_id); `ord` =
// MAX+1 on first insert; window newest-by-ord then reversed to chronological).
// ──────────────────────────────────────────────────────────

import { openZerosDb } from "./index";
import { isChatErased, nextRev, recordTombstone } from "./sync";

/** Local crash notices stay off the shared transcript. The host supplies its own interruption. */
export const LOCAL_INTERRUPTION_PREFIX = "notice-local-interruption-";

export interface PersistedMessage {
  msgId: string;
  kind: string;
  payload: string;
  createdAt: number;
}

type Changes = (rows: readonly PersistedMessage[] | null) => void;
let observers: Map<string, Set<Changes>> | undefined;

/** A null change invalidates positions (clear, edit-and-resend or undo). No payloads are retained here. */
export function observeStoredMessages(chatId: string, changed: Changes): () => void {
  observers ??= new Map();
  const listeners = observers.get(chatId) ?? new Set<Changes>();
  observers.set(chatId, listeners);
  listeners.add(changed);
  return () => {
    listeners.delete(changed);
    if (!listeners.size && observers?.get(chatId) === listeners) observers.delete(chatId);
    if (!observers?.size) observers = undefined;
  };
}

function notifyStored(chatId: string, rows: readonly PersistedMessage[] | null) {
  observers?.get(chatId)?.forEach(changed => {
    try { changed(rows); } catch { /* An observer cannot fail a Local write. */ }
  });
}

/** A stored message reads differently to who follows its chat, though nothing in it was written. */
export function storedMessageChanged(chatId: string, msgId: string): void {
  if (!observers?.has(chatId)) return;
  const row = openZerosDb().prepare("SELECT msg_id AS msgId, kind, payload, created_at AS createdAt FROM chat_messages WHERE chat_id = ? AND msg_id = ?")
    .get(chatId, msgId) as PersistedMessage | undefined;
  if (row) notifyStored(chatId, [row]);
}

interface MsgDbRow {
  msg_id: string;
  ord: number;
  kind: string;
  payload: string;
  created_at: number;
}

interface TurnOwnerDbRow {
  turn_id: string;
  started_at: number;
  ended_at: number | null;
  opening_ord: number;
}

/** Older builds persisted steered user bubbles but did not identify the
 * provider turn that owned them. Infer that relationship at the read boundary
 * from the durable turn interval and opening-message order. This is an
 * in-memory compatibility annotation: it does not rewrite history or bump
 * sync revisions. */
function annotateLegacySteers(chatId: string, rows: MsgDbRow[]): MsgDbRow[] {
  if (rows.length === 0) return rows;
  const turns = openZerosDb()
    .prepare(
      `SELECT t.turn_id, t.started_at, t.ended_at, opening.ord AS opening_ord
       FROM turns t
       JOIN chat_messages opening
         ON opening.chat_id = t.chat_id AND opening.msg_id = t.turn_id
       WHERE t.chat_id = ?
       ORDER BY opening.ord ASC`,
    )
    .all(chatId) as TurnOwnerDbRow[];
  if (turns.length === 0) return rows;
  const openingIds = new Set(turns.map((turn) => turn.turn_id));

  return rows.map((row) => {
    if (row.kind !== "text" || openingIds.has(row.msg_id)) return row;
    let payload: Record<string, unknown>;
    try {
      const parsed = JSON.parse(row.payload) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return row;
      }
      payload = parsed as Record<string, unknown>;
    } catch {
      return row;
    }
    if (payload.role !== "user" || typeof payload.steeredTurnId === "string") {
      return row;
    }

    for (let index = turns.length - 1; index >= 0; index -= 1) {
      const owner = turns[index];
      if (
        row.ord > owner.opening_ord &&
        row.created_at >= owner.started_at &&
        (owner.ended_at == null || row.created_at <= owner.ended_at)
      ) {
        return {
          ...row,
          payload: JSON.stringify({
            ...payload,
            steeredTurnId: owner.turn_id,
          }),
        };
      }
    }
    return row;
  });
}

/** Upsert one message by (chat_id, msg_id). New messages append at MAX(ord)+1;
 *  a streaming message's later chunks update the same row (ord preserved). The
 *  `content` column (+ FTS index via triggers) tracks the searchable text.
 *
 *  `rev` is stamped from the global nextRev() on BOTH insert and update (NOT the
 *  old per-row `rev = rev + 1` counter, which was meaningless across rows), so
 *  listChatMessagesSince(since) can return exactly the messages a client missed
 *  — the message half of delta sync, mirroring chats. */
export function upsertChatMessage(chatId: string, m: PersistedMessage): void {
  if (!chatId || !m?.msgId) return;
  // Buffered streaming rows are older than this write: keep their order.
  flushStreamingChatMessages(chatId);
  if (isChatErased(chatId)) return;
  writeChatMessage(chatId, m);
  if (observers) notifyStored(chatId, [m]);
}

function writeChatMessage(chatId: string, m: PersistedMessage, skipUnchanged = false): void {
  const db = openZerosDb();
  // Local streaming flushes already have the newest serialized row. Compare
  // inside SQLite before parsing or indexing it again; retain no payload cache.
  // Write-through consumers (including cloud) keep their revision semantics.
  const existing = skipUnchanged ? db.prepare(
    "SELECT ord, kind = ? AND payload = ? AND created_at = ? AS unchanged FROM chat_messages WHERE chat_id = ? AND msg_id = ? LIMIT 1",
  ).get(m.kind, m.payload, m.createdAt, chatId, m.msgId) as { ord: number; unchanged: number } | undefined : db
    .prepare(
      "SELECT ord FROM chat_messages WHERE chat_id = ? AND msg_id = ? LIMIT 1",
    )
    .get(chatId, m.msgId) as { ord: number; unchanged?: number } | undefined;
  if (existing?.unchanged) return;
  const content = extractContent(m.payload);
  if (existing) {
    db.prepare(
      "UPDATE chat_messages SET kind = ?, payload = ?, created_at = ?, content = ?, rev = ? WHERE chat_id = ? AND msg_id = ?",
    ).run(m.kind, m.payload, m.createdAt, content, nextRev(), chatId, m.msgId);
    return;
  }
  const maxRow = db
    .prepare("SELECT MAX(ord) AS max FROM chat_messages WHERE chat_id = ?")
    .get(chatId) as { max: number | null };
  const nextOrd = (maxRow?.max ?? 0) + 1;
  db.prepare(
    "INSERT INTO chat_messages (chat_id, msg_id, ord, kind, payload, created_at, content, rev) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    chatId,
    m.msgId,
    nextOrd,
    m.kind,
    m.payload,
    m.createdAt,
    content,
    nextRev(),
  );
}

/** Bulk upsert in one transaction (the persist hook batches a turn's changed messages). */
export function upsertChatMessagesBulk(
  chatId: string,
  messages: PersistedMessage[],
): void {
  if (!chatId || messages.length === 0) return;
  flushStreamingChatMessages(chatId);
  writeChatMessages(chatId, messages);
}

function writeChatMessages(chatId: string, messages: PersistedMessage[], skipUnchanged = false): void {
  if (isChatErased(chatId)) return;
  const db = openZerosDb();
  const tx = db.transaction((items: PersistedMessage[]) => {
    for (const m of items) if (m?.msgId) writeChatMessage(chatId, m, skipUnchanged);
  });
  tx(messages);
  if (observers) notifyStored(chatId, messages);
}

// ── Streaming write coalescing ──────────────────────────────
//
// A streaming text, thinking or tool row is rewritten on EVERY provider chunk:
// the whole payload plus its full-text reindex, ~0.5–1 ms of synchronous
// SQLite work per chunk that grows with the message (a 32 KB answer is ~1.5 s),
// and it blocks every other engine request meanwhile. A Local engine buffers
// those rows per chat and writes only the newest version of each row on a
// short timer. Correctness does not depend on the timer: every read or write
// of a chat's rows through this module drains that chat's buffer first, so a
// reader never observes a superseded row and first-insert order (`ord`) is
// preserved; deletes drain first so nothing can reappear after them. A crash
// can lose at most the last STREAM_WRITE_DELAY_MS of streamed output; prompts
// are never buffered.

const STREAM_WRITE_DELAY_MS = 150;
const streamingRows = new Map<string, Map<string, PersistedMessage>>();
export function hasBufferedMessages(chatId: string): boolean {
  return streamingRows.has(chatId);
}
let streamingTimer: ReturnType<typeof setTimeout> | null = null;

/** Buffer streamed rows for a chat (newest version of each row wins). */
export function queueStreamingChatMessages(
  chatId: string,
  messages: PersistedMessage[],
): void {
  if (!chatId || messages.length === 0) return;
  let rows = streamingRows.get(chatId);
  if (!rows) {
    rows = new Map();
    streamingRows.set(chatId, rows);
  }
  // Map keeps a row's first-queued position, which is its first-insert order.
  for (const m of messages) if (m?.msgId) rows.set(m.msgId, m);
  if (!streamingTimer) {
    streamingTimer = setTimeout(() => {
      streamingTimer = null;
      try {
        flushStreamingChatMessages();
      } catch {
        // Persistence must never disturb the live stream; the next queued
        // version of each row retries it.
      }
    }, STREAM_WRITE_DELAY_MS);
    streamingTimer.unref?.();
  }
}

/** Write buffered streaming rows now — one chat's, or every chat's. */
export function flushStreamingChatMessages(chatId?: string): void {
  if (streamingRows.size === 0) return;
  const chats = chatId === undefined ? [...streamingRows.keys()] : [chatId];
  for (const id of chats) {
    const rows = streamingRows.get(id);
    if (!rows) continue;
    writeChatMessages(id, [...rows.values()], true);
    streamingRows.delete(id);
  }
  if (streamingRows.size === 0 && streamingTimer) {
    clearTimeout(streamingTimer);
    streamingTimer = null;
  }
}

/** Ceiling on the rows one window read may return, so `windowChatMessages`
 *  cannot materialize a whole transcript into memory even when it extends a
 *  window back to a turn boundary (below). `messages.window` clamps its
 *  caller-supplied limit to the same number, and it is also the renderer's
 *  in-memory cap per chat (MAX_MESSAGES_PER_CHAT) — a window bigger than that
 *  would only be trimmed back off the front on the next streamed message. */
export const WINDOW_MAX_ROWS = 1000;

/** The `ord` of the newest TURN-OPENING user prompt in an `ord` range — i.e. the
 *  row that opened the turn the range's top belongs to. A mid-turn steer is also
 *  a user row (persisted with `steeredTurnId` by persistSteeredUserPrompt) but it
 *  opened no turn, so it is excluded: snapping to one would start the window on
 *  an interjection presented as though it were the reader's prompt, with the
 *  owning turn's opening still off-window. TURN_START_ORD_ANY_USER_SQL is the
 *  fallback when the real opening is out of budget.
 *
 *  `ORDER BY ord DESC LIMIT 1` rather than `MAX(ord)`: both get the same
 *  idx_chat_messages_chat_ord range search, but LIMIT 1 makes the early exit
 *  part of the query's meaning, so the walk provably stops at the first user row
 *  instead of depending on whether SQLite applies its min/max optimization
 *  through the json_extract term. Bounded at BOTH ends, so the reverse walk
 *  costs at most the rows the caller was already willing to read.
 *
 *  Exported as text only so db.test.ts can EXPLAIN the query that ships: it runs
 *  on every chat open, and the difference between a bounded index search and a
 *  scan of the chat is invisible in the rows returned. */
export const TURN_START_ORD_SQL = `SELECT ord FROM chat_messages
        WHERE chat_id = ? AND ord >= ? AND ord <= ?
          AND kind = 'text' AND json_extract(payload, '$.role') = 'user'
          AND json_extract(payload, '$.steeredTurnId') IS NULL
        ORDER BY ord DESC LIMIT 1`;

/** Fallback for TURN_START_ORD_SQL: the newest user row of ANY kind, steers
 *  included. A mid-turn steer is a user row that did NOT open a turn, so the
 *  durable opening is the right anchor and the query above skips steers to find
 *  it — but when that opening sits past the row budget, snapping to a steer
 *  still lands the window on a boundary the renderer splits turns on, which
 *  beats handing back a headless turn. Steers persisted by older builds carry no
 *  `steeredTurnId` (they are inferred at the read boundary, after the window),
 *  so for those this query and the one above agree — best-effort by design. */
export const TURN_START_ORD_ANY_USER_SQL = `SELECT ord FROM chat_messages
        WHERE chat_id = ? AND ord >= ? AND ord <= ?
          AND kind = 'text' AND json_extract(payload, '$.role') = 'user'
        ORDER BY ord DESC LIMIT 1`;

const WINDOW_COLUMNS =
  "SELECT msg_id, ord, kind, payload, created_at FROM chat_messages";

/** A bridge reader can stop SQLite before a very long turn materializes
 * hundreds of pictures. Internal callers without a byte budget still get
 * the entire requested range. Always keep at least the newest row. */
type IncludeRow = (row: PersistedMessage) => boolean;
function collectRows(source: Iterable<MsgDbRow>, rows: MsgDbRow[], include: IncludeRow) {
  for (const row of source) {
    if (!include(persisted(row)) && rows.length) return false;
    rows.push(row);
  }
  return true;
}

function newestRows(chatId: string, limit: number, before?: number, include?: IncludeRow): MsgDbRow[] {
  const db = openZerosDb();
  const query = db.prepare(`${WINDOW_COLUMNS} WHERE chat_id = ?${before ? " AND ord < ?" : ""} ORDER BY ord DESC LIMIT ?`);
  const args = before ? [chatId, before, limit] : [chatId, limit];
  const rows = include ? [] : query.all(...args) as MsgDbRow[];
  if (include && !collectRows(query.iterate(...args) as Iterable<MsgDbRow>, rows, include)) return rows;
  return before ? rows : snapToTurnStart(chatId, rows, include);
}

function isUserTextRow(row: MsgDbRow): boolean {
  if (row.kind !== "text") return false;
  try {
    return (JSON.parse(row.payload) as { role?: unknown }).role === "user";
  } catch {
    return false;
  }
}

/** A tail window must not begin mid-turn. `ORDER BY ord DESC LIMIT n` cuts at
 *  an arbitrary row, and one turn is easily hundreds of rows — every tool call
 *  and every reasoning block is its own row — so a tool-heavy turn pushes its
 *  own opening prompt out of the window. The renderer derives turns by
 *  splitting on user rows (turn-grouping.ts), so a window starting mid-turn
 *  renders that turn with no prompt bubble, no footer and no checkpoint, and
 *  nothing marks the cut: scrolling up looks like the top of the chat, and the
 *  reader can conclude their message was lost.
 *
 *  The extension is CONTIGUOUS with the window it grows, so it never leaves a
 *  hole: the renderer's older-page cursor is `messages[0]`, and everything
 *  before that is still reachable by scroll-up paging.
 *
 *  Capped at WINDOW_MAX_ROWS in total, so a pathological turn degrades to the
 *  unsnapped window rather than an unbounded read — which also means a caller
 *  already asking for the ceiling gets no extension, keeping that clamp's
 *  guarantee exact. */
function snapToTurnStart(chatId: string, rows: MsgDbRow[], include?: IncludeRow): MsgDbRow[] {
  const oldest = rows[rows.length - 1];
  if (!oldest || isUserTextRow(oldest)) return rows;
  const budget = WINDOW_MAX_ROWS - rows.length;
  if (budget <= 0) return rows;
  // `ord` is assigned MAX+1 per chat, so ord-distance is row-distance and this
  // floor caps the lookup's reverse walk at the rows we could actually add. A
  // prompt further back than the budget is deliberately not found: it could not
  // be reached contiguously anyway. Deletes (truncateChatMessagesFrom) leave ord
  // gaps, which only makes the floor more conservative — never unbounded.
  const floor = oldest.ord - budget;
  const db = openZerosDb();
  const start = (db
    .prepare(TURN_START_ORD_SQL)
    .get(chatId, floor, oldest.ord) ??
    db.prepare(TURN_START_ORD_ANY_USER_SQL).get(chatId, floor, oldest.ord)) as
    | { ord: number }
    | undefined;
  if (!start) return rows;
  const fill = db.prepare(`${WINDOW_COLUMNS} WHERE chat_id = ? AND ord >= ? AND ord < ? ORDER BY ord DESC LIMIT ?`);
  if (!include) return rows.concat(fill.all(chatId, start.ord, oldest.ord, budget) as MsgDbRow[]);
  collectRows(fill.iterate(chatId, start.ord, oldest.ord, budget) as Iterable<MsgDbRow>, rows, include);
  return rows;
}

/** The newest turn-opening prompt before `ord`, for a turn longer than the
 *  snap budget. A backward walk of idx_chat_messages_chat_ord would parse the
 *  JSON of every row in that turn — thousands of rows on exactly the chats this
 *  path exists for — so this reads idx_chat_messages_user_text (migration 25,
 *  user prompts only, ~3% of rows) instead. Its WHERE must stay byte-compatible
 *  with that partial index's predicate; db.test.ts pins the plan. Exported as
 *  text only for that test. */
export const TURN_OPENING_ORD_SQL = `SELECT ord FROM chat_messages INDEXED BY idx_chat_messages_user_text
        WHERE chat_id = ? AND kind = 'text' AND json_extract(payload, '$.role') = 'user'
          AND ord < ? AND json_extract(payload, '$.steeredTurnId') IS NULL
        ORDER BY ord DESC LIMIT 1`;

/** Fallback for TURN_OPENING_ORD_SQL when no unsteered prompt precedes the
 *  window (legacy steers carry no `steeredTurnId`): any user boundary. */
export const TURN_OPENING_ANY_USER_ORD_SQL = `SELECT ord FROM chat_messages INDEXED BY idx_chat_messages_user_text
        WHERE chat_id = ? AND kind = 'text' AND json_extract(payload, '$.role') = 'user'
          AND ord < ?
        ORDER BY ord DESC LIMIT 1`;

/** The prompt that opened the turn `oldest` belongs to, when a turn is longer
 *  than the contiguous row budget (snapToTurnStart gave up). Prefers the real
 *  opening over a mid-turn steer, exactly like the snap. */
function turnOpeningRow(chatId: string, oldest: MsgDbRow): MsgDbRow | undefined {
  if (isUserTextRow(oldest)) return undefined;
  const db = openZerosDb();
  const start = (db.prepare(TURN_OPENING_ORD_SQL).get(chatId, oldest.ord) ??
    db.prepare(TURN_OPENING_ANY_USER_ORD_SQL).get(chatId, oldest.ord)) as
    | { ord: number }
    | undefined;
  if (!start) return undefined;
  return db
    .prepare(`${WINDOW_COLUMNS} WHERE chat_id = ? AND ord = ? LIMIT 1`)
    .get(chatId, start.ord) as MsgDbRow | undefined;
}

function persisted(row: MsgDbRow): PersistedMessage {
  return {
    msgId: row.msg_id,
    kind: row.kind,
    payload: row.payload,
    createdAt: row.created_at,
  };
}

/** A tail window plus, when it still begins inside a turn, that turn's
 *  opening prompt. The opening is NOT part of the contiguous rows: the
 *  renderer's older-page cursor stays `messages[0]`, and the gap between the
 *  opening and the window is reachable by ordinary scroll-up paging. */
export interface ChatMessageWindow {
  messages: PersistedMessage[];
  turnOpening?: PersistedMessage;
}

/** Last `limit` messages for a chat, oldest-first — extended back to the prompt
 *  that opened the turn the window landed in (see snapToTurnStart), so a tail
 *  read never hands the renderer a headless turn. When that turn is longer than
 *  the row budget, its opening prompt is reported beside the window instead.
 *  `before` (an ord) paginates older history and is returned unsnapped: a page
 *  walking backwards is already anchored to rows the caller holds. */
export function windowChatMessagesPage(
  chatId: string,
  limit: number,
  before?: number,
  include?: IncludeRow,
): ChatMessageWindow {
  flushStreamingChatMessages(chatId);
  const windowed = newestRows(chatId, limit, before, include);
  const oldest = windowed[windowed.length - 1];
  const opening = before || !oldest ? undefined : turnOpeningRow(chatId, oldest);
  const chronological = windowed.reverse();
  if (!opening) {
    return {
      messages: annotateLegacySteers(chatId, chronological).map(persisted),
    };
  }
  // Annotate together so a legacy steer is classified the same way whether it
  // arrives as the opening or later inside the window.
  const [annotatedOpening, ...annotated] = annotateLegacySteers(chatId, [
    opening,
    ...chronological,
  ]);
  return {
    messages: annotated.map(persisted),
    turnOpening: persisted(annotatedOpening),
  };
}

/** Rows-only form of windowChatMessagesPage. Mirrors the retired electron/db.ts
 *  windowMessages. */
export function windowChatMessages(
  chatId: string,
  limit: number,
  before?: number,
): PersistedMessage[] {
  flushStreamingChatMessages(chatId);
  const windowed = newestRows(chatId, limit, before);
  return annotateLegacySteers(chatId, windowed.reverse()).map(persisted);
}

// Executions can resume or change providers. The first user row belongs to the chat.
export function isFirstChatPrompt(chatId: string, turnId: string): boolean {
  flushStreamingChatMessages(chatId);
  const first = openZerosDb().prepare(`SELECT msg_id FROM chat_messages
    WHERE chat_id = ? AND kind = 'text' AND json_extract(payload, '$.role') = 'user'
      AND ifnull(json_type(payload, '$.localNote'), 'null') <> 'object'
      AND ifnull(json_extract(payload, '$.resumeBoundary'), 0) <> 1
    ORDER BY ord LIMIT 1`).get(chatId) as { msg_id: string } | undefined;
  return first?.msg_id === turnId;
}

/** The renderer probes for another page before anyone scrolls. Never
 * materialize a potentially multi-frame payload just for its ID. */
export function previousMessageHeader(chatId: string, beforeMsgId: string) {
  flushStreamingChatMessages(chatId);
  return openZerosDb().prepare(`SELECT msg_id AS msgId, kind, created_at AS createdAt, '' AS payload
    FROM chat_messages WHERE chat_id = ? AND ord <
    (SELECT ord FROM chat_messages WHERE chat_id = ? AND msg_id = ?) ORDER BY ord DESC LIMIT 1`)
    .get(chatId, chatId, beforeMsgId) as PersistedMessage | undefined;
}

/** A page of older messages before a known message id (renderer scroll-up). */
export function windowOlderChatMessages(
  chatId: string,
  limit: number,
  beforeMsgId: string,
  include?: IncludeRow,
): PersistedMessage[] {
  flushStreamingChatMessages(chatId);
  const db = openZerosDb();
  const cursor = db
    .prepare(
      "SELECT ord FROM chat_messages WHERE chat_id = ? AND msg_id = ? LIMIT 1",
    )
    .get(chatId, beforeMsgId) as { ord: number } | undefined;
  if (!cursor) return [];
  return windowChatMessagesPage(chatId, limit, cursor.ord, include).messages;
}

/** A live result can be several bounded pages behind the newest message. */
export function windowToolMessage(chatId: string, msgId: string) {
  flushStreamingChatMessages(chatId);
  const row = openZerosDb().prepare(`${WINDOW_COLUMNS} WHERE chat_id = ? AND msg_id = ? AND kind = 'tool'`)
    .get(chatId, msgId) as MsgDbRow | undefined;
  return row && persisted(row);
}

/** Read the same projection as the page. A deletion or a newer revision
 * invalidates the offset, even if the replacement has exactly the same size. */
export function windowMessagePayload(chatId: string, msgId: string, after: number) {
  flushStreamingChatMessages(chatId);
  const row = openZerosDb().prepare(`${WINDOW_COLUMNS} WHERE chat_id = ? AND msg_id = ? AND rev <= ?`)
    .get(chatId, msgId, after) as MsgDbRow | undefined;
  return row && annotateLegacySteers(chatId, [row])[0].payload;
}

/** Most prompts the index returns, and the characters of text kept per prompt.
 *  The control plane's mirror read (cloud/history.ts) uses the same numbers. */
export const PROMPT_INDEX_MAX_ROWS = 2000;
export const PROMPT_INDEX_TEXT_CHARS = 200;

export interface ChatPromptIndexEntry {
  msgId: string;
  text: string;
  createdAt: number;
}

/** Every prompt the checkpoint rail lists, oldest-first: user text rows that
 *  the renderer's turn grouping shows as a prompt (no local notes or resume
 *  markers). Reads only id, time and the opening of the text, so the rail can
 *  list prompts whose rows have not been paged in. The newest rows win at the
 *  cap, because the renderer joins the index to its loaded tail. */
export function listChatPromptIndex(chatId: string): ChatPromptIndexEntry[] {
  flushStreamingChatMessages(chatId);
  const rows = openZerosDb()
    .prepare(
      `SELECT msg_id, created_at,
              substr(ifnull(json_extract(payload, '$.text'), ''), 1, ?) AS text
       FROM chat_messages
       WHERE chat_id = ? AND kind = 'text'
         AND json_extract(payload, '$.role') = 'user'
         AND ifnull(json_type(payload, '$.localNote'), 'null') <> 'object'
         AND ifnull(json_extract(payload, '$.resumeBoundary'), 0) <> 1
       ORDER BY ord DESC LIMIT ?`,
    )
    .all(PROMPT_INDEX_TEXT_CHARS, chatId, PROMPT_INDEX_MAX_ROWS) as Array<{
    msg_id: string;
    created_at: number;
    text: unknown;
  }>;
  return rows.reverse().map((row) => ({
    msgId: row.msg_id,
    text: typeof row.text === "string" ? row.text : "",
    createdAt: row.created_at,
  }));
}

/** Delete a chat's entire transcript (reset). The FTS triggers keep the index
 *  in sync. Returns the number of rows removed. */
export function clearChatMessages(chatId: string): number {
  if (!chatId) return 0;
  flushStreamingChatMessages(chatId);
  const db = openZerosDb();
  let changes = 0;
  const tx = db.transaction(() => {
    changes = db
      .prepare("DELETE FROM chat_messages WHERE chat_id = ?")
      .run(chatId).changes;
    // A reset removes rows, leaving no `rev > since` trace — a delta puller would
    // keep showing the cleared transcript. Tombstone the chat so a pull tells the
    // client to re-window it (drop the removed messages).
    if (changes > 0) recordTombstone("msgreset", chatId);
  });
  tx();
  if (observers && changes) notifyStored(chatId, null);
  return changes;
}

/** After a chat is deleted for good: drop what is still buffered for it and tell who follows it. */
export function forgetChatMessages(chatId: string): void {
  flushStreamingChatMessages(chatId);
  if (observers) notifyStored(chatId, null);
}

/** Delete a message and every later one in the chat (click-to-edit). Keyed by
 *  ord so it's stable regardless of msg_id ordering. Returns rows removed. */
/** From when on an operation takes back what is in a chat: the start of the turn that it names, or of that message. Null: it takes nothing back. */
export function takenBackSince(op: string, { chatId, mode, turnId, fromMsgId }: Record<string, unknown>): number | null {
  const from = op === "turns.reset" && mode !== "filesOnly" ? turnId : op === "messages.truncateFrom" ? fromMsgId : null;
  if (typeof chatId !== "string") return null;
  if (op === "messages.clear") return 0;
  if (typeof from !== "string") return null;
  const db = openZerosDb(), at = db.prepare("SELECT started_at AS since FROM turns WHERE chat_id = ? AND turn_id = ?").get(chatId, from)
    ?? db.prepare("SELECT created_at AS since FROM chat_messages WHERE chat_id = ? AND msg_id = ?").get(chatId, from);
  return (at as { since: number } | undefined)?.since ?? null;
}

export function truncateChatMessagesFrom(
  chatId: string,
  fromMsgId: string,
): number {
  if (!chatId || !fromMsgId) return 0;
  flushStreamingChatMessages(chatId);
  const db = openZerosDb();
  const cursor = db
    .prepare(
      "SELECT ord FROM chat_messages WHERE chat_id = ? AND msg_id = ? LIMIT 1",
    )
    .get(chatId, fromMsgId) as { ord: number } | undefined;
  if (!cursor) return 0;
  let changes = 0;
  const tx = db.transaction(() => {
    changes = db
      .prepare("DELETE FROM chat_messages WHERE chat_id = ? AND ord >= ?")
      .run(chatId, cursor.ord).changes;
    // Tombstone so a delta puller re-windows this chat and drops the truncated
    // tail (click-to-edit on one device reflects on the others).
    if (changes > 0) recordTombstone("msgreset", chatId);
  });
  tx();
  if (observers && changes) notifyStored(chatId, null);
  return changes;
}

/** A persisted message WITH its `ord` — for the reset-undo capture, which must
 *  re-insert rows at their EXACT original positions. */
export interface PersistedMessageRow extends PersistedMessage {
  ord: number;
}

/** The rows truncateChatMessagesFrom WOULD delete (ord ≥ the cut), oldest-first,
 *  plus the cut ord — captured just before a reset so undo can re-insert them.
 *  null when the cut message id isn't present.
 *
 *  `untilMsgId` stops the read BEFORE that message (exclusive). Reset capture
 *  wants everything to the end and omits it; a per-TURN read passes the next
 *  turn's opening message so one turn's transcript does not cost the whole
 *  remaining chat in memory. Ignored when that id isn't present, so a caller
 *  that names a boundary the chat no longer has still gets the full tail rather
 *  than nothing. */
export function getChatMessagesFrom(
  chatId: string,
  fromMsgId: string,
  untilMsgId?: string | null,
): { cutOrd: number; rows: PersistedMessageRow[] } | null {
  if (!chatId || !fromMsgId) return null;
  flushStreamingChatMessages(chatId);
  const db = openZerosDb();
  const ordOf = db.prepare(
    "SELECT ord FROM chat_messages WHERE chat_id = ? AND msg_id = ? LIMIT 1",
  );
  const cursor = ordOf.get(chatId, fromMsgId) as { ord: number } | undefined;
  if (!cursor) return null;
  const until = untilMsgId
    ? (ordOf.get(chatId, untilMsgId) as { ord: number } | undefined)
    : undefined;
  const rows = (
    until
      ? db
          .prepare(
            "SELECT msg_id, ord, kind, payload, created_at FROM chat_messages WHERE chat_id = ? AND ord >= ? AND ord < ? ORDER BY ord ASC",
          )
          .all(chatId, cursor.ord, until.ord)
      : db
          .prepare(
            "SELECT msg_id, ord, kind, payload, created_at FROM chat_messages WHERE chat_id = ? AND ord >= ? ORDER BY ord ASC",
          )
          .all(chatId, cursor.ord)
  ) as (MsgDbRow & { ord: number })[];
  return {
    cutOrd: cursor.ord,
    rows: rows.map((r) => ({
      msgId: r.msg_id,
      ord: r.ord,
      kind: r.kind,
      payload: r.payload,
      createdAt: r.created_at,
    })),
  };
}

/** One chat's rows after an `ord`, oldest first — the paged transcript read
 *  behind `zeros local chat messages`. Scoped to the chat BEFORE paging, so
 *  another chat's traffic can never create gaps or leak through the cursor. */
export function listChatMessagesAfterOrd(
  chatId: string,
  afterOrd: number,
  limit: number,
): PersistedMessageRow[] {
  if (!chatId) return [];
  flushStreamingChatMessages(chatId);
  const rows = openZerosDb()
    .prepare(
      "SELECT msg_id, ord, kind, payload, created_at FROM chat_messages WHERE chat_id = ? AND ord > ? ORDER BY ord ASC LIMIT ?",
    )
    .all(chatId, afterOrd, Math.max(1, Math.min(limit, WINDOW_MAX_ROWS))) as (MsgDbRow & { ord: number })[];
  return rows.map((r) => ({
    msgId: r.msg_id,
    ord: r.ord,
    kind: r.kind,
    payload: r.payload,
    createdAt: r.created_at,
  }));
}

/** The highest `ord` in a chat (0 when empty) — the reset-undo guard reads this
 *  to confirm the truncated tail is still free before re-inserting at exact ords. */
export function maxChatMessageOrd(chatId: string): number {
  if (!chatId) return 0;
  flushStreamingChatMessages(chatId);
  const row = openZerosDb()
    .prepare("SELECT MAX(ord) AS max FROM chat_messages WHERE chat_id = ?")
    .get(chatId) as { max: number | null };
  return row?.max ?? 0;
}

/** Re-insert captured messages at their ORIGINAL ords (reset undo). Bumps `rev`
 *  from the global counter so the re-add out-revs the truncate's tombstone and a
 *  delta puller re-windows the restored tail rather than re-dropping it. Caller
 *  must have verified the ord range is free (maxChatMessageOrd < cutOrd). */
export function reinsertChatMessages(
  chatId: string,
  rows: PersistedMessageRow[],
): void {
  if (!chatId || rows.length === 0 || isChatErased(chatId)) return;
  flushStreamingChatMessages(chatId);
  const db = openZerosDb();
  const stmt = db.prepare(
    "INSERT OR REPLACE INTO chat_messages (chat_id, msg_id, ord, kind, payload, created_at, content, rev) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const tx = db.transaction((items: PersistedMessageRow[]) => {
    for (const m of items) {
      stmt.run(
        chatId,
        m.msgId,
        m.ord,
        m.kind,
        m.payload,
        m.createdAt,
        extractContent(m.payload),
        nextRev(),
      );
    }
  });
  tx(rows);
  if (observers) notifyStored(chatId, null);
}

export interface MessageSearchHit {
  chatId: string;
  msgId: string;
  payload: string;
  createdAt: number;
}

/** Full-text search over transcripts (FTS5). Each whitespace token is
 *  quoted (so `relay-core` etc. are literal, not FTS operators) and AND-ed;
 *  results are relevance-ranked.
 *
 *  `scope` restricts the search to a single chat (`chatId`) or workspace
 *  folder (`folder`). The relay handler REQUIRES a scope for remote callers and
 *  passes it here — previously the scope was checked-then-discarded, so a remote
 *  client got an UNFILTERED match across every chat on the host.
 *  `chatIds` restricts it to an explicit set (the chats a Local agent can
 *  see); an empty set matches nothing. */
export function searchMessages(
  query: string,
  limit = 50,
  scope?: { chatId?: string; folder?: string; chatIds?: readonly string[] },
): MessageSearchHit[] {
  flushStreamingChatMessages();
  const match = literalMessageSearch(query);
  if (!match) return [];
  if (scope?.chatIds && scope.chatIds.length === 0) return [];
  const db = openZerosDb();
  const params: unknown[] = [match];
  const byFolder = !scope?.chatId && !!scope?.folder;
  let sql =
    `SELECT m.chat_id AS chatId, m.msg_id AS msgId, m.payload AS payload, m.created_at AS createdAt
       FROM chat_messages_fts f
       JOIN chat_messages m ON m.rowid = f.rowid` +
    (byFolder ? ` JOIN chats c ON c.id = m.chat_id` : ``) +
    ` WHERE chat_messages_fts MATCH ?`;
  if (scope?.chatId) {
    sql += ` AND m.chat_id = ?`;
    params.push(scope.chatId);
  } else if (byFolder) {
    sql += ` AND c.folder = ?`;
    params.push(scope!.folder);
  }
  if (scope?.chatIds) {
    sql += ` AND m.chat_id IN (SELECT value FROM json_each(?))`;
    params.push(JSON.stringify(scope.chatIds));
  }
  sql += ` ORDER BY rank LIMIT ?`;
  params.push(limit);
  return db.prepare(sql).all(...params) as MessageSearchHit[];
}

/** The chats among `chatIds` that match, best first, each with its best
 *  message. Every chat takes one place, so a long one can't use up `limit`.
 *  The list goes in as one JSON value, however long it is. CROSS JOIN keeps
 *  the full-text index first; payloads are read only for the rows returned. */
export function searchChats(
  query: string,
  limit: number,
  chatIds: readonly string[],
): MessageSearchHit[] {
  flushStreamingChatMessages();
  const match = literalMessageSearch(query);
  if (!match || chatIds.length === 0) return [];
  return openZerosDb()
    .prepare(
      `WITH best AS (
         SELECT m.rowid AS id, min(f.rank) AS score
           FROM chat_messages_fts f
           CROSS JOIN chat_messages m ON m.rowid = f.rowid
          WHERE chat_messages_fts MATCH ? AND m.chat_id IN (SELECT value FROM json_each(?))
          GROUP BY m.chat_id
          ORDER BY score, id LIMIT ?)
       SELECT m.chat_id AS chatId, m.msg_id AS msgId, m.payload AS payload, m.created_at AS createdAt
         FROM best JOIN chat_messages m ON m.rowid = best.id
        ORDER BY best.score, best.id`,
    )
    .all(match, JSON.stringify(chatIds), limit) as MessageSearchHit[];
}

// ── Delta sync ──────────────────────────────────────────────

/** A transcript row changed since a pull cursor — carries its owning `chatId`
 *  (and `ord`) so the puller can route + order it, plus its `rev` so a capped
 *  pull can resume from the last delivered row. The message-table parallel
 *  to listChatsSince. */
export interface ChatMessageDelta extends PersistedMessage {
  chatId: string;
  ord: number;
  rev: number;
}

/** Hard cap on the rows one db.pull returns for the message half — so a single
 *  pull can't stream an unbounded transcript over the relay. When a pull hits
 *  this cap the caller MUST advance its cursor only to the last delivered rev
 *  rather than the global head, or rows past the cap would be skipped forever. */
export const CHAT_MESSAGE_DELTA_CAP = 2000;

/** Messages with `rev > since` across ALL chats, oldest-change first. The message
 *  half of db.pull — paired with tombstonesSince('msgreset', since) for clears/
 *  truncations. Bounded (`limit`) so one pull can't stream an unbounded transcript
 *  over the relay; a caller that hits the cap pulls again from the last row's rev. */
export function listChatMessagesSince(
  since: number,
  limit = CHAT_MESSAGE_DELTA_CAP,
): ChatMessageDelta[] {
  flushStreamingChatMessages();
  const rows = openZerosDb()
    .prepare(
      `SELECT chat_id, msg_id, ord, kind, payload, created_at, rev
       FROM chat_messages WHERE rev > ? ORDER BY rev LIMIT ?`,
    )
    .all(since, limit) as {
    chat_id: string;
    msg_id: string;
    ord: number;
    kind: string;
    payload: string;
    created_at: number;
    rev: number;
  }[];
  return rows.map((r) => ({
    chatId: r.chat_id,
    msgId: r.msg_id,
    ord: r.ord,
    kind: r.kind,
    payload: r.payload,
    createdAt: r.created_at,
    rev: r.rev,
  }));
}

/** One-time backfill: stamp a fresh global rev onto every message still at the
 *  default `rev = 0` (rows written before message-rev stamping landed), so message
 *  revs become meaningful for delta sync. Ordered by (chat_id, ord) for stable,
 *  chronological-within-chat revs. Idempotent — no rev=0 rows remain after the
 *  first pass — and cheap (skipped entirely when nothing is at rev=0). Returns the
 *  number of rows stamped. */
export function backfillChatMessageRevs(): number {
  const db = openZerosDb();
  const rows = db
    .prepare(
      "SELECT chat_id, msg_id FROM chat_messages WHERE rev = 0 ORDER BY chat_id, ord",
    )
    .all() as { chat_id: string; msg_id: string }[];
  if (rows.length === 0) return 0;
  const upd = db.prepare(
    "UPDATE chat_messages SET rev = ? WHERE chat_id = ? AND msg_id = ?",
  );
  const tx = db.transaction(() => {
    for (const r of rows) upd.run(nextRev(), r.chat_id, r.msg_id);
  });
  tx();
  return rows.length;
}
