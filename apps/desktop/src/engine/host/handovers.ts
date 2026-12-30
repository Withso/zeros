import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import {
  AGENT_HANDOVERS_PER_HOUR, AgentChatPlaceSchema, agentChainId, agentHandoverMessage, type AgentChatPlace, type AgentHandover, type AgentHandoverRefusal,
} from "@zeros/protocol/agent-handover";
import { agentHandoverResult } from "@zeros/protocol/agent-handover-server";
import { WORKSPACE_CHAIN_LIMITS } from "@zeros/protocol/workspace-tools";
import { localModeLevel, type LocalModeLevel } from "@zeros/protocol/local-orchestration";
import type { HostSessionProvider } from "./agent-sessions";
import type { Round } from "./sent-work";
import { HOST_ASK_MODES, hostMode } from "./session-modes";

const HOUR_MS = 60 * 60_000, UNANSWERED_MS = 24 * HOUR_MS;
/** Why work ended that nobody stopped: its person lost access or didn't answer in time, or its turn was cut off otherwise. */
export type HandoverCutOff = Extract<AgentHandoverRefusal, "no-access" | "unanswered"> | "other";
/** Where work would begin: in a workspace, or in a new one that this host makes for it. */
export type HandoverGoal = { repositoryId: string; workspaceId: string | null };
type Row = { digest: string; account_id: string; chat_id: string | null; operation_id: string | null; workspace_id: string | null; person_since: number; stopped_at: number | null; cut_off: HandoverCutOff | null };
export type AgentHandoverResult =
  | { state: "ask" }
  | { state: "refused"; reason: AgentHandoverRefusal }
  /** `dropped`: it never started, and won't. */
  | { state: "started" | "queued" | "running" | "dropped"; workspaceId: string; chatId: string };
/**
 * Where work that came here stands, in the shapes' words, whoever asks. `asking`: it came, and didn't begin. `reason`: why it
 * was refused in its chat's queue, or why its turn failed, where that is known. `result`: the last answer of its turn, once that
 * is done, or what it had written until it failed. Work that its agent handed on may start further turns of it once that is over:
 * until then it goes on, and its last turn has the result. `personSince`: a person wrote in its chat since, so its sender's stop leaves
 * it alone. `senderStopped`: that stop ended it.
 */
export type HandoverStanding = {
  state: "asking" | "queued" | "running" | "needs_answer" | "done" | "failed" | "refused" | "stopped" | "dropped";
  reason: AgentHandoverRefusal | null;
  chat: { workspaceId: string; chatId: string } | null;
  result: { text: string; cut: boolean } | null;
  personSince: boolean;
  senderStopped: boolean;
  /** When it was over, once it is. Null also where only its state says that it never began. */
  endedAt: number | null;
};

/**
 * How the turn that carried it ended: its last answer cut to the limit, and said to be cut when it couldn't be read whole. A turn
 * that ended early is `stopped` only when somebody stopped it.
 */
export function handoverEnd({ stopReason, answer, whole }: { stopReason: string; answer: string; whole: boolean }, cutOff: HandoverCutOff | null = null): Pick<HandoverStanding, "state" | "reason" | "result"> {
  if (stopReason === "cancelled" && !cutOff) return { state: "stopped", reason: null, result: null };
  const { text, cut } = agentHandoverResult(answer), done = stopReason === "end_turn";
  return { state: done ? "done" : "failed", reason: done || cutOff === "other" ? null : cutOff, result: { text, cut: cut || !whole } };
}

/**
 * What a turn's agent would hand on. `handOns`: how often agents have handed work on since the person wrote, or null where
 * nobody knows, and then it may not. `beganIn`: the chat in which they wrote, or null for the turn's own.
 */
export type HandOns = { depth: number; handOns: number | null; personAt: number; beganIn: AgentChatPlace | null };

/**
 * The provider's mode for a new chat, or undefined when it has none that strict here. Whatever the work wishes for beyond
 * Plan, it starts asking: the question that the person said yes to names no mode.
 */
