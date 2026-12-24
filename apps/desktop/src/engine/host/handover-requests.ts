import { z } from "zod";
import { AGENT_HANDOVER_SERVER_CONTEXTS, AGENT_HANDOVER_SERVER_LIMITS, AGENT_HANDOVER_SERVER_PATHS, type AgentHandoverReport } from "@zeros/protocol/agent-handover-server";
import type { RemoteSignedText } from "@zeros/protocol/remote-directory";
import { RelayRetry } from "./relay-retry";
import type { ServerHandovers } from "./server-handovers";

/** How the computer reaches the server's routes for handed over work. Both reject with {@link HandoversNotAnswered}. */
export interface AskHandovers {
  ask(question: RemoteSignedText, signal: AbortSignal): Promise<unknown>;
  /** Resolves once the server never needs this report again. */
  report(statement: RemoteSignedText, signal: AbortSignal): Promise<"taken" | "conflict">;
}

export class HandoversNotAnswered extends Error {
  constructor(readonly status: number, readonly code: string | null = null) { super(`The control plane answered ${status}`); }
}

/** This computer's own record of such work failed. */
class Broken extends Error {}
const kept = <T>(work: () => T): T => {
  try { return work(); } catch { throw new Broken(); }
};

/** Once an hour, as for an older server, a person who may not connect computers, or a computer that takes nothing. */
const QUIET_MS = 60 * 60_000;
const PAUSED_MS = 30_000;
const TIMEOUT_MS = 40_000;
/** A reply that changed nothing and didn't wait, because the server offers what this host can't take: waits that grow. */
const STUCK_FIRST_MS = 5_000;
const STUCK_LONGEST_MS = 5 * 60_000;
const SPACING_MS = 250;
const LONGEST_WAIT_MS = 5 * 60_000;
const REFUSAL_LIMIT = 4 * 1024;

const ReplySchema = z.strictObject({ items: z.array(z.unknown()).max(AGENT_HANDOVER_SERVER_LIMITS.items) });

/** Over HTTPS, or loopback HTTP for a test. Never follows a redirect, and reads an answer only to its limit. */
export function askHandoversAt(origin: string, options: { headers?: Record<string, string>; fetcher?: typeof fetch } = {}): AskHandovers {
  const at = (path: string) => {
    const url = new URL(origin + path);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)))
      throw new Error("Handed over work is only asked for over HTTPS");
    return url;
  };
  const question = at(AGENT_HANDOVER_SERVER_PATHS.request), report = at(AGENT_HANDOVER_SERVER_PATHS.report);
  const post = (url: URL, body: RemoteSignedText, signal: AbortSignal) => (options.fetcher ?? fetch)(url, {
    method: "POST", redirect: "error", signal, headers: { ...options.headers, "content-type": "application/json" }, body: JSON.stringify(body),
  });
  return {
    async ask(signed, signal) {
      const response = await post(question, signed, signal);
      if (response.status !== 200 || !response.body) throw new HandoversNotAnswered(response.status, await codeOf(response));
      return JSON.parse(await textOf(response, AGENT_HANDOVER_SERVER_LIMITS.replyBodyBytes)) as unknown;
    },
    async report(signed, signal) {
      const response = await post(report, signed, signal), code = response.status === 204 ? null : await codeOf(response);
      // 404: Zeros keeps no such work any more. 400: it can't read this one, and won't later either.
      if (response.status === 204 || response.status === 404) return "taken";
      if ((response.status === 409 && code === "handover_conflict") || response.status === 400) return "conflict";
      throw new HandoversNotAnswered(response.status, code);
    },
  };
}

async function textOf(response: Response, limit: number): Promise<string> {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of (response.body ?? []) as unknown as AsyncIterable<Uint8Array>) {
    if ((size += part.byteLength) > limit) throw new Error("The answer is too large");
    parts.push(part);
  }
  return Buffer.concat(parts).toString("utf8");
}

async function codeOf(response: Response): Promise<string | null> {
  const said = await textOf(response, REFUSAL_LIMIT).then(text => JSON.parse(text) as { error?: { code?: unknown } }).catch(() => null);
  return typeof said?.error?.code === "string" ? said.error.code : null;
}

/** For the computer's own log, once each time it changes. Fixed words, never what the server said. */
export type HandoverProblem = "older" | "not-allowed" | "paused" | "refused" | "not-answered" | "unreadable" | "conflict" | "broken";

/**
 * The log line of a computer that runs by itself. None where nothing is wrong here, or its list of people says it already:
 * Zeros without such work or with it off, a person who may not connect computers, a pause, and no connection.
 */
export const HANDOVER_PROBLEM_TEXT: Readonly<Partial<Record<HandoverProblem, string>>> = {
  refused: "Zeros did not answer this host's question for work from agents elsewhere. It asks again later.",
  unreadable: "Update Zeros on this computer: it can't read the work that agents elsewhere hand to it.",
  conflict: "Zeros holds another report about work handed to this host than the host sent. The host keeps its own.",
  broken: "This host could not read or save the work that agents elsewhere hand to it. Check its free space and permissions.",
};

export interface HandoverRequestsOptions {
  identity: { hostId: string; profileId: string };
  /** Whether this computer takes new work from agents now. Without it, work there still hears its stops. */
  takes?: () => boolean;
  problem?: (reason: HandoverProblem) => void;
  clock?: () => number;
  random?: () => number;
  timing?: Partial<{ quiet: number; paused: number; timeout: number; stuck: number; held: number }>;
}

/**
 * The computer's second open question to Zeros, beside the one for its list of people: what agents hand to it, the answers
 * people gave, and what it reported. One question is open at a time, held by the server until it has something.
 */
