// How long a Relay host waits before its next connection attempt. Every
// attempt is a request to the environment's single Directory object, which
// Workers Free bounds for every host at once.

/** What the last attempt ended with. `refused` carries the Relay's status and notice. */
export type RelayAttempt =
  | { kind: "connected" }
  | { kind: "failed" }
  | { kind: "refused"; status: number; notice?: string };

const FIRST = 1_000;
const TRANSIENT_CAP = 30_000;
const REFUSED_FIRST = 60_000;
const REFUSED_CAP = 60 * 60_000;
/** Identical refusals retried on the ordinary schedule before the long one starts. */
const REFUSALS_TOLERATED = 2;

/** A refusal that waiting a few seconds does not change: the proof, the pass or the room itself. */
export function persistentRefusal(status: number) {
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

/**
 * Lost connections and transient answers retry after 1 s, 3 s, 9 s and then
 * every 30 s. After two identical persistent refusals, such as a refused
 * proof, the wait doubles from a minute to an hourly cap. Only a connection
 * or a different refusal ends that streak: a transient failure between
 * refusals waits as long as the last refusal did, so a flaky link cannot
 * hold a refused host at 30 s. The last fifth of each long wait is random,
 * so hosts refused together do not retry together.
 */
export class RelayRetry {
  private delay = FIRST;
  private refused?: string;
  private repeats = 0;

  constructor(private readonly random: () => number = Math.random) {}

  /** The wait after `attempt`, in milliseconds. */
  next(attempt: RelayAttempt): number {
    if (attempt.kind === "connected") {
      this.delay = FIRST;
      this.refused = undefined;
      this.repeats = 0;
    } else if (attempt.kind === "refused" && persistentRefusal(attempt.status)) {
      const key = attempt.status + ":" + (attempt.notice ?? "");
      this.repeats = key === this.refused ? this.repeats + 1 : 1;
      this.refused = key;
    }
    if (this.repeats > REFUSALS_TOLERATED) {
      const base = Math.min(REFUSED_FIRST * 2 ** (this.repeats - REFUSALS_TOLERATED - 1), REFUSED_CAP);
      return Math.round(base * (0.8 + 0.2 * this.random()));
    }
    const wait = this.delay;
    this.delay = Math.min(this.delay * 3, TRANSIENT_CAP);
    return wait;
  }
}

/** A host proof may be up to 5 s ahead of the Relay's clock and 30 s behind it (validHost in apps/relay/src/access.ts). */
const AHEAD_LIMIT = 5_000;
const BEHIND_LIMIT = 30_000;

/**
 * Whether this computer's clock lies outside what the Relay accepts, judged
 * from `skewMs` (local minus the Relay's whole-second `Date`), or `undefined`
 * when it may not. Allows a second for the header's rounding.
 */
export function clockSkew(skewMs: number | undefined): "ahead" | "behind" | undefined {
  if (skewMs === undefined) return undefined;
  if (skewMs - 1_000 > AHEAD_LIMIT) return "ahead";
  if (-skewMs > BEHIND_LIMIT) return "behind";
  return undefined;
}
