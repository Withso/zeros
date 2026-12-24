import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import {
  AGENT_HANDOVERS_PER_HOUR, AgentChatPlaceSchema, agentChainId, agentHandoverMessage, type AgentChatPlace, type AgentHandover, type AgentHandoverRefusal,
} from "@zeros/protocol/agent-handover";
import { WORKSPACE_CHAIN_LIMITS } from "@zeros/protocol/workspace-tools";
import type { LocalModeLevel } from "@zeros/protocol/local-orchestration";
import { HOST_SESSION_MODES } from "./operation-params";

const HOUR_MS = 60 * 60_000, UNANSWERED_MS = 24 * HOUR_MS;
type Row = { digest: string; account_id: string; chat_id: string | null; operation_id: string | null; workspace_id: string | null };
export type AgentHandoverResult =
  | { state: "ask" }
  | { state: "refused"; reason: AgentHandoverRefusal }
  /** `dropped`: it never started, and won't. */
  | { state: "started" | "queued" | "running" | "dropped"; workspaceId: string; chatId: string };

/**
 * What a turn's agent would hand on. `handOns`: how often agents have handed work on since the person wrote, or null where
 * nobody knows, and then it may not. `beganIn`: the chat in which they wrote, or null for the turn's own.
 */
export type HandOns = { depth: number; handOns: number | null; personAt: number; beganIn: AgentChatPlace | null };

/** The provider's mode for a new chat, or undefined when it has none that strict here. */
export function handoverMode(provider: keyof typeof HOST_SESSION_MODES, level: LocalModeLevel): string | null | undefined {
  const modes = HOST_SESSION_MODES[provider];
  // Every other mode here asks before it acts, so it is never looser than Ask, Auto or Full access.
  return level === "plan" ? modes.find(mode => mode.id === "plan")?.id : modes[0]?.id ?? null;
}
export const handoverLevel = (modeId: string | null): LocalModeLevel => modeId === "plan" || modeId === "read-only" ? "plan" : "ask";
export const handoverDigest = (work: AgentHandover) => createHash("sha256").update(agentHandoverMessage(work)).digest("hex");

/** What agents elsewhere handed to this host: each piece of work once, by its number. The text isn't kept here. */
export class HostHandovers {
  constructor(private readonly db: Database.Database) {}

  find(handoverId: string): Row | undefined {
    return this.db.prepare<[string], Row>("SELECT digest, account_id, chat_id, operation_id, workspace_id FROM host_handovers WHERE handover_id = ?").get(handoverId);
  }

  /** It arrived and waits for an answer. A question that nobody answered in a day is forgotten: a later yes asks anew. */
  arrive(work: AgentHandover, now: number): void {
    this.db.prepare("DELETE FROM host_handovers WHERE chat_id IS NULL AND arrived_at < ?").run(now - UNANSWERED_MS);
    this.db.prepare("INSERT OR IGNORE INTO host_handovers (handover_id, digest, account_id, chain_id, arrived_at, sent_from) VALUES (?, ?, ?, ?, ?, ?)")
      .run(work.handoverId, handoverDigest(work), work.startedBy.accountId, agentChainId(work.startedBy.chat), now, work.from.chat.at === "computer" ? work.from.chat.computerId : null);
  }

  /** Whether this computer sent it for this person. Only then may one of their apps ask here about it for that computer. */
  sentBy(handoverId: string, computerId: string, accountId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM host_handovers WHERE handover_id = ? AND sent_from = ? AND account_id = ?").get(handoverId, computerId, accountId);
  }

  /** Whether that computer's work for this person has begun in this chat. Only there may it send more. */
  workedIn(chatId: string, computerId: string, accountId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM host_handovers WHERE chat_id = ? AND sent_from = ? AND account_id = ?").get(chatId, computerId, accountId);
  }

  /** This host made a workspace for it. A yes after a failure goes on there. */
  made(handoverId: string, workspaceId: string): void {
    this.db.prepare("UPDATE host_handovers SET workspace_id = ? WHERE handover_id = ?").run(workspaceId, handoverId);
  }

  /**
   * It begins, with the numbers of its turn. As in Local (hand-ons.ts), the later person counts: what an agent still sends for
   * the round before doesn't undo what this person has written here since. `joins`: other work runs or waits in that chat, and
   * of one round the higher number stays.
   */
  begin({ handoverId, handOns, personAt, startedBy: { accountId, chat }, from, to }: AgentHandover, chatId: string, operationId: string, joins: boolean): void {
    const wrote = this.wrote(chatId, accountId), later = wrote !== null && wrote > personAt, at = later ? wrote : personAt;
    const before = this.db.prepare("SELECT max(hand_ons) FROM host_handovers WHERE chat_id = ? AND account_id = ? AND person_at = ?").pluck().get(chatId, accountId, at) as number | null ?? 0;
    this.db.prepare(`UPDATE host_handovers SET chat_id = ?, operation_id = ?, depth = ?, hand_ons = ?, person_at = ?, began_in = ? WHERE handover_id = ? AND chat_id IS NULL`)
      .run(chatId, operationId, to.kind === "new-chat" ? from.depth + 1 : null, later ? before + 1 : joins ? Math.max(before, handOns) : handOns, at, later ? null : JSON.stringify(chat), handoverId);
  }

