// Deleting a chat for good: its messages, turns, copies and every other row that belongs to it.
//
// The rows of one chat go in one transaction. The hidden file copies in Git cannot take part in it, so the same
// transaction leaves a note; workspace/chat-erasure.ts removes the copies and then the note, also after a restart.
// The notes live in janitor_state, which older versions keep but do not read.

import path from "node:path";
import { deleteChat, wasChatDeleted } from "./chats";
import { openZerosDb } from "./index";
import { forgetLocalChat } from "./local-orchestration";
import { deleteMcpChatNotices } from "./mcp-servers";
import { flushStreamingChatMessages, forgetChatMessages } from "./messages";
import { formerRepoRoots, movedFolder, registeredRemovalRoot } from "./projects";
import { nextRev, recordTombstone } from "./sync";

export interface ChatErasure {
  chatId: string;
  /** Folders of the repository that can hold the chat's hidden file copies. */
  roots: readonly string[];
}

const NOTE = "chat-erasure:";
/** Setting that ties a chat to its checkout (workspace/local-chat-binding.ts). */
export const CHAT_BINDING_PREFIX = "local.chat-binding.v1.";

/** SQLite leaves deleted text in the file until the space is used again. Here the space is overwritten at once. */
function overwriting<T>(run: () => T): T {
  const db = openZerosDb();
  const prior = db.pragma("secure_delete", { simple: true }) as number;
  db.pragma("secure_delete = ON");
  try {
    return run();
  } finally {
    db.pragma(`secure_delete = ${prior === 2 ? "FAST" : prior ? "ON" : "OFF"}`);
  }
}

/** The write-ahead log holds older versions of the pages. False while a reader needs it: try again later. */
export function emptyWriteAheadLog(): boolean {
  const db = openZerosDb();
  const wait = db.pragma("busy_timeout", { simple: true }) as number;
  db.pragma("busy_timeout = 0");
  try {
    const [result] = db.pragma("wal_checkpoint(TRUNCATE)") as Array<{ busy: number }>;
    return result?.busy === 0;
  } catch {
    return false;
  } finally {
    db.pragma(`busy_timeout = ${wait}`);
  }
}

/** Everything that belongs to this chat and to no other. Links of the chats it started keep its bare id, so those
 *  stay related. Runs inside the caller's transaction. */
function deleteChatRows(chatId: string): void {
  const db = openZerosDb();
  forgetLocalChat(chatId);
  for (const sql of [
    "DELETE FROM chat_messages WHERE chat_id = @chatId",
    "DELETE FROM drive_turns WHERE chat_id = @chatId",
    "DELETE FROM turns WHERE chat_id = @chatId",
    "DELETE FROM reset_undo WHERE chat_id = @chatId",
    "DELETE FROM session_records WHERE chat_id = @chatId",
    "DELETE FROM local_orchestration_notifications WHERE follower_chat_id = @chatId OR source_chat_id = @chatId",
    "DELETE FROM local_orchestration_shares WHERE holder_chat_id = @chatId OR (kind = 'chat' AND target_id = @chatId)",
    "DELETE FROM local_orchestration_card_answers WHERE chat_id = @chatId",
    "DELETE FROM local_orchestration_requests WHERE requester_chat_id = @chatId",
    "DELETE FROM local_orchestration_message_origins WHERE chat_id = @chatId",
    "DELETE FROM local_orchestration_human_stops WHERE chat_id = @chatId",
    "DELETE FROM pr_auto_fix WHERE chat_id = @chatId",
  ]) db.prepare(sql).run({ chatId });
  deleteMcpChatNotices(chatId);
  db.prepare("DELETE FROM settings WHERE key = ? AND scope = 'local'").run(CHAT_BINDING_PREFIX + chatId);
  // A chat that was hidden before has its mark. A second one would only announce the deletion again.
  if (!wasChatDeleted(chatId) || db.prepare("SELECT 1 FROM chats WHERE id = ?").get(chatId)) deleteChat(chatId);
}

