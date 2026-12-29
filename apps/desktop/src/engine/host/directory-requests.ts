import type { ChatShare } from "./chat-slots";
import { REMOTE_AUTHORITY_REFUSALS } from "@zeros/protocol/remote-authority";
import { REMOTE_DIRECTORY_MAX_BYTES, type RemoteSignedText } from "@zeros/protocol/remote-directory";
import type { DirectoryRefusal } from "./directory-trust";
import type { HostDirectory } from "./host-directory";
import { RelayRetry } from "./relay-retry";

/** Sends one signed question. It rejects with {@link DirectoryNotAnswered} when the control plane says no. */
export type AskDirectory = (question: RemoteSignedText, signal: AbortSignal, showing?: boolean) => Promise<unknown>;

/** `paused`: it said that connections between computers are paused for everyone. */
export class DirectoryNotAnswered extends Error {
  constructor(readonly status: number, readonly paused = false) { super(`The control plane answered ${status}`); }
}

export type DirectoryProblem = DirectoryRefusal | "not-answered" | "refused" | "paused" | "not-saved";

const KEPT = "This host keeps the last list it had until that is too old.";
const NOT_OURS = `This host did not accept the list of people Zeros sent. ${KEPT} If this stays, release this host and enroll it again.`;
/** For the owner, at the host's own terminal. Fixed words: never the answer, which names people. */
export const DIRECTORY_PROBLEM_TEXT: Readonly<Record<DirectoryProblem, string>> = {
  "not-answered": `This host can't reach Zeros to ask who may use it. ${KEPT}`,
  refused: `Zeros did not answer who may use this host. ${KEPT} Check that the clock is right and that nobody released this host.`,
  paused: REMOTE_AUTHORITY_REFUSALS["remote-access-paused"],
  "not-saved": "This host could not save its list of people. Free some disk space.",
  "unreadable-format": `Update Zeros on this computer: its list of people is newer than this version reads. ${KEPT}`,
  invalid: NOT_OURS, "too-large": NOT_OURS, unsigned: NOT_OURS, "wrong-host": NOT_OURS, "not-fresh": NOT_OURS, conflict: NOT_OURS,
  older: `Zeros sent this host an older list of people than it has. ${KEPT}`,
};

export const DIRECTORY_REQUEST_TIMEOUT_MS = 40_000;
/** The largest directory as JSON text inside JSON, where each quote takes two bytes, with its keys. */
const REPLY_LIMIT = 2 * REMOTE_DIRECTORY_MAX_BYTES + 64 * 1024;
const LOOK_MS = 5_000;
/** The clocks are saved this often; what a crash loses is counted again from the wall clock. */
const SAVE_MS = 30_000;
/** More than a look can be late by without the computer having slept. */
const SLEPT_MS = 15_000;
/** An answer with nothing new that came sooner did not wait, so asking again at once would never stop. */
const HELD_MS = 5_000;
const SPACING_MS = 250;
/** The longest wait after refusals: how late a removal can be once the control plane answers again. */
const LONGEST_WAIT_MS = 5 * 60_000;
/** While connections are paused: how late their end can be. */
const PAUSED_WAIT_MS = 30_000;
const REFUSAL_LIMIT = 4 * 1024;

/**
 * Asks over HTTPS, or loopback HTTP for a test. The answer is read to a limit
 * and never follows a redirect. `headers`: a Dev preview names its lease.
 */
export function askDirectoryAt(origin: string, options: { headers?: Record<string, string>; fetcher?: typeof fetch; reportRoom?: () => void } = {}): AskDirectory {
  const url = new URL(origin + "/v1/remote-hosts/directory");
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)))
    throw new Error("A directory is only asked for over HTTPS");
  return async (question, signal, showing) => {
    const response = await (options.fetcher ?? fetch)(url, {
      method: "POST", redirect: "error", signal, headers: {
        ...options.headers, "content-type": "application/json", ...(showing !== undefined && { "X-Zeros-Chat-View": showing ? "1" : "0" }),
      }, body: JSON.stringify(question),
    });
    if (response.status === 503) throw new DirectoryNotAnswered(503, await saysPaused(response));
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel().catch(() => undefined);
      throw new DirectoryNotAnswered(response.status);
    }
    const answer = await bodyOf(response, REPLY_LIMIT);
    if (response.headers.get("X-Zeros-Report-Room") === "1") options.reportRoom?.();
    return showing === undefined ? answer : { answer, pace: response.headers.get("X-Zeros-Chat-Pace") };
  };
}

