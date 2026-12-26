import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { HttpError } from "../authz.js";
import { createCloudV2Routes, type CloudV2RouteDeps } from "./routes.js";
import type { CloudV2Workspace } from "./store.js";
import { setCloudV2RetentionDocuments } from "./store.js";
import { ApiRenameSchema } from "./api/contract.js";
import { TEAM_SHARING_HEADER, TeamSharingAbsent } from "./team-sharing/contract.js";

const org = "11111111-1111-4111-8111-111111111111";
const member = "22222222-2222-4222-8222-222222222222";
const computerPath = `/v1/cloud-v2/organizations/${org}/computer`;

function fixture(repositories: { repository: string; defaultBranch: string | null }[] | null = [
  { repository: "example/project", defaultBranch: "master" },
], extra: Partial<CloudV2RouteDeps> = {}) {
  const requireMember = vi.fn(async () => {});
  const authorizeRepository = vi.fn(async () => {});
  const authorizeSourceTargets = vi.fn(async () => {});
  const authorizeBuildRepository = vi.fn(async (_org: string, _user: string, _build: string, repository: string) => ({ repository, repositoryId: "42" }));
  const sourceRepositoryId = vi.fn(async () => "99");
  const requireAdmin = vi.fn(async (): Promise<void> => { throw new HttpError(403, "forbidden", "Requires an owner or admin"); });
  const overview = vi.fn(async () => ({ activeBuildId: null as string | null }));
  const remoteHead = vi.fn<NonNullable<CloudV2RouteDeps["remoteHead"]>>(async () => "a".repeat(40));
  const githubDefaultBranch = vi.fn<NonNullable<CloudV2RouteDeps["githubDefaultBranch"]>>(async () => "master");
  const log = vi.fn(async () => "source-derived-log-canary");
  const logRepositories = vi.fn(async () => [{ repository: "example/project", repositoryId: "42" }, { repository: "example/private", repositoryId: "43" }]);
  const installedRepositories = vi.fn(async () => repositories);
  const buildId = "44444444-4444-4444-8444-444444444444";
  const activeComputer = vi.fn(async () => repositories ? { buildId, repositories } : null);
  const createWorkspace = vi.fn(async (input: Record<string, unknown>) => ({ ...input, state: "creating" }));
  const authorizeSource = vi.fn(async () => {});
  const get = vi.fn(async (id: string) => ({ id, organizationId: org }));
  const readCreateReceipt = vi.fn<() => Promise<{ status: 201; response: Record<string, unknown> } | null>>(async () => null);
  const createWorkspaceOnce = vi.fn(async () => ({ status: 201 as const, response: { workspace: { id: "55555555-5555-4555-8555-555555555555", name: "original-source-receipt" } } }));
  const app = new Hono();
  app.use("*", async (c, next) => { c.set("user", { id: member } as never); await next(); });
  app.onError((error, c) => error instanceof HttpError
    ? c.json({ error: { code: error.code, message: error.message } }, error.status)
    : c.json({ error: { code: "internal" } }, 500));
  app.route("/", createCloudV2Routes({
    store: { createWorkspace, activeComputer, get, readCreateReceipt, createWorkspaceOnce }, computers: { requireMember, requireAdmin, overview, log, logRepositories }, installedRepositories, authorizeRepository, authorizeSourceTargets, authorizeBuildRepository, authorizeSource, remoteHead, githubDefaultBranch,
    sourceRepositoryId, bridgeBaseUrl: "wss://dev.example.test", ...extra,
  } as unknown as CloudV2RouteDeps));
  const create = (body: Record<string, unknown> = {}, key?: string) => app.request("/v1/cloud-v2/workspaces", {
    method: "POST", headers: { "content-type": "application/json", ...(key ? { "Idempotency-Key": key } : {}) },
    body: JSON.stringify({ organizationId: org, repository: "example/project", ...body }),
  });
  return { app, create, requireMember, requireAdmin, overview, remoteHead, githubDefaultBranch, installedRepositories, authorizeRepository, authorizeSourceTargets, authorizeBuildRepository, sourceRepositoryId, authorizeSource, readCreateReceipt, createWorkspaceOnce, get, activeComputer, buildId, createWorkspace, log, logRepositories };
}

describe("cloud workspace rename", () => {
  const id = "55555555-5555-4555-8555-555555555555";

  it("normalizes the API title and counts Unicode code points", () => {
    expect(ApiRenameSchema.parse({ name: "  Cafe\u0301  " })).toEqual({ name: "Café" });
    expect(ApiRenameSchema.safeParse({ name: "😀".repeat(200) }).success).toBe(true);
    expect(ApiRenameSchema.safeParse({ name: "😀".repeat(201) }).success).toBe(false);
    expect(ApiRenameSchema.parse({ name: "കേ".repeat(100) })).toEqual({ name: "കേ".repeat(100) });
    expect(ApiRenameSchema.parse({ name: "അവന്\u200D" })).toEqual({ name: "അവന്\u200D" });
    expect(ApiRenameSchema.parse({ name: "উদ্\u200Cযাপন" })).toEqual({ name: "উদ্\u200Cযাপন" });
  });

  it.each(["גרסה \u200E12\u200F", "التحديث \u061C12\u200F", "ᠮᠣᠩᠭᠣᠯ\u180Eᠠ"])
    ("preserves directional or shaping marks in the visible title %s", name => {
      expect(ApiRenameSchema.parse({ name })).toEqual({ name });
    });

  it.each(["a\nb", "a\u200Bb", "\u200D", "\u200E\u200F\u061C\u180E", "\u3164\u115F\u1160\uFFA0\u2800", " "])("rejects invisible or empty API input %#", name => {
    expect(ApiRenameSchema.safeParse({ name }).success).toBe(false);
  });

  it.each([false, true])("renames a Personal cloud workspace through the creator-scoped store (team opt-in: %s)", async team => {
    const rename = vi.fn(async (_workspaceId: string, _userId: string, title: string) => ({ id, organizationId: org, title }));
    const manage = vi.fn(async () => { throw new TeamSharingAbsent(); });
    const { app } = fixture(undefined, { store: { rename }, teamSharing: { manage } } as unknown as Partial<CloudV2RouteDeps>);
    const post = (name: string) => app.request(`/v1/cloud-v2/workspaces/${id}/rename`, {
      method: "POST", headers: { "content-type": "application/json", ...(team ? { [TEAM_SHARING_HEADER]: "1" } : {}) },
      body: JSON.stringify({ name }),
    });
    expect((await post("a".repeat(17 * 1024))).status).toBe(413);
    expect((await post("a\nb")).status).toBe(400);
    expect(rename).not.toHaveBeenCalled();
    expect(manage).not.toHaveBeenCalled();
    const saved = await post("  Cafe\u0301  ");
    expect(saved.status, await saved.clone().text()).toBe(200);
    expect(await saved.json()).toMatchObject({ workspace: { id, title: "Café" } });
    if (team) expect(manage).toHaveBeenCalledExactlyOnceWith(id, { id: member }, "rename", "Café");
    expect(rename).toHaveBeenCalledExactlyOnceWith(id, member, "Café");
    rename.mockRejectedValueOnce(new HttpError(404, "not_found", "Cloud workspace not found"));
    expect((await post("Another title")).status).toBe(404);
  });

  it.each([false, true])("keeps the catalog readable for older desktop clients (team opt-in: %s)", async team => {
    const title = "a" + "🙂".repeat(199);
    const workspace = { id, organizationId: org, title };
    const list = vi.fn(async () => [workspace]);
    const teamSharing = { list: vi.fn(async () => ({ workspaces: [workspace], teamSharing: 1 })) };
    const { app } = fixture(undefined, { store: { list }, teamSharing } as unknown as Partial<CloudV2RouteDeps>);
    const get = (features?: string) => app.request(`/v1/cloud-v2/workspaces?organizationId=${org}`, {
      headers: { ...(team ? { [TEAM_SHARING_HEADER]: "1" } : {}), ...(features ? { "X-Zeros-Client-Features": features } : {}) },
    });
    const legacy = await get();
    expect(legacy.status).toBe(200);
    expect(await legacy.json()).toMatchObject({ workspaces: [{ id, title: "a" + "🙂".repeat(99) }] });
    const current = await get("workspace-title-code-points");
    expect(current.status).toBe(200);
    expect(await current.json()).toMatchObject({ workspaces: [{ id, title }] });
  });
});

