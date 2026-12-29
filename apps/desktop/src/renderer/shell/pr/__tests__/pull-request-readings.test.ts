import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrChecksResult, PullRequestReading } from "../../../platform/git";
import { getPrIslandKind, publishPrIslandKind, resetPrIslandKindsForTesting } from "../pr-island-state-store";
import { getPullRequestReading, resetPullRequestReadingsForTesting, startPullRequestReadings, withNewerReading } from "../pull-request-readings";

const checks = (outcome: string | null, count = 1): PrChecksResult => ({
  checks: Array.from({ length: count }, (_, at) => ({ name: `check-${at}`, status: outcome ? "completed" : "in_progress", conclusion: outcome,
    detailsUrl: null, startedAt: null, completedAt: null, required: true })),
  deployments: [], total: count, passed: outcome === "success" ? count : 0, failed: outcome === "failure" ? count : 0, pending: outcome ? 0 : count,
});
const reading = (workspaceId: string, readAt: number, result: PrChecksResult, extra: Partial<PullRequestReading> = {}): PullRequestReading => ({
  workspaceId, prNumber: 1, readAt, source: "engine", checks: result,
  pr: { number: 1, url: "https://github.com/o/r/pull/1", title: "T", state: "ready", headSha: "a".repeat(40), baseBranch: "main",
    mergeableState: result.passed ? "clean" : "blocked", isMergeable: true, mergedAt: null, reviewDecision: null },
  ...extra,
});

function fakeBridge(kind = "local") {
  const handlers = new Set<(message: unknown) => void>(), statuses = new Set<(status: string) => void>();
  return {
    executionIdentity: { kind }, status: "connected",
    on: (_type: string, handler: (message: unknown) => void) => { handlers.add(handler); return () => handlers.delete(handler); },
    onStatusChange: (handler: (status: string) => void) => { statuses.add(handler); return () => statuses.delete(handler); },
    changed: (workspaceIds: string[], kinds = ["pullRequests"]) => { for (const handler of handlers) handler({ type: "DB_CHANGED", kinds, workspaceIds }); },
    reconnect: () => { for (const handler of statuses) handler("connected"); },
  };
}
const git = { ahead: 0, behind: 0, conflicted: [], conflictState: null } as Record<string, unknown>;
let seen: PullRequestReading[];
const deps = () => ({
  list: vi.fn(async (ids?: readonly string[]) => seen.filter((row) => !ids || ids.includes(row.workspaceId))),
  status: vi.fn(async (_id: string) => git as never), counts: vi.fn(async (_id: string) => ({ uncommitted: 0 }) as never),
  waitForAllChecks: () => false,
});
const flush = async () => { for (let turn = 0; turn < 20; turn++) await Promise.resolve(); };
let stop: (() => void) | undefined;

beforeEach(() => { seen = []; resetPrIslandKindsForTesting(); resetPullRequestReadingsForTesting(); });
afterEach(() => { stop?.(); stop = undefined; });

