import { statfsSync } from "node:fs";
import path from "node:path";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import { emptyWriteAheadLog, eraseLeftover } from "../db/chat-deletion";
import { openZerosDb, zerosDbFile } from "../db/database";
import { headRev } from "../db/sync";

// Until now deleting a chat only took it out of the list. This removes, once, what those chats left behind, when their
// own records prove that their workspace is gone too. Everything else stays and is counted.

const STATE = "chat-leftovers";
const MB = 1024 ** 2;

interface State {
  /** Marks up to here are from before this version; `after` is the last one that was looked at. */
  through: number;
  after: number;
  deleted: number;
  kept: number;
  rows?: true;
  shrinks?: number;
  done?: true;
}

function readState(): State {
  const row = openZerosDb().prepare("SELECT value FROM janitor_state WHERE key = ?").get(STATE) as { value: string } | undefined;
  try {
    const value = JSON.parse(row?.value ?? "") as State;
    if (Number.isSafeInteger(value.through) && Number.isSafeInteger(value.after) && Number.isSafeInteger(value.kept)) return value;
  } catch { /* the first start with this version */ }
  const state: State = { through: headRev(), after: 0, deleted: 0, kept: 0 };
  writeState(state);
  return state;
}

function writeState(state: State): void {
  openZerosDb().prepare(
    "INSERT INTO janitor_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(STATE, JSON.stringify(state));
}

async function deleteRows(state: State, signal: AbortSignal): Promise<void> {
  const next = openZerosDb().prepare("SELECT id, rev FROM sync_tombstones WHERE kind = 'chat' AND rev > ? AND rev <= ? ORDER BY rev LIMIT 1");
  for (;;) {
    const mark = next.get(state.after, state.through) as { id: string; rev: number } | undefined;
    if (!mark) break;
    const result = eraseLeftover(mark.id);
    if (result === "erased") state.deleted++;
    if (result === "kept") state.kept++;
    state.after = mark.rev;
    signal.throwIfAborted();
    if (result === "nothing") { await nextTurn(); continue; }
    writeState(state);
    await delay(5, undefined, { signal });
  }
  emptyWriteAheadLog();
}

/** Give the space back, when it is a lot and there is room for the copy that SQLite makes. The database is held for as
 *  long as that takes, so a very large one keeps the space for its next messages. */
function shrink(): void {
  const db = openZerosDb(), number = (name: string) => db.pragma(name, { simple: true }) as number;
  const page = number("page_size"), total = number("page_count") * page, free = number("freelist_count") * page, used = total - free;
  if (free < 100 * MB || free < total / 4 || used > 500 * MB) return;
  const disk = statfsSync(path.dirname(zerosDbFile()));
  if (disk.bavail * disk.bsize < 3 * used + 100 * MB) return;
  const rows = () => JSON.stringify(db.prepare("SELECT count(*), max(rowid), total(rowid) FROM chat_messages").get());
  const before = rows();
  db.exec("VACUUM");
  // The search index refers to messages by row number.
  if (rows() !== before) db.exec("INSERT INTO chat_messages_fts(chat_messages_fts) VALUES('rebuild')");
  emptyWriteAheadLog();
}

/** One pass over old leftovers, in small steps after the start. An interruption goes on where it was. */
export async function deleteChatLeftovers({ signal, finishErasures, idle, idleCheckMs = 60_000 }: {
  signal: AbortSignal;
  finishErasures: () => Promise<void>;
  /** No agent works. */
  idle: () => boolean;
  idleCheckMs?: number;
}): Promise<void> {
  const state = readState();
  if (state.done) return;
  if (!state.rows) {
    await deleteRows(state, signal);
    state.rows = true;
    writeState(state);
    if (state.deleted || state.kept) console.log(`[Zeros] leftovers of deleted chats: removed=${state.deleted} kept=${state.kept}`);
  }
  // What was removed has a note for its file copies.
  if (state.deleted) await finishErasures();
  while (state.deleted && (state.shrinks ?? 0) < 2) {
    await delay(idleCheckMs, undefined, { signal });
    if (!idle()) continue;
    // Counted before: a start that ends in the middle must not try for ever.
    state.shrinks = (state.shrinks ?? 0) + 1;
    writeState(state);
    try { shrink(); break; } catch { /* once more, then the space stays for new messages */ }
  }
  state.done = true;
  writeState(state);
}
