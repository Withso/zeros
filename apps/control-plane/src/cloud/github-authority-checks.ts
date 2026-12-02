import type { Tx } from "../db.js";

/** How long a passing check covers the next one when no GitHub request was sent and no response arrived in between. */
const COVER_MS = 1_000;

/** A GitHub request is preceded by an authority check, and a read's data is checked again before it is released.
 * Consecutive checks with no GitHub exchange between them prove the same thing, so only the first runs: one check
 * per request instead of two, and the service's final check is the last read's. Sending a request and receiving a
 * response (including a 304 or a redirect hop) each end any earlier check's cover, so data from a response that
 * arrived after a check is never released on that check. Cover also ends at the deadline the check returns (the
 * admission it observed). A check inside a caller's transaction always runs (it holds that transaction's locks) and
 * never covers a later one. */
export function coalescedAuthorityCheck(check: (tx?: Tx) => Promise<number | void>) {
  let exchanges = 0, covered = -1, coverUntil = -Infinity;
  return {
    /** Called as each GitHub request is sent and as its response (or failure) arrives. */
    exchanged(): void { exchanges++; },
    async assertCurrent(tx?: Tx): Promise<void> {
      if (tx) { await check(tx); return; }
      if (covered === exchanges && Date.now() < coverUntil) return;
      const started = exchanges;
      covered = -1;
      const deadline = await check();
      covered = started;
      coverUntil = Math.min(Date.now() + COVER_MS, typeof deadline === "number" ? deadline : Infinity);
    },
  };
}