describe("cloud v2 creation", () => {
  it("creates an assigned fixture through the normal route using only the trusted run receipt", async () => {
    const repository = "zeros-dev-tester-1/zd-fixture-1", branch = `zd-ghfix001-${"a".repeat(32)}`;
    const prepare = vi.fn(async () => ({ repository, branch, baseBranch: "main", repositoryId: 73,
      capability: "d".repeat(64), expiresAt: Date.now() + 60_000 }));
    const f = fixture(null, { devGithub: { prepare, isFixtureRepository: name => name === repository } as CloudV2RouteDeps["devGithub"] });
    const create = (input: Record<string, unknown>) => f.app.request("/v1/cloud-v2/workspaces", {
      method: "POST", headers: { "content-type": "application/json", authorization: "Bearer synthetic" },
      body: JSON.stringify({ organizationId: org, repository, ...input }),
    });
    expect((await create({ branch: "unrelated" })).status).toBe(409);
    expect((await create({ baseBranch: "release" })).status).toBe(409);
    expect(f.createWorkspace).not.toHaveBeenCalled();
    // The run assigns the branch; a creator's prefix never renames it.
    const created = await create({ branchPrefix: "jordan" });
    expect(created.status).toBe(201);
    expect(prepare).toHaveBeenLastCalledWith({ organizationId: org, userId: member }, repository, "Bearer synthetic");
    expect(f.createWorkspace).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      repository, sourceRepositoryId: "73", branch, baseBranch: "main", computerBuildId: null, devFixture: true,
    }));
    expect(f.createWorkspace.mock.calls[0]?.[0]).not.toHaveProperty("capability");
    expect(f.activeComputer).not.toHaveBeenCalled();
  });

  it("advertises no chat edit route when its store is absent", async () => {
    const f = fixture(), id = "55555555-5555-4555-8555-555555555555";
    const document = await (await f.app.request(`/v1/cloud-v2/workspaces/${id}`)).json();
    expect(document.workspace).not.toHaveProperty("chatEdits");
    expect((await f.app.request(`/v1/cloud-v2/workspaces/${id}/chats/chat/edit`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "New" }),
    })).status).toBe(404);
  });

  it("checks the requested repository first, then the rest in order, reading its branch meanwhile", async () => {
    const f = fixture([{ repository: "example/docs", defaultBranch: "main" }, { repository: "example/project", defaultBranch: "master" },
      { repository: "example/site", defaultBranch: "main" }]);
    const pending = new Map<string, () => void>(), ids: Record<string, string> = { "example/docs": "41", "example/project": "40", "example/site": "42" };
    f.authorizeBuildRepository.mockImplementation((_org, _user, _build, repository) => new Promise(resolve => {
      pending.set(repository, () => resolve({ repository, repositoryId: ids[repository]! }));
    }));
    const response = f.create();
    await vi.waitFor(() => expect(pending.has("example/project")).toBe(true));
    expect(f.authorizeBuildRepository).toHaveBeenCalledOnce();
    pending.get("example/project")!();
    await vi.waitFor(() => expect(f.remoteHead).toHaveBeenCalledWith(org, member, { repository: "example/project", repositoryId: "40" }, "master"));
    await vi.waitFor(() => expect(pending.has("example/docs")).toBe(true));
    expect(pending.has("example/site")).toBe(false);
    pending.get("example/docs")!();
    await vi.waitFor(() => expect(pending.has("example/site")).toBe(true));
    pending.get("example/site")!();
    expect((await response).status).toBe(201);
    expect(f.remoteHead).toHaveBeenCalledOnce();
    expect(f.createWorkspace).toHaveBeenCalledWith(expect.objectContaining({ sourceRepositoryId: "40", readableRepositoryIds: ["41", "40", "42"] }));
  });

  it("refuses a canary grant when this deployment has no canary authority", async () => {
    const f = fixture();
    const response = await f.app.request("/v1/cloud-v2/workspaces", {
      method: "POST", headers: { "content-type": "application/json", "idempotency-key": "canary-create",
        "x-zeros-runtime-canary": "synthetic-untrusted-grant" },
      body: JSON.stringify({ organizationId: org, repository: "example/project" }),
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "cloud_runtime_canary_refused" } });
    expect(f.createWorkspace).not.toHaveBeenCalled();
    expect(f.createWorkspaceOnce).not.toHaveBeenCalled();
    expect((await f.create({}, "ordinary-create")).status).toBe(201);
  });

  it.each([false, true])("directs a legacy Computer's %s admin to the rebuild path", async admin => {
    const f = fixture(null);
    f.overview.mockResolvedValue({ activeBuildId: f.buildId });
    if (admin) f.requireAdmin.mockResolvedValue(undefined);
    const response = await f.create();
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: { code: "cloud_computer_rebuild_required", message: admin
      ? "Rebuild the Cloud Computer in Settings → Cloud Computer before creating a workspace."
      : "Ask an organization admin to rebuild the Cloud Computer in Settings → Cloud Computer before creating a workspace." } });
    expect(f.createWorkspace).not.toHaveBeenCalled();
  });

  it("explains a legacy Computer in the repository list before the desktop can submit Create", async () => {
    const f = fixture(null); f.overview.mockResolvedValue({ activeBuildId: f.buildId });
    const response = await f.app.request(`${computerPath}/repositories`);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "cloud_computer_rebuild_required", message: expect.stringContaining("Ask an organization admin to rebuild") } });
    expect(f.authorizeBuildRepository).not.toHaveBeenCalled();
  });

  it.each([undefined, "missing/topic"])("refuses a missing selected or default branch before allocation (%s)", async selected => {
    const f = fixture(); f.remoteHead.mockResolvedValue(null);
    const response = await f.create(selected ? { baseBranch: selected } : {}, "missing-base");
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: { code: "repository_branch_not_found", message: `Branch ${selected ?? "master"} does not exist in example/project.` } });
    expect(f.remoteHead).toHaveBeenCalledWith(org, member, { repository: "example/project", repositoryId: "42" }, selected ?? "master");
    expect(f.createWorkspace).not.toHaveBeenCalled();
    expect(f.createWorkspaceOnce).not.toHaveBeenCalled();
  });

  it("preserves transient branch lookup failures and does not allocate a workspace", async () => {
    const f = fixture(); f.remoteHead.mockRejectedValue(new HttpError(503, "github_unavailable", "GitHub is temporarily unavailable."));
    const response = await f.create();
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: "github_unavailable" } });
    expect(f.createWorkspace).not.toHaveBeenCalled();
  });

  it("looks up the base in the admitted immutable repository before creating", async () => {
    const f = fixture(); f.authorizeBuildRepository.mockResolvedValue({ repository: "current/project", repositoryId: "42" });
    expect((await f.create({ baseBranch: "release/stable" })).status).toBe(201);
    expect(f.remoteHead).toHaveBeenCalledWith(org, member, { repository: "current/project", repositoryId: "42" }, "release/stable");
    expect(f.remoteHead.mock.invocationCallOrder[0]).toBeLessThan(f.createWorkspace.mock.invocationCallOrder[0]!);
  });

  it.each(["initial read", "creation lock"])("reauthorizes the stored workspace before releasing a receipt found at the %s", async stage => {
    const f = fixture();
    const receipt = { status: 201 as const, response: { workspace: { id: "55555555-5555-4555-8555-555555555555", name: "original-source-receipt" } } };
    if (stage === "initial read") f.readCreateReceipt.mockResolvedValue(receipt);
    else f.createWorkspaceOnce.mockImplementation(async () => receipt);
    f.authorizeSource.mockRejectedValue(new HttpError(403, "github_cloud_access_denied", "Original access was revoked"));
    const response = await f.create({}, "same-intent");
    expect(response.status).toBe(403);
    expect(await response.text()).not.toContain("original-source-receipt");
    expect(f.get).toHaveBeenCalledWith(receipt.response.workspace.id, member);
    expect(f.authorizeSource).toHaveBeenCalledWith({ id: receipt.response.workspace.id, organizationId: org });
  });
  it("persists the build's verified repository ID without resolving its reused name again", async () => {
    const f = fixture();
    f.authorizeBuildRepository.mockResolvedValue({ repository: "current/project", repositoryId: "42" });
    const response = await f.create();
    expect(response.status).toBe(201);
    expect(f.createWorkspace).toHaveBeenCalledWith(expect.objectContaining({ repository: "example/project", sourceRepositoryId: "42" }));
    expect(f.sourceRepositoryId).not.toHaveBeenCalled();
  });

  it("lists the canonical transferred repository and accepts it while preserving the original checkout and branch", async () => {
    const f = fixture();
    f.authorizeBuildRepository.mockResolvedValue({ repository: "current/project", repositoryId: "42" });
    const catalog = await f.app.request(`${computerPath}/repositories`);
    expect(await catalog.json()).toEqual({ repositories: [{ repository: "current/project", defaultBranch: "master" }] });
    expect((await f.create({ repository: "current/project" })).status).toBe(201);
    expect(f.createWorkspace).toHaveBeenCalledWith(expect.objectContaining({ repository: "example/project", baseBranch: "master", sourceRepositoryId: "42" }));
  });

  it.each(["builds", "recipe"] as const)("refuses client-supplied provenance on %s without changing the public recipe shape", async endpoint => {
    const f = fixture(); f.requireAdmin.mockResolvedValue(undefined);
    const response = await f.app.request(`${computerPath}/${endpoint}`, {
      method: endpoint === "recipe" ? "PUT" : "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ repositories: [{ repository: "example/project", repositoryId: "42" }], ...(endpoint === "recipe" ? { revision: 0 } : {}) }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "invalid_request" } });
  });
  it("does not release repository 42's old log to a reader of replacement repository 99", async () => {
    const f = fixture(); f.requireAdmin.mockResolvedValue(undefined);
    f.logRepositories.mockResolvedValueOnce([{ repository: "example/project", repositoryId: "42" }]);
    f.authorizeSourceTargets.mockRejectedValueOnce(new HttpError(403, "github_cloud_access_denied", "Original source denied"));
    const response = await f.app.request(`${computerPath}/builds/${f.buildId}/log`);
    expect(response.status).toBe(403);
    expect(await response.text()).not.toContain("source-derived-log-canary");
    expect(f.log).not.toHaveBeenCalled();
  });

  it("binds creation to the selected build's source even when the submitted name now names an allowed replacement", async () => {
    const f = fixture();
    f.authorizeBuildRepository.mockRejectedValue(new HttpError(403, "github_cloud_access_denied", "Original source denied"));
    expect((await f.create()).status).toBe(403);
    expect(f.createWorkspace).not.toHaveBeenCalled();
  });
  it("requires personal access to every source scope before returning build logs", async () => {
    const f = fixture();
    f.requireAdmin.mockResolvedValue(undefined);
    f.authorizeSourceTargets.mockRejectedValueOnce(new HttpError(403, "github_cloud_access_denied", "Unavailable"));
    const response = await f.app.request(`${computerPath}/builds/${f.buildId}/log`);
    expect(response.status).toBe(403);
    expect(await response.text()).not.toContain("source-derived-log-canary");
    expect(f.log).not.toHaveBeenCalled();
  });

  it("returns build logs to a currently authorized administrator", async () => {
    const f = fixture();
    f.requireAdmin.mockResolvedValue(undefined);
    const response = await f.app.request(`${computerPath}/builds/${f.buildId}/log`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("source-derived-log-canary");
    expect(f.authorizeSourceTargets).toHaveBeenCalledWith(org, member, [{ repository: "example/project", repositoryId: "42" }, { repository: "example/private", repositoryId: "43" }]);
  });

  it("withholds logs when repository authority is lost while the log read waits", async () => {
    const f = fixture();
    f.requireAdmin.mockResolvedValue(undefined);
    f.log.mockImplementation(async () => {
      f.authorizeSourceTargets.mockRejectedValue(new HttpError(403, "github_cloud_access_denied", "Unavailable"));
      return "source-derived-log-canary";
    });
    const response = await f.app.request(`${computerPath}/builds/${f.buildId}/log`);
    expect(response.status).toBe(403);
    expect(await response.text()).not.toContain("source-derived-log-canary");
    expect(f.log).toHaveBeenCalledTimes(1);
  });

  it("refuses an organization member without personal repository access before creating a VM", async () => {
    const f = fixture();
    f.authorizeBuildRepository.mockRejectedValue(new HttpError(403, "github_cloud_access_denied", "Unavailable"));
    expect((await f.create()).status).toBe(403);
    expect(f.createWorkspace).not.toHaveBeenCalled();
    const catalog = await f.app.request(`${computerPath}/repositories`);
    expect(await catalog.json()).toEqual({ repositories: [] });
  });
  it("lets members read installed repositories while keeping Computer administration restricted", async () => {
    const f = fixture();
    const response = await f.app.request(`${computerPath}/repositories`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ repositories: [{ repository: "example/project", defaultBranch: "master" }] });
    expect(f.requireMember).toHaveBeenCalledWith(org, member);
    expect(f.requireAdmin).not.toHaveBeenCalled();
    expect((await f.app.request(computerPath)).status).toBe(403);
  });

  it("reports no active successful build as null", async () => {
    const f = fixture(null);
    const response = await f.app.request(`${computerPath}/repositories`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ repositories: null });
  });

  it.each([null, [], [{ repository: "example/project", defaultBranch: "master" }]])(
    "rejects non-members before revealing repositories or build availability (%j)", async repositories => {
      const f = fixture(repositories);
      f.requireMember.mockRejectedValue(new HttpError(404, "not_found", "Organization not found"));
      expect((await f.app.request(`${computerPath}/repositories`)).status).toBe(404);
      expect((await f.create()).status).toBe(404);
      expect(f.installedRepositories).not.toHaveBeenCalled();
      expect(f.activeComputer).not.toHaveBeenCalled();
      expect(f.createWorkspace).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["master", undefined, "master"],
    ["release/stable", undefined, "release/stable"],
    ["master", "feature/topic", "feature/topic"],
    [null, "feature/topic", "feature/topic"],
  ] as const)("uses the installed default unless the user selects a branch (%s, %s)", async (defaultBranch, selected, expected) => {
    const f = fixture([{ repository: "Example/Project", defaultBranch }]);
    const response = await f.create(selected ? { baseBranch: selected } : {});
    expect(response.status).toBe(201);
    expect(f.createWorkspace).toHaveBeenCalledWith(expect.objectContaining({ baseBranch: expected, creatorUserId: member, repository: "Example/Project", computerBuildId: f.buildId }));
    expect(f.requireMember.mock.invocationCallOrder[0]).toBeLessThan(f.activeComputer.mock.invocationCallOrder[0]!);
    expect(f.installedRepositories).not.toHaveBeenCalled();
  });

  it.each([
    [{ sourceBranch: "feature/topic" }, "feature/topic", "master"],
    [{ sourceBranch: "fix/login", baseBranch: "release" }, "fix/login", "release"],
  ] as const)("continues a picked source branch under its own name, targeting the default or the pull request's base (%j)", async (body, branch, baseBranch) => {
    const f = fixture();
    const response = await f.create(body);
    expect(response.status).toBe(201);
    expect(f.remoteHead).toHaveBeenCalledWith(org, member, { repository: "example/project", repositoryId: "42" }, branch);
    expect(f.remoteHead).not.toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.anything(), baseBranch);
    expect(f.createWorkspace).toHaveBeenCalledWith(expect.objectContaining({ branch, baseBranch, sourceExisting: true }));
  });

  it("starts a fresh workspace branch when the picked source is the base itself", async () => {
    const f = fixture();
    expect((await f.create({ sourceBranch: "master" })).status).toBe(201);
    const created = f.createWorkspace.mock.calls[0]![0];
    expect(created).toMatchObject({ baseBranch: "master", branch: expect.stringMatching(/^zeros\/project-/) });
    expect(created).not.toHaveProperty("sourceExisting");
  });

  // The Computer can build develop where GitHub defaults to main: a pick of main must never be pushed to directly.
  it("never continues GitHub's own default branch when the Computer builds another", async () => {
    const f = fixture([{ repository: "example/project", defaultBranch: "develop" }]); f.githubDefaultBranch.mockResolvedValue("main");
    expect((await f.create({ sourceBranch: "main" })).status).toBe(201);
    expect(f.githubDefaultBranch).toHaveBeenCalledWith(org, member, { repository: "example/project", repositoryId: "42" });
    const fresh = f.createWorkspace.mock.calls[0]![0];
    expect(fresh).toMatchObject({ baseBranch: "main", branch: expect.stringMatching(/^zeros\/project-/) });
    expect(fresh).not.toHaveProperty("sourceExisting");
    expect(f.remoteHead).toHaveBeenLastCalledWith(org, member, { repository: "example/project", repositoryId: "42" }, "main");
    expect((await f.create({ sourceBranch: "feature/topic" })).status).toBe(201);
    // It targets GitHub's default, not the Computer's build branch.
    expect(f.createWorkspace).toHaveBeenLastCalledWith(expect.objectContaining({ branch: "feature/topic", baseBranch: "main", sourceExisting: true }));
    // Unverifiable: never a continuation.
    f.githubDefaultBranch.mockRejectedValueOnce(new HttpError(503, "github_unavailable", "GitHub is temporarily unavailable."));
    expect((await f.create({ sourceBranch: "feature/topic" })).status).toBe(503);
  });

  it("checks a pull request's head against its own target, not GitHub's default", async () => {
    const f = fixture(); f.githubDefaultBranch.mockResolvedValue("fix/login");
    expect((await f.create({ sourceBranch: "fix/login", baseBranch: "release" })).status).toBe(201);
    expect(f.githubDefaultBranch).not.toHaveBeenCalled();
    expect(f.createWorkspace).toHaveBeenCalledWith(expect.objectContaining({ branch: "fix/login", baseBranch: "release", sourceExisting: true }));
  });

  it("names a fresh branch under the creator's own prefix, never a continued one", async () => {
    const f = fixture();
    expect((await f.create({ sourceBranch: "master", branchPrefix: "jordan" })).status).toBe(201);
    expect(f.createWorkspace.mock.calls[0]![0]).toMatchObject({ baseBranch: "master", branch: expect.stringMatching(/^jordan\/project-[0-9a-f]{8}$/) });
    expect((await f.create({ branchPrefix: "team/web" })).status).toBe(201);
    expect(f.createWorkspace.mock.calls[1]![0]).toMatchObject({ branch: expect.stringMatching(/^team\/web\/project-[0-9a-f]{8}$/) });
    // Settings › Git "None": the bare name.
    expect((await f.create({ branchPrefix: "" })).status).toBe(201);
    expect(f.createWorkspace.mock.calls[2]![0]).toMatchObject({ branch: expect.stringMatching(/^project-[0-9a-f]{8}$/) });
    expect((await f.create({ sourceBranch: "feature/topic", branchPrefix: "jordan" })).status).toBe(201);
    expect(f.createWorkspace).toHaveBeenLastCalledWith(expect.objectContaining({ branch: "feature/topic", sourceExisting: true }));
  });

  it.each(["/jordan", "jordan/", "a..b", "-x", "a//b", "a/.b", "a.lock", "a.", "x".repeat(65), "a b"])("refuses the unusable branch prefix %j", async branchPrefix => {
    const f = fixture();
    expect((await f.create({ branchPrefix })).status).toBe(400);
    expect(f.createWorkspace).not.toHaveBeenCalled();
  });

  it("refuses a missing source branch and a source together with a new branch name", async () => {
    const f = fixture(); f.remoteHead.mockResolvedValue(null);
    const missing = await f.create({ sourceBranch: "feature/gone" });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: { code: "repository_branch_not_found", message: "Branch feature/gone does not exist in example/project." } });
    expect((await f.create({ sourceBranch: "feature/topic", branch: "zeros/mine" })).status).toBe(400);
    expect(f.createWorkspace).not.toHaveBeenCalled();
  });

  it("refuses an omitted base when the build recorded no usable branch", async () => {
    const f = fixture([{ repository: "example/project", defaultBranch: null }]);
    const response = await f.create();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "repository_branch_required" } });
    expect(f.createWorkspace).not.toHaveBeenCalled();
  });

  it.each([
    [null, "cloud_computer_build_required"],
    [[], "repository_not_installed"],
  ] as const)("keeps availability errors for authorized members (%s)", async (repositories, code) => {
    const f = fixture(repositories as null | []);
    const response = await f.create();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code } });
    expect(f.requireMember).toHaveBeenCalledWith(org, member);
    expect(f.createWorkspace).not.toHaveBeenCalled();
  });

  // A create's requested repository often reuses a verification the Create
  // page's list made 20–30 s earlier, which can expire inside the request.
  it("asks the requested repository's check to renew and reads the other repositories fresh", async () => {
    const f = fixture([{ repository: "example/docs", defaultBranch: "main" }, { repository: "example/project", defaultBranch: "master" }]);
    expect((await f.create()).status).toBe(201);
    expect(f.authorizeBuildRepository.mock.calls).toEqual([
      [org, member, f.buildId, "example/project", { renew: true }],
      [org, member, f.buildId, "example/docs", { fresh: true }],
    ]);
  });

  describe("returning before its GitHub checks", () => {
    const pendingFixture = (repositories?: Parameters<typeof fixture>[0], asyncCreate = () => true) =>
      fixture(repositories, { asyncCreate } as Partial<CloudV2RouteDeps>);

    it("records a pending create from the Computer's entry without a GitHub call", async () => {
      const f = pendingFixture([{ repository: "example/docs", defaultBranch: "main" }, { repository: "Example/Project", defaultBranch: "master" }]);
      const response = await f.create({ name: "Fast" });
      expect(response.status).toBe(201);
      expect(f.createWorkspace).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ organizationId: org, creatorUserId: member,
        repository: "Example/Project", baseBranch: "master", name: "Fast", computerBuildId: f.buildId, pendingSource: true }));
      expect(f.createWorkspace.mock.calls[0]![0]).not.toHaveProperty("sourceRepositoryId");
      expect(f.authorizeBuildRepository).not.toHaveBeenCalled();
      expect(f.remoteHead).not.toHaveBeenCalled();
    });

    it("records a pending create under the creator's branch prefix", async () => {
      const f = pendingFixture();
      expect((await f.create({ branchPrefix: "jordan" })).status).toBe(201);
      expect(f.createWorkspace.mock.calls[0]![0]).toMatchObject({ pendingSource: true, branch: expect.stringMatching(/^jordan\/project-[0-9a-f]{8}$/) });
    });

    it("records a pending continuation of a pull request's head, targeting its base", async () => {
      const f = pendingFixture();
      expect((await f.create({ sourceBranch: "fix/login", baseBranch: "release" })).status).toBe(201);
      expect(f.createWorkspace).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ branch: "fix/login", baseBranch: "release",
        sourceExisting: true, pendingSource: true }));
      expect(f.remoteHead).not.toHaveBeenCalled();
    });

    it("checks a plain branch pick against GitHub's default before recording it, so it is created synchronously", async () => {
      const f = pendingFixture([{ repository: "example/project", defaultBranch: "develop" }]); f.githubDefaultBranch.mockResolvedValue("main");
      expect((await f.create({ sourceBranch: "main" })).status).toBe(201);
      const fresh = f.createWorkspace.mock.calls[0]![0];
      expect(fresh).toMatchObject({ baseBranch: "main", branch: expect.stringMatching(/^zeros\/project-/) });
      expect(fresh).not.toHaveProperty("sourceExisting");
      expect(fresh).not.toHaveProperty("pendingSource");
      expect((await f.create({ sourceBranch: "feature/topic" })).status).toBe(201);
      // It targets GitHub's default, not the Computer's build branch.
    expect(f.createWorkspace).toHaveBeenLastCalledWith(expect.objectContaining({ branch: "feature/topic", baseBranch: "main", sourceExisting: true }));
      expect(f.createWorkspace.mock.calls[1]![0]).not.toHaveProperty("pendingSource");
      // The build's own branch needs no check and stays pending, as a fresh branch from it.
      expect((await f.create({ sourceBranch: "develop" })).status).toBe(201);
      expect(f.createWorkspace).toHaveBeenLastCalledWith(expect.objectContaining({ baseBranch: "develop", pendingSource: true }));
      expect(f.createWorkspace.mock.calls[2]![0]).not.toHaveProperty("sourceExisting");
    });

    it("keeps the creation key's receipt, replayed without a source check while pending", async () => {
      const f = pendingFixture();
      f.get.mockResolvedValue({ id: "55555555-5555-4555-8555-555555555555", organizationId: org, sourcePending: true } as never);
      expect((await f.create({}, "pending-key")).status).toBe(201);
      expect(f.createWorkspaceOnce).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ pendingSource: true }), "pending-key", expect.any(String), expect.any(Function));
      f.readCreateReceipt.mockResolvedValue({ status: 201, response: { workspace: { id: "55555555-5555-4555-8555-555555555555" } } });
      expect((await f.create({}, "pending-key")).status).toBe(201);
      expect(f.authorizeSource).not.toHaveBeenCalled();
    });

    it.each([
      ["before the deploy gate opens", () => pendingFixture(undefined, () => false), {}],
      ["for a renamed repository's new name", () => pendingFixture(), { repository: "example/renamed" }],
    ] as const)("stays synchronous %s", async (_case, make, body) => {
      const f = make();
      f.authorizeBuildRepository.mockImplementation(async () => ({ repository: "example/renamed", repositoryId: "42" }));
      expect((await f.create(body)).status).toBe(201);
      expect(f.authorizeBuildRepository).toHaveBeenCalled();
      expect(f.createWorkspace.mock.calls[0]![0]).not.toHaveProperty("pendingSource");
    });

    it("refuses a missing default branch without a GitHub call", async () => {
      const f = pendingFixture([{ repository: "example/project", defaultBranch: null }]);
      const response = await f.create();
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: { code: "repository_branch_required" } });
      expect(f.authorizeBuildRepository).not.toHaveBeenCalled();
      expect(f.createWorkspace).not.toHaveBeenCalled();
    });
  });

  describe("warming the selected repository's access", () => {
    const warm = (f: ReturnType<typeof fixture>, body: unknown) => f.app.request(`${computerPath}/repositories/warm`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });

    it("checks a member's selected repository with renewal, by the Computer's own spelling", async () => {
      const f = fixture([{ repository: "example/docs", defaultBranch: "main" }, { repository: "Example/Project", defaultBranch: "master" }]);
      const response = await warm(f, { repository: "example/project" });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true });
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(f.requireMember).toHaveBeenCalledWith(org, member);
      expect(f.authorizeBuildRepository.mock.calls).toEqual([[org, member, f.buildId, "Example/Project", { renew: true }]]);
      expect(f.createWorkspace).not.toHaveBeenCalled();
      expect(f.remoteHead).not.toHaveBeenCalled();
    });

    it.each([
      ["a repository the Computer doesn't hold", { repository: "example/other" }, 404],
      ["a malformed repository", { repository: "not a repository" }, 400],
      ["a path-like name the Computer can't hold", { repository: "../project" }, 404],
      ["extra fields", { repository: "example/project", baseBranch: "main" }, 400],
    ] as const)("refuses %s without a GitHub check", async (_case, body, status) => {
      const f = fixture();
      expect((await warm(f, body)).status).toBe(status);
      expect(f.authorizeBuildRepository).not.toHaveBeenCalled();
    });

    it("refuses a non-member before reading the Computer", async () => {
      const f = fixture(); f.requireMember.mockRejectedValue(new HttpError(403, "forbidden", "Not a member"));
      expect((await warm(f, { repository: "example/project" })).status).toBe(403);
      expect(f.activeComputer).not.toHaveBeenCalled();
      expect(f.authorizeBuildRepository).not.toHaveBeenCalled();
    });

    it("refuses when the organization has no live Computer", async () => {
      const f = fixture(null);
      expect((await warm(f, { repository: "example/project" })).status).toBe(404);
      expect(f.authorizeBuildRepository).not.toHaveBeenCalled();
    });

    it("passes a refused check through", async () => {
      const f = fixture(); f.authorizeBuildRepository.mockRejectedValue(new HttpError(404, "github_repository_not_found", "Repository access could not be verified."));
      const response = await warm(f, { repository: "example/project" });
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ error: { code: "github_repository_not_found" } });
    });
  });
});

