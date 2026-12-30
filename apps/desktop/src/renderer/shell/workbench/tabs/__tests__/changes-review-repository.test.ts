// @vitest-environment jsdom
import { createElement as h } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { RepoBranchCatalog, Workspace } from "../../../../platform/git";
import { createBranchCatalogCache } from "../../../../state/read-caches";
import { useGithubReview } from "../../../../features/code-review/use-github-review";
vi.mock("../../../../features/code-review/use-github-review", () => ({ useGithubReview: vi.fn(() => ({})) }));
import { createChangesTab } from "../../tab-model";

const project = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const row = (path: string): Workspace => ({ id: path, path, repoRoot: project, repoSlug: "two", branch: "feature", baseBranch: "main" } as Workspace);
const shown = vi.hoisted(() => ({ active: {} as Record<string, unknown>, review: [] as string[] }));
vi.mock("../../../../state/use-active-workspace", () => ({ useActiveWorkspace: () => shown.active }));
vi.mock("../../../pr/use-request-review", () => ({
  RequestReviewButton: ({ workspace }: { workspace: { path: string } }) => { shown.review.push(workspace.path); return null; },
}));
import { ChangesWorkbenchSurface } from "../changes-surface";

vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
let root: Root | undefined;
afterEach(() => { if (root) flushSync(() => root!.unmount()); root = undefined; document.body.innerHTML = ""; shown.review.length = 0; });
const review = (workspace: Workspace, repositoryWorkspace: Workspace) => {
  shown.active = { workspace, repositoryWorkspace, project: null };
  root = createRoot(document.body.appendChild(document.createElement("div")));
  flushSync(() => root!.render(h(ChangesWorkbenchSurface, { tab: createChangesTab(), active: false, scope: workspace.path })));
  return shown.review.at(-1);
};

it("reviews the repository whose changes are shown, and the workspace itself where it is one repository", () => {
  expect(review(row(project), row(`${project}/web`))).toBe(`${project}/web`);
  flushSync(() => root!.unmount());
  const one = row("/repo/ws");
  expect(review(one, one)).toBe("/repo/ws");
});

it("enables inline review on an origin alias even when another remote is configured", async () => {
  const repoRoot = "/repo", originUrl = "git@work:team/project.git";
  const workspace = { ...row("/repo/ws"), repoRoot, prNumber: 42 };
  await createBranchCatalogCache.load(JSON.stringify([repoRoot, originUrl]), async () => ({
    remotes: [{ name: "origin", url: originUrl, isGitHub: true, githubUrl: "https://github.com/team/project" }],
    effectiveRemote: "upstream",
  } as RepoBranchCatalog));
  shown.active = { workspace, repositoryWorkspace: workspace, project: { repoRoot, originUrl } };
  root = createRoot(document.body.appendChild(document.createElement("div")));
  flushSync(() => root!.render(h(ChangesWorkbenchSurface, { tab: createChangesTab(), active: false, scope: workspace.path })));
  expect(useGithubReview).toHaveBeenLastCalledWith(expect.objectContaining({ workspaceId: workspace.id, prNumber: 42 }));
});
