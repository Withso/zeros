import { describe, expect, it } from "vitest";
import type { CloudV2Workspace } from "./store.js";
import type { WorkerRoute } from "./worker-connection.js";
import { WorkerDialBackoff } from "./worker-dial-backoff.js";

const route = (id: string, bootId = "boot-a"): WorkerRoute => ({
  workspace: { id, boatSandboxId: "bx_test1" } as CloudV2Workspace, accessEpoch: "1", url: "https://worker.invalid/", token: "synthetic-port-token", bootId,
});

describe("worker dial backoff", () => {
  it("grows from two seconds to a thirty-second cap with jitter below the ceiling", () => {
    let now = 0;
    const high = new WorkerDialBackoff({ now: () => now, random: () => 1 });
    expect(Array.from({ length: 6 }, () => high.failed(route("w")))).toEqual([2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);
    const low = new WorkerDialBackoff({ now: () => now, random: () => 0 });
    expect(low.failed(route("w"))).toBe(1_600);
    expect(low.blocked(route("w"))).toBe(true);
    now = 1_600;
    expect(low.blocked(route("w"))).toBe(false);
  });

  it("holds back only the route and boot that failed", () => {
    const backoff = new WorkerDialBackoff({ now: () => 0 });
    backoff.failed(route("w"));
    expect(backoff.blocked(route("w"))).toBe(true);
    expect(backoff.blocked(route("other"))).toBe(false);
    expect(backoff.blocked({ ...route("w"), url: "https://moved.invalid/" })).toBe(false);
    // The newer boot's lookup forgets the old entry, so the next failure starts from the base again.
    expect(backoff.failed(route("w", "boot-b"))).toBeLessThanOrEqual(2_000);
    expect(backoff.blocked(route("w"))).toBe(false);
  });

  it.each([
    ["sandbox", { workspace: { id: "w", boatSandboxId: "bx_test2" } as CloudV2Workspace }],
    ["port token", { token: "synthetic-port-token-2" }],
    ["worker token hash", { workerTokenHash: "b".repeat(64) }],
  ])("does not hold back a route whose %s changed", (_field, change) => {
    const backoff = new WorkerDialBackoff({ now: () => 0 });
    const failed = { ...route("w"), workerTokenHash: "a".repeat(64) };
    backoff.failed(failed);
    expect(backoff.blocked(failed)).toBe(true);
    expect(backoff.blocked({ ...failed, ...change })).toBe(false);
  });

  it("drops a failure observed before a later proof of life", () => {
    const backoff = new WorkerDialBackoff({ now: () => 0 });
    const beforeDial = backoff.mark();
    backoff.clear("w");
    expect(backoff.failed(route("w"), beforeDial)).toBe(0);
    expect(backoff.blocked(route("w"))).toBe(false);
    expect(backoff.failed(route("w"), backoff.mark())).toBeGreaterThan(0);
    expect(backoff.blocked(route("w"))).toBe(true);
  });

  it("scales its window from configured bounds and reports what remains", () => {
    let now = 0;
    const backoff = new WorkerDialBackoff({ now: () => now, random: () => 1, baseMs: 20, maxMs: 300 });
    expect(Array.from({ length: 6 }, () => backoff.failed(route("w")))).toEqual([20, 40, 80, 160, 300, 300]);
    now = 100;
    expect(backoff.remaining(route("w"))).toBe(200);
  });

  it("forgets a failure after proof of life or five quiet minutes", () => {
    let now = 0;
    const backoff = new WorkerDialBackoff({ now: () => now, random: () => 1 });
    backoff.failed(route("w")); backoff.failed(route("w"));
    backoff.clear("w");
    expect(backoff.blocked(route("w"))).toBe(false);
    expect(backoff.failed(route("w"))).toBe(2_000);
    now = 5 * 60_000;
    expect(backoff.failed(route("w"))).toBe(2_000);
  });

  it("bounds its memory, evicting the least recently failed workspace", () => {
    const backoff = new WorkerDialBackoff({ now: () => 0, maxEntries: 3 });
    for (const id of ["a", "b", "c"]) backoff.failed(route(id));
    backoff.failed(route("a"));
    backoff.failed(route("d"));
    expect(backoff.size).toBe(3);
    expect(["a", "b", "c", "d"].map(id => backoff.blocked(route(id)))).toEqual([true, false, true, true]);
  });
});
