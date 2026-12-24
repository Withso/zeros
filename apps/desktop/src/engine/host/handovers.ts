import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import {
  AGENT_HANDOVERS_PER_HOUR, agentChainId, agentHandoverMessage, type AgentHandover, type AgentHandoverRefusal,
} from "@zeros/protocol/agent-handover";
import type { LocalModeLevel } from "@zeros/protocol/local-orchestration";
import { HOST_SESSION_MODES } from "./operation-params";

const HOUR_MS = 60 * 60_000, UNANSWERED_MS = 24 * HOUR_MS;
type Row = { digest: string; account_id: string; chat_id: string | null; operation_id: string | null; workspace_id: string | null };
export type AgentHandoverResult =
  | { state: "ask" }
  | { state: "refused"; reason: AgentHandoverRefusal }
  /** `dropped`: it never started, and won't. */
  | { state: "started" | "queued" | "running" | "dropped"; workspaceId: string; chatId: string };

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
    this.db.prepare("INSERT OR IGNORE INTO host_handovers (handover_id, digest, account_id, chain_id, arrived_at) VALUES (?, ?, ?, ?, ?)")
      .run(work.handoverId, handoverDigest(work), work.startedBy.accountId, agentChainId(work.startedBy.chat), now);
  }

  /** This host made a workspace for it. A yes after a failure goes on there. */
  made(handoverId: string, workspaceId: string): void {
    this.db.prepare("UPDATE host_handovers SET workspace_id = ? WHERE handover_id = ?").run(workspaceId, handoverId);
  }

  begin(handoverId: string, chatId: string, operationId: string): void {
    this.db.prepare("UPDATE host_handovers SET chat_id = ?, operation_id = ? WHERE handover_id = ? AND chat_id IS NULL").run(chatId, operationId, handoverId);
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
  person(chatId: string): void {
    this.db.prepare("UPDATE host_handovers SET person_since = 1 WHERE chat_id = ?").run(chatId);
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