  private wrote(chatId: string, accountId: string): number | null {
    return this.db.prepare("SELECT wrote_at FROM host_chat_people WHERE chat_id = ? AND account_id = ?").pluck().get(chatId, accountId) as number | undefined ?? null;
  }

  /** How far below a person's chat it was made. One from before this was kept counts as the last, until a person writes there. */
  private depth(chatId: string): number {
    const made = this.db.prepare<[string, string], { depth: number | null; person_since: number }>("SELECT depth, person_since FROM host_handovers WHERE handover_id = ? AND chat_id = ?").get(chatId, chatId);
    return !made || made.person_since ? 0 : made.depth ?? WORKSPACE_CHAIN_LIMITS.depth;
  }

  /** For the turn that this message began. */
  handOns(chatId: string, operationId: string, accountId: string, now: number): HandOns {
    const work = this.db.prepare<[string, string], { hand_ons: number | null; person_at: number | null; began_in: string | null }>(
      "SELECT hand_ons, person_at, began_in FROM host_handovers WHERE operation_id = ? AND chat_id = ?").get(operationId, chatId);
    const wrote = this.wrote(chatId, accountId), depth = this.depth(chatId);
    if (!work || (wrote !== null && wrote > (work.person_at ?? 0))) return { depth, handOns: 0, personAt: wrote ?? now, beganIn: null };
    const beganIn = AgentChatPlaceSchema.nullable().safeParse(work.began_in === null ? null : JSON.parse(work.began_in));
    // A newer Zeros may have saved a place that this one can't read, before somebody went back to it.
    return { depth, handOns: beganIn.success ? work.hand_ons : null, personAt: work.person_at ?? now, beganIn: beganIn.data ?? null };
  }

  /** They don't want such work any more: a question that is still open counts for nothing later. */
  forgetOpen(accountId?: string): void {
    this.db.prepare("DELETE FROM host_handovers WHERE chat_id IS NULL AND account_id = coalesce(?, account_id)").run(accountId ?? null);
  }
  /** Whether this message carries work that was handed over: for this person, or for anybody. */
  carries(operationId: string, accountId?: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM host_handovers WHERE operation_id = ? AND account_id = coalesce(?, account_id)").get(operationId, accountId ?? null);
  }

  /** Those of the last hour, without this one. */
  arrived(work: AgentHandover, now: number): number {
    return this.db.prepare("SELECT count(*) FROM (SELECT 1 FROM host_handovers WHERE account_id = ? AND arrived_at > ? AND handover_id <> ? LIMIT ?)")
      .pluck().get(work.startedBy.accountId, now - HOUR_MS, work.handoverId, AGENT_HANDOVERS_PER_HOUR) as number;
  }

  /** The chats here that work for the message this chain began with. */
  chats(work: AgentHandover): string[] {
    return this.db.prepare("SELECT DISTINCT chat_id FROM host_handovers WHERE chain_id = ? AND chat_id IS NOT NULL AND person_since = 0")
      .pluck().all(agentChainId(work.startedBy.chat)) as string[];
  }

  /** A person wrote in this chat. It's theirs from then on, whoever made it, and no longer stopped. */
  person(chatId: string, accountId: string | null, now: number): void {
    this.db.prepare("UPDATE host_handovers SET person_since = 1 WHERE chat_id = ?").run(chatId);
    if (accountId) this.db.prepare(`INSERT INTO host_chat_people (chat_id, account_id, wrote_at) VALUES (?, ?, ?)
      ON CONFLICT (chat_id, account_id) DO UPDATE SET wrote_at = max(wrote_at, excluded.wrote_at)`).run(chatId, accountId, now);
    this.stop(chatId, false);
  }

  /** A person's Stop. Agents elsewhere can't start the chat again until a person does. */
  stop(chatId: string, stopped: boolean): void {
    this.db.prepare(stopped ? "INSERT OR IGNORE INTO host_stopped_chats (chat_id) VALUES (?)" : "DELETE FROM host_stopped_chats WHERE chat_id = ?").run(chatId);
  }

  stopped(chatId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM host_stopped_chats WHERE chat_id = ?").get(chatId);
  }
}
