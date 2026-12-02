import type { Tx } from "../db.js";

/** How long a passing check covers the next one when no GitHub request was sent in between. */
const COVER_MS = 1_000;

/** A GitHub request is preceded by an authority check, and a read's data is checked again before it is released.
 * Consecutive checks with no GitHub request between them prove the same thing, so only the first runs: one check
 * per request instead of two, and the service's final check is the last read's. A check inside a caller's
 * transaction always runs (it holds that transaction's locks) and never covers a later one. */
export function coalescedAuthorityCheck(check: (tx?: Tx) => Promise<void>) {
  let requests = 0, covered = -1, at = -Infinity;
  return {
    /** Called as each GitHub request is sent. */
    sent(): void { requests++; },
    async assertCurrent(tx?: Tx): Promise<void> {
      if (tx) return check(tx);
      if (covered === requests && Date.now() - at < COVER_MS) return;
      const started = requests;
      covered = -1;
      await check();
      covered = started; at = Date.now();
    },
  };
}
