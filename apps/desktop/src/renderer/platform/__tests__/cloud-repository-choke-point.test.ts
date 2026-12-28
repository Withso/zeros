// Every exported gh*/git* function, and every review request, that can reach a
// cloud workspace goes through the routing choke point: called with one
// repository's key of a workspace of several, each request it sends names that
// repository (or it refuses). A new export fails here until it is classified.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const f = vi.hoisted(() => ({
  cloud: vi.fn(),
  bridge: vi.fn(),
}));
vi.mock("../cloud-workspaces", () => ({ cloudAccountRequest: f.cloud }));
vi.mock("../../features/team/team-store", () => ({ getOrganizationStoreGeneration: () => 1 }));
vi.mock("../cloud-github-pr-capability", () => ({
  hasCloudGithubPrCapability: () => true,
  cloudGithubPrCatalogContext: () => "context",
  cloudGithubPrCatalogKeys: () => [],
  onCloudGithubPrContextChange: () => () => {},
}));
vi.mock("../../state/cloud-workspace-catalog", () => ({ refreshCloudWorkspace: vi.fn(async () => {}), cloudWorkspaceDocument: () => undefined }));
vi.mock("../../shell/pr/pr-cache-forget", () => ({ forgetPrCachesForWorkspace: vi.fn(), registerPrWorkspaceCacheForget: vi.fn() }));
vi.mock("../../features/code-review/review-cache-forget", () => ({ forgetReviewCachesForFolders: vi.fn() }));
vi.mock("../bridge/active-bridge", () => {
  const bridge = { executionIdentity: { kind: "local", sidecar: "active" }, request: f.bridge, requestConnected: (message: unknown) => f.bridge(message) };
  return { getActiveBridge: () => bridge };
});
import * as files from "../files";
import * as git from "../git";
import * as review from "../github-review";
import { clearCloudGithubPr } from "../cloud-github-pr";
import { publishCloudRepositoryLayouts } from "../bridge/cloud-repository-routing";
import { combinedPullRequest, pullRequestTarget } from "../../state/workspace-repositories";
import { planDiscard } from "../../shell/workbench/tabs/discard-file";
import { buildUntrackedFiles } from "../../shell/workbench/tabs/changes-untracked-files";
import { loadChangesDiffData } from "../../shell/workbench/tabs/changes-diff-data";
import { loadWorkspaceFileRead } from "../../shell/workspace-file-data-cache";

const root = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const web = `${root}/web`;
const sha = (c: string) => c.repeat(40);
const authority = { connectionGeneration: "g1", repositoryId: "44", repository: "withso/web", branch: "work", baseBranch: "main", contextRevision: "boot:1" };

beforeEach(() => {
  clearCloudGithubPr();
  f.cloud.mockReset().mockImplementation(async () => ({ authority, result: { number: 9, headSha: sha("a"), baseSha: sha("b") } }));
  f.bridge.mockReset().mockImplementation(async () => ({ type: "WORKSPACE_RESPONSE", result: {} }));
  publishCloudRepositoryLayouts(new Map([[root, { repositories: [{ repository: "withso/api", folder: "api" }, { repository: "withso/web", folder: "web" }] }]]));
});

type Call = (id: string) => Promise<unknown>;
it("lets a Local PR diff finish two attempts at each of its three reads", async () => {
  await review.getPrReviewDiff({ workspaceId: "/fixture", prNumber: 9 });
  expect(f.bridge.mock.calls[0]?.[1]).toBeGreaterThan(2 * (8_000 + 30_000 + 8_000));
});