export function handoverMode(provider: HostSessionProvider, level: LocalModeLevel): string | undefined {
  return level === "plan" ? hostMode(provider, "plan")?.id : HOST_ASK_MODES[provider];
}
/** The host stores Ask first as null and represents the separate Full access choice as bypass. */
export function handoverLevel(provider: string | null, modeId: string | null): LocalModeLevel | null {
  if (modeId === null) return "ask";
  if (!provider || !Object.hasOwn(HOST_ASK_MODES, provider)) return null;
  if (modeId === HOST_ASK_MODES[provider as HostSessionProvider]) return "ask";
  if (modeId === "bypass" && hostMode(provider, modeId)?.free) return "full";
  return localModeLevel(provider, modeId);
}

/** A host turn cannot send in a mode offered only by the desktop. */
export function sendingLevel(provider: string | null, modeId: string | null): LocalModeLevel | null {
  const level = handoverLevel(provider, modeId);
  if (!level || level === "plan" || modeId === null) return level;
  return hostMode(provider, modeId) ? level : null;
}

export const handoverDigest = (work: AgentHandover) => createHash("sha256").update(agentHandoverMessage(work)).digest("hex");

/** What agents elsewhere handed to this host: each piece of work once, by its number. The text isn't kept here. */
export class HostHandovers {
  constructor(private readonly db: Database.Database) {}

  find(handoverId: string): Row | undefined {
    return this.db.prepare<[string], Row>("SELECT digest, account_id, chat_id, operation_id, workspace_id, person_since, stopped_at, cut_off FROM host_handovers WHERE handover_id = ?")
      .get(handoverId);
  }

  /** The work a message carries, by its number. */
  byOperation(operationId: string): string | undefined {
    return this.db.prepare("SELECT handover_id FROM host_handovers WHERE operation_id = ?").pluck().get(operationId) as string | undefined;
  }

  /** Whether a message carried work into a chat that was made for handed over work, whose model its sender named or left open. */
  sentTo(chatId: string, operationId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM host_handovers WHERE handover_id = ? AND chat_id = ?").get(chatId, chatId) && this.byOperation(operationId) !== undefined;
  }

  /** Its sender stopped it. */
  halt(handoverId: string, now: number): void {
    this.db.prepare("UPDATE host_handovers SET stopped_at = coalesce(stopped_at, ?) WHERE handover_id = ?").run(now, handoverId);
  }

  /** The message that carried it, or its turn, ended without anybody's stop. The first reason stays. */
  cutOff(operationId: string, why: HandoverCutOff): void {
    this.db.prepare("UPDATE host_handovers SET cut_off = coalesce(cut_off, ?) WHERE operation_id = ?").run(why, operationId);
  }

