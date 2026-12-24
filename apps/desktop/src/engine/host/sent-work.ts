import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { HandoutDraftSchema, type HandoutDraft } from "../../../shared/agent-handout";

const HOUR_MS = 60 * 60_000;
type Place = { computerId: string; workspaceId: string; chatId: string };
type Row = { digest: string; account_id: string; numbers: string; computer_id: string; workspace_id: string | null; to_chat_id: string | null; declined: number };
/** What stays the same when an agent asks once more for the same work: the other computer takes a number only with one document. */
const numbers = HandoutDraftSchema.omit({ to: true, text: true });
export type SentBefore = { state: "going"; draft: HandoutDraft } | { state: "begun"; place: Place } | { state: "declined" } | { state: "other" };

/** Work that this host's agents handed to other computers, by its number: which chat sent it and where it went. Its text is never here. */
export class HostSentWork {
  constructor(private readonly db: Database.Database) {}

  /** Kept before it goes out, since the answer can be lost with this process. `other`: the number stands for other work. */
  going(draft: HandoutDraft, accountId: string, computerId: string, now: number): SentBefore {
    const { to, text, ...rest } = draft, { handoverId, from: { chatId } } = draft, digest = createHash("sha256").update(JSON.stringify([to, text])).digest("hex");
    this.db.prepare(`INSERT OR IGNORE INTO host_sent_work (handover_id, digest, account_id, chat_id, computer_id, numbers, sent_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(handoverId, digest, accountId, chatId, computerId, JSON.stringify(rest), now);
    const row = this.db.prepare<[string], Row>("SELECT digest, account_id, numbers, computer_id, workspace_id, to_chat_id, declined FROM host_sent_work WHERE handover_id = ?").get(handoverId)!;
    if (row.digest !== digest || row.account_id !== accountId) return { state: "other" };
    if (row.to_chat_id) return { state: "begun", place: { computerId: row.computer_id, workspaceId: row.workspace_id!, chatId: row.to_chat_id } };
    return row.declined ? { state: "declined" } : { state: "going", draft: { ...numbers.parse(JSON.parse(row.numbers)), to, text } };
  }

  begun(handoverId: string, { workspaceId, chatId }: Pick<Place, "workspaceId" | "chatId">): void {
    this.db.prepare("UPDATE host_sent_work SET workspace_id = ?, to_chat_id = ? WHERE handover_id = ?").run(workspaceId, chatId, handoverId);
  }

  /** The person said no. Asking once more under the same number doesn't ask them again. */
  declined(handoverId: string): void {
    this.db.prepare("UPDATE host_sent_work SET declined = 1 WHERE handover_id = ? AND to_chat_id IS NULL").run(handoverId);
  }

  /** The work that this chat's agent sent to that one for this person, the oldest first. */
  to(chatId: string, accountId: string, place: Place): { handoverId: string; sentAt: number }[] {
    return this.db.prepare("SELECT handover_id AS handoverId, sent_at AS sentAt FROM host_sent_work WHERE chat_id = ? AND account_id = ? AND computer_id = ? AND workspace_id = ? AND to_chat_id = ? ORDER BY rowid")
      .all(chatId, accountId, place.computerId, place.workspaceId, place.chatId) as { handoverId: string; sentAt: number }[];
  }

  /** When agents here sent what began within the last hour, the oldest first. */
  lastHour(now: number): number[] {
    return this.db.prepare("SELECT sent_at FROM host_sent_work WHERE sent_at > ? AND to_chat_id IS NOT NULL ORDER BY sent_at").pluck().all(now - HOUR_MS) as number[];
  }
}