/** Routed: sends only requests that name the repository of the id it is given. */
const routed: Record<string, Call> = {
  gitStatus: id => git.gitStatus(id),
  gitChangeCounts: id => git.gitChangeCounts(id),
  gitChangeLineCounts: id => git.gitChangeLineCounts(id),
  gitHasChanges: id => git.gitHasChanges(id),
  gitDiff: id => git.gitDiff({ workspaceId: id, filePath: "a.ts" }),
  gitShowCommit: id => git.gitShowCommit({ workspaceId: id, sha: sha("c") }),
  gitBlame: id => git.gitBlame({ workspaceId: id, filePath: "a.ts" }),
  gitLog: id => git.gitLog({ workspaceId: id }),
  gitListBranches: id => git.gitListBranches(id),
  gitListRemoteBranches: id => git.gitListRemoteBranches(id),
  gitRenameBranch: id => git.gitRenameBranch({ workspaceId: id, newName: "next" }),
  gitCreateBranchFrom: id => git.gitCreateBranchFrom({ workspaceId: id, sourceBranch: sha("d"), newBranchName: "next" }),
  gitStage: id => git.gitStage({ workspaceId: id, paths: ["a.ts"] }),
  gitUnstage: id => git.gitUnstage({ workspaceId: id, paths: ["a.ts"] }),
  gitCommit: id => git.gitCommit({ workspaceId: id, message: "m" }),
  gitFetch: id => git.gitFetch({ workspaceId: id }),
  gitPush: id => git.gitPush({ workspaceId: id }),
  gitPull: id => git.gitPull({ workspaceId: id, strategy: "rebase" }),
  gitRebase: id => git.gitRebase({ workspaceId: id, ontoBranch: "origin/main" }),
  gitChangeTargetBranch: id => git.gitChangeTargetBranch({ workspaceId: id, newTarget: "main" }),
  gitDiscard: id => git.gitDiscard({ workspaceId: id, paths: ["a.ts"] }),
  gitClean: id => git.gitClean({ workspaceId: id, paths: ["a.ts"] }),
  ghAuthStatus: id => git.ghAuthStatus(id),
  ghRepoAccess: id => git.ghRepoAccess(id),
  ghPrCreate: id => git.ghPrCreate({ workspaceId: id, title: "t", body: "b" }),
  ghPrMarkReady: id => git.ghPrMarkReady({ workspaceId: id, prNumber: 9 }),
  ghPrUpdate: id => git.ghPrUpdate({ workspaceId: id, prNumber: 9, body: "b" }),
  ghPrGet: id => git.ghPrGet({ workspaceId: id, prNumber: 9 }),
  ghPrSync: id => git.ghPrSync(id),
  ghPrList: id => git.ghPrList({ workspaceId: id, state: "open" }),
  ghPrMerge: id => git.ghPrMerge({ workspaceId: id, prNumber: 9, method: "squash" }),
  ghPrAutoMerge: id => git.ghPrAutoMerge({ workspaceId: id, prNumber: 9, enable: true, method: "squash" }),
  ghPrMergeDefault: id => git.ghPrMergeDefault({ workspaceId: id, prNumber: 9 }, { allowedMergeMethods: ["rebase"] }),
  ghPrChecks: id => git.ghPrChecks({ workspaceId: id, prNumber: 9 }),
  ghPrRerunFailed: id => git.ghPrRerunFailed({ workspaceId: id, prNumber: 9, headSha: sha("a") }),
  ghPrCheckAnnotations: id => git.ghPrCheckAnnotations({ workspaceId: id, prNumber: 9, checkRunId: 41 }),
  ghPrCheckLog: id => git.ghPrCheckLog({ workspaceId: id, prNumber: 9, checkRunId: 41 }),
  ghPrCommits: id => git.ghPrCommits({ workspaceId: id, prNumber: 9 }),
  ghPrReviews: id => git.ghPrReviews({ workspaceId: id, prNumber: 9 }),
  ghPrComment: id => git.ghPrComment({ workspaceId: id, prNumber: 9, body: "b" }),
  getPrInlineReview: id => review.getPrInlineReview({ workspaceId: id, prNumber: 9 }),
  getPrReviewDiff: id => review.getPrReviewDiff({ workspaceId: id, prNumber: 9 }),
  postPrLineComment: id => review.postPrLineComment({ workspaceId: id, prNumber: 9, body: "b", path: "a.ts", side: "RIGHT", line: 1, commitSha: sha("a"), baseSha: sha("b") }),
  replyPrReviewThread: id => review.replyPrReviewThread({ workspaceId: id, prNumber: 9, body: "b", commentId: 1 }),
  setPrReviewThreadResolved: id => review.setPrReviewThreadResolved({ workspaceId: id, prNumber: 9, threadId: "t1", resolved: true }),
  approvePr: id => review.approvePr({ workspaceId: id, prNumber: 9, revision: { headSha: sha("a"), baseSha: sha("b") } }),
};
/** Addressed by a repository root, not a workspace id: a workspace of several has no one root to honor, so it is refused. */
const byRoot: Record<string, Call> = {
  gitListAllBranches: id => git.gitListAllBranches({ repoSlug: "withso/web", repoRoot: id }),
  gitRepoBranchCatalog: id => git.gitRepoBranchCatalog({ repoRoot: id }),
  gitInitInPlace: id => git.gitInitInPlace(id),
  ghRepositoryOwnerAvatar: id => git.ghRepositoryOwnerAvatar(id),
  ghPublishRepo: id => git.ghPublishRepo({ repoRoot: id, name: "n" }),
};
/** Take no workspace: the account's GitHub connection, or a repository named outright. */
const noWorkspace = new Set(["ghAuthSnapshot", "ghAgentCredentialsUseOwn", "ghMethodSelect", "ghPatConnect", "ghPatRestore", "ghAppConnect", "ghAppCancel",
  "ghMethodDisconnect", "ghSettingsReset", "ghListOwners", "ghCheckRepoName", "ghBranchList", "ghIssueGet", "ghIssueList", "ghRepoList", "gitErrorDescription"]);

