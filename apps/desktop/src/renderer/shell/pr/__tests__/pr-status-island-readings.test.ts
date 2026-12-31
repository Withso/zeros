// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PR, PrChecksResult, PullRequestReading, Workspace } from "../../../platform/git";
import { getPrIslandKind, publishPrReadingKind, resetPrIslandKindsForTesting } from "../pr-island-state-store";
import { PrStatusIsland } from "../pr-status-island";
import { notePullRequestReadings, resetPullRequestReadingsForTesting, startPullRequestReadings } from "../pull-request-readings";

const calls = vi.hoisted(() => ({ pr: vi.fn(), checks: vi.fn(), foreground: true, uncommitted: 0, refresh: 1 }));
vi.mock("../../../platform/git", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../platform/git")>()),
  ghPrGet: calls.pr, ghPrChecks: calls.checks, ghPrSync: vi.fn(async () => false),
}));
vi.mock("../../workbench/tabs/changes-tab", () => ({
  changeCountsForGeneration: vi.fn(async () => ({ uncommitted: calls.uncommitted })),
  statusForGeneration: vi.fn(async () => ({ ahead: 0, behind: 0, conflicted: [] })),
}));
vi.mock("../../use-git-refresh-key", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()), useGitRefreshKey: () => calls.refresh,
}));
vi.mock("../../../state/use-document-active", () => ({ useDocumentActive: (active: boolean) => active && calls.foreground }));
vi.mock("../../../state/archive-actions", () => ({ useArchiveWorkspace: () => vi.fn() }));
vi.mock("../../../features/settings/use-git-remote", () => ({ useGitRemote: () => "origin" }));
vi.mock("../../../features/settings/use-settings", () => ({ useResolvedSettings: () => ({ resolved: null }) }));
vi.mock("../use-open-review-tab", () => ({ useShowReviewTab: () => vi.fn() }));
vi.mock("../use-send-to-active-chat", () => ({ useSendToActiveChat: () => vi.fn() }));
vi.mock("../use-agent-working", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../use-agent-working")>()), useWorkspaceAgentWorking: () => false,
}));

const pr = {
  number: 1, state: "ready", mergeableState: "blocked", isMergeable: true, canMerge: true, headSha: "f".repeat(40), headBranch: "feature", baseBranch: "main",
} as PR;
const list = (conclusion: string | null): PrChecksResult => ({
  checks: [{ name: "build", status: conclusion ? "completed" : "in_progress", conclusion, detailsUrl: null, startedAt: null, completedAt: null }],
  deployments: [], total: 1, passed: conclusion === "success" ? 1 : 0, failed: conclusion === "failure" ? 1 : 0, pending: conclusion ? 0 : 1,
});
let n = 0, root: ReturnType<typeof createRoot> | null = null, host: HTMLElement;
const show = async (id: string, path: string) => {
  host = document.createElement("div");
  root = createRoot(host);
  await render(id, path);
};
const render = (id: string, path: string, active = true) => {
  const workspace = { id, path, repoRoot: "/fixture/root", branch: "feature", baseBranch: "main", prNumber: 1, prState: "ready" } as Workspace;
  return act(async () => root!.render(createElement(PrStatusIsland, { workspace, active, localDesktop: true })));
};
const seen = (workspaceId: string, readAt: number, checks: PrChecksResult): PullRequestReading =>
  ({ workspaceId, prNumber: 1, readAt, source: "engine", pr: { ...pr } as never, checks });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  resetPrIslandKindsForTesting();
  resetPullRequestReadingsForTesting();
  calls.foreground = true;
  calls.uncommitted = 0;
  calls.pr.mockReset().mockResolvedValue(pr);
  calls.checks.mockReset().mockResolvedValue(list(null));
  n += 1;
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  vi.unstubAllGlobals();
});

it("keeps the requested changes warning when the PR bar takes over", async () => {
  const id = `ws_readings_${n}`;
  calls.pr.mockResolvedValue({ ...pr, reviewDecision: "changes_requested" });
  calls.checks.mockResolvedValue(list("success"));
  await show(id, `/fixture/readings-${n}`);
  expect(getPrIslandKind(id, 1)).toBe("unable-to-merge");
  const next = seen(id, Date.now() + 1, list("success"));
  await act(async () => {
    notePullRequestReadings([{ ...next, pr: { ...next.pr, mergeableState: "unknown", isMergeable: null, reviewDecision: null } }]);
  });
  expect(getPrIslandKind(id, 1)).toBe("unable-to-merge");
});