  /** It arrived and waits for an answer. A question that nobody answered in a day is forgotten: a later yes asks anew. */
  arrive(work: AgentHandover, now: number, goal: HandoverGoal | null = null): void {
    this.db.prepare("DELETE FROM host_handovers WHERE chat_id IS NULL AND arrived_at < ?").run(now - UNANSWERED_MS);
    this.db.prepare("INSERT OR IGNORE INTO host_handovers (handover_id, digest, account_id, chain_id, arrived_at, sent_from, goal) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(work.handoverId, handoverDigest(work), work.startedBy.accountId, agentChainId(work.startedBy.chat), now, work.from.chat.at === "computer" ? work.from.chat.computerId : null, goal && JSON.stringify(goal));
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
    const before = this.highest(chatId, accountId, at);
    this.db.prepare(`UPDATE host_handovers SET chat_id = ?, operation_id = ?, depth = ?, hand_ons = ?, person_at = ?, began_in = ? WHERE handover_id = ? AND chat_id IS NULL`)
      .run(chatId, operationId, to.kind === "new-chat" ? from.depth + 1 : null, later ? before + 1 : joins ? Math.max(before, handOns) : handOns, at, later ? null : JSON.stringify(chat), handoverId);
  }

  /** How often agents have handed work on in this round, as far as it has come to this chat. */
  private highest(chatId: string, accountId: string, personAt: number): number {
    const round = [chatId, accountId, personAt] as const;
    return this.db.prepare(`SELECT max(hand_ons) FROM (SELECT hand_ons FROM host_handovers WHERE chat_id = ? AND account_id = ? AND person_at = ?
      UNION ALL SELECT hand_ons FROM host_results_told WHERE chat_id = ? AND account_id = ? AND person_at = ?)`).pluck().get(...round, ...round) as number | null ?? 0;
  }

  /** The numbers of a turn that begins in this chat with the results of work it sent, which counts as handing it back. As in
   * `begin`, the later person counts, and of one round the higher number. */
  back(chatId: string, accountId: string, sent: readonly Round[]): Round {
    const wrote = this.wrote(chatId, accountId), latest = sent.reduce((a, b) => b.personAt > a.personAt || (b.personAt === a.personAt && b.handOns > a.handOns) ? b : a);
    const own = wrote !== null && wrote > latest.personAt, personAt = own ? wrote : latest.personAt;
    return { handOns: Math.max(own ? 0 : latest.handOns, this.highest(chatId, accountId, personAt)) + 1, personAt, beganIn: own ? null : latest.beganIn };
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
    const work = this.db.prepare<[string, string, string, string], { hand_ons: number | null; person_at: number | null; began_in: string | null }>(
      `SELECT hand_ons, person_at, began_in FROM host_handovers WHERE operation_id = ? AND chat_id = ?
       UNION ALL SELECT hand_ons, person_at, began_in FROM host_results_told WHERE operation_id = ? AND chat_id = ?`).get(operationId, chatId, operationId, chatId);
    const wrote = this.wrote(chatId, accountId), depth = this.depth(chatId);
    if (!work || (wrote !== null && wrote > (work.person_at ?? 0))) return { depth, handOns: 0, personAt: wrote ?? now, beganIn: null };
    const beganIn = AgentChatPlaceSchema.nullable().safeParse(work.began_in === null ? null : JSON.parse(work.began_in));
    // A newer Zeros may have saved a place that this one can't read, before somebody went back to it.
    return { depth, handOns: beganIn.success ? work.hand_ons : null, personAt: work.person_at ?? now, beganIn: beganIn.data ?? null };
  }

  /** What waits for an answer: for one person, or for everybody. */
  open(accountId?: string): { handoverId: string; accountId: string; goal: HandoverGoal | null }[] {
    const rows = this.db.prepare<[string | null], { handover_id: string; account_id: string; goal: string | null }>("SELECT handover_id, account_id, goal FROM host_handovers WHERE chat_id IS NULL AND account_id = coalesce(?, account_id)").all(accountId ?? null);
    return rows.map(row => ({ handoverId: row.handover_id, accountId: row.account_id, goal: row.goal === null ? null : JSON.parse(row.goal) as HandoverGoal }));
  }
  /** Such a question ended here, so it counts for nothing later. */
  forget(handoverId: string): void {
    this.db.prepare("DELETE FROM host_handovers WHERE handover_id = ? AND chat_id IS NULL").run(handoverId);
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

  /** A person wrote in this chat. It's theirs from then on, whoever made it, and no longer stopped. The work that became theirs. */
  person(chatId: string, accountId: string | null, now: number): string[] {
    const theirs = this.db.prepare("UPDATE host_handovers SET person_since = 1 WHERE chat_id = ? AND person_since = 0 RETURNING handover_id").pluck().all(chatId) as string[];
    if (accountId) this.counts(chatId, accountId, now);
    this.stop(chatId, false);
    return theirs;
  }
  /** From this person's word on, agents have handed nothing on in this chat yet. */
  counts(chatId: string, accountId: string, now: number): void {
    this.db.prepare(`INSERT INTO host_chat_people (chat_id, account_id, wrote_at) VALUES (?, ?, ?)
      ON CONFLICT (chat_id, account_id) DO UPDATE SET wrote_at = max(wrote_at, excluded.wrote_at)`).run(chatId, accountId, now);
  }

  /** A person's Stop. Agents elsewhere can't start the chat again until a person does. */
  stop(chatId: string, stopped: boolean): void {
    this.db.prepare(stopped ? "INSERT OR IGNORE INTO host_stopped_chats (chat_id) VALUES (?)" : "DELETE FROM host_stopped_chats WHERE chat_id = ?").run(chatId);
  }

  stopped(chatId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM host_stopped_chats WHERE chat_id = ?").get(chatId);
  }
}