/** A file of one repository, by its path in that repository: read, shown, streamed and written there. */
const fileCalls: Record<string, Call> = {
  readWorkspaceFile: id => files.readWorkspaceFile(id, "home/detail.html"),
  readWorkspaceBlobImage: id => files.readWorkspaceBlobImage(id, "home/logo.png", sha("d")),
  readWorkspaceImageThumbnail: id => files.readWorkspaceImageThumbnail(id, "home/logo.png"),
  createWorkspaceMediaReader: id => files.createWorkspaceMediaReader(id)({ path: "home/intro.mp4", offset: 0, length: 9, version: "1:9" } as never),
  writeWorkspaceFile: id => files.writeWorkspaceFile(id, "home/detail.html", "new"),
};

function sent() {
  return [
    ...f.cloud.mock.calls.map(([path, , init]) => ({ via: "cloud",
      workspaceId: `cloud://11111111-1111-4111-8111-111111111111/${/workspaces\/([^/]+)\//.exec(path as string)![1]}`,
      repository: (init as { body: { repository?: string } }).body.repository })),
    ...f.bridge.mock.calls.map(([message]) => {
      const params = (message as { params: { workspaceId?: string; repository?: string } }).params;
      return { via: "bridge", workspaceId: params.workspaceId, repository: params.repository };
    }),
  ];
}

