import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { workspacePrTone } from "../../workspace-glyph";
import type { PrChecksResult, PullRequestReading } from "../../../platform/git";
import { getPrIslandKind, publishPrIslandKind, resetPrIslandKindsForTesting } from "../pr-island-state-store";
import { getPullRequestReading, resetPullRequestReadingsForTesting, startPullRequestOrganizations, startPullRequestReadings, withNewerReading } from "../pull-request-readings";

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
  list: vi.fn(async (ids?: readonly string[], _refresh?: boolean) => seen.filter((row) => !ids || ids.includes(row.workspaceId))),
  status: vi.fn(async (_id: string) => git as never), counts: vi.fn(async (_id: string) => ({ uncommitted: 0 }) as never),
  waitForAllChecks: () => false,
});
const flush = async () => { for (let turn = 0; turn < 20; turn++) await Promise.resolve(); };
let stop: (() => void) | undefined;

beforeEach(() => { seen = []; resetPrIslandKindsForTesting(); resetPullRequestReadingsForTesting(); });
afterEach(() => { stop?.(); stop = undefined; });

describe("a sidebar row nobody looked at", () => {
  it("turns yellow when a check fails and green when all pass, as if just looked at", async () => {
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
    expect(to.list.mock.calls).toEqual([[undefined, true], [["ws_a"], false], [["ws_a"], false]]);
  });

  it("warns about failed required checks even with uncommitted work", async () => {
    const to = deps();
    to.counts.mockResolvedValue({ uncommitted: 2 } as never);
    seen = [reading("ws_a", 1, checks("failure"))];
    stop = startPullRequestReadings(fakeBridge() as never, to);
    await flush();
    expect(getPrIslandKind("ws_a", 1)).toBe("unable-to-merge");
  });

  it("never lets an older look replace a newer one", async () => {
    const bridge = fakeBridge(), to = deps();
    let release!: () => void;
    to.status.mockImplementationOnce(async () => { await new Promise<void>((resolve) => { release = resolve; }); return git as never; });
    seen = [reading("ws_a", 5, checks("failure"))];
    stop = startPullRequestReadings(bridge as never, to);
    await flush();
    publishPrIslandKind("ws_a", 1, "ready-to-merge", { at: 9, derived: true });
    release();
    await flush();
    expect(getPrIslandKind("ws_a", 1)).toBe("ready-to-merge");
  });

  it.each([
    ["changes_requested", "blocked", "success", "conflicts"],
    ["review_required", "blocked", "success", "open"],
    [null, "dirty", null, "conflicts"],
    [null, "clean", "success", "ready"],
  ] as const)("shows the GitHub decision %s / %s even before opening the workspace", async (reviewDecision, mergeableState, outcome, tone) => {
    const row = reading("ws_a", 1, checks(outcome));
    seen = [{ ...row, pr: { ...row.pr, reviewDecision, mergeableState } }];
    stop = startPullRequestReadings(fakeBridge() as never, deps());
    await flush();
    expect(workspacePrTone({ prNumber: 1, prState: "ready" }, getPrIslandKind("ws_a", 1))).toBe(tone);
  });

  it.each([
    ["checks-pending", "failure", "blocked", "conflicts"],
    [null, "success", "dirty", "conflicts"],
    ["ready-to-merge", "success", "unknown", "ready"],
    ["ready-to-merge", "success", "blocked", "open"],
    ["checks-pending", "success", "clean", "ready"],
    ["uncommitted", "success", "clean", "open"],
    [null, "success", "clean", "open"],
  ] as const)("uses %s conservatively without checkout state for %s / %s", async (last, outcome, mergeableState, tone) => {
    const to = deps();
    to.status.mockRejectedValue(new Error("gone"));
    publishPrIslandKind("ws_a", 1, last);
    const row = reading("ws_a", 5, checks(outcome));
    seen = [{ ...row, pr: { ...row.pr, mergeableState } }];
    stop = startPullRequestReadings(fakeBridge() as never, to);
    await flush();
    expect(workspacePrTone({ prNumber: 1, prState: "ready" }, getPrIslandKind("ws_a", 1))).toBe(tone);
  });

  it.each(["in_progress", "waiting"])("keeps the bar's ready mark when only an optional check is %s", async (status) => {
    const result = checks("success");
    result.checks.push({ ...result.checks[0]!, name: "preview", required: false, status, conclusion: null });
    result.total = 2;
    result.pending = status === "in_progress" ? 1 : 0;
    const row = reading("optional", 1, result);
    seen = [{ ...row, pr: { ...row.pr, mergeableState: "unstable" } }];
    stop = startPullRequestReadings(fakeBridge() as never, deps());
    await flush();
    expect(workspacePrTone({ prNumber: 1, prState: "ready" }, getPrIslandKind("optional", 1))).toBe("ready");
  });

  it("retains the last warning while mergeability is recomputed on the same head", async () => {
    const bridge = fakeBridge(), row = reading("review", 4, checks("success"));
    seen = [{ ...row, pr: { ...row.pr, mergeableState: "blocked", reviewDecision: "changes_requested" } }];
    stop = startPullRequestReadings(bridge as never, deps());
    await flush();
    expect(getPrIslandKind("review", 1)).toBe("unable-to-merge");
    seen = [{ ...row, readAt: 5, pr: { ...row.pr, mergeableState: "unknown", isMergeable: null } }];
    bridge.changed(["review"]);
    await flush();
    expect(getPrIslandKind("review", 1)).toBe("unable-to-merge");
  });

  it("keeps a saved mark while GitHub computes mergeability after restart", async () => {
    publishPrIslandKind("cold", 1, "merge-conflicts");
    const row = reading("cold", 5, checks("success"));
    seen = [{ ...row, pr: { ...row.pr, mergeableState: "unknown", isMergeable: null } }];
    stop = startPullRequestReadings(fakeBridge() as never, deps());
    await flush();
    expect(getPrIslandKind("cold", 1)).toBe("merge-conflicts");
  });

  it("asks the engine once for a burst of changes, and for everything after reconnecting", async () => {
    const bridge = fakeBridge(), to = deps();
    stop = startPullRequestReadings(bridge as never, to);
    bridge.changed(["ws_a"]);
    bridge.changed(["ws_b"]);
    bridge.changed(["ws_c"], ["workspaces"]);
    await flush();
    expect(to.list.mock.calls).toEqual([[undefined, true], [["ws_a", "ws_b"], false]]);
    bridge.reconnect();
    await flush();
    expect(to.list.mock.calls).toHaveLength(3);
    expect(to.list.mock.calls[2]).toEqual([undefined, true]);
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

describe("whose organization workspaces the engine may read", () => {
  const account = (organizations: string[] | null) => {
    const listeners = new Set<() => void>();
    return {
      set: (next: string[] | null) => { organizations = next; for (const listener of listeners) listener(); },
      organizations: () => organizations, send: vi.fn(async () => {}),
      subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    };
  };

  it("are the signed-in person's: told once known, after each change, after a new connection, and none after a sign-out", () => {
    const bridge = fakeBridge(), of = account(null);
    stop = startPullRequestOrganizations(bridge as never, of);
    // Not read yet: what the engine heard before the window was loaded anew stands.
    bridge.reconnect();
    expect(of.send).not.toHaveBeenCalled();
    of.set(["b", "a"]);
    of.set(["a", "b", "a"]);
    expect(of.send.mock.calls).toEqual([[["a", "b"]]]);
    bridge.reconnect();
    of.set(null);
    of.set(["c"]);
    expect(of.send.mock.calls.slice(1)).toEqual([[["a", "b"]], [[]], [["c"]]]);
    stop();
    of.set(["d"]);
    expect(of.send).toHaveBeenCalledTimes(4);
  });

  it("are told after a connection that wasn't there at the sign-out, and never to another computer's engine", () => {
    const bridge = fakeBridge(), of = account(["a"]);
    stop = startPullRequestOrganizations(bridge as never, of);
    bridge.status = "disconnected";
    of.set(null);
    expect(of.send).toHaveBeenCalledTimes(1);
    bridge.status = "connected";
    bridge.reconnect();
    expect(of.send).toHaveBeenLastCalledWith([]);
    const other = account(["a"]);
    startPullRequestOrganizations(fakeBridge("remote") as never, other)();
    expect(other.send).not.toHaveBeenCalled();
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
