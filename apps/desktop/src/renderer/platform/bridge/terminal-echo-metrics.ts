import { parseCloudScopedId } from "./cloud-workspace-key";
import { logEvent } from "../observability/logging/renderer-log";

/** One minute of a person's terminal writes for one workspace, and how long each terminal took to answer. */
export interface TerminalEchoWindow {
  placement: "cloud" | "local";
  /** The cloud workspace's id prefix; absent for Local (all Local terminals together). */
  workspace?: string;
  /** Writes a person sent (a key or a paste each), and their UTF-8 bytes. Automatic terminal replies are excluded. */
  writes: number;
  bytes: number;
  /** Units: `echoes` and `unanswered` count observations, not writes. Each observation is a terminal's oldest
   * unanswered write: writes typed while it waits join it. So `echoes + unanswered` can be far below `writes`, and
   * `unanswered / writes` is not a per-write failure rate; compare `unanswered` with `echoes + unanswered`.
   * An observation is reported in the window it ended in, which can hold no writes.
   *
   * Time from that oldest write to the terminal's next output: time to next output, which includes the worker and
   * the command, not only admission. */
  echoes: number;
  echoMsP50: number;
  echoMsMax: number;
  /** Observations with no output within ECHO_TIMEOUT_MS: a silent command, or a stalled terminal. */
  unanswered: number;
}

export const TERMINAL_ECHO_WINDOW_MS = 60_000;
export const ECHO_TIMEOUT_MS = 5_000;
const MAX_SAMPLES = 256;
const utf8 = new TextEncoder();

type Window = { start: number; writes: number; bytes: number; samples: number[]; echoes: number; max: number; unanswered: number };

/** Per workspace and minute: a person's terminal writes and how long the terminal took to answer them, the delay
 * a shared workspace's per-write admission adds to. Only counts and durations are logged, never content or ids. */
export class TerminalEchoMetrics {
  private readonly windows = new Map<string, Window>();
  /** Per terminal: when its oldest unanswered write was sent. */
  private readonly waiting = new Map<string, { at: number; owner: string }>();
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly sink: (window: TerminalEchoWindow) => void = window => logEvent("terminal_echo_window", { ...window }, ["terminal"]),
    private readonly now: () => number = () => performance.now(), private readonly random: () => number = Math.random) {}

  written(sessionId: string, data: string, inputSource: "user" | "auto" | undefined): void {
    if (inputSource === "auto") return;
    const owner = ownerOf(sessionId), window = this.window(owner);
    window.writes++; window.bytes += utf8.encode(data).length;
    this.expire(sessionId);
    if (!this.waiting.has(sessionId)) this.waiting.set(sessionId, { at: this.now(), owner });
  }

  output(sessionId: string): void {
    this.expire(sessionId);
    const pending = this.waiting.get(sessionId);
    if (!pending) return;
    this.waiting.delete(sessionId);
    const elapsed = this.now() - pending.at, window = this.window(pending.owner);
    window.echoes++;
    window.max = Math.max(window.max, elapsed);
    // A uniform sample of the window's answers, so a busy minute's median is not its first seconds'.
    if (window.samples.length < MAX_SAMPLES) window.samples.push(elapsed);
    else {
      const slot = Math.floor(this.random() * window.echoes);
      if (slot < MAX_SAMPLES) window.samples[slot] = elapsed;
    }
  }

  /** A terminal that exited has nothing more to answer. */
  closed(sessionId: string): void { this.expire(sessionId); this.waiting.delete(sessionId); }

  /** Emits every window that has ended (all with `all`), after counting writes left unanswered too long. */
  flush(all = false): void {
    for (const sessionId of [...this.waiting.keys()]) this.expire(sessionId);
    const now = this.now();
    for (const [owner, window] of this.windows) {
      if (!all && now - window.start < TERMINAL_ECHO_WINDOW_MS) continue;
      this.windows.delete(owner);
      const sorted = [...window.samples].sort((a, b) => a - b);
      this.sink({ placement: owner === "local" ? "local" : "cloud", ...(owner === "local" ? {} : { workspace: owner }),
        writes: window.writes, bytes: window.bytes, echoes: window.echoes, echoMsP50: Math.round(sorted[Math.floor(sorted.length / 2)] ?? 0),
        echoMsMax: Math.round(window.max), unanswered: window.unanswered });
    }
    if (!this.windows.size && !this.waiting.size && this.timer) { clearInterval(this.timer); this.timer = undefined; }
  }

  /** A write still unanswered after ECHO_TIMEOUT_MS counts as unanswered in the window it was written in. */
  private expire(sessionId: string): void {
    const pending = this.waiting.get(sessionId);
    if (!pending || this.now() - pending.at <= ECHO_TIMEOUT_MS) return;
    this.waiting.delete(sessionId);
    // The window it was written in, even if that minute has just ended and is about to be emitted.
    (this.windows.get(pending.owner) ?? this.window(pending.owner)).unanswered++;
  }

  private window(owner: string): Window {
    const now = this.now();
    let window = this.windows.get(owner);
    if (window && now - window.start >= TERMINAL_ECHO_WINDOW_MS) { this.flush(); window = this.windows.get(owner); }
    if (!window) { window = { start: now, writes: 0, bytes: 0, samples: [], echoes: 0, max: 0, unanswered: 0 }; this.windows.set(owner, window); }
    // Windows end on a timer too, while anything is open or pending; a flush above may just have stopped it.
    this.timer ??= setInterval(() => this.flush(), Math.min(TERMINAL_ECHO_WINDOW_MS, ECHO_TIMEOUT_MS * 2));
    return window;
  }
}

function ownerOf(sessionId: string): string {
  const scoped = parseCloudScopedId(sessionId);
  return scoped ? scoped.workspaceId.slice(0, 8) : "local";
}

export const terminalEchoMetrics = new TerminalEchoMetrics();