function notedRoots(value: string): string[] {
  let roots: unknown;
  try { roots = (JSON.parse(value) as { roots?: unknown }).roots; } catch { /* the rows still go */ }
  return Array.isArray(roots) ? roots.filter((root): root is string => typeof root === "string" && root.length > 0) : [];
}

function note({ chatId, roots }: ChatErasure): void {
  openZerosDb().prepare(
    "INSERT INTO janitor_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(NOTE + chatId, JSON.stringify({ roots }));
  recordTombstone("erased", chatId);
}

/** Finish one chat that `hideChatsForErasure` has noted. Null when the note is gone, or when an older version saved the
 *  chat again in the meantime: somebody uses it, so it stays and only the note goes. Read where it is deleted. */
export function eraseNotedChat(chatId: string): ChatErasure | null {
  const db = openZerosDb();
  const erasure = overwriting(() => db.transaction(() => {
    const noted = db.prepare("SELECT value FROM janitor_state WHERE key = ?").get(NOTE + chatId) as { value: string } | undefined;
    if (!noted) return null;
    if (db.prepare("SELECT 1 FROM chats WHERE id = ?").get(chatId)) {
      finishChatErasure(chatId);
      return null;
    }
    deleteChatRows(chatId);
    return { chatId, roots: notedRoots(noted.value) };
  }).immediate());
  if (erasure) forgetChatMessages(chatId);
  return erasure;
}

/** Without a note and without refusing the id later: for a chat that has no file copies. */
export function deleteChatRowsFor(chatId: string): void {
  overwriting(() => openZerosDb().transaction(() => deleteChatRows(chatId))());
  forgetChatMessages(chatId);
}

export function hasChatRows(chatId: string): boolean {
  return !!openZerosDb().prepare(`SELECT 1 WHERE EXISTS (SELECT 1 FROM chat_messages WHERE chat_id = @chatId)
    OR EXISTS (SELECT 1 FROM turns WHERE chat_id = @chatId) OR EXISTS (SELECT 1 FROM reset_undo WHERE chat_id = @chatId)`).get({ chatId });
}

/** Take many chats out of every list at once, before each is deleted in its own transaction. Joins a transaction
 *  that is already open, so a workspace and its chats leave together. */
export function hideChatsForErasure(chats: readonly ChatErasure[]): void {
  if (chats.length === 0) return;
  overwriting(() => openZerosDb().transaction(() => {
    for (const chat of chats) {
      deleteChat(chat.chatId);
      note(chat);
    }
  })());
}

const REPOSITORY = "repository";
/** macOS writes the same folder with and without /private. */
const spelling = (folder: string) => path.resolve(folder).replace(/^\/private(\/(?:var|tmp|etc)\/)/, "$1");

/** Finds the closest owners of a folder: workspace ids, `REPOSITORY` for these own folders of a repository, or the path
 *  of another repository. */
function folderOwners(ownFolders: readonly string[]): (folder: string) => ReadonlySet<string> | undefined {
  const db = openZerosDb();
  const owners = new Map<string, Set<string>>();
  const own = (folder: string | null, id: string) => {
    if (!folder || !path.isAbsolute(folder)) return;
    const key = spelling(folder);
    owners.set(key, (owners.get(key) ?? new Set()).add(id));
  };
  const folders = new Set(ownFolders.map(spelling));
  for (const folder of folders) own(folder, REPOSITORY);
  for (const row of db.prepare("SELECT id, path FROM workspaces").all() as { id: string; path: string }[]) own(row.path, row.id);
  for (const row of db.prepare("SELECT root_path AS path FROM repos WHERE hidden = 0").all() as { path: string | null }[])
    if (row.path && !folders.has(spelling(row.path))) own(row.path, row.path);
  return (folder) => {
    if (!path.isAbsolute(folder)) return undefined;
    for (let at = spelling(folder); ; at = path.dirname(at)) {
      const found = owners.get(at);
      if (found || at === path.dirname(at)) return found;
    }
  };
}

const onlyOwner = (owners: ReadonlySet<string> | undefined, target: string) => owners?.size === 1 && owners.has(target);

/** The chats of `owner`: a workspace id, or the repository's own folders. A chat stored under another workspace, or in
 *  a folder that has a closer owner or two of them, is not its chat. */
function chatsOf(owner: { workspaceId: string } | { folders: readonly string[] }, extraRoots: readonly string[], keep: readonly string[]): ChatErasure[] {
  const db = openZerosDb();
  const target = "workspaceId" in owner ? owner.workspaceId : REPOSITORY;
  const closest = folderOwners("folders" in owner ? owner.folders : []);
  const kept = new Set(keep), turnFolders = db.prepare("SELECT DISTINCT folder FROM turns WHERE chat_id = ? AND folder IS NOT NULL");
  const chats = db.prepare(
    "SELECT c.id, c.folder, w.id AS stored FROM chats c LEFT JOIN workspaces w ON w.id = c.workspace_id",
  ).all() as { id: string; folder: string | null; stored: string | null }[];
  return chats.filter(chat => {
    if (kept.has(chat.id)) return false;
    const at = closest(chat.folder ?? "");
    return chat.stored ? chat.stored === target && (!at || at.has(target)) : onlyOwner(at, target);
  }).map(chat => ({
    chatId: chat.id,
    roots: [...new Set([...extraRoots, chat.folder ?? "", ...(turnFolders.all(chat.id) as { folder: string }[]).map(row => row.folder)])]
      .filter(folder => path.isAbsolute(folder)),
  }));
}

export function workspaceChats(workspace: { id: string; repoRoot: string }, keep: readonly string[] = []): ChatErasure[] {
  return chatsOf({ workspaceId: workspace.id }, [workspace.repoRoot], keep);
}

/** `chatFolder` is the folder as the window knows it, which can be a link to the registered one. */
export function repositoryChats(repoRoot: string, chatFolder?: string, keep: readonly string[] = []): ChatErasure[] {
  return chatsOf({ folders: repositoryFolders(repoRoot, chatFolder) }, [registeredRemovalRoot(repoRoot)], keep);
}

export const repositoryFolders = (repoRoot: string, chatFolder?: string): string[] =>
  [registeredRemovalRoot(repoRoot), repoRoot, ...(chatFolder && path.isAbsolute(chatFolder) ? [chatFolder] : [])];

/** Whether a chat in `folder` belongs to the repository with these own folders. */
export const isRepositoryFolder = (folder: string, ownFolders: readonly string[]): boolean =>
  onlyOwner(folderOwners(ownFolders)(folder), REPOSITORY);

/** Review comments of a repository's own folder, also from before it was moved. */
export function deleteRepositoryReviewComments(repoRoot: string): void {
  const root = registeredRemovalRoot(repoRoot);
  deleteReviewComments([repoRoot, root, ...formerRepoRoots(root)]);
}

/** Review comments of a workspace. */
export function deleteReviewComments(owners: readonly string[]): void {
  const db = openZerosDb();
  overwriting(() => {
    for (const owner of new Set(owners)) db.prepare("DELETE FROM code_review_threads WHERE workspace_id = ?").run(owner);
  });
}

/** The chats whose deletion is not finished. */
export function pendingChatErasures(): string[] {
  return (openZerosDb().prepare("SELECT key FROM janitor_state WHERE key >= 'chat-erasure:' AND key < 'chat-erasure;' ORDER BY rowid")
    .all() as { key: string }[]).map(({ key }) => key.slice(NOTE.length));
}

/** Where a deleted chat belonged, by its own records. Null unless it has a turn, and every record names a workspace or
 *  a repository that is no longer in Zeros; else the folders of the repositories that can hold its file copies. */
function goneOwner(chatId: string): string[] | null {
  const db = openZerosDb();
  const records = db.prepare(`SELECT 1 AS turn, workspace_id AS id, folder FROM turns WHERE chat_id = @chatId
    UNION SELECT 0, NULL, folder FROM reset_undo WHERE chat_id = @chatId`).all({ chatId }) as { turn: number; id: string | null; folder: string | null }[];
  // Undo only knows the Git root, which can be a repository around the one of the chat.
  if (!records.some((record) => record.turn)) return null;
  const inside = (folder: string, roots: readonly string[]) => roots.some((root) => `${folder}/`.startsWith(root === "/" ? root : `${root}/`));
  const workspaces = db.prepare("SELECT id, path, repo_root AS root FROM workspaces").all() as { id: string; path: string; root: string }[];
  const repositories = db.prepare("SELECT root_path AS root, hidden FROM repos WHERE root_path IS NOT NULL").all() as { root: string; hidden: number }[];
  const removed = repositories.filter((row) => row.hidden).map((row) => spelling(row.root));
  const live = [...workspaces.map((row) => row.path), ...repositories.filter((row) => !row.hidden).map((row) => row.root)].map(spelling);
  const gone = records.every(({ id, folder }) => {
    // A repository's own folder has its path for an id, or one that every repository shared.
    const workspace = id && id !== "local-main" && !path.isAbsolute(id) ? id : null;
    const before = [folder, workspace ? null : id].filter((place): place is string => !!place && path.isAbsolute(place));
    const places = before.map((place) => spelling(movedFolder(place)));
    // A turn names the Git root too, so a live folder inside can be where the chat was.
    if ([...before.map(spelling), ...places].some((place) => inside(place, live) || live.some((folder) => inside(folder, [place])))) return false;
    // A folder alone can be one that the workspace had before, so it only counts in a repository that was removed.
    return workspace ? !workspaces.some((row) => row.id === workspace) : places.length > 0 && places.every((place) => inside(place, removed));
  });
  return gone ? [...new Set([...repositories, ...workspaces].map((row) => row.root))].filter((root) => path.isAbsolute(root)) : null;
}

/** What an earlier version left of a chat that it marked as deleted. The mark alone does not prove that anybody asked
 *  for it. The mark and the proof are read where the chat is deleted. */
export function eraseLeftover(chatId: string): "erased" | "kept" | "nothing" {
  const db = openZerosDb();
  const result = overwriting(() => db.transaction(() => {
    if (!wasChatDeleted(chatId) || db.prepare("SELECT 1 FROM chats WHERE id = ?").get(chatId) || !hasChatRows(chatId)) return "nothing";
    const roots = goneOwner(chatId);
    if (!roots) return "kept";
    deleteChatRows(chatId);
    note({ chatId, roots });
    return "erased";
  }).immediate());
  if (result === "erased") forgetChatMessages(chatId);
  return result;
}

/** The rows are gone, but not the file copies in these folders. */
export function keepChatErasure(chatId: string, roots: readonly string[]): void {
  openZerosDb().prepare("UPDATE janitor_state SET value = ? WHERE key = ?").run(JSON.stringify({ roots }), NOTE + chatId);
}

/** Rows and file copies are gone. */
export function finishChatErasure(chatId: string): void {
  openZerosDb().prepare("DELETE FROM janitor_state WHERE key = ?").run(NOTE + chatId);
}

/** Close a tab that was never used. Decided where it is deleted: with a message, a turn, something that Undo can
 *  bring back or a saved draft the chat is archived like any other. */
export function deleteChatIfUnused(chatId: string, hasDraft: boolean): boolean {
  if (!chatId) return false;
  flushStreamingChatMessages(chatId);
  const db = openZerosDb();
  return db.transaction(() => {
    if (hasDraft || hasChatRows(chatId)) {
      db.prepare("UPDATE chats SET archived = 1, pinned = 0, updated_at = MAX(?, updated_at + 1), rev = ? WHERE id = ? AND archived = 0")
        .run(Date.now(), nextRev(), chatId);
      return false;
    }
    deleteChatRows(chatId);
    return true;
  })();
}
