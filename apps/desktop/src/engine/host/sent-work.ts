import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { HandoutDraftSchema, type HandoutDraft } from "../../../shared/agent-handout";
import type { HandoverCutOff } from "./handovers";

const HOUR_MS = 60 * 60_000;
/** Nobody hears any more of work whose end is longer ago, or that nobody could say anything about for so long. */
export const RESULT_KEPT_MS = 24 * HOUR_MS;
type Place = { computerId: string; workspaceId: string; chatId: string };
type Row = { digest: string; account_id: string; numbers: string; computer_id: string; workspace_id: string | null; to_chat_id: string | null; declined: number };
/** What stays the same when an agent asks once more for the same work: the other computer takes a number only with one document. */
const numbers = HandoutDraftSchema.omit({ to: true, text: true });
export type SentBefore = { state: "going"; draft: HandoutDraft } | { state: "begun"; place: Place } | { state: "declined" } | { state: "other" };
export type WorkEnd = "completed" | "failed";
/** The numbers of a turn that agents began, as in the contract's document. */
export type Round = Pick<HandoutDraft, "handOns" | "personAt" | "beganIn">;
/** Work elsewhere whose end its chat here still has to hear. */
export interface FollowedWork { handoverId: string; sessionId: string; accountId: string; chatId: string; workspaceId: string; sentIn: string; there: Place; ended: WorkEnd | null; round: Round }
type Followed = { handover_id: string; session_id: string; account_id: string; chat_id: string; numbers: string; sent_in: string; computer_id: string; workspace_id: string; to_chat_id: string; ended: WorkEnd | null };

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

  /** `follow`: its chat will hear of its end by itself, so work that waits for it goes on until then. */
  begun(handoverId: string, { workspaceId, chatId }: Pick<Place, "workspaceId" | "chatId">, { sentIn, sessionId, follow, now }: { sentIn: string; sessionId: string; follow: boolean; now: number }): void {
    this.db.prepare("UPDATE host_sent_work SET workspace_id = ?, to_chat_id = ?, sent_in = ?, session_id = ?, follow = ?, heard_at = ? WHERE handover_id = ?")
      .run(workspaceId, chatId, sentIn, sessionId, follow ? "open" : "closed", now, handoverId);
  }

  /** The person said no. Asking once more under the same number doesn't ask them again. */
  declined(handoverId: string): void {
    this.db.prepare("UPDATE host_sent_work SET declined = 1 WHERE handover_id = ? AND to_chat_id IS NULL").run(handoverId);
  }

  /** The work that this chat's agent sent to that one for this person, the oldest first. `followed`: nobody has told it of its end yet. */
  to(chatId: string, accountId: string, place: Place): { handoverId: string; sentAt: number; followed: boolean }[] {
    const rows = this.db.prepare("SELECT handover_id AS handoverId, sent_at AS sentAt, follow FROM host_sent_work WHERE chat_id = ? AND account_id = ? AND computer_id = ? AND workspace_id = ? AND to_chat_id = ? ORDER BY rowid")
      .all(chatId, accountId, place.computerId, place.workspaceId, place.chatId) as { handoverId: string; sentAt: number; follow: string | null }[];
    return rows.map(({ follow, ...row }) => ({ ...row, followed: follow !== null && follow !== "closed" }));
  }

  /** When agents here sent what began within the last hour, and when results began something here, the oldest first. */
  lastHour(now: number): number[] {
    return this.db.prepare("SELECT sent_at AS at FROM host_sent_work WHERE sent_at > ? AND to_chat_id IS NOT NULL UNION ALL SELECT told_at FROM host_results_told WHERE told_at > ? ORDER BY at").pluck().all(now - HOUR_MS, now - HOUR_MS) as number[];
  }

  /** Work in one of these states, the oldest first: all of it, or that of one chat. */
  followed(states: readonly ("open" | "over" | "held")[], chatId?: string): FollowedWork[] {
    // The states are this file's own words, and only so does the small index serve them.
    const rows = this.db.prepare<[string | null], Followed>(`SELECT handover_id, session_id, account_id, chat_id, numbers, sent_in, computer_id, workspace_id, to_chat_id, ended FROM host_sent_work
      WHERE follow IN (${states.map(state => `'${state}'`).join(", ")}) AND chat_id = coalesce(?, chat_id) ORDER BY rowid`).all(chatId ?? null);
    return rows.map(row => {
      const { from: { workspaceId }, handOns, personAt, beganIn } = numbers.parse(JSON.parse(row.numbers));
      return { handoverId: row.handover_id, sessionId: row.session_id, accountId: row.account_id, chatId: row.chat_id, workspaceId, sentIn: row.sent_in, ended: row.ended,
        there: { computerId: row.computer_id, workspaceId: row.workspace_id, chatId: row.to_chat_id }, round: { handOns, personAt, beganIn } };
    });
  }

  /** It goes on there. */
  goesOn(handoverId: string, now: number): void {
    this.db.prepare("UPDATE host_sent_work SET heard_at = ? WHERE handover_id = ? AND follow = 'open'").run(now, handoverId);
  }
  /** It ended there, and its chat has to hear so. */
  ended(handoverId: string, ended: WorkEnd, endedAt: number): boolean {
    return this.db.prepare("UPDATE host_sent_work SET follow = 'over', ended = ?, ended_at = ? WHERE handover_id = ? AND follow = 'open'").run(ended, endedAt, handoverId).changes > 0;
  }
  /** Its agent knows, or nobody will be told. */
  close(handoverId: string, now: number): boolean {
    return this.db.prepare("UPDATE host_sent_work SET follow = 'closed', heard_at = ? WHERE handover_id = ? AND follow IN ('open', 'over', 'held')").run(now, handoverId).changes > 0;
  }
  hold(handoverId: string, now: number): void {
    this.db.prepare("UPDATE host_sent_work SET follow = 'held', heard_at = ? WHERE handover_id = ? AND follow = 'over'").run(now, handoverId);
  }
  /** A person wrote in this chat, or `accountId` said yes, so agents may go on there: for everybody, or for that one. */
  release(chatId: string, accountId?: string): void {
    this.db.prepare("UPDATE host_sent_work SET follow = 'over' WHERE chat_id = ? AND account_id = coalesce(?, account_id) AND follow = 'held'").run(chatId, accountId ?? null);
  }
  /** Too long ago, or nobody could say anything about it for so long. */
  stale(now: number): FollowedWork[] {
    const ids = new Set(this.db.prepare("SELECT handover_id FROM host_sent_work WHERE follow IN ('open', 'over', 'held') AND CASE follow WHEN 'open' THEN heard_at ELSE ended_at END <= ?").pluck().all(now - RESULT_KEPT_MS) as string[]);
    return ids.size ? this.followed(["open", "over", "held"]).filter(({ handoverId }) => ids.has(handoverId)) : [];
  }

  /** This message tells the chat's agent of all of these. Only together with the message itself, so that neither a crash nor a second look starts it twice. */
  told(operationId: string, { chatId, accountId }: { chatId: string; accountId: string }, handoverIds: readonly string[], { handOns, personAt, beganIn }: Round, now: number): void {
    this.db.prepare("INSERT INTO host_results_told (operation_id, chat_id, account_id, hand_ons, person_at, began_in, told_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(operationId, chatId, accountId, handOns, personAt, beganIn && JSON.stringify(beganIn), now);
    for (const id of handoverIds) {
      const { changes } = this.db.prepare("UPDATE host_sent_work SET follow = 'closed', told_in = ?, heard_at = ? WHERE handover_id = ? AND follow = 'over'").run(operationId, now, id);
      if (!changes) throw new Error("This end was told already");
    }
  }
  /** That message never reached the agent. All of it is over as before, except for what these messages' turns sent. */
  untold(operationId: string, sentIn: readonly string[]): boolean {
    return this.db.prepare("UPDATE host_sent_work SET follow = 'over', told_in = NULL WHERE told_in = ? AND sent_in NOT IN (SELECT value FROM json_each(?))").run(operationId, JSON.stringify(sentIn)).changes > 0;
  }
  cutOff(operationId: string, why: HandoverCutOff): void {
    this.db.prepare("UPDATE host_results_told SET cut_off = coalesce(cut_off, ?) WHERE operation_id = ?").run(why, operationId);
  }

  /**
   * What came of the turn that this message began: the messages after it that told its agent of a result, the newest last, and
   * whether another one can still come. `closedAt`: since when the last of its work can't start anything any more.
   */
  after(operationId: string, now: number): { told: { operationId: string; cutOff: HandoverCutOff | null }[]; waits: boolean; closedAt: number | null } {
    const turns = "WITH RECURSIVE turns(id) AS (SELECT ? UNION SELECT w.told_in FROM turns JOIN host_sent_work w ON w.sent_in = turns.id WHERE w.told_in IS NOT NULL)";
    const told = this.db.prepare(`${turns} SELECT operation_id AS operationId, cut_off AS cutOff FROM host_results_told WHERE operation_id IN (SELECT id FROM turns) ORDER BY told_at, hand_ons`).all(operationId) as { operationId: string; cutOff: HandoverCutOff | null }[];
    const work = this.db.prepare<[string, number], { waits: number | null; closedAt: number | null }>(`${turns} SELECT max(CASE follow WHEN 'open' THEN heard_at WHEN 'over' THEN ended_at END > ?) AS waits, max(CASE WHEN follow IN ('held', 'closed') THEN heard_at END) AS closedAt
      FROM host_sent_work WHERE sent_in IN (SELECT id FROM turns)`).get(operationId, now - RESULT_KEPT_MS)!;
    return { told, waits: !!work.waits, closedAt: work.closedAt };
  }
  /** The messages whose turns led to this one by a result, and this one. */
  origins(operationId: string): string[] {
    return this.db.prepare("WITH RECURSIVE turns(id) AS (SELECT ? UNION SELECT w.sent_in FROM turns JOIN host_sent_work w ON w.told_in = turns.id WHERE w.sent_in IS NOT NULL) SELECT id FROM turns").pluck().all(operationId) as string[];
  }

  /** The device from which this person last wrote in a chat here, or whose app brought work into it. */
  device(workspaceId: string, chatId: string, accountId: string): string | null {
    return this.db.prepare(`SELECT s.sender_controller FROM host_transcript t JOIN host_transcript_senders s ON s.turn_id = t.turn_id AND s.seq = t.seq
      WHERE t.workspace_id = ? AND t.chat_id = ? AND t.kind = 'user' AND s.sender_account = ? ORDER BY t.seq DESC LIMIT 1`).pluck().get(workspaceId, chatId, accountId) as string | undefined ?? null;
  }
}
