import { existsSync, statfsSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { deleteChatRowsFor, deleteMessagesInPart, emptyWriteAheadLog, hasChatRows } from "../db/chat-deletion";
import { openZerosDb, zerosDbFile } from "../db/database";
import { headRev } from "../db/sync";
import { designWorktreesRoot, legacyWorktreesRoot, worktreesRoot } from "../git/state";
import { deleteSnapshotRefsOf, isGitWorkTree } from "../git/turns-git";

// Until now deleting a chat only took it out of the list. This removes, once, what those chats left behind. It goes by
// the marks of deleted chats alone: messages without a chat can also belong to one that is not saved yet.

const STATE = "chat-leftovers";
const MB = 1024 ** 2;
const PART = 100;

interface State {
  /** Marks up to here are from before this version; `after` is the last one that was looked at. */
  through: number;
  after: number;
  deleted: number;
  /** Decided already: with part of its messages gone, the rest could tell something else. */
  deleting?: string;
  /** Chats whose workspace is still in Zeros: nobody asked to delete those. */
  kept: string[];
  rows?: true;
  copies?: true;
  shrinks?: number;
  done?: true;
}

function readState(): State {
  const row = openZerosDb().prepare("SELECT value FROM janitor_state WHERE key = ?").get(STATE) as { value: string } | undefined;
  try {
    const value = JSON.parse(row?.value ?? "") as State;
    if (Number.isSafeInteger(value.through) && Number.isSafeInteger(value.after) && Array.isArray(value.kept)) return value;
  } catch { /* the first start with this version */ }
  const state: State = { through: headRev(), after: 0, deleted: 0, kept: [] };
  writeState(state);
  return state;
}

function writeState(state: State): void {
  openZerosDb().prepare(
    "INSERT INTO janitor_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(STATE, JSON.stringify(state));
}

const inside = (folder: string, root: string) => folder === root || folder.startsWith(root.endsWith("/") ? root : `${root}/`);

/** Whether the workspace of a deleted chat is still in Zeros. The chat's row is gone, so its turns, its undo records and
 *  the files its tools touched have to tell. A worktree that is in none of the lists was deleted. */
function workspaceStillExists(chatId: string): boolean {
  const db = openZerosDb();
  const workspaces = db.prepare("SELECT id, path FROM workspaces").all() as { id: string; path: string }[];
  const roots = [...workspaces.map((row) => row.path),
    ...(db.prepare("SELECT root_path AS path FROM repos WHERE hidden = 0 AND root_path IS NOT NULL").all() as { path: string }[]).map((row) => row.path)];
  const recorded = db.prepare(`SELECT workspace_id AS id, folder FROM turns WHERE chat_id = @chatId
    UNION SELECT NULL, folder FROM reset_undo WHERE chat_id = @chatId`).all({ chatId }) as { id: string | null; folder: string | null }[];
  if (recorded.some((row) => workspaces.some((workspace) => workspace.id === row.id))) return true;
  const folders = recorded.flatMap((row) => row.folder ?? []);
  if (folders.length) return folders.some((folder) => roots.some((root) => inside(folder, root)));

  let seen = false;
  const managed = [worktreesRoot(), designWorktreesRoot(), legacyWorktreesRoot()].map((root) => `${root}/`);
  for (const { payload } of db.prepare("SELECT payload FROM chat_messages WHERE chat_id = ? AND kind = 'tool'").iterate(chatId) as Iterable<{ payload: string }>) {
    for (const base of managed) for (let at = payload.indexOf(base); at >= 0; at = payload.indexOf(base, at + base.length)) {
      const worktree = /^[^/"\\]+\/[^/"\\\s]+/.exec(payload.slice(at + base.length, at + base.length + 512))?.[0];
      if (worktree && !workspaces.some((workspace) => inside(base + worktree, workspace.path) || inside(workspace.path, base + worktree))) return false;
    }
    seen ||= roots.some((root) => payload.includes(`${root}/`) || payload.includes(`${root}"`));
  }
  return seen;
}

async function deleteRows(state: State, signal: AbortSignal): Promise<void> {
  const next = openZerosDb().prepare(`SELECT id, rev FROM sync_tombstones WHERE kind = 'chat' AND rev > ? AND rev <= ?
    AND NOT EXISTS (SELECT 1 FROM chats WHERE chats.id = sync_tombstones.id) ORDER BY rev LIMIT 1`);
  for (;;) {
    const mark = next.get(state.after, state.through) as { id: string; rev: number } | undefined;
    if (!mark) break;
    if (hasChatRows(mark.id)) {
      if (state.deleting !== mark.id && workspaceStillExists(mark.id)) state.kept.push(mark.id);
      else {
        state.deleting = mark.id;
        writeState(state);
        // The chat is out of every list already, so its messages can go in parts that nobody has to wait for.
        while (deleteMessagesInPart(mark.id, PART) > 0) await delay(5, undefined, { signal });
        deleteChatRowsFor(mark.id);
        state.deleted++;
      }
      await delay(5, undefined, { signal });
    }
    state.after = mark.rev;
    writeState(state);
  }
  emptyWriteAheadLog();
}

/** Repositories are shared with other versions of the app that have a database of their own: only copies of chats that
 *  this database marks as deleted go. */
async function deleteCopies(state: State, signal: AbortSignal): Promise<void> {
  const db = openZerosDb();
  const marked = (db.prepare(`SELECT id FROM sync_tombstones WHERE kind = 'chat' AND rev <= ?
    AND NOT EXISTS (SELECT 1 FROM chats WHERE chats.id = sync_tombstones.id)`).all(state.through) as { id: string }[]).map((row) => row.id);
  const kept = new Set(state.kept), gone = marked.filter((id) => !kept.has(id));
  if (!gone.length) return;
  const roots = db.prepare("SELECT root_path AS root FROM repos WHERE root_path IS NOT NULL UNION SELECT repo_root FROM workspaces").all() as { root: string }[];
  for (const { root } of roots) {
    signal.throwIfAborted();
    if (path.isAbsolute(root) && existsSync(root) && await isGitWorkTree(root)) await deleteSnapshotRefsOf(root, gone, signal);
  }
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
export async function deleteChatLeftovers({ signal, idle, idleCheckMs = 60_000 }: {
  signal: AbortSignal;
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
    if (state.deleted || state.kept.length)
      console.log(`[Zeros] leftovers of deleted chats: removed=${state.deleted} kept-with-their-workspace=${state.kept.length}`);
  }
  if (!state.copies) {
    await deleteCopies(state, signal);
    state.copies = true;
    writeState(state);
  }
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
