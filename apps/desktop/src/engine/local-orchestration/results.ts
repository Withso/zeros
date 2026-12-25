import type { AgentHandoverOver } from "@zeros/protocol/agent-handover-result";
import { parseCloudSessionId } from "../../../shared/cloud-session-id";
import { heardLocalElsewhere, keepLocalElsewhere, localElsewhere, moveLocalElsewhere, type LocalElsewhereRow } from "../db/local-orchestration";
import type { HandoverChat } from "../../../shared/agent-handover";

const LOOK_MS = 60_000, DAY_MS = 24 * 60 * LOOK_MS;
/** Within that time after it was seen at work, an end without a time of its own counts as having happened now. */
const SEEN_MS = 3 * LOOK_MS;
/** How often a chat goes on by itself without a person. Then they're asked, as between chats here. */
export const RESULT_ROUNDS = 50;

export interface ResultsDeps {
  /** How that chat stands now, and when its last turn ended if that place says so. `off`: no chat goes on by itself now. Throws while
   * nobody answers. `nothing`: a person stopped it, or it never began. `work`: the piece that is asked about, where that place tells
   * them apart. */
  look(sessionId: string, work: { chatId: string; requestId: string }): Promise<{ state: HandoverChat["state"]; endedAt: number | null; off?: boolean; nothing?: boolean }>;
  /** Whether that chat may go on: `later` while something works in it, `never` once the person stopped it, or it's archived or gone. */
  ready(chatId: string): "now" | "later" | "never";
  /** Whether Zeros still lets chats go on by themselves, asked right before one does. */
  on(): Promise<boolean>;
  /** One row and one turn for all of it. */
  tell(chatId: string, over: readonly AgentHandoverOver[]): Promise<"delivered" | "not_delivered" | "unknown">;
  /** What this chat had handed on is settled, and no turn began with it. */
  settled(chatId: string): void;
  /** It went on that often without a person. */
  held(chatId: string, rounds: number): void;
  now?(): number;
}

/**
 * Tells a chat here that work it handed to Cloud or a computer is over, once and only if its agent hasn't heard so. That place alone
 * says when it is over, and is looked at once a minute. A computer's end mostly comes sooner, from the app, which hears every turn end there.
 */
export class ElsewhereResults {
  private timer: NodeJS.Timeout | undefined;
  private closed = false;
  /** When a chat there was last seen at work, by this engine. */
  private readonly seen = new Map<string, number>();
  private readonly rounds = new Map<string, number>();
  /** Chats where a turn didn't start: how often, and from when on it's tried again. */
  private readonly tries = new Map<string, { count: number; at: number }>();
  private readonly busy = new Set<string>();

  constructor(private readonly deps: ResultsDeps) {}

  private get now(): number { return (this.deps.now ?? Date.now)(); }

  started(chatId: string, requestId: string, sessionId: string): void {
    keepLocalElsewhere(chatId, requestId, sessionId, this.now);
    this.seen.set(sessionId, this.now);
    this.arm();
  }

  /** Its agent read there that it's over, or stopped it. */
  heard(chatId: string, sessionId: string): void { moveLocalElsewhere({ chatId, sessionId }, ["open", "over"], "told"); }

  /** The person stopped this chat: nothing starts in it by itself for what it had handed on. */
  stopped(chatId: string): void { moveLocalElsewhere({ chatId }, ["open", "over", "telling"], "dropped"); }

  person(chatId: string): void { this.rounds.delete(chatId); this.tries.delete(chatId); }

  /** Whether a result can still start a turn in this chat by itself. What is a day old can't, also while nobody looks for it. */
  waits(chatId: string): boolean {
    const { now } = this;
    return this.busy.has(chatId) || localElsewhere("open", { chatId }).some(row => now - row.heardAt < DAY_MS) || localElsewhere("over", { chatId }).some(row => now - row.endedAt! <= DAY_MS);
  }

  /** A turn ended there. It may have been a person's own, so that chat is asked. */
  ended(sessionId: string): Promise<void> { return this.look(sessionId, true); }

  /** The way to that place is open again, or this engine has just started: an end may have been missed. */
  async back(there: (sessionId: string) => boolean): Promise<void> {
    await this.lookAt(there);
    await this.tellOver(({ sessionId }) => there(sessionId));
  }

  /** What was over already, and couldn't be told then. */
  private async tellOver(due: (row: LocalElsewhereRow) => boolean): Promise<void> {
    await Promise.all([...new Set(localElsewhere("over").filter(due).map(row => row.chatId))].map(chatId => this.idle(chatId)));
  }

  /** The chat's own turn is over. Returns whether it goes on now. */
  async idle(chatId: string): Promise<boolean> {
    // One turn at a time: what ends meanwhile comes with the next.
    if (this.closed || this.busy.has(chatId)) return false;
    this.busy.add(chatId);
    const had = localElsewhere("over", { chatId }).length > 0;
    let goes: Awaited<ReturnType<ElsewhereResults["flush"]>> = false;
    try { goes = await this.flush(chatId); } finally { this.busy.delete(chatId); }
    // Let go, or nobody can say whether its turn began.
    if (had && goes !== true && !this.waits(chatId)) this.deps.settled(chatId);
    return goes !== false;
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
  }

