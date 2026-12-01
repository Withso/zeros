import { parseCloudScopedId } from "./cloud-workspace-key";
import { logEvent } from "../observability/logging/renderer-log";

/** One window of terminal input for one workspace: what the user typed and how long the terminal took to answer. */
export interface TerminalEchoWindow {
  placement: "cloud" | "local";
  /** The cloud workspace's id prefix; absent for Local. */
  workspace?: string;
  writes: number;
  bytes: number;
  /** Writes answered by output, and the time from the first unanswered write to that output. */
  echoes: number;
  echoMsP50: number;
  echoMsMax: number;
  /** Writes still unanswered after ECHO_TIMEOUT_MS (a command that prints nothing, or a stalled terminal). */
  unanswered: number;
}

export const TERMINAL_ECHO_WINDOW_MS = 60_000;
export const ECHO_TIMEOUT_MS = 5_000;
const MAX_SAMPLES = 256;

type Window = { start: number; writes: number; bytes: number; samples: number[]; echoes: number; max: number; unanswered: number };

/** Measures, per workspace and minute, a person's terminal input and how long its first answer took: the
 * keystroke-to-echo time a shared workspace's per-input admission adds to. Only the user's own input counts
 * (never automated input), and only counts and durations are logged, never terminal content. */
export class TerminalEchoMetrics {
  private readonly windows = new Map<string, Window>();
  /** Per terminal: when its oldest unanswered user write was sent. */
  private readonly waiting = new Map<string, { at: number; owner: string }>();
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly sink: (window: TerminalEchoWindow) => void = window => logEvent("terminal_echo_window", { ...window }, ["terminal"]),
    private readonly now: () => number = () => performance.now()) {}

  written(sessionId: string, data: string, inputSource: "user" | "auto" | undefined): void {
    if (inputSource === "auto") return;
    // A window also ends when typing stops.
    this.timer ??= setInterval(() => this.flush(), TERMINAL_ECHO_WINDOW_MS);
    const owner = ownerOf(sessionId), window = this.window(owner);
    window.writes++; window.bytes += data.length;
    const pending = this.waiting.get(sessionId);
    if (pending && this.now() - pending.at > ECHO_TIMEOUT_MS) { this.window(pending.owner).unanswered++; this.waiting.delete(sessionId); }
    if (!this.waiting.has(sessionId)) this.waiting.set(sessionId, { at: this.now(), owner });
  }

  output(sessionId: string): void {
    const pending = this.waiting.get(sessionId);
    if (!pending) return;
    this.waiting.delete(sessionId);
    const elapsed = this.now() - pending.at, window = this.window(pending.owner);
    if (elapsed > ECHO_TIMEOUT_MS) { window.unanswered++; return; }
    window.echoes++;
    window.max = Math.max(window.max, elapsed);
    if (window.samples.length < MAX_SAMPLES) window.samples.push(elapsed);
  }

  /** Emits every window that has ended (all with `all`). */
  flush(all = false): void {
    const now = this.now();
    for (const [owner, window] of this.windows) {
      if (!all && now - window.start < TERMINAL_ECHO_WINDOW_MS) continue;
      this.windows.delete(owner);
      if (!this.windows.size && this.timer) { clearInterval(this.timer); this.timer = undefined; }
      const sorted = [...window.samples].sort((a, b) => a - b);
      this.sink({ placement: owner === "local" ? "local" : "cloud", ...(owner === "local" ? {} : { workspace: owner }),
        writes: window.writes, bytes: window.bytes, echoes: window.echoes, echoMsP50: Math.round(sorted[Math.floor(sorted.length / 2)] ?? 0),
        echoMsMax: Math.round(window.max), unanswered: window.unanswered });
    }
  }

  private window(owner: string): Window {
    const now = this.now();
    let window = this.windows.get(owner);
    if (window && now - window.start >= TERMINAL_ECHO_WINDOW_MS) { this.flush(); window = undefined; }
    if (!window) { window = { start: now, writes: 0, bytes: 0, samples: [], echoes: 0, max: 0, unanswered: 0 }; this.windows.set(owner, window); }
    return window;
  }
}

function ownerOf(sessionId: string): string {
  const scoped = parseCloudScopedId(sessionId);
  return scoped ? scoped.workspaceId.slice(0, 8) : "local";
}

export const terminalEchoMetrics = new TerminalEchoMetrics();
