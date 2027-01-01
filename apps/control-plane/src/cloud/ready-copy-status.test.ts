import { describe, expect, it } from "vitest";
import { readyCopyHistory, readyCopyStatus } from "./ready-copy-status.js";
import type { CloudV2ReadyCopy } from "./ready-copies.js";

const now = new Date("2026-11-21T12:00:00Z"), day = 86_400_000;
const row = (generation: number, state: CloudV2ReadyCopy["state"], extra: Partial<CloudV2ReadyCopy> = {}) =>
  ({ generation, state, stale: false, stoppedAt: null, failureReason: null, failureDetail: null, ...extra }) as CloudV2ReadyCopy;
const retry = { failures: 2, nextAt: new Date(now.getTime() + 2 * 3_600_000), allowed: false };
const ready = row(1, "ready", { stoppedAt: new Date(now.getTime() - day) });

describe("ready copy status", () => {
  it.each([
    [[row(1, "building")], "getting_ready"], [[row(2, "building"), ready], "updating"], [[ready], "ready"],
    [[row(2, "failed", { failureReason: "ready_copy_setup_failed" }), ready], "update_failed"],
    [[row(1, "failed", { failureReason: "ready_copy_setup_failed" })], "failed"], [[], "none"],
    // The last good copy is past 13 days: it no longer serves.
    [[row(2, "failed"), row(1, "ready", { stoppedAt: new Date(now.getTime() - 14 * day) })], "failed"],
  ] as const)("reads %#", (history, state) => {
    expect(readyCopyStatus(history as unknown as CloudV2ReadyCopy[], retry, now, true).state).toBe(state);
  });

  it("names what a build cloned only once it is good, also when a failed one keeps it for its next try", () => {
    const result = [{ repository: "withso/zeros", repositoryId: "42", branch: "main", commit: "c".repeat(40) }], dated = { startedAt: null, finishedAt: null, triggeredBy: null, setupOutput: null };
    expect(readyCopyHistory([row(2, "failed", { ...dated, result }), row(1, "ready", { ...dated, result })], new Map()).map(entry => entry.repositories)).toEqual([null, result]);
  });

  it("tells editors the cause and next retry, and members only that an older build is still in use", () => {
    const history = [row(2, "failed", { failureReason: "ready_copy_setup_failed", failureDetail: null }), ready];
    expect(readyCopyStatus(history, retry, now, true)).toMatchObject({ state: "update_failed",
      failure: { reason: "ready_copy_setup_failed", failures: 2, nextRetryAt: retry.nextAt.toISOString() } });
    expect(readyCopyStatus(history, retry, now, false)).toEqual({ state: "update_failed", updatedAt: ready.stoppedAt!.toISOString(), nextUpdateAt: null });
    // A first build that failed stays out of their sight.
    expect(readyCopyStatus([history[0]!], { ...retry, nextAt: null }, now, false)).toEqual({ state: "none", updatedAt: null, nextUpdateAt: null });
    expect(readyCopyStatus([history[0]!], { ...retry, nextAt: null }, now, true).failure?.nextRetryAt).toBeNull();
  });
});
