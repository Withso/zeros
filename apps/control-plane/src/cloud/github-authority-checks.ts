import type { Tx } from "../db.js";

/** How long a passing check covers the next one when no GitHub request was sent and no response arrived in between. */
const COVER_MS = 1_000;

/** A GitHub request is preceded by an authority check, and a read's data is checked again before it is released.
 * Consecutive checks with no GitHub exchange between them prove the same thing, so only the first runs: one check
 * per request instead of two, and the service's final check is the last read's. Sending a request and receiving a
 * response (including a 304 or a redirect hop) each end any earlier check's cover, so data from a response that
 * arrived after a check is never released on that check. Cover also ends at the deadline the check returns (the
 * admission it observed). A check inside a caller's transaction always runs (it holds that transaction's locks) and
 * ends any cover, so the first check after it commits observes current authority. A failed GitHub read ends it too. */
/** `checked`: the same check, run by its owner, passed just now with no exchange since; it covers the first call. */
export function coalescedAuthorityCheck(check: (tx?: Tx) => Promise<number | void>, options: { checked?: boolean } = {}) {
  let exchanges = 0, covered = options.checked ? 0 : -1, coverUntil = options.checked ? Date.now() + COVER_MS : -Infinity;
  return {
    /** Called as each GitHub request is sent and as its response (or failure) arrives. */
    exchanged(): void { exchanges++; },
    async assertCurrent(tx?: Tx): Promise<void> {
      // A transaction may observe a shorter admission and commits later: no cover spans it either way.
      if (tx) { covered = -1; try { await check(tx); } finally { covered = -1; } return; }
      if (covered === exchanges && Date.now() < coverUntil) return;
      const started = exchanges;
      covered = -1;
      const deadline = await check();
      covered = started;
      coverUntil = Math.min(Date.now() + COVER_MS, typeof deadline === "number" ? deadline : Infinity);
    },
  };
}