async function bodyOf(response: Response, limit: number): Promise<unknown> {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of (response.body ?? []) as unknown as AsyncIterable<Uint8Array>) {
    if ((size += part.byteLength) > limit) throw new Error("The answer is too large");
    parts.push(part);
  }
  return JSON.parse(Buffer.concat(parts).toString("utf8")) as unknown;
}

async function saysPaused(response: Response): Promise<boolean> {
  const body = await bodyOf(response, REFUSAL_LIMIT).catch(() => null) as { error?: { code?: unknown } } | null;
  return body?.error?.code === "remote-access-paused";
}

export interface DirectoryRequestOptions {
  chat?: {
    showingChat(): boolean;
    chatShare(share?: ChatShare): void;
    onChatView?: () => void;
  };
  /** Once for each new problem, not for every attempt. */
  problem?: (reason: DirectoryProblem) => void;
  clock?: { wall(): number };
  random?: () => number;
  timing?: Partial<{ look: number; held: number; timeout: number }>;
}

/**
 * Keeps an enrolled host's directory current. One question is open at a time,
 * and the control plane holds it until it has something newer, so a removal
 * arrives as soon as it is known. After the computer slept, the open question
 * is dropped and a new one asked at once.
 */
export class DirectoryRequests {
  private readonly retry: RelayRetry;
  private readonly timing: { look: number; held: number; timeout: number };
  private stopped = false;
  private running: Promise<void> | null = null;
  private asking: AbortController | null = null;
  private wake: (() => void) | null = null;
  private looking: NodeJS.Timeout | null = null;
  private lastLook = 0;
  private lastSave = 0;
  private hurry = false;
  private reported: DirectoryProblem | null = null;
  /** Until this run was answered once, nobody knows whether what was saved still holds. */
  private first = true;
  private supported = false;
  private showing?: boolean;
  private nextChange = 0;
  private changeTimer?: ReturnType<typeof setTimeout>;
  private shareExpiry?: ReturnType<typeof setTimeout>;

  private clearShare = () => {
    clearTimeout(this.shareExpiry);
    this.shareExpiry = undefined;
    this.options.chat?.chatShare(undefined);
  };

  private viewChanged = () => {
    const chat = this.options.chat;
    if (!chat || !this.supported || this.stopped || this.showing === chat.showingChat() || this.changeTimer) return;
    const delay = this.nextChange - performance.now();
    if (delay > 0) {
      this.changeTimer = setTimeout(() => { this.changeTimer = undefined; this.viewChanged(); }, Math.ceil(delay));
      return;
    }
    this.nextChange = performance.now() + 1000;
    this.first = true;
    this.askNow();
  };

  private pace(header: unknown) {
    const chat = this.options.chat;
    if (!chat) return;
    this.supported = typeof header === "string";
    if (header === null || header === "normal") this.clearShare();
    else if (typeof header === "string") {
      const parsed = /^(\d{1,9})\/(\d{1,9})@(\d{1,15})$/.exec(header);
      if (parsed && Number(parsed[1]) < Number(parsed[2])) {
        // An unavailable answer cannot extend the fallback. Use elapsed time, including when no answer arrives.
        clearTimeout(this.shareExpiry);
        this.shareExpiry = setTimeout(this.clearShare, 60 * 60_000);
        this.shareExpiry.unref?.();
        chat.chatShare({ position: Number(parsed[1]), count: Number(parsed[2]), server: Number(parsed[3]) });
      }
    }
    this.viewChanged();
  }