describe("cloud v2 connect wake intent", () => {
  const id = "33333333-3333-4333-8333-333333333333";
  const path = `/v1/cloud-v2/workspaces/${id}/connect`;
  function setup(bridgeBaseUrl = "wss://dev.example.test") {
    const store = {
      get: vi.fn(async () => ({ id, state: "stopped", archivedAt: null as string | null })),
      transition: vi.fn(async () => null),
      issueToken: vi.fn(async () => ({ token: "synthetic-connect-ticket", expiresAt: new Date(60_000) })),
    };
    const app = new Hono();
    app.use("*", async (c, next) => { c.set("user", { id: member } as never); await next(); });
    app.onError((error, c) => error instanceof HttpError
      ? c.json({ error: { code: error.code } }, error.status) : c.json({ error: { code: "internal" } }, 500));
    app.route("/", createCloudV2Routes({ store, bridgeBaseUrl } as unknown as CloudV2RouteDeps));
    return { app, store };
  }

  it("issues a WebSocket URL with the preview router's slot and lease", async () => {
    const base = "wss://dev-api.zeros.build/p/zd-1/0123456789ab";
    const { app } = setup(`${base}/`);
    const response = await app.request(path, { method: "POST" });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ url: `${base}/v2/cloud/workspaces/${id}/bridge` });
  });

  describe("a workspace of several repositories", () => {
    const several = () => ({ id, state: "stopped", archivedAt: null, folder: "zeros-app", checkoutFolder: "zeros-app/api" });
    const connect = (app: Hono, features?: string) => app.request(path, { method: "POST", headers: { "content-type": "application/json",
      ...(features ? { "X-Zeros-Client-Features": features } : {}) }, body: JSON.stringify({ wake: true }) });

    it("refuses a desktop that does not declare several repositories, before any wake or ticket", async () => {
      for (const features of [undefined, "client-token-rollover-v1", "workspace-repositories-v0"]) {
        const { app, store } = setup();
        store.get.mockResolvedValue(several() as never);
        const response = await connect(app, features);
        expect([features, response.status]).toEqual([features, 409]);
        expect(await response.json()).toEqual({ error: { code: "client_update_required" } });
        expect(store.transition).not.toHaveBeenCalled();
        expect(store.issueToken).not.toHaveBeenCalled();
      }
    });

    it("admits a desktop that declares several repositories, alone or beside other features", async () => {
      for (const features of ["workspace-repositories-v1", "client-token-rollover-v1, workspace-repositories-v1"]) {
        const { app, store } = setup();
        store.get.mockResolvedValue(several() as never);
        expect((await connect(app, features)).status).toBe(200);
        expect(store.issueToken).toHaveBeenCalledOnce();
      }
    });

    it("changes nothing for a workspace of one repository", async () => {
      const { app, store } = setup();
      expect((await connect(app)).status).toBe(200);
      expect(store.transition).toHaveBeenCalledWith(id, ["stopped"], "starting");
    });
  });

  it("issues a pending create's ticket without a source check", async () => {
    const store = {
      get: vi.fn(async () => ({ id, state: "creating", archivedAt: null, sourcePending: true })),
      transition: vi.fn(async () => null),
      issueToken: vi.fn(async () => ({ token: "synthetic-connect-ticket", expiresAt: new Date(60_000) })),
    };
    const authorizeSource = vi.fn(async () => { throw new HttpError(409, "cloud_source_pending", "Pending"); });
    const app = new Hono();
    app.use("*", async (c, next) => { c.set("user", { id: member } as never); await next(); });
    app.onError((error, c) => error instanceof HttpError
      ? c.json({ error: { code: error.code } }, error.status) : c.json({ error: { code: "internal" } }, 500));
    app.route("/", createCloudV2Routes({ store, authorizeSource, bridgeBaseUrl: "wss://dev.example.test" } as unknown as CloudV2RouteDeps));
    const response = await app.request(path, { method: "POST" });
    expect(response.status).toBe(200);
    expect((await response.json()).features).toBeUndefined();
    expect(authorizeSource).not.toHaveBeenCalled();
    expect(store.issueToken).toHaveBeenCalledOnce();
  });

  it.each([
    ["no body", undefined, true], ["omitted wake", {}, true],
    ["explicit open", { wake: true }, true], ["passive reconnect", { wake: false }, false],
  ] as const)("preserves the ticket's wake intent for %s", async (_name, input, wake) => {
    const { app, store } = setup();
    const response = await app.request(path, { method: "POST",
      ...(input === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(input) }) });
    expect(response.status).toBe(200);
    if (wake) expect(store.transition).toHaveBeenCalledWith(id, ["stopped"], "starting");
    else expect(store.transition).not.toHaveBeenCalled();
    expect(store.issueToken).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: id, kind: "connect", userId: member, wake }));
    expect(await response.json()).toMatchObject({
      url: `wss://dev.example.test/v2/cloud/workspaces/${id}/bridge`,
      protocols: ["zeros.cloud.v2", "ticket.synthetic-connect-ticket"],
    });
  });

  it.each(['{"wake":"false"}', 'null', '{', '{"wake":false,"other":true}'])("refuses invalid connect input without waking (%s)", async body => {
    const { app, store } = setup();
    const response = await app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body });
    expect(response.status).toBe(400);
    expect(store.transition).not.toHaveBeenCalled();
    expect(store.issueToken).not.toHaveBeenCalled();
  });

  it.each([
    ["stopped", false, null], ["stopping", false, null], ["stopping", true, null],
    ["stopped", true, "2026-11-03T00:00:00Z"], ["running", false, "2026-11-03T00:00:00Z"],
  ] as const)("refuses opted-in %s admission (wake=%s, archived=%s) before minting a ticket", async (state, wake, archivedAt) => {
    const { app, store } = setup();
    store.get.mockResolvedValue({ id, state, archivedAt });
    const response = await app.request(`${path}?wakePolicy=explicit`, { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ wake }) });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: { code: "cloud_workspace_not_running" } });
    expect(store.issueToken).not.toHaveBeenCalled();
    expect(store.transition).not.toHaveBeenCalled();
  });

  it.each(["creating", "starting", "running"])("allows opted-in passive traffic to join %s without starting compute", async state => {
    const { app, store } = setup(); store.get.mockResolvedValue({ id, state, archivedAt: null });
    const response = await app.request(`${path}?wakePolicy=explicit`, { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ wake: false }) });
    expect(response.status).toBe(200);
    expect(store.issueToken).toHaveBeenCalledOnce();
    expect(store.transition).not.toHaveBeenCalled();
  });
});

