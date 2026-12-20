import { describe, expect, it } from "vitest";
import { clockSkew, persistentRefusal, RelayRetry, type RelayAttempt } from "../relay-retry";

const DAY = 86_400_000;
const refused = (status: number, notice?: string): RelayAttempt => ({ kind: "refused", status, notice });

/** Attempts a host makes from `from` until `to` when every one ends with `attempt`. */
function attemptsIn(to: number, attempt: RelayAttempt, random: () => number, from = 0) {
  const retry = new RelayRetry(random);
  let at = 0, attempts = 0;
  while (at < to) {
    if (at >= from) attempts++;
    at += retry.next(attempt);
  }
  return attempts;
}

describe("the Relay host's retry schedule", () => {
  it("retries a lost connection after 1, 3 and 9 seconds, then every 30, and starts again once connected", () => {
    const retry = new RelayRetry(() => 0);
    expect([1, 2, 3, 4, 5].map(() => retry.next({ kind: "failed" }))).toEqual([1000, 3000, 9000, 27000, 30000]);
    expect(retry.next({ kind: "connected" })).toBe(1000);
    expect(retry.next({ kind: "failed" })).toBe(3000);
    // A rate limit or an outage passes; only refusals of the request itself slow down.
    expect(retry.next(refused(429))).toBe(9000);
    expect(retry.next(refused(503))).toBe(27000);
  });

  it("slows from a minute to hourly after two identical persistent refusals, with the last fifth random", () => {
    const low = new RelayRetry(() => 0), high = new RelayRetry(() => 1);
    const waits = (retry: RelayRetry) => Array.from({ length: 10 }, () => retry.next(refused(401)));
    expect(waits(low)).toEqual([1000, 3000, 48_000, 96_000, 192_000, 384_000, 768_000, 1_536_000, 2_880_000, 2_880_000]);
    expect(waits(high)).toEqual([1000, 3000, 60_000, 120_000, 240_000, 480_000, 960_000, 1_920_000, 3_600_000, 3_600_000]);
  });

  it("counts only identical refusals, and returns to the short schedule when the answer changes", () => {
    const retry = new RelayRetry(() => 1);
    retry.next(refused(401));
    retry.next(refused(401));
    expect(retry.next(refused(401))).toBe(60_000);
    // A different refusal starts its own count on the short schedule.
    expect(retry.next(refused(403))).toBe(9000);
    expect(retry.next(refused(403))).toBe(27000);
    expect(retry.next(refused(403))).toBe(60_000);
    expect(retry.next({ kind: "connected" })).toBe(1000);
    expect(retry.next(refused(403))).toBe(3000);
  });

  it("keeps a refusal streak through transient failures, so a flaky link still reaches the hourly cap", () => {
    const retry = new RelayRetry(() => 1);
    const waits: number[] = [];
    for (let i = 0; i < 9; i++) waits.push(retry.next(refused(401)), retry.next({ kind: "failed" }), retry.next(refused(503)));
    // Each failure waits as long as the refusal before it; only identical refusals lengthen the wait.
    expect(waits.slice(0, 9)).toEqual([1000, 3000, 9000, 27000, 30_000, 30_000, 60_000, 60_000, 60_000]);
    expect(waits.slice(-3)).toEqual([3_600_000, 3_600_000, 3_600_000]);
    expect(retry.next({ kind: "connected" })).toBe(1000);
  });

  // Cost guard: Workers Free allows 100k requests a day for every host and
  // device together, and each attempt also reaches the single Directory object.
  it("keeps a host that Relay keeps refusing to at most 40 attempts on its first day and 30 on each later one", () => {
    for (const random of [() => 0, () => 1, Math.random]) {
      expect(attemptsIn(DAY, refused(401), random)).toBeLessThanOrEqual(40);
      expect(attemptsIn(8 * DAY, refused(403), random, 7 * DAY)).toBeLessThanOrEqual(30);
    }
    // A link that fails between refusals does not shorten the schedule.
    for (const random of [() => 0, Math.random]) {
      const retry = new RelayRetry(random);
      let at = 0, attempts = 0;
      for (let i = 0; at < DAY; i++, attempts++) at += retry.next(i % 2 ? { kind: "failed" } : refused(401));
      expect(attempts).toBeLessThanOrEqual(45);
      let later = 0;
      for (let i = 0; at < 2 * DAY; i++, later++) at += retry.next(i % 2 ? { kind: "failed" } : refused(401));
      expect(later).toBeLessThanOrEqual(30);
    }
    // Lost connections alone retry every 30 seconds, as before.
    expect(attemptsIn(DAY, { kind: "failed" }, Math.random)).toBeLessThanOrEqual(2_880 + 5);
  });

  it("treats client errors other than a timeout or a rate limit as persistent", () => {
    expect([400, 401, 403, 404, 410].every(persistentRefusal)).toBe(true);
    expect([408, 429, 500, 503].some(persistentRefusal)).toBe(false);
  });
});

describe("the clock-skew reading", () => {
  it("reports a clock outside what Relay accepts, allowing a second for the whole-second Date header", () => {
    expect(clockSkew(undefined)).toBeUndefined();
    expect(clockSkew(0)).toBeUndefined();
    expect(clockSkew(5_999)).toBeUndefined();
    expect(clockSkew(6_001)).toBe("ahead");
    expect(clockSkew(-30_000)).toBeUndefined();
    expect(clockSkew(-30_001)).toBe("behind");
  });
});
