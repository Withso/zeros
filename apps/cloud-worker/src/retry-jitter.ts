/** Equal jitter for control-plane retries: half of each backoff step is a floor, the other half is drawn at random.
 * Workers that fail at the same instant (a control-plane deploy, an outage, a database failover) then retry spread
 * over that half instead of in lockstep, and none retries sooner than half its old step, so a long outage costs no
 * more requests than about 1.33 times the unjittered schedule. `random` returns [0, 1), as Math.random does. */
export function equalJitter(stepMs: number, random: () => number = Math.random): number {
  return Math.round(stepMs / 2 + random() * stepMs / 2);
}