describe("cloud v2 archive routes", () => {
  const id = "33333333-3333-4333-8333-333333333333";
  const archivedAt = "2026-10-21T12:00:00.000Z";
  const path = `/v1/cloud-v2/workspaces/${id}`;
  const row: CloudV2Workspace = {
    id, organizationId: org, creatorUserId: member, name: "Project", repository: "example/project",
    branch: "zeros/project", baseBranch: "master", state: "stopped", archivedAt,
    boatSandboxId: "fixture-vm", computerBuildId: null, errorCode: null, activeAt: null,
    createdAt: archivedAt, updatedAt: archivedAt,
  };
  function setup() {
    const store = {
      get: vi.fn(async () => row), list: vi.fn(async () => [row]),
      requestLifecycle: vi.fn(async () => ({ workspace: row, moved: false })),
    };
    const app = new Hono();
    app.use("*", async (c, next) => { c.set("user", { id: member } as never); await next(); });
    app.onError((error, c) => error instanceof HttpError
      ? c.json({ error: { code: error.code } }, error.status) : c.json({ error: { code: "internal" } }, 500));
    app.route("/", createCloudV2Routes({ store, bridgeBaseUrl: "wss://dev.example.test" } as unknown as CloudV2RouteDeps));
    return { app, store };
  }

  it.each([
    ["stopping", true, 202], ["stopping", false, 200], ["stopped", false, 200], ["failed", false, 200],
  ] as const)("returns the archive document for %s (moved %s)", async (state, moved, status) => {
    const { app, store } = setup();
    store.requestLifecycle.mockResolvedValue({ workspace: { ...row, state }, moved });
    const response = await app.request(`${path}/archive`, { method: "POST" });
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ workspace: { id, state, archivedAt, version: 2, placement: "cloud" } });
    expect(store.requestLifecycle).toHaveBeenCalledWith(id, member, "archive");
  });

  it.each([404, 409] as const)("preserves creator refusals and state conflicts (%s)", async status => {
    const { app, store } = setup();
    store.requestLifecycle.mockRejectedValue(new HttpError(status, status === 404 ? "not_found" : "workspace_unavailable", "Unavailable"));
    const response = await app.request(`${path}/archive`, { method: "POST" });
    expect(response.status).toBe(status);
    expect(store.requestLifecycle).toHaveBeenCalledWith(id, member, "archive");
  });

  it("says on the workspace list, from the same switch as the documents, that this server runs retention; off, the reply is what it was", async () => {
    const { app } = setup();
    const list = async () => await (await app.request(`/v1/cloud-v2/workspaces?organizationId=${org}`)).text();
    const off = await list();
    expect(Object.keys(JSON.parse(off))).toEqual(["workspaces"]);
    setCloudV2RetentionDocuments(true);
    try {
      const on = JSON.parse(await list());
      expect(on.retention).toBe(true);
      // Nothing else in the reply changes but the documents' own retention fields.
      expect(Object.keys(on)).toEqual(["workspaces", "retention"]);
    } finally { setCloudV2RetentionDocuments(false); }
    expect(await list()).toBe(off);
  });

  it("returns the restored document from start and includes archive metadata in list/get", async () => {
    const { app, store } = setup();
    expect(await (await app.request(path)).json()).toMatchObject({ workspace: { archivedAt } });
    expect(await (await app.request(`/v1/cloud-v2/workspaces?organizationId=${org}`)).json())
      .toMatchObject({ workspaces: [{ archivedAt }] });
    store.requestLifecycle.mockResolvedValue({ workspace: { ...row, state: "starting", archivedAt: null }, moved: true });
    const response = await app.request(`${path}/start`, { method: "POST" });
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ workspace: { state: "starting", archivedAt: null } });
    expect(store.requestLifecycle).toHaveBeenCalledWith(id, member, "start");
  });

  it("rejects an invalid workspace identity before mutation", async () => {
    const { app, store } = setup();
    expect((await app.request("/v1/cloud-v2/workspaces/invalid/archive", { method: "POST" })).status).toBe(404);
    expect(store.requestLifecycle).not.toHaveBeenCalled();
  });
});

