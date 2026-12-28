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
import { registeredRemovalRoot } from "./projects";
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
    "DELETE FROM turns WHERE chat_id = @chatId",
    "DELETE FROM reset_undo WHERE chat_id = @chatId",
    "DELETE FROM session_records WHERE chat_id = @chatId",
    "DELETE FROM local_orchestration_notifications WHERE follower_chat_id = @chatId OR source_chat_id = @chatId",
    "DELETE FROM local_orchestration_shares WHERE holder_chat_id = @chatId OR (kind = 'chat' AND target_id = @chatId)",
    "DELETE FROM local_orchestration_card_answers WHERE chat_id = @chatId",
    "DELETE FROM local_orchestration_requests WHERE requester_chat_id = @chatId",
    "DELETE FROM local_orchestration_message_origins WHERE chat_id = @chatId",
    "DELETE FROM local_orchestration_human_stops WHERE chat_id = @chatId",
  ]) db.prepare(sql).run({ chatId });
  deleteMcpChatNotices(chatId);
  db.prepare("DELETE FROM settings WHERE key = ? AND scope = 'local'").run(CHAT_BINDING_PREFIX + chatId);
  // A chat that was hidden before has its mark. A second one would only announce the deletion again.
  if (!wasChatDeleted(chatId) || db.prepare("SELECT 1 FROM chats WHERE id = ?").get(chatId)) deleteChat(chatId);
}

function note({ chatId, roots }: ChatErasure): void {
  openZerosDb().prepare(
    "INSERT INTO janitor_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(NOTE + chatId, JSON.stringify({ roots }));
  recordTombstone("erased", chatId);
}

/** Delete one chat for good, with a note that its file copies are still there. */
export function eraseChat(chatId: string, roots: readonly string[]): void {
  overwriting(() => openZerosDb().transaction(() => {
    deleteChatRows(chatId);
    note({ chatId, roots });
  })());
  forgetChatMessages(chatId);
}

/** The same without a note and without refusing the id later: for a chat that has no file copies, or whose copies are
 *  removed together with those of others. */
export function deleteChatRowsFor(chatId: string): void {
  overwriting(() => openZerosDb().transaction(() => deleteChatRows(chatId))());
  forgetChatMessages(chatId);
}

export function hasChatRows(chatId: string): boolean {
  return !!openZerosDb().prepare(`SELECT 1 WHERE EXISTS (SELECT 1 FROM chat_messages WHERE chat_id = @chatId)
    OR EXISTS (SELECT 1 FROM turns WHERE chat_id = @chatId) OR EXISTS (SELECT 1 FROM reset_undo WHERE chat_id = @chatId)`).get({ chatId });
}

/** Returns how many went. Only for a chat that is in no list any more. */
export function deleteMessagesInPart(chatId: string, limit: number): number {
  return overwriting(() => openZerosDb().prepare(
    "DELETE FROM chat_messages WHERE rowid IN (SELECT rowid FROM chat_messages WHERE chat_id = ? LIMIT ?)",
  ).run(chatId, limit).changes);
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

/** The chats of `owner`: a workspace id, or the repository's own folders. A chat stored under another workspace, or in
 *  a folder that has a closer owner or two of them, is not its chat. */
function chatsOf(owner: { workspaceId: string } | { folders: readonly string[] }, extraRoots: readonly string[], keep: readonly string[]): ChatErasure[] {
  const db = openZerosDb();
  const target = "workspaceId" in owner ? owner.workspaceId : REPOSITORY;
  const owners = new Map<string, Set<string>>();
  const own = (folder: string | null, id: string) => {
    if (!folder || !path.isAbsolute(folder)) return;
    const key = spelling(folder);
    owners.set(key, (owners.get(key) ?? new Set()).add(id));
  };
  const folders = "folders" in owner ? new Set(owner.folders.map(spelling)) : new Set<string>();
  for (const folder of folders) own(folder, REPOSITORY);
  for (const row of db.prepare("SELECT id, path FROM workspaces").all() as { id: string; path: string }[]) own(row.path, row.id);
  for (const row of db.prepare("SELECT root_path AS path FROM repos WHERE hidden = 0").all() as { path: string | null }[])
    if (row.path && !folders.has(spelling(row.path))) own(row.path, row.path);
  const closest = (folder: string) => {
    if (!path.isAbsolute(folder)) return undefined;
    for (let at = spelling(folder); ; at = path.dirname(at)) {
      const found = owners.get(at);
      if (found || at === path.dirname(at)) return found;
    }
  };
  const kept = new Set(keep), turnFolders = db.prepare("SELECT DISTINCT folder FROM turns WHERE chat_id = ? AND folder IS NOT NULL");
  const chats = db.prepare(
    "SELECT c.id, c.folder, w.id AS stored FROM chats c LEFT JOIN workspaces w ON w.id = c.workspace_id",
  ).all() as { id: string; folder: string | null; stored: string | null }[];
  return chats.filter(chat => {
    if (kept.has(chat.id)) return false;
    const at = closest(chat.folder ?? "");
    return chat.stored ? chat.stored === target && (!at || at.has(target)) : at?.size === 1 && at.has(target);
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
  const root = registeredRemovalRoot(repoRoot);
  return chatsOf({ folders: [root, repoRoot, ...(chatFolder && path.isAbsolute(chatFolder) ? [chatFolder] : [])] }, [root], keep);
}

/** Review comments of a workspace, or of a repository's own folder. */
export function deleteReviewComments(owners: readonly string[]): void {
  const db = openZerosDb();
  overwriting(() => {
    for (const owner of new Set(owners)) db.prepare("DELETE FROM code_review_threads WHERE workspace_id = ?").run(owner);
  });
}

/** Deletions that are not finished. An older version may have saved such a chat again in the meantime: somebody
 *  uses it, so it stays and only the note goes. */
export function pendingChatErasures(): ChatErasure[] {
  const db = openZerosDb();
  const range = "key >= 'chat-erasure:' AND key < 'chat-erasure;'";
  db.prepare(`DELETE FROM janitor_state WHERE ${range} AND substr(key, ${NOTE.length + 1}) IN (SELECT id FROM chats)`).run();
  const rows = db.prepare(`SELECT key, value FROM janitor_state WHERE ${range} ORDER BY rowid`).all() as { key: string; value: string }[];
  return rows.map(({ key, value }) => {
    let roots: unknown;
    try { roots = (JSON.parse(value) as { roots?: unknown }).roots; } catch { /* the rows still go */ }
    return {
      chatId: key.slice(NOTE.length),
      roots: Array.isArray(roots) ? roots.filter((root): root is string => typeof root === "string" && root.length > 0) : [],
    };
  });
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
