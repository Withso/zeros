import { randomBytes, randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type { AgentHandover } from "@zeros/protocol/agent-handover";
import {
  AGENT_HANDOVER_ENDS, AgentHandoverItemSchema, AgentHandoverReportSchema, agentHandoverAnswerInTime, agentHandoverAnswerSigned, agentHandoverRepositories,
  type AGENT_HANDOVER_ANSWER_REFUSALS, type AgentHandoverAnswer, type AgentHandoverReport,
} from "@zeros/protocol/agent-handover-server";
import type { RemotePrincipal } from "@zeros/protocol/remote-host";
import type { HandoversEnd, HostAdapter } from "./adapter";
import { principalOf, type ControllerAuthority } from "./controllers";
import { handoverDigest, type HandoverStanding } from "./handovers";

type HandoverReport = Extract<AgentHandoverReport, { kind: "handover" }>;
type Change = Partial<Omit<HandoverReport, "kind" | "handoverId" | "counter">> & Pick<HandoverReport, "state">;
type Row = { handover_id: string; digest: string; deadline: number; challenge: string | null; asked_at: number | null; counter: number; report: string | null };
type Taken = Awaited<ReturnType<HostAdapter["passedOn"]>>;

const ENDS: ReadonlySet<string> = new Set(AGENT_HANDOVER_ENDS);
/** As long as Zeros keeps a row: it may ask by number until then. */
const DAY_MS = 24 * 60 * 60_000, KEPT_MS = 30 * DAY_MS;

export interface ServerHandoverHost {
  adapter: Pick<HostAdapter, "passedOn" | "mayAnswerHandover" | "handoverApp" | "knowsPeople" | "handoverStanding" | "stopHandover" | "handoverRepositories">;
  /** Who an app is here: the controller that paired with its key, while that one's grant stands. */
  controllers: Pick<ControllerAuthority, "byDeviceKey" | "grant" | "activeControllerIds">;
}

/**
 * Work that agents handed to this host through Zeros' server, decided here with the shared rule. The server is trusted with
 * nothing: a person's yes counts only when one of their apps that is paired here signed it, for this document and this host's own
 * number for the question, and the work then runs with that app's rights. The document is never kept, only its digest.
 */
export class ServerHandovers {
  /** Answers kept nowhere: about a number this host doesn't know, and where a person's agents may send work. Zeros asks again if one is lost. */
  private passing: AgentHandoverReport[] = [];
  /** What runs beside the questions to Zeros, by what it is about. */
  private readonly working = new Map<string, Promise<void>>();
  /** Told when work beside the questions changed something, so its report goes out now. */
  onChange?: () => void;

  constructor(private readonly db: Database.Database, private readonly host: ServerHandoverHost, private readonly now: () => number = Date.now) {}

  /**
   * Takes what the server offered. One it can't read, or can't judge now, is left without a word: Zeros offers it again.
   * Whatever takes time runs beside the questions, one at a time for each piece of work, so a stop, or a yes for other work,
   * never waits while a workspace is made. `ending`: this host stops, so what is left comes after its next start.
   * True when anything changed at once.
   */
  async take(items: readonly unknown[], ending: () => boolean = () => false): Promise<boolean> {
    let changed = false;
    for (const offered of items) {
      if (ending()) break;
      const item = AgentHandoverItemSchema.safeParse(offered);
      if (!item.success) continue;
      const { data } = item;
      if (data.kind === "state") changed = this.state(data.handoverId) || changed;
      else if (data.kind === "stop") this.beside(`stop ${data.handoverId}`, () => this.stop(data.handoverId));
      else if (!this.host.adapter.knowsPeople()) continue;
      else if (data.kind === "repositories") this.beside(`repositories ${data.requestId}`, () => this.repositories(data.requestId, data.accountId));
      else if (data.kind === "handover") this.beside(data.handover.handoverId, () => this.arrive(data.handover, data.leftMs));
      else this.beside(data.handover.handoverId, () => this.answer(data.handover, data.answer));
    }
    return changed;
  }

  /** Whether anything runs beside the questions. Zeros offers it again meanwhile, and that isn't a computer that is stuck. */
  busy(): boolean {
    return this.working.size > 0;
  }

  /** Work that began here, as it stands now: all, or the one with this number. True when anything changed. */
  refresh(handoverId?: string): boolean {
    const rows = this.db.prepare<[string | null], Row>(`SELECT * FROM host_server_handovers WHERE state IN ('queued', 'running', 'needs_answer')
      AND handover_id = coalesce(?, handover_id)`).all(handoverId ?? null);
    let changed = false;
    // A stop on its way says what it did itself.
    for (const row of rows) {
      const now = !this.working.has(`stop ${row.handover_id}`) && this.host.adapter.handoverStanding(row.handover_id);
      if (now) changed = this.follow(row, now) || changed;
    }
    return changed;
  }

  /** Questions whose time ran out end, and what Zeros no longer keeps is forgotten. */
  expire(): boolean {
    const now = this.now();
    this.db.prepare(`DELETE FROM host_server_handovers WHERE arrived_at < ? AND counter = sent AND state IN (${AGENT_HANDOVER_ENDS.map(() => "?").join(", ")})`)
      .run(now - KEPT_MS, ...AGENT_HANDOVER_ENDS);
    // Arrived, never decided, and nobody can answer it any more.
    this.db.prepare("DELETE FROM host_server_handovers WHERE counter = 0 AND deadline < ?").run(now - DAY_MS);
    // A yes that came in time and is being taken isn't late.
    const late = this.db.prepare<[number], Row>("SELECT * FROM host_server_handovers WHERE state = 'asking' AND deadline < ?").all(now)
      .filter(row => !this.working.has(row.handover_id));
    for (const row of late) this.record(row, { state: "no-answer" });
    return late.length > 0;
  }

  /** Questions that ended here before their person answered. Their apps offer no yes for them then. */
  end(reason: HandoversEnd, handoverIds: readonly string[]): boolean {
    const rows = handoverIds.flatMap(id => this.row(id) ?? []).filter(row => this.last(row)?.state === "asking");
    for (const row of rows) this.record(row, { state: "refused", reason });
    return rows.length > 0;
  }

  /** Whether anything of this host's still waits or works, so Zeros may have a stop or a question about it. */
  open(): boolean {
    return !!this.db.prepare(`SELECT 1 FROM host_server_handovers WHERE counter = 0 OR state NOT IN (${AGENT_HANDOVER_ENDS.map(() => "?").join(", ")}) LIMIT 1`)
      .get(...AGENT_HANDOVER_ENDS);
  }

  /** What Zeros hasn't confirmed yet, oldest first. One that only a newer Zeros can read, before somebody went back to this one, holds up no other. */
  unsent(): AgentHandoverReport[] {
    const rows = this.db.prepare<[], { report: string }>("SELECT report FROM host_server_handovers WHERE counter > sent ORDER BY arrived_at, handover_id").all();
    return [...rows.flatMap(row => AgentHandoverReportSchema.safeParse(JSON.parse(row.report)).data ?? []), ...this.passing];
  }

  /** Zeros has it, or will never need it again. */
  sent(report: AgentHandoverReport): void {
    if (report.kind === "handover")
      this.db.prepare("UPDATE host_server_handovers SET sent = ? WHERE handover_id = ? AND sent < ?").run(report.counter, report.handoverId, report.counter);
    else this.passing = this.passing.filter(other => other !== report);
  }

  private async arrive(handover: AgentHandover, leftMs: number): Promise<boolean> {
    const digest = handoverDigest(handover), now = this.now(), { handoverId } = handover;
    const known = this.row(handoverId);
    if (known?.counter) return this.again(known);
    // The same number never stands for another text; its deadline was set when it first came.
    if (known && known.digest !== digest) return false;
    if (!known) this.db.prepare("INSERT INTO host_server_handovers (handover_id, digest, arrived_at, deadline) VALUES (?, ?, ?, ?)").run(handoverId, digest, now, now + leftMs);
    const row = this.row(handoverId)!;
    if (row.deadline <= now) return this.record(row, { state: "dropped" });
    const app = this.host.adapter.handoverApp(handover, this.apps());
    if (!app) return this.record(row, { state: "refused", reason: "no-access" });
    return this.settle(row, await this.host.adapter.passedOn(randomUUID(), handover, app, false));
  }

  private async answer(handover: AgentHandover, answer: AgentHandoverAnswer): Promise<boolean> {
    const row = this.row(handover.handoverId), last = row && this.last(row);
    if (!row || !row.counter) return this.pass({ kind: "unknown", handoverId: handover.handoverId });
    if (!last) return false;
    if (last.state !== "asking" || last.refusedAnswer?.signature === answer.signature) return this.again(row);
    if (this.now() > row.deadline) return this.record(row, { state: "no-answer" });
    const refuse = (reason: typeof AGENT_HANDOVER_ANSWER_REFUSALS[number]) =>
      this.record(row, { state: "asking", challenge: row.challenge, refusedAnswer: { signature: answer.signature, reason } });
    if (handoverDigest(handover) !== row.digest) return refuse("document");
    if (answer.challenge !== row.challenge || !agentHandoverAnswerSigned(answer, handover)) return refuse("signature");
    if (!agentHandoverAnswerInTime(answer.signedAt, { askedAt: row.asked_at!, deadline: row.deadline })) return refuse("time");
    const app = this.app(answer.deviceKey);
    if (!app || !this.host.adapter.mayAnswerHandover(app, handover)) return refuse("app");
    if (answer.decision === "no") return this.record(row, { state: "denied" });
    const taken = await this.host.adapter.passedOn(randomUUID(), handover, app, true);
    return taken.state === "not-allowed" ? refuse("app") : this.settle(this.row(row.handover_id)!, taken);
  }

  /** The sender's stop. It never waits for work being decided: what didn't begin won't. */
  private async stop(handoverId: string): Promise<boolean> {
    const row = this.row(handoverId), last = row && this.last(row);
    if (!row) return this.pass({ kind: "unknown", handoverId });
    if (last && (endsHandover(last.state) || last.stop === "person-since")) return this.again(row);
    const said = await this.host.adapter.stopHandover(handoverId);
    const now = this.row(handoverId)!, current = this.last(now);
    if (!said) return false;
    if (current && endsHandover(current.state)) return this.again(now);
    if (said.stop === "ended") return this.record(now, { state: "stopped", chat: said.standing?.chat ?? null, stop: "ended" });
    return said.standing ? this.follow(now, said.standing, said.stop) || this.again(now) : false;
  }

  /** Where a person's agents may send work here, as their apps paired here may. */
  private async repositories(requestId: string, accountId: string): Promise<boolean> {
    const { disabled, repositories, agents } = await this.host.adapter.handoverRepositories(accountId, this.apps());
    this.pass(AgentHandoverReportSchema.parse({ kind: "repositories", requestId, accountId, disabled, repositories: agentHandoverRepositories(repositories), agents }));
    return true;
  }

  private state(handoverId: string): boolean {
    const row = this.row(handoverId);
    if (!row) return this.pass({ kind: "unknown", handoverId });
    return row.counter > 0 && this.again(row);
  }

  /** The apps paired here whose grants stand. */
  private apps(): RemotePrincipal[] {
    return this.host.controllers.activeControllerIds().flatMap(id => {
      const grant = this.host.controllers.grant(id);
      return grant ? [principalOf(grant)] : [];
    });
  }

  /** Work that runs beside the questions. One that fails is offered again by Zeros. */
  private beside(key: string, work: () => Promise<boolean>): void {
    if (this.working.has(key)) return;
    const running = work().then(changed => { if (changed) this.onChange?.(); }, () => {}).finally(() => this.working.delete(key));
    this.working.set(key, running);
  }

  /** What became of work that began here. A person who wrote since stays named in every later report, until it was stopped. */
  private follow(row: Row, now: HandoverStanding, stop = this.last(row)?.stop ?? null): boolean {
    // Before its chat it is still the question that this host asked.
    if (now.state === "asking" || !now.chat) return false;
    // One that was refused in its chat's queue never began there. Zeros keeps the chat it knows.
    const chat = now.state === "refused" ? null : now.chat;
    const change: Change = { state: now.state, reason: now.reason, chat, result: now.result, stop: stop === "person-since" && chat && now.state !== "stopped" ? stop : null };
    const last = this.last(row);
    if (last && (["state", "reason", "chat", "result", "stop"] as const).every(key => JSON.stringify(last[key]) === JSON.stringify(change[key]))) return false;
    return this.record(row, change);
  }

  /** A paired app by the key it signed with, while its grant stands. Whose it is and what it may do there, the adapter checks. */
  private app(deviceKey: string): RemotePrincipal | null {
    const paired = this.host.controllers.byDeviceKey(deviceKey), grant = paired && this.host.controllers.grant(paired.controllerId);
    return grant && grant.controllerId === paired.controllerId ? principalOf(grant) : null;
  }

  private settle(row: Row, taken: Taken): boolean {
    // It ended while it was decided.
    if (endsHandover(this.last(row)?.state ?? "")) return false;
    switch (taken.state) {
      case "ask": return this.ask(row);
      case "refused": return this.record(row, { state: "refused", reason: taken.reason });
      case "not-allowed": return this.record(row, { state: "refused", reason: "no-access" });
      case "failed": return this.record(row, { state: "dropped" });
      // Nothing is said: Zeros offers it again, and nothing starts twice.
      case "unavailable": return false;
      case "dropped": {
        const now = this.host.adapter.handoverStanding(row.handover_id);
        return !!now && this.follow(row, now);
      }
      default: return this.record(row, { state: taken.state === "queued" ? "queued" : "running", chat: { workspaceId: taken.workspaceId, chatId: taken.chatId } });
    }
  }

  /** Its own number for the question is saved with the report that carries it, before that goes out. */
  private ask(row: Row): boolean {
    const last = this.last(row);
    if (last?.state === "asking") return this.again(row);
    return this.record(row, { state: "asking", challenge: row.challenge ?? randomBytes(32).toString("base64url") }, row.asked_at ?? this.now());
  }

  private record(row: Row, change: Change, askedAt: number | null = row.asked_at): true {
    const report = AgentHandoverReportSchema.parse({
      kind: "handover", handoverId: row.handover_id, counter: row.counter + 1, challenge: null, refusedAnswer: null, reason: null, chat: null, result: null, stop: null, ...change,
    }) as HandoverReport;
    const changed = this.db.prepare("UPDATE host_server_handovers SET counter = ?, state = ?, report = ?, challenge = ?, asked_at = ? WHERE handover_id = ? AND counter = ?")
      .run(report.counter, report.state, JSON.stringify(report), report.challenge, askedAt, row.handover_id, row.counter).changes;
    if (!changed) throw new Error("Handed over work changed while it was decided");
    return true;
  }

  /** Zeros evidently lacks its last report: it goes again, unchanged. */
  private again(row: Row): false {
    this.db.prepare("UPDATE host_server_handovers SET sent = 0 WHERE handover_id = ?").run(row.handover_id);
    return false;
  }

  private pass(report: AgentHandoverReport): false {
    if (!this.passing.some(other => JSON.stringify(other) === JSON.stringify(report))) this.passing.push(report);
    return false;
  }

  private row(handoverId: string): Row | undefined {
    return this.db.prepare<[string], Row>("SELECT * FROM host_server_handovers WHERE handover_id = ?").get(handoverId);
  }

  private last(row: Row): HandoverReport | null {
    return row.report ? AgentHandoverReportSchema.safeParse(JSON.parse(row.report)).data as HandoverReport | undefined ?? null : null;
  }
}

export const endsHandover = (state: string) => ENDS.has(state);