describe("cloud v2 focused-window activity", () => {
  const id = "44444444-4444-4444-8444-444444444444";
  function setup(state: string, refused = false) {
    const store = {
      get: vi.fn(async () => { if (refused) throw new HttpError(404, "not_found", "Cloud workspace not found"); return { id, state }; }),
      promptContext: vi.fn(async () => ({ workspace: { id, state }, proof: { accessEpoch: "1" } })),
      markMachinePersonActivity: vi.fn(async () => {}),
      markActive: vi.fn(async () => {}),
    };
    const app = new Hono();
    app.use("*", async (c, next) => { c.set("user", { id: member } as never); await next(); });
    app.onError((error, c) => error instanceof HttpError
      ? c.json({ error: { code: error.code } }, error.status) : c.json({ error: { code: "internal" } }, 500));
    app.route("/", createCloudV2Routes({ store, bridgeBaseUrl: "wss://dev.example.test" } as unknown as CloudV2RouteDeps));
    return { app, store };
  }
  const ping = (app: Hono) => app.request(`/v1/cloud-v2/workspaces/${id}/activity`, { method: "POST" });

  it("answers legacy focused-window pings without extending either sleep clock", async () => {
    const running = setup("running");
    expect(await (await ping(running.app)).json()).toEqual({ running: true });
    expect(running.store.get).toHaveBeenCalledWith(id, member);
    expect(running.store.markActive).not.toHaveBeenCalled();
    const stopped = setup("stopped");
    expect(await (await ping(stopped.app)).json()).toEqual({ running: false });
    expect(stopped.store.markActive).not.toHaveBeenCalled();
  });

  it("records an explicit unsaved file edit against the current creator grant", async () => {
    const running = setup("running");
    const response = await running.app.request(`/v1/cloud-v2/workspaces/${id}/activity`, { method: "POST", body: JSON.stringify({ kind: "file-edit" }) });
    expect(response.status).toBe(200);
    expect(running.store.markMachinePersonActivity).toHaveBeenCalledWith(id, "1", 0);
  });

  it("refuses anyone the workspace does not belong to", async () => {
    const other = setup("running", true);
    expect((await ping(other.app)).status).toBe(404);
    expect(other.store.markActive).not.toHaveBeenCalled();
  });
});

