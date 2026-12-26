// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PR, PrChecksResult, Workspace } from "../../../platform/git";
import { invalidateWorkspacePrRefs } from "../pr-ref-version";
import { PrStatusIsland } from "../pr-status-island";

const calls = vi.hoisted(() => ({ pr: vi.fn(), checks: vi.fn(), waitForAll: true }));
vi.mock("../../../platform/git", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../platform/git")>()),
  ghPrGet: calls.pr,
  ghPrChecks: calls.checks,
  ghPrSync: vi.fn(async () => false),
}));
vi.mock("../../workbench/tabs/changes-tab", () => ({
  changeCountsForGeneration: vi.fn(async () => ({ uncommitted: 0 })),
  statusForGeneration: vi.fn(async () => ({ ahead: 0, behind: 0, conflicted: [] })),
}));
vi.mock("../../../state/use-document-active", () => ({ useDocumentActive: (active: boolean) => active }));
vi.mock("../../../state/archive-actions", () => ({ useArchiveWorkspace: () => vi.fn() }));
vi.mock("../../../features/settings/use-git-remote", () => ({ useGitRemote: () => "origin" }));
vi.mock("../../../features/settings/use-settings", () => ({ useResolvedSettings: () => ({ resolved: null }) }));
vi.mock("../../../features/settings/wait-for-all-checks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../features/settings/wait-for-all-checks")>()),
  useWaitForAllChecks: () => calls.waitForAll,
}));
vi.mock("../use-open-review-tab", () => ({ useShowReviewTab: () => vi.fn() }));
vi.mock("../use-send-to-active-chat", () => ({ useSendToActiveChat: () => vi.fn() }));
vi.mock("../use-agent-working", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../use-agent-working")>()),
  useWorkspaceAgentWorking: () => false,
}));

const pr = {
  number: 1, state: "ready", mergeableState: "clean", isMergeable: true, canMerge: true,
  headSha: "f".repeat(40), headBranch: "feature", baseBranch: "main",
} as PR;
const run = { name: "build", status: "completed", conclusion: "success" } as PrChecksResult["checks"][number];
const partial: PrChecksResult = {
  checks: [run], deployments: [], total: 1, passed: 1, failed: 0, pending: 0, partial: { refused: [], unseen: [] },
};

const { partial: _partial, ...whole } = partial;

let n = 0;
let root: ReturnType<typeof createRoot> | null = null;
let host: HTMLElement;

const lost = () => new Error("offline");

/** Shows a pull request that is ready to merge, then reads it again with whatever `calls` answers next. */
async function readyThen(next: () => void): Promise<void> {
  n += 1;
  const workspace = {
    id: `island-half-${n}`, path: `/fixture/half-${n}`, repoRoot: "/fixture/root",
    branch: "feature", baseBranch: "main", prNumber: 1, prState: "ready",
  } as Workspace;
  host = document.createElement("div");
  const mounted = root = createRoot(host);
  const render = () => act(async () => mounted.render(createElement(PrStatusIsland, { workspace: { ...workspace }, active: true, localDesktop: true })));
  await render();
  expect(merge()).toBeTruthy();
  next();
  invalidateWorkspacePrRefs([workspace.id]);
  await render();
}
const merge = () => [...host.querySelectorAll("button")].find((button) => button.textContent === "Merge" && !button.disabled);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  calls.waitForAll = true;
  calls.pr.mockReset().mockResolvedValue(pr);
  calls.checks.mockReset().mockResolvedValue(partial);
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  vi.unstubAllGlobals();
});

it.each([["a partial", partial], ["a whole", whole]])("takes Merge away when a new commit's checks can't be read after %s list", async (_what, list) => {
  calls.checks.mockResolvedValue(list);
  await readyThen(() => {
    calls.pr.mockResolvedValue({ ...pr, mergeableState: "unstable", headSha: "e".repeat(40) });
    calls.checks.mockRejectedValue(lost());
  });
  expect(calls.checks).toHaveBeenCalledTimes(2);
  expect(merge()).toBeUndefined();
  expect(host.textContent).toContain("Checking mergeability…");
});

it.each([["partial", partial], ["whole", whole]])("takes Merge away when a new %s list shows a failure and the pull request can't be read", async (_what, list) => {
  await readyThen(() => {
    calls.pr.mockRejectedValue(lost());
    calls.checks.mockResolvedValue({ ...list, checks: [{ ...run, conclusion: "failure" }], passed: 0, failed: 1 });
  });
  expect(calls.pr).toHaveBeenCalledTimes(2);
  expect(merge()).toBeUndefined();
});

it("reads again soon after it took Merge away", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await readyThen(() => { calls.checks.mockRejectedValueOnce(lost()); });
    expect(merge()).toBeUndefined();
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(calls.checks).toHaveBeenCalledTimes(3);
    expect(merge()).toBeTruthy();
  } finally { vi.useRealTimers(); }
});

it.each([
  ["the whole list was read before", () => { calls.checks.mockResolvedValue(whole); }],
  ["Wait for every check is off", () => { calls.waitForAll = false; }],
])("keeps the last status through a lost read when %s", async (_when, arrange) => {
  arrange();
  await readyThen(() => { calls.checks.mockRejectedValue(lost()); });
  expect(calls.checks).toHaveBeenCalledTimes(2);
  expect(merge()).toBeTruthy();
});