  constructor(private readonly directory: Pick<HostDirectory, "question" | "take" | "pause" | "look" | "save">, private readonly send: AskDirectory,
    private readonly options: DirectoryRequestOptions = {}) {
    this.retry = new RelayRetry(options.random);
    this.timing = { look: LOOK_MS, held: HELD_MS, timeout: DIRECTORY_REQUEST_TIMEOUT_MS, ...options.timing };
  }

  start(): void {
    if (this.running || this.stopped) return;
    this.lastLook = this.lastSave = this.now();
    this.looking = setInterval(() => this.look(), this.timing.look);
    this.looking.unref?.();
    if (this.options.chat) this.options.chat.onChatView = this.viewChanged;
    this.running = this.run();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.options.chat) this.options.chat.onChatView = undefined;
    clearTimeout(this.changeTimer);
    if (this.shareExpiry) this.clearShare();
    if (this.looking) clearInterval(this.looking);
    this.askNow();
    await this.running;
    this.save();
  }

  /** Drops the open question or the wait, and asks again. */
  askNow(): void {
    this.hurry = true;
    this.asking?.abort();
    this.wake?.();
  }

  private now(): number { return this.options.clock?.wall() ?? Date.now(); }

  private look(): void {
    const now = this.now(), slept = now - this.lastLook > this.timing.look + SLEPT_MS;
    this.lastLook = now;
    this.directory.look();
    if (slept || now < this.lastSave || now - this.lastSave >= SAVE_MS) this.save();
    if (slept) this.askNow();
  }

  private save(): void {
    this.lastSave = this.now();
    try { this.directory.save(); } catch { this.report("not-saved"); }
  }

  private async run(): Promise<void> {
    while (!this.stopped) {
      this.hurry = false;
      const started = performance.now();
      let pause: number;
      try {
        const changed = await this.once();
        this.retry.next({ kind: "connected" });
        this.reported = null;
        pause = changed ? SPACING_MS : Math.max(SPACING_MS, this.timing.held - (performance.now() - started));
      } catch (error) {
        pause = this.hurry ? 0 : Math.min(this.failed(error), LONGEST_WAIT_MS);
      }
      if (!this.stopped && !this.hurry && pause > 0) await this.sleep(pause);
    }
  }

  private async once(): Promise<boolean> {
    const question = this.directory.question(this.first);
    const asking = this.asking = new AbortController();
    const timeout = setTimeout(() => asking.abort(), this.timing.timeout);
    let reply: unknown;
    try {
      this.showing = this.options.chat?.showingChat();
      reply = await this.send(question.signed, asking.signal, this.showing);
      asking.signal.throwIfAborted();
    } finally {
      clearTimeout(timeout);
      this.asking = null;
    }
    const wrapped = reply && typeof reply === "object" && "answer" in reply && "pace" in reply ? reply : null;
    if (wrapped) reply = wrapped.answer;
    let taken: ReturnType<HostDirectory["take"]>;
    try { taken = this.directory.take(reply, question); } catch { throw new Unusable("not-saved"); }
    if (!taken.ok) throw new Unusable(taken.reason);
    this.first = false;
    if (wrapped) this.pace(wrapped.pace);
    return taken.changed;
  }

  private report(reason: DirectoryProblem): void {
    if (this.reported !== reason) this.options.problem?.(reason);
    this.reported = reason;
  }

  private failed(error: unknown): number {
    if (error instanceof Unusable) {
      this.report(error.reason);
      return this.retry.next(error.reason === "not-saved" ? { kind: "failed" } : { kind: "refused", status: 422, notice: error.reason });
    }
    if (!(error instanceof DirectoryNotAnswered)) {
      this.report("not-answered");
      return this.retry.next({ kind: "failed" });
    }
    if (error.paused) {
      let saved = true;
      try { this.directory.pause(); } catch { saved = false; }
      this.report(saved ? "paused" : "not-saved");
      return PAUSED_WAIT_MS;
    }
    this.report("refused");
    return this.retry.next({ kind: "refused", status: error.status });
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

class Unusable extends Error {
  constructor(readonly reason: DirectoryRefusal | "not-saved") { super(reason); }
}