describe("cloud v2 lost-work notice", () => {
  const id = "55555555-5555-4555-8555-555555555555";
  function setup(refused = false) {
    const store = {
      dismissLostWork: vi.fn(async () => { if (refused) throw new HttpError(404, "not_found", "Cloud workspace not found"); return { id, state: "running" }; }),
    };
    const app = new Hono();
    app.use("*", async (c, next) => { c.set("user", { id: member } as never); await next(); });
    app.onError((error, c) => error instanceof HttpError
      ? c.json({ error: { code: error.code } }, error.status) : c.json({ error: { code: "internal" } }, 500));
    app.route("/", createCloudV2Routes({ store, bridgeBaseUrl: "wss://dev.example.test" } as unknown as CloudV2RouteDeps));
    return { app, store };
  }
  const dismiss = (app: Hono, target = id) => app.request(`/v1/cloud-v2/workspaces/${target}/lost-work/dismiss`, { method: "POST" });

  it("clears the notice for the person the workspace belongs to and returns its document", async () => {
    const { app, store } = setup();
    const response = await dismiss(app);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ workspace: { id, placement: "cloud", version: 2 } });
    expect(store.dismissLostWork).toHaveBeenCalledWith(id, member);
  });

  it("refuses anyone else and an invalid id", async () => {
    expect((await dismiss(setup(true).app)).status).toBe(404);
    const { app, store } = setup();
    expect((await dismiss(app, "not-a-uuid")).status).toBe(404);
    expect(store.dismissLostWork).not.toHaveBeenCalled();
  });
});

