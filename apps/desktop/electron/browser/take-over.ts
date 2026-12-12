// Take over and Resume for an agent-owned Browser page.
//
// Take over hands the page to the person without ending the agent's turn.
// The agent's next browser action waits here until they press Resume; Stop,
// the turn's handoff, closing the page or turning Browser use off release
// it instead.

export type BrowserPauseOutcome = "resumed" | "released" | "timeout";

/** How long an agent action waits on a paused page. It must end before the
 * engine abandons the request (10 minutes) so the agent hears why. */
export const BROWSER_PAUSED_ACTION_WAIT_MS = 9 * 60_000;

export const BROWSER_TAKEN_OVER_MESSAGE =
  "The user took over the browser, so this action stopped. Your next browser action waits until they hand the page back.";

export const BROWSER_STILL_PAUSED_MESSAGE =
  "The user is still using the browser. Continue without it, or try again later.";

interface PauseTimers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const DEFAULT_TIMERS: PauseTimers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export class BrowserPauseGate {
  private pausedNow = false;
  private readonly waiters = new Set<(outcome: BrowserPauseOutcome) => void>();

  constructor(private readonly timers: PauseTimers = DEFAULT_TIMERS) {}

  get paused(): boolean {
    return this.pausedNow;
  }

  /** Returns false when the page was already paused. */
  pause(): boolean {
    if (this.pausedNow) return false;
    this.pausedNow = true;
    return true;
  }

  /** Hands the page back to the agent. Returns false when nothing was
   * paused. */
  resume(): boolean {
    if (!this.pausedNow) return false;
    this.pausedNow = false;
    this.settle("resumed");
    return true;
  }

  /** Ends the pause without handing the page back: Stop, turn end, close,
   * Browser use turned off. Waiting actions re-check why. */
  release(): void {
    this.pausedNow = false;
    this.settle("released");
  }

  /** Resolves at once when the page is not paused. */
  wait(timeoutMs = BROWSER_PAUSED_ACTION_WAIT_MS): Promise<BrowserPauseOutcome> {
    if (!this.pausedNow) return Promise.resolve("resumed");
    return new Promise((resolve) => {
      let handle: unknown = null;
      const finish = (outcome: BrowserPauseOutcome) => {
        if (!this.waiters.delete(finish)) return;
        if (handle !== null) this.timers.clearTimeout(handle);
        resolve(outcome);
      };
      this.waiters.add(finish);
      handle = this.timers.setTimeout(() => finish("timeout"), timeoutMs);
    });
  }

  get waiting(): number {
    return this.waiters.size;
  }

  private settle(outcome: BrowserPauseOutcome): void {
    for (const finish of [...this.waiters]) finish(outcome);
  }
}

/** Take over is offered while the agent drives a page that is not waiting on
 * an approval; answering the approval is the chat's job. */
export function browserTakeOverAllowed(input: {
  actor: "agent" | "user";
  status: "working" | "awaiting-confirmation" | "ready" | "closed";
  paused: boolean;
}): boolean {
  return (
    input.actor === "agent" &&
    !input.paused &&
    (input.status === "working" || input.status === "ready")
  );
}