  private open(): string[] { return [...new Set(localElsewhere("open").map(row => row.sessionId))]; }

  /** Nothing is asked while nothing is open, and nothing tried while nothing waits. A computer is asked too: work can be over before this Mac knows that it began, and can
   * end there without a turn, when what it waited for was stopped. */
  arm(): void {
    if (this.timer || this.closed || !(this.open().length || localElsewhere("over").length)) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.lookAt(() => true).then(() => this.tellOver(({ chatId }) => (this.tries.get(chatId)?.at ?? 0) <= this.now)).catch(() => {});
    }, LOOK_MS);
    this.timer.unref?.();
  }

  private async lookAt(there: (sessionId: string) => boolean): Promise<void> {
    try { await Promise.all(this.open().filter(there).map(sessionId => this.look(sessionId, false))); } finally { this.arm(); }
  }

  private async look(sessionId: string, heardNow: boolean): Promise<void> {
    const { now } = this;
    const silent = localElsewhere("open", { sessionId }).filter(({ chatId, requestId, heardAt }) => now - heardAt >= DAY_MS && moveLocalElsewhere({ chatId, requestId }, ["open"], "dropped"));
    // What is sent there while it's asked doesn't end with it. Cloud says it of the whole chat, a computer of each piece of work.
    const asked = localElsewhere("open", { sessionId }), pieces = parseCloudSessionId(sessionId) ? asked.slice(-1).map(() => asked) : asked.map(row => [row]);
    const over = (await Promise.all(pieces.map(rows => this.ask(sessionId, rows, heardNow, now)))).flat();
    if (!localElsewhere("open", { sessionId }).length) this.seen.delete(sessionId);
    const chats = new Set(asked.concat(silent).map(row => row.chatId)), told = new Set(over.map(row => row.chatId));
    await Promise.all([...chats].map(chatId => told.has(chatId) ? this.idle(chatId) : this.waits(chatId) ? undefined : this.deps.settled(chatId)));
  }

  /** These pieces of work together. Returns them once they are over and there is something to tell. */
  private async ask(sessionId: string, rows: readonly LocalElsewhereRow[], heardNow: boolean, now: number): Promise<readonly LocalElsewhereRow[]> {
    const there = await this.deps.look(sessionId, rows.at(-1)!).catch(() => null);
    // Switched off, it stays open: once it's on again within the day, its chat is told.
    if (!there || there.off || this.closed) return [];
    // Whatever happens in that chat now is the person's own.
    if (there.nothing) {
      for (const { chatId, requestId } of rows) moveLocalElsewhere({ chatId, requestId }, ["open"], "dropped");
      return [];
    }
    if (there.state === "working" || there.state === "needs_answer") {
      this.seen.set(sessionId, now);
      heardLocalElsewhere(sessionId, now);
      return [];
    }
    // Nobody knows when: too long ago.
    const endedAt = there.endedAt ?? (heardNow || now - (this.seen.get(sessionId) ?? -Infinity) <= SEEN_MS ? now : 0);
    for (const { chatId, requestId } of rows) moveLocalElsewhere({ chatId, requestId }, ["open"], "over", { status: there.state === "error" ? "failed" : "completed", endedAt });
    return rows;
  }

  private async flush(chatId: string): Promise<boolean | "unknown"> {
    const { now } = this;
    for (const { requestId, endedAt } of localElsewhere("over", { chatId })) if (now - endedAt! > DAY_MS) moveLocalElsewhere({ chatId, requestId }, ["over"], "dropped");
    const over = localElsewhere("over", { chatId });
    if (!over.length) return false;
    const ready = this.deps.ready(chatId), rounds = this.rounds.get(chatId) ?? 0;
    if (ready === "later") return false;
    if (ready === "never") { moveLocalElsewhere({ chatId }, ["over"], "dropped"); return false; }
    if (rounds >= RESULT_ROUNDS) { this.deps.held(chatId, rounds); return false; }
    // Meanwhile the person can have written there. What a Stop ended isn't claimed any more.
    if (!await this.deps.on() || this.closed || this.deps.ready(chatId) !== "now") return false;
    const claimed = over.filter(({ requestId }) => moveLocalElsewhere({ chatId, requestId }, ["over"], "telling") === 1);
    if (!claimed.length) return false;
    const outcome = await this.deps.tell(chatId, [...new Map(claimed.map(row => [row.sessionId, { sessionId: row.sessionId, ended: row.status as AgentHandoverOver["ended"] }])).values()]).catch(() => "unknown" as const);
    // Without a clear answer it may have started, so it stays claimed and never comes twice.
    if (outcome === "unknown") return "unknown";
    if (outcome === "delivered") { this.rounds.set(chatId, rounds + 1); this.tries.delete(chatId); }
    else { const { count } = this.tries.get(chatId) ?? { count: 0 }; this.tries.set(chatId, { count: count + 1, at: now + LOOK_MS * 2 ** Math.min(count, 6) }); }
    for (const { requestId } of claimed) moveLocalElsewhere({ chatId, requestId }, ["telling"], outcome === "delivered" ? "told" : "over");
    return outcome === "delivered";
  }
}