describe("the routing choke point for a workspace of several repositories", () => {
  it("classifies every exported gh*/git* function and every review request", () => {
    const exported = [...Object.keys(git).filter(name => /^(gh|git)[A-Z]/.test(name) && typeof (git as Record<string, unknown>)[name] === "function"),
      ...Object.keys(review).filter(name => typeof (review as Record<string, unknown>)[name] === "function")].sort();
    expect(exported).toEqual([...Object.keys(routed), ...Object.keys(byRoot), ...noWorkspace].sort());
  });

  it("nothing but the choke point sends a cloud pull request request or reads its authority by target", () => {
    const renderer = join(__dirname, "../..");
    const files = (readdirSync(renderer, { recursive: true }) as string[])
      .filter(file => /\.tsx?$/.test(file) && !/__tests__|\.test\./.test(file) && !file.startsWith("harnesses"));
    const callers = files.filter(file => /\b(requestCloudGithubPr|cloudGithubPrAuthority)\(/.test(readFileSync(join(renderer, file), "utf8")))
      .map(file => relative(renderer, join(renderer, file)));
    expect(callers.sort()).toEqual(["platform/bridge/workspace-bridge.ts", "platform/cloud-github-pr.ts"]);
  });

  it.each(Object.keys(routed))("%s on the second repository's key names that repository on every request", async name => {
    // A write needs this repository's own pull request read first.
    await git.ghPrGet({ workspaceId: web, prNumber: 9 }).catch(() => {});
    f.cloud.mockClear(); f.bridge.mockClear();
    await routed[name]!(web).catch(() => {});
    const requests = sent();
    expect(requests.length).toBeGreaterThan(0);
    expect(requests).toEqual(requests.map(request => ({ ...request, workspaceId: root, repository: "withso/web" })));
  });

  it.each(Object.keys(byRoot))("%s refuses a repository's key, and the workspace's, before sending anything", async name => {
    for (const id of [web, root]) {
      // The owner avatar is best effort: its refusal reads as no avatar.
      const outcome = await byRoot[name]!(id).then(value => value, (error: Error) => error.message);
      expect(name === "ghRepositoryOwnerAvatar" ? outcome : String(outcome)).toEqual(name === "ghRepositoryOwnerAvatar" ? null : expect.stringMatching(/several repositories/));
    }
    expect(sent()).toEqual([]);
  });

  it("classifies every exported file function", () => {
    expect(Object.keys(files).filter(name => typeof (files as Record<string, unknown>)[name] === "function").sort()).toEqual([...Object.keys(fileCalls), "workspaceLfsFileState"].sort());
  });

  it("asks the cloud for no Git LFS file", async () => {
    await expect(files.workspaceLfsFileState(web, "home/logo.png", false)).resolves.toBeNull();
    expect(sent()).toEqual([]);
  });

  it.each(Object.keys(fileCalls))("%s in the second repository asks that repository for its own path", async name => {
    await fileCalls[name]!(web).catch(() => {});
    expect(sent()).toEqual([{ via: "bridge", workspaceId: root, repository: "withso/web" }]);
    expect(f.bridge.mock.calls[0]![0].params.path).toMatch(/^home\//);
  });

  it("shows new files with their content in Changes of the second repository", async () => {
    f.bridge.mockImplementation(async (message: { params: { repository?: string; path?: string } }) => ({ type: "WORKSPACE_RESPONSE",
      result: message.params.repository === "withso/web" && message.params.path === "home/detail.html"
        ? { kind: "text", path: message.params.path, bytes: 8, content: "<p>new\n" } : { kind: "error", path: message.params.path, bytes: 0, error: "missing" } }));
    const [file] = await buildUntrackedFiles(web, ["home/detail.html"]);
    expect(file).toMatchObject({ additions: 1, lineCountsKnown: true });
    const shown = await loadChangesDiffData("k", { workspaceId: web, path: file!.path, diffScope: "all", baseBranch: "main" }, file!, web);
    expect(shown.copyText).toBe("<p>new\n");
  });

  it("answers for a file of the project folder under the path that was asked for", async () => {
    const svg = "<svg/>", asked: string[] = [];
    f.bridge.mockImplementation(async (message: { op: string; params: { repository?: string; path: string } }) => {
      asked.push(`${message.op} ${message.params.repository} ${message.params.path}`);
      return { type: "WORKSPACE_RESPONSE", result: message.op === "file.readRange" ? { base64: btoa(svg), bytes: svg.length }
        : message.params.path.endsWith(".svg") ? { kind: "image", path: message.params.path, bytes: svg.length, media: { mimeType: "image/svg+xml", version: "1:6" } }
        : { kind: "text", path: message.params.path, bytes: 3, content: "one" } };
    });
    expect(await files.readWorkspaceFile(root, "web/home/one.txt")).toMatchObject({ path: "web/home/one.txt", content: "one" });
    // An SVG's source is read by the path in the first answer.
    expect(await loadWorkspaceFileRead({ cwd: root, path: "web/logo.svg", source: true })).toMatchObject({ kind: "text", path: "web/logo.svg", content: svg });
    expect(asked).toEqual(["file.read withso/web home/one.txt", "file.read withso/web logo.svg", "file.readRange withso/web logo.svg"]);
  });

  it("lists one repository's files for its key, and every repository's for the project folder", async () => {
    await git.listWorkspaceFiles(web).catch(() => {});
    expect(sent().map(request => request.repository)).toEqual(["withso/web"]);
    f.bridge.mockClear();
    await git.listWorkspaceFiles(root).catch(() => {});
    expect(sent().map(request => request.repository)).toEqual(["withso/api", "withso/web"]);
  });

  it("refuses a pull request number on the bare workspace key: it may be another repository's", async () => {
    for (const call of [routed.ghPrGet!, routed.ghPrMerge!, routed.ghPrAutoMerge!, routed.ghPrMarkReady!, routed.ghPrComment!, routed.ghPrRerunFailed!, routed.getPrInlineReview!, routed.approvePr!])
      await expect(call(root)).rejects.toThrow(/Choose which of this workspace's repositories/);
    expect(sent()).toEqual([]);
  });

  it("refuses a folder that is not one of the repositories, never serving it as the first", async () => {
    await expect(routed.ghPrGet!(`${root}/docs`)).rejects.toThrow(/not one of the workspace's repositories/);
    await expect(routed.gitStatus!(`${root}/docs`)).rejects.toThrow(/not one of the workspace's repositories/);
    expect(sent()).toEqual([]);
  });

  it("syncing the workspace syncs each repository's pull request; its connection reads the first", async () => {
    await git.ghPrSync(root);
    expect(sent().map(request => request.repository)).toEqual(["withso/api", "withso/web"]);
    f.cloud.mockClear();
    await git.ghAuthStatus(root);
    expect(sent().map(request => request.repository)).toEqual(["withso/api"]);
  });

  it("a workspace of one repository is unchanged: its key, no repository named", async () => {
    const one = "cloud://11111111-1111-4111-8111-111111111111/33333333-3333-4333-8333-333333333333";
    await git.ghPrGet({ workspaceId: one, prNumber: 9 });
    await git.gitStatus(one);
    expect(sent()).toEqual([{ via: "cloud", workspaceId: one, repository: undefined }, { via: "bridge", workspaceId: one, repository: undefined }]);
  });

  it("a card's Merge acts on the repository its combined pull request mark comes from", async () => {
    const repositories = [
      { repository: "withso/api", folder: "api", target: `${root}/api`, branch: "work", baseBranch: "main", prNumber: 9, prState: "merged" as const, prUrl: "https://github.com/withso/api/pull/9" },
      { repository: "withso/web", folder: "web", target: web, branch: "work", baseBranch: "main", prNumber: 9, prState: "ready" as const, prUrl: "https://github.com/withso/web/pull/9" },
    ];
    const workspace = { id: root, path: root, repoRoot: root, repoSlug: "cloud-project", branch: "work", baseBranch: "main", repositories,
      ...combinedPullRequest(repositories) } as unknown as git.Workspace;
    expect(pullRequestTarget(workspace)).toBe(web);
    await git.ghPrGet({ workspaceId: pullRequestTarget(workspace), prNumber: 9 });
    await git.ghPrMerge({ workspaceId: pullRequestTarget(workspace), prNumber: workspace.prNumber!, method: "squash" });
    expect(sent().map(request => request.repository)).toEqual(["withso/web", "withso/web"]);
    // On the bare key the number is refused: it is web's #9 here, and api has a #9 too.
    await expect(git.ghPrMerge({ workspaceId: root, prNumber: 9, method: "squash" })).rejects.toThrow(/Choose which/);
  });

  it("a project-folder file's status comes back in the project folder, so Discard plans on the file it was asked about", async () => {
    f.bridge.mockImplementation(async () => ({ type: "WORKSPACE_RESPONSE",
      result: { staged: [{ path: "new.ts", status: "added" }], unstaged: [{ path: "moved.ts", oldPath: "old.ts", status: "renamed" }], untracked: ["scratch.ts"], conflicted: [] } }));
    const status = await git.gitStatus(root, { paths: ["web/scratch.ts"], includeTracking: false });
    expect(sent()).toEqual([{ via: "bridge", workspaceId: root, repository: "withso/web" }]);
    expect(f.bridge.mock.calls[0]![0].params.paths).toEqual(["scratch.ts"]);
    expect(planDiscard(status, "web/scratch.ts")).toMatchObject({ operation: "clean", isNewFile: true });
    expect(planDiscard(status, "web/new.ts")).toMatchObject({ operation: "unstage-clean" });
    expect(planDiscard(status, "web/moved.ts")).toMatchObject({ operation: "discard", restorePaths: ["web/old.ts", "web/moved.ts"] });
  });
});
