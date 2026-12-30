// Which files a person's other devices sent to a chat of this Mac. They go with the chat once it is deleted for good.
// The notes live in janitor_state, which older versions keep but do not read: a chat that one of those deletes is seen later.

import { openZerosDb } from "./index";

export type ChatFiles = {
  /** Of the chats that were deleted. An archived one is still there, and so is one whose messages were taken back. */
  deleted(): { chatId: string; ids: string[] }[];
  /** A chat that is still there and has this file too: it was sent there as well, or that chat goes on from the one that had it. */
  other(workspaceId: string, id: string): string | null;
  note(chatId: string, ids: readonly string[]): void;
  forget(chatId: string): void;
};

const idsIn = (value: string | undefined): string[] => {
  let ids: unknown;
  try { ids = JSON.parse(value ?? "[]"); } catch { /* Then nothing is known of it. */ }
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
};

/** Each account has its own files here, so it also has its own notes. */
export function chatFiles(accountId: string): ChatFiles {
  const prefix = `chat-files:${accountId}:`, range = { from: prefix, to: prefix.slice(0, -1) + ";" };
  const notes = "FROM janitor_state WHERE key >= @from AND key < @to", chat = `substr(key, ${prefix.length + 1})`;
  return {
    deleted: () => (openZerosDb().prepare(`SELECT ${chat} AS chatId, value ${notes} AND NOT EXISTS (SELECT 1 FROM chats WHERE id = ${chat})`)
      .all(range) as { chatId: string; value: string }[]).map(({ chatId, value }) => ({ chatId, ids: idsIn(value) })),
    other(workspaceId, id) {
      const db = openZerosDb();
      return (db.prepare(`SELECT ${chat} ${notes} AND instr(value, @id) AND EXISTS (SELECT 1 FROM chats WHERE id = ${chat})`).pluck().get({ ...range, id }) ??
        db.prepare(`SELECT c.id FROM chats c JOIN chat_messages m ON m.chat_id = c.id
          WHERE c.folder = (SELECT path FROM workspaces WHERE canonical_id = @workspaceId)
            AND m.kind = 'text' AND json_extract(m.payload, '$.role') = 'user' AND instr(m.payload, @id)`).pluck().get({ workspaceId, id }) ?? null) as string | null;
    },
    note(chatId, ids) {
      const db = openZerosDb();
      db.transaction(() => {
        const noted = db.prepare("SELECT value FROM janitor_state WHERE key = ?").pluck().get(prefix + chatId) as string | undefined;
        db.prepare("INSERT OR REPLACE INTO janitor_state (key, value) VALUES (?, ?)").run(prefix + chatId, JSON.stringify([...new Set([...idsIn(noted), ...ids])]));
      }).immediate();
    },
    forget(chatId) { openZerosDb().prepare("DELETE FROM janitor_state WHERE key = ?").run(prefix + chatId); },
  };
}