describe("cloud v2 Keep (retention S3)", () => {
  const id = "66666666-6666-4666-8666-666666666666", member = "77777777-7777-4777-8777-777777777777";
  function setup(refused = false, retention = true) {
    const github = { service: { execute: vi.fn(async () => ({ ok: true })) }, documents: vi.fn(async (workspaces: unknown[]) => workspaces) };
    const store = {
      setKeep: vi.fn(async (_id: string, _user: string, keep: boolean) => {
        if (refused) throw new HttpError(404, "not_found", "Cloud workspace not found");
        return { id, state: "stopped", keep };
      }),
      dismissLostWork: vi.fn(async () => ({ id, state: "running" })),
      personActivity: vi.fn(async () => {}),
    };
    const app = new Hono();
    app.use("*", async (c, next) => { c.set("user", { id: member } as never); await next(); });
    app.onError((error, c) => error instanceof HttpError
      ? c.json({ error: { code: error.code } }, error.status) : c.json({ error: { code: "internal" } }, 500));
    app.route("/", createCloudV2Routes({ store, github, retention, bridgeBaseUrl: "wss://dev.example.test" } as unknown as CloudV2RouteDeps));
    return { app, store, github };
  }

  it("sets and clears Keep for the person asking, and returns the workspace document", async () => {
    const { app, store } = setup();
    const set = await app.request(`/v1/cloud-v2/workspaces/${id}/keep`, { method: "PUT" });
    expect(set.status).toBe(200);
    expect(await set.json()).toMatchObject({ workspace: { id, keep: true, placement: "cloud", version: 2 } });
    const cleared = await app.request(`/v1/cloud-v2/workspaces/${id}/keep`, { method: "DELETE" });
    expect(await cleared.json()).toMatchObject({ workspace: { keep: false } });
    expect(store.setKeep.mock.calls).toEqual([[id, member, true], [id, member, false]]);
  });

  it("names the GitHub merge options a workspace with a pull request route accepts", async () => {
    const { app, github } = setup();
    github.documents.mockImplementation(async (workspaces: unknown[]) =>
      workspaces.map(workspace => ({ ...(workspace as object), github: { repositoryId: "42", branch: "topic", baseBranch: "main" } })));
    const set = await app.request(`/v1/cloud-v2/workspaces/${id}/keep`, { method: "PUT" });
    expect((await set.json()).workspace.capabilities).toMatchObject({ githubPullRequests: 1, githubDeleteBranch: 1, githubAutoMerge: 1 });
  });

  it("refuses anyone the store refuses, and an invalid id", async () => {
    expect((await setup(true).app.request(`/v1/cloud-v2/workspaces/${id}/keep`, { method: "PUT" })).status).toBe(404);
    const { app, store } = setup();
    expect((await app.request("/v1/cloud-v2/workspaces/nope/keep", { method: "PUT" })).status).toBe(404);
    expect(store.setKeep).not.toHaveBeenCalled();
  });

  it("has no Keep route at all with retention off: 404 like any absent route", async () => {
    const { app, store } = setup(false, false);
    for (const method of ["PUT", "DELETE"]) expect((await app.request(`/v1/cloud-v2/workspaces/${id}/keep`, { method })).status).toBe(404);
    expect(store.setKeep).not.toHaveBeenCalled();
  });

  it("counts a person's pull request write as activity, and never a sync or a read", async () => {
    const { app, store } = setup();
    const send = (op: string) => app.request(`/v1/cloud-v2/workspaces/${id}/github`, { method: "POST", body: JSON.stringify({ op, params: {} }) });
    for (const op of ["gh.prSync", "gh.prList", "gh.prGet", "gh.prChecks"]) await send(op);
    expect(store.personActivity).not.toHaveBeenCalled();
    for (const op of ["gh.prCreate", "gh.prMerge", "gh.prMarkReady"]) await send(op);
    expect(store.personActivity).toHaveBeenCalledTimes(3);
  });

  it("tells the pull request service whether this app can tell a partial check list from a whole one", async () => {
    const { app, github } = setup();
    const body = { op: "gh.prChecks", params: { prNumber: 7 } };
    const send = (headers?: Record<string, string>) =>
      app.request(`/v1/cloud-v2/workspaces/${id}/github`, { method: "POST", body: JSON.stringify(body), ...(headers ? { headers } : {}) });
    await send({ "X-Zeros-Client-Features": "client-token-rollover-v1, partial-checks-v1" });
    expect(github.service.execute).toHaveBeenLastCalledWith(id, member, body, { partialChecks: true });
    await send();
    expect(github.service.execute).toHaveBeenLastCalledWith(id, member, body, { partialChecks: false });
  });

  it("counts a person's own write as activity, after its access check", async () => {
    const { app, store } = setup();
    await app.request(`/v1/cloud-v2/workspaces/${id}/lost-work/dismiss`, { method: "POST" });
    expect(store.personActivity).toHaveBeenCalledWith(id);
  });
});
