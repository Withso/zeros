// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PR, PrChecksResult, PullRequestReading, Workspace } from "../../../platform/git";
import { getPrIslandKind, resetPrIslandKindsForTesting } from "../pr-island-state-store";
import { PrStatusIsland } from "../pr-status-island";
import { notePullRequestReadings, resetPullRequestReadingsForTesting } from "../pull-request-readings";

const calls = vi.hoisted(() => ({ pr: vi.fn(), checks: vi.fn(), foreground: true }));
vi.mock("../../../platform/git", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../platform/git")>()),
  ghPrGet: calls.pr, ghPrChecks: calls.checks, ghPrSync: vi.fn(async () => false),
}));
vi.mock("../../workbench/tabs/changes-tab", () => ({
  changeCountsForGeneration: vi.fn(async () => ({ uncommitted: 0 })),
  statusForGeneration: vi.fn(async () => ({ ahead: 0, behind: 0, conflicted: [] })),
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
  const workspace = { id, path, repoRoot: "/fixture/root", branch: "feature", baseBranch: "main", prNumber: 1, prState: "ready" } as Workspace;
  host = document.createElement("div");
  const mounted = root = createRoot(host);
  await act(async () => mounted.render(createElement(PrStatusIsland, { workspace, active: true, localDesktop: true })));
};
const seen = (workspaceId: string, readAt: number, checks: PrChecksResult): PullRequestReading =>
  ({ workspaceId, prNumber: 1, readAt, source: "engine", pr: { ...pr } as never, checks });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  resetPrIslandKindsForTesting();
  resetPullRequestReadingsForTesting();
  calls.foreground = true;
  calls.pr.mockReset().mockResolvedValue(pr);
  calls.checks.mockReset().mockResolvedValue(list(null));
  n += 1;
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  vi.unstubAllGlobals();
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