export class HandoverRequests {
  private readonly retry: RelayRetry;
  private readonly timing: { quiet: number; paused: number; timeout: number; stuck: number; held: number };
  private stopped = false;
  private running: Promise<void> | null = null;
  private asking: AbortController | null = null;
  private wake: (() => void) | null = null;
  private hurry = false;
  private stuck = 0;
  private reported: HandoverProblem | null = null;
  private answered = false;

  constructor(private readonly inbox: Pick<ServerHandovers, "take" | "expire" | "refresh" | "busy" | "open" | "unsent" | "sent">, private readonly server: AskHandovers,
    private readonly sign: (context: string, value: object) => RemoteSignedText, private readonly options: HandoverRequestsOptions) {
    this.retry = new RelayRetry(options.random);
    this.timing = { quiet: QUIET_MS, paused: PAUSED_MS, timeout: TIMEOUT_MS, stuck: STUCK_FIRST_MS, held: STUCK_FIRST_MS, ...options.timing };
  }

  start(): void {
    if (this.running || this.stopped) return;
    this.running = this.run();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.askNow();
    await this.running;
  }

  /**
   * Whether Zeros' server took this computer's last question for such work. A server without it or with it off, and one that
   * doesn't let this computer's people connect computers, don't. False until its first answer after a start.
   */
  get heard(): boolean {
    return this.answered;
  }

  /** Its record here failed beside the questions. Said once; the rest of this computer goes on. */
  broken(): void {
    this.note("broken");
  }

  /** Drops the open question or the wait, and asks again: after the computer's own choice or its list of people changed. */
  askNow(): void {
    this.hurry = true;
    this.stuck = 0;
    this.asking?.abort();
    this.wake?.();
  }

  private async run(): Promise<void> {
    while (!this.stopped) {
      this.hurry = false;
      let pause: number;
      try {
        kept(() => this.inbox.expire());
        kept(() => this.inbox.refresh());
        await this.report();
        const takes = this.options.takes?.() ?? true, quiet = !takes && !kept(() => this.inbox.open()), started = performance.now();
        const changed = await this.once(takes);
        this.retry.next({ kind: "connected" });
        this.note(null);
        if (quiet) pause = this.timing.quiet;
        else if (changed || performance.now() - started >= this.timing.held) pause = (this.stuck = 0, SPACING_MS);
        // Offered again while it is being taken: that takes no longer for being asked less often.
        else if (this.inbox.busy()) pause = this.timing.stuck;
        else pause = Math.min(this.timing.stuck * 2 ** this.stuck++, STUCK_LONGEST_MS);
      } catch (error) {
        pause = this.hurry ? 0 : this.failed(error);
      }
      if (!this.stopped && !this.hurry && pause > 0) await this.sleep(pause);
    }
  }

  /** Each report until the server has it. The first that can't go stops the rest, and nothing is asked before they went. */
  private async report(): Promise<void> {
    for (const report of kept(() => this.inbox.unsent())) {
      if (this.stopped) return;
      const said = await this.send(signal => this.server.report(this.signed(AGENT_HANDOVER_SERVER_CONTEXTS.report, { report }), signal));
      this.retry.next({ kind: "connected" });
      if (said === "conflict") this.note("conflict");
      kept(() => this.inbox.sent(report satisfies AgentHandoverReport));
    }
  }

  private async once(takes: boolean): Promise<boolean> {
    const reply = await this.send(signal => this.server.ask(this.signed(AGENT_HANDOVER_SERVER_CONTEXTS.request, { takes }), signal));
    this.answered = true;
    const parsed = ReplySchema.safeParse(reply);
    if (!parsed.success) throw new Unreadable();
    return await this.inbox.take(parsed.data.items, () => this.stopped).catch(() => { throw new Broken(); });
  }

  private signed(context: string, value: object): RemoteSignedText {
    return this.sign(context, { version: 1, ...this.options.identity, at: this.options.clock?.() ?? Date.now(), ...value });
  }

  private async send<T>(request: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const asking = this.asking = new AbortController(), timeout = setTimeout(() => asking.abort(), this.timing.timeout);
    try {
      return await request(asking.signal);
    } finally {
      clearTimeout(timeout);
      this.asking = null;
    }
  }

  private failed(error: unknown): number {
    if (error instanceof Broken) {
      this.note("broken");
      return Math.min(this.retry.next({ kind: "failed" }), LONGEST_WAIT_MS);
    }
    if (error instanceof Unreadable) {
      this.note("unreadable");
      return Math.min(this.retry.next({ kind: "refused", status: 422 }), LONGEST_WAIT_MS);
    }
    if (!(error instanceof HandoversNotAnswered)) {
      this.note("not-answered");
      return this.retry.next({ kind: "failed" });
    }
    // Without the switch there, or from an older Zeros, a computer hears 401 or 404: it has no person's sign-in.
    if (error.status === 404 || error.status === 401) return this.answered = false, this.note("older"), this.timing.quiet;
    if (error.status === 403 && error.code === "remote_machines_not_available") return this.answered = false, this.note("not-allowed"), this.timing.quiet;
    if (error.status === 503 && error.code === "remote-access-paused") return this.note("paused"), this.timing.paused;
    this.note("refused");
    return Math.min(this.retry.next({ kind: "refused", status: error.status }), LONGEST_WAIT_MS);
  }

  private note(problem: HandoverProblem | null): void {
    if (problem && (problem !== this.reported || problem === "conflict")) this.options.problem?.(problem);
    this.reported = problem === "conflict" ? this.reported : problem;
  }

  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => {
      const done = () => {
        clearTimeout(timer);
        this.wake = null;
        resolve();
      };
      const timer = setTimeout(done, ms);
      timer.unref?.();
      this.wake = done;
    });
  }
}

class Unreadable extends Error {}