describe("a sidebar row nobody looked at", () => {
  it("turns red when a check fails and green when all pass, as if just looked at", async () => {
    const bridge = fakeBridge(), to = deps();
    seen = [reading("ws_a", 1, checks(null))];
    stop = startPullRequestReadings(bridge as never, to);
    await flush();
    expect(getPrIslandKind("ws_a", 1)).toBe("checks-pending");
    seen = [reading("ws_a", 2, checks("failure"))];
    bridge.changed(["ws_a"]);
    await flush();
    expect(getPrIslandKind("ws_a", 1)).toBe("unable-to-merge");
    seen = [reading("ws_a", 3, checks("success"))];
    bridge.changed(["ws_a"]);
    await flush();
    expect(getPrIslandKind("ws_a", 1)).toBe("ready-to-merge");
    expect(to.list.mock.calls).toEqual([[undefined], [["ws_a"]], [["ws_a"]]]);
  });

  it("keeps the local state first: uncommitted work still outranks the checks", async () => {
    const to = deps();
    to.counts.mockResolvedValue({ uncommitted: 2 } as never);
    seen = [reading("ws_a", 1, checks("failure"))];
    stop = startPullRequestReadings(fakeBridge() as never, to);
    await flush();
    expect(getPrIslandKind("ws_a", 1)).toBe("uncommitted");
  });

  it("never lets an older look replace a newer one", async () => {
    const bridge = fakeBridge(), to = deps();
    let release!: () => void;
    to.status.mockImplementationOnce(async () => { await new Promise<void>((resolve) => { release = resolve; }); return git as never; });
    seen = [reading("ws_a", 5, checks("failure"))];
    stop = startPullRequestReadings(bridge as never, to);
    await flush();
    publishPrIslandKind("ws_a", 1, "ready-to-merge", 9);
    release();
    await flush();
    expect(getPrIslandKind("ws_a", 1)).toBe("ready-to-merge");
  });

  it("stays as it was when this checkout's own state can't be read", async () => {
    const to = deps();
    to.status.mockRejectedValue(new Error("gone"));
    publishPrIslandKind("ws_a", 1, "checks-pending");
    seen = [reading("ws_a", 5, checks("failure"))];
    stop = startPullRequestReadings(fakeBridge() as never, to);
    await flush();
    expect(getPrIslandKind("ws_a", 1)).toBe("checks-pending");
  });

  it("asks the engine once for a burst of changes, and for everything after reconnecting", async () => {
    const bridge = fakeBridge(), to = deps();
    stop = startPullRequestReadings(bridge as never, to);
    bridge.changed(["ws_a"]);
    bridge.changed(["ws_b"]);
    bridge.changed(["ws_c"], ["workspaces"]);
    await flush();
    expect(to.list.mock.calls).toEqual([[undefined], [["ws_a", "ws_b"]]]);
    bridge.reconnect();
    await flush();
    expect(to.list.mock.calls).toHaveLength(3);
    expect(to.list.mock.calls[2]).toEqual([undefined]);
  });

  it.each(["cloud", "remote"])("does nothing on a %s connection", async (kind) => {
    const bridge = fakeBridge(kind), to = deps();
    stop = startPullRequestReadings(bridge as never, to);
    bridge.changed(["ws_a"]);
    await flush();
    expect(to.list).not.toHaveBeenCalled();
  });

  it("survives an engine without this request, and stops with the window", async () => {
    const bridge = fakeBridge(), to = deps();
    to.list.mockRejectedValue(new Error("Unknown operation"));
    stop = startPullRequestReadings(bridge as never, to);
    await flush();
    stop();
    bridge.changed(["ws_a"]);
    await flush();
    expect(to.list).toHaveBeenCalledTimes(1);
  });
});

describe("the reading a screen shows", () => {
  const own = { pr: { number: 1, headSha: "a".repeat(40), headBranch: "work", state: "ready", mergeableState: "blocked" }, checks: { ...checks(null), deployments: [{ environment: "web" }] }, githubAt: 10 };

  it("is whichever began last, with the details only the window reads kept for the same commit", async () => {
    expect(withNewerReading(own as never, null)).toBe(own);
    expect(withNewerReading(own as never, reading("ws_a", 10, checks("failure")))).toBe(own);
    const newer = withNewerReading(own as never, reading("ws_a", 11, checks("failure")));
    expect(newer).toMatchObject({ githubAt: 11, pr: { headBranch: "work" }, checks: { failed: 1, deployments: [{ environment: "web" }] } });
    const pushed = reading("ws_a", 12, checks(null));
    pushed.pr.headSha = "b".repeat(40);
    expect(withNewerReading(own as never, pushed)).toMatchObject({ pr: { headSha: "b".repeat(40), headBranch: "work" }, checks: { deployments: [] } });
  });

  it("ignores what the window told the engine itself, and another pull request", () => {
    expect(withNewerReading(own as never, reading("ws_a", 11, checks("failure"), { source: "window" }))).toBe(own);
    expect(withNewerReading({ ...own, pr: null } as never, reading("ws_a", 11, checks("failure")))).toMatchObject({ githubAt: 10 });
  });

  it("is dropped with its workspace", async () => {
    seen = [reading("ws_a", 1, checks(null))];
    const bridge = fakeBridge();
    stop = startPullRequestReadings(bridge as never, deps());
    await flush();
    expect(getPullRequestReading("ws_a", 1)).not.toBeNull();
    expect(getPullRequestReading("ws_a", 2)).toBeNull();
    seen = [];
    bridge.changed(["ws_a"]);
    await flush();
    expect(getPullRequestReading("ws_a", 1)).toBeNull();
  });
});
