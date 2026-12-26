import { randomUUID } from "node:crypto";
import { LocalOrchestrationError } from "@zeros/protocol/local-orchestration";
import { HANDOVER_RESULTS, HANDOVER_START_MS, HandoverResponseSchema, type AgentHandoverDraft, type HandoverChat, type HandoverResults } from "../../../shared/agent-handover";

const CLOSED = "Zeros has to be open on this Mac to hand work to another computer.";
const closed = () => new LocalOrchestrationError("UNAVAILABLE", CLOSED);
const TIMEOUT_MS = 90_000;
type Waiting = { action: keyof HandoverResults; done(data: unknown): void; fail(error: Error): void };

/**
 * The engine's end of the private pipe to the app's main process, for handed over work alone. Nothing waits for an app that
 * isn't there. An answer that comes after the pipe was replaced belongs to nobody.
 */
export class HandoverLine {
  private readonly waiting = new Map<string, Waiting>();
  private others = false;
  private results = false;
  /** Set by the engine. The app heard a turn end in a chat on a computer, or reaches a place again: null for all of them. `off`: no result comes now, as there is no other place or Zeros lets no chat go on by itself. */
  hears?: { ended(sessionId: string): void; back(hostId: string | null): void; off(): void };

  /** Main asks what became of the work for as long as it may take to begin, and answers before this gives up. */
  constructor(private readonly write: (line: string) => void, private readonly timeoutMs = TIMEOUT_MS, private readonly startMs = HANDOVER_START_MS + TIMEOUT_MS) {}

  readonly available = (): boolean => this.others;
  readonly resultsCome = (): boolean => this.results;
  readonly computers = (signal?: AbortSignal) => this.ask("computers", {}, signal);
  readonly send = (draft: AgentHandoverDraft, agreed: boolean, signal?: AbortSignal, always = false) => this.ask("send", { draft, agreed, ...(always && { always }) }, signal);
  readonly read = (at: { hostId: string; workspaceId: string; chatId: string }, messages: boolean, signal?: AbortSignal, seen: { after?: string | undefined; known?: HandoverChat["state"] | undefined; work?: string | undefined } = {}) =>
    this.ask("read", { ...at, messages, ...seen }, signal);
  readonly mayGoOn = () => this.ask("results", {});
  readonly stop = (hostId: string, handoverIds: readonly string[], signal?: AbortSignal) => this.ask("stop", { hostId, handoverIds }, signal);

  private ask<K extends keyof HandoverResults>(action: K, fields: object, signal?: AbortSignal): Promise<HandoverResults[K]> {
    signal?.throwIfAborted();
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const end = () => { this.waiting.delete(requestId); clearTimeout(timer); signal?.removeEventListener("abort", stop); };
      const fail = (error: Error) => { end(); reject(error); };
      // A yes may have arrived there although nothing came back: also when the agent's program gives up on this call.
      const stop = () => {
        if (action === "send" && "agreed" in fields && fields.agreed) return done({ state: "unknown" });
        try { this.write(`${JSON.stringify({ type: "handover.cancel", requestId })}\n`); } catch { /* The app is gone, and its question with it. */ }
        fail(new LocalOrchestrationError("STALE", "The turn that asked for this has ended."));
      };
      const timer = setTimeout(() => action === "send" ? done({ state: "unknown" }) : fail(new LocalOrchestrationError("TIMEOUT", "The other computer didn't answer.", { retryable: true })), action === "send" ? this.startMs : this.timeoutMs);
      timer.unref?.();
      const done = (data: unknown) => {
        const parsed = HANDOVER_RESULTS[action].safeParse(data);
        if (!parsed.success) return fail(new LocalOrchestrationError("UNAVAILABLE", "The other computer's answer can't be read."));
        end(); resolve(parsed.data as HandoverResults[K]);
      };
      this.waiting.set(requestId, { action, done, fail });
      signal?.addEventListener("abort", stop, { once: true });
      try { this.write(`${JSON.stringify({ type: "handover.request", requestId, action, ...fields })}\n`); }
      catch { fail(closed()); }
    });
  }

  accept(message: unknown): boolean {
    const { type, any, results } = (message ?? {}) as { type?: unknown; any?: unknown; results?: unknown };
    if (type === "host.handover.computers") {
      this.others = any === true; this.results = results === true;
      if (this.others && this.results) this.hears?.back(null); else this.hears?.off();
      return true;
    }
    if (type === "host.handover.ended" || type === "host.handover.back") {
      const { sessionId, hostId } = message as { sessionId?: unknown; hostId?: unknown };
      if (type === "host.handover.ended" && typeof sessionId === "string") this.hears?.ended(sessionId);
      if (type === "host.handover.back" && typeof hostId === "string") this.hears?.back(hostId);
      return true;
    }
    if (type !== "host.handover.response") return false;
    const parsed = HandoverResponseSchema.safeParse(message), waiting = parsed.success ? this.waiting.get(parsed.data.requestId) : undefined;
    if (!parsed.success || !waiting) return true;
    const { data, refused } = parsed.data;
    if (refused !== undefined) waiting.fail(new LocalOrchestrationError("UNAVAILABLE", refused));
    else waiting.done(data);
    return true;
  }

  /** The app went, or another one came. What it was asked may have happened: a yes on its way is unclear, the rest just ends. */
  reset(): void {
    this.others = this.results = false;
    for (const waiting of [...this.waiting.values()]) if (waiting.action === "send") waiting.done({ state: "unknown" }); else waiting.fail(closed());
  }
}