it("requests one refresh on return and every five foreground minutes only", async () => {
  vi.useFakeTimers();
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  const list = vi.fn(async (_ids?: readonly string[], _refresh?: boolean) => []);
  const stop = startPullRequestReadings({ executionIdentity: { kind: "local" }, status: "connected",
    on: () => () => {}, onStatusChange: () => () => {} } as never,
    { list, status: vi.fn(), counts: vi.fn(), waitForAllChecks: () => false });
  const refreshes = () => list.mock.calls.filter(([, refresh]) => refresh).length;
  try {
    await vi.advanceTimersByTimeAsync(600_000);
    expect(refreshes()).toBe(0);
    focus.mockReturnValue(true);
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(300_000);
    expect(refreshes()).toBe(2);
    focus.mockReturnValue(false);
    window.dispatchEvent(new Event("blur"));
    await vi.advanceTimersByTimeAsync(600_000);
    expect(refreshes()).toBe(2);
  } finally {
    stop();
    focus.mockRestore();
    vi.useRealTimers();
  }
});

it("shows what the engine saw since its own look, also while Zeros is in the background, without asking GitHub again", async () => {
  const id = `ws_readings_${n}`;
  await show(id, `/fixture/readings-${n}`);
  expect(host.textContent).toContain("1 check pending");
  calls.foreground = false;
  await act(async () => { notePullRequestReadings([seen(id, Date.now() + 1, list("failure"))]); });
  expect(host.textContent).toContain("1/1 check failed");
  expect(getPrIslandKind(id, 1)).toBe("unable-to-merge");
  expect(calls.checks).toHaveBeenCalledTimes(1);
});

it("lets the row follow a local edit while GitHub can't be reached, after the engine heard the window's own read", async () => {
  const id = `ws_readings_${n}`, path = `/fixture/readings-${n}`;
  calls.pr.mockResolvedValue({ ...pr, mergeableState: "clean" });
  calls.checks.mockResolvedValue(list("success"));
  await show(id, path);
  const status = vi.fn(async () => ({ ahead: 0, behind: 0, conflicted: [] }) as never);
  const reads = { list: async () => [{ ...seen(id, Date.now() + 5, list("success")), source: "window" as const }], status, counts: async () => ({ uncommitted: 0 }) as never, waitForAllChecks: () => false };
  let stop = () => {};
  await act(async () => { stop = startPullRequestReadings({ executionIdentity: { kind: "local" }, status: "connected", on: () => () => {}, onStatusChange: () => () => {} } as never, reads); });
  expect(getPrIslandKind(id, 1)).toBe("ready-to-merge");
  expect(status).not.toHaveBeenCalled();
  const offline = () => new Promise<never>((_, reject) => { setTimeout(() => reject(new Error("offline")), 60); });
  calls.pr.mockImplementation(offline);
  calls.checks.mockImplementation(offline);
  calls.uncommitted = 2;
  calls.refresh += 1;
  await render(id, path);
  await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 20); }); });
  expect(getPrIslandKind(id, 1)).toBe("uncommitted");
  await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 80); }); });
  expect(getPrIslandKind(id, 1)).toBe("uncommitted");
  stop();
});

it("gives the row back to the engine's readings once it is off screen", async () => {
  const id = `ws_readings_${n}`, path = `/fixture/readings-${n}`;
  await show(id, path);
  await render(id, path, false);
  await act(async () => { publishPrReadingKind(id, 1, "uncommitted", Date.now() + 1); });
  expect(getPrIslandKind(id, 1)).toBe("uncommitted");
});

it("keeps its own look when the engine's began earlier", async () => {
  const id = `ws_readings_${n}`;
  await act(async () => { notePullRequestReadings([seen(id, Date.now() - 60_000, list("failure"))]); });
  await show(id, `/fixture/readings-${n}`);
  expect(host.textContent).toContain("1 check pending");
  expect(getPrIslandKind(id, 1)).toBe("checks-pending");
});

it("leaves a Cloud workspace's row to its own reads", async () => {
  const id = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
  await show(id, id);
  const before = host.textContent;
  await act(async () => { notePullRequestReadings([seen(id, Date.now() + 1, list("failure"))]); });
  expect(host.textContent).toBe(before);
});
