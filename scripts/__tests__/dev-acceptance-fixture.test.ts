import { execFile, spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { bridgeGhPrCreate, bridgeGitCommit, workspaceOp } from "../../apps/desktop/src/renderer/platform/bridge/workspace-bridge";
import { publishCloudRepositoryLayouts } from "../../apps/desktop/src/renderer/platform/bridge/cloud-repository-routing";
import { cloudWorkspaceKey } from "../../apps/desktop/src/renderer/platform/bridge/cloud-workspace-key";
import type { RuntimeClient } from "../../apps/desktop/src/renderer/platform/bridge/ws-client";
import { cloneMissingCheckout, fixtureGitEnvironment, prepareCheckout } from "../../apps/cloud-worker/src/workspace/checkout.js";
import { commandRunner } from "../../apps/cloud-worker/src/workspace/commands.js";
import { WorkspaceScope } from "../../apps/cloud-worker/src/workspace/scope.js";
import { WorkspaceService } from "../../apps/cloud-worker/src/workspace/service.js";
import { executeDevFixturePr } from "../../apps/control-plane/src/cloud/dev-github-pr.js";
import { fullStages, runFullScenario } from "../dev-acceptance/full.mjs";
const fixtureAction = createRequire(import.meta.url)("../dev-acceptance/renderer-fixture.cjs");
const prClient = vi.hoisted(() => ({ requestCloudGithubPr: vi.fn(), cloudGithubPrAuthority: vi.fn() }));
vi.mock("../../apps/desktop/src/renderer/platform/cloud-github-pr", async importOriginal => ({
  ...await importOriginal<object>(), ...prClient,
}));

const git = async (path: string, ...args: string[]) =>
  (await promisify(execFile)("git", ["-C", path, ...args])).stdout.trim();

it("uses the full runner and renderer validators for a real fixture Git checkout, push and draft PR", async () => {
  const directory = await mkdtemp(join(tmpdir(), "zeros-fixture-runner-"));
  const capability = "d".repeat(64);
  const requestsToGit: string[] = [];
  const server = createServer(async (request, response) => {
    const url = new URL(request.url!, "http://localhost");
    if (request.headers.authorization !== "Bearer " + capability || !url.pathname.startsWith("/fixture-git/")) {
      response.writeHead(403).end();
      return;
    }
    requestsToGit.push(url.pathname);
    const gitBackend = spawn("git", ["http-backend"], { env: {
      PATH: process.env.PATH, GIT_PROJECT_ROOT: directory, GIT_HTTP_EXPORT_ALL: "1", REMOTE_USER: "fixture",
      PATH_INFO: url.pathname.replace(/^\/fixture-git/, "/remote.git"), REQUEST_METHOD: request.method,
      QUERY_STRING: url.search.slice(1), CONTENT_TYPE: request.headers["content-type"],
      HTTP_GIT_PROTOCOL: request.headers["git-protocol"]?.toString(), HTTP_CONTENT_ENCODING: request.headers["content-encoding"],
    }, stdio: ["pipe", "pipe", "ignore"] });
    gitBackend.stdin.on("error", () => {});
    request.pipe(gitBackend.stdin);
    try {
      const chunks = [];
      for await (const chunk of gitBackend.stdout) chunks.push(chunk);
      const bytes = Buffer.concat(chunks), end = bytes.indexOf("\r\n\r\n");
      const type = /^Content-Type: (.+)$/mi.exec(bytes.toString("utf8", 0, end))?.[1];
      if (end < 0 || !type) throw new Error("Synthetic Git backend returned invalid headers");
      response.writeHead(200, { "Content-Type": type }).end(bytes.subarray(end + 4));
    } catch {
      response.writeHead(500).end();
    }
  });
  let service: WorkspaceService | undefined;
  try {
    const id = "ghfix001", repository = "zeros-dev-tester-1/zd-fixture-1";
    const run = { branch: `zd-${id}-87abc123555545558555555555555555`, baseBranch: "main",
      repository, repositoryId: 19, capability, expiresAt: Date.now() + 60_000 };
    const workspaceId = "aaaaaaaa-1234-4123-8123-012345678abc", organizationId = "bbbbbbbb-1234-4123-8123-012345678abc";
    const remote = join(directory, "remote.git"), seed = join(directory, "seed"), checkout = join(directory, "checkout");
    const marker = "a".repeat(24);
    await git(directory, "init", "--bare", "--initial-branch=main", remote);
    await git(directory, "clone", remote, seed);
    await git(seed, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--allow-empty", "-m", "base");
    await git(seed, "push", "origin", "main");
    await git(seed, "push", "origin", "main:refs/heads/unrelated");
    const base = await git(seed, "rev-parse", "HEAD");
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Synthetic Git listener unavailable");
    const devFixture = { url: `http://127.0.0.1:${address.port}/fixture-git`, capability };
    const workspace = { id: workspaceId, organizationId, repository, checkoutPath: checkout,
      branch: run.branch, baseBranch: run.baseBranch, devFixture };
    const environment = fixtureGitEnvironment({}, repository, devFixture);
    await cloneMissingCheckout(workspace, repository, environment);
    await prepareCheckout(workspace, environment);
    expect(await git(checkout, "config", "--local", "--get", "remote.origin.url")).toBe(`https://github.com/${repository}.git`);
    expect(await git(checkout, "config", "--local", "--list")).not.toContain(capability);
    const context = { workspaceId, organizationId, creatorUserId: "creator", repository, repositoryId: "19",
      branch: run.branch, baseBranch: run.baseBranch, headSha: base, revision: "1" };
    const checkoutReports: string[] = [];
    service = await WorkspaceService.open(new WorkspaceScope(workspace), join(directory, "workspace-state"),
      { watch: false, run: commandRunner(checkout, environment), async reportGithubCheckout(value) {
        expect(value).toMatchObject({ branch: run.branch, baseBranch: run.baseBranch });
        if (!value.headSha) throw new Error("Checkout report lacks a head");
        checkoutReports.push(value.headSha);
        context.headSha = value.headSha;
        context.revision = String(value.sequence);
      } });
    let authority: Awaited<ReturnType<typeof executeDevFixturePr>>["authority"] | undefined;
    const repo = { id: 19, full_name: repository, private: true };
    let state: "open" | "closed" | undefined;
    const requests: string[] = [];
    const pr = async (op: string, params: object) => {
      const value = await executeDevFixturePr({ async pullRequests(_receipt, action, body) {
        requests.push(action);
        const head = await git(remote, "rev-parse", run.branch);
        if (action === "pr-open") {
          expect(body).toMatchObject({ title: `Zeros Dev fixture ${marker}`, headSha: head });
          state = "open";
        } else if (action === "pr-close") {
          expect(body).toEqual({ number: 1, headSha: head, baseSha: base });
          state = "closed";
        }
        const pull = { number: 1, html_url: `https://github.com/${repository}/pull/1`,
          title: `Zeros Dev fixture ${marker}`, body: "Dev acceptance fixture.", state, draft: true,
          user: { login: "zeros-dev-tester-1" }, merged_at: null, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
          head: { ref: run.branch, sha: head, repo }, base: { ref: run.baseBranch, sha: base, repo } };
        return action === "pr-list" ? state ? [pull] : [] : pull;
      } }, run, context, { op, params, ...(["gh.repoAccess", "gh.prSync"].includes(op) ? {} : { expected: authority }) },
      async () => {}, async () => {});
      authority = value.authority;
      return value.result;
    };
    const bridge = { async request({ op, params }: { op: string; params: Record<string, unknown> }) {
      const result = await service!.handle(op, { ...params, workspaceId });
      return { type: "WORKSPACE_RESPONSE", op, result };
    } } as unknown as RuntimeClient;
    const desktopRequests: string[] = [];
    prClient.requestCloudGithubPr.mockImplementation((_target, op: string, params: Record<string, unknown>) => {
      desktopRequests.push(op);
      const { workspaceId: _workspaceId, ...input } = params;
      return pr(op, input);
    });
    prClient.cloudGithubPrAuthority.mockImplementation(() => authority);
    publishCloudRepositoryLayouts(new Map([[cloudWorkspaceKey({ organizationId, workspaceId }), null]]));
    const modules: Record<string, unknown> = {
      "active-bridge": { getActiveBridge: () => bridge },
      "cloud-workspace-key": { cloudWorkspaceKey },
      "active-workspace-folder": { getActiveWorkspaceFolder: () => cloudWorkspaceKey({ organizationId, workspaceId }) },
      "cloud-workspace-catalog": { cloudWorkspaceDocument: () => ({
        status: "ready", sharing: { viewerRole: "creator" }, capabilities: { canWrite: true },
        repository: { forge: "github.com", owner: "zeros-dev-tester-1", name: "zd-fixture-1" },
        github: { repositoryId: "19", branch: run.branch, baseBranch: run.baseBranch },
      }) },
      "workspace-bridge": { bridgeGitCommit, workspaceOp, bridgeGhPrCreate },
      "cloud-github-pr": prClient,
    };
    // The desktop compiles this exact function in the renderer. Replace its module loader
    // with bridge doubles so the runner can execute it without a native app or live services.
    const execute = new Function("loadRendererModule", `return (${fixtureAction.toString().replaceAll("await import(", "await loadRendererModule(")})`)(
      (path: string) => modules[path.split("/").at(-1)!.replace(/\.ts$/, "")],
    ) as (action: string, value: object) => Promise<unknown>;
    const fixture = { workspaceId, organizationId, repository, repositoryId: "19", branch: run.branch, baseBranch: run.baseBranch, marker, commit: "" };
    await expect(execute("commit", { ...fixture, branch: "zr-1234abcd-other" })).resolves.toBeNull();
    const steps = Object.fromEntries(fullStages.map(name => [name, { status: "unverified", reason: "prerequisite_not_completed" }]));
    const errors = new Map<string, unknown>();
    await runFullScenario({
      id, target: {}, cloudWorkspace: "Fixture", report: { steps }, Unverified: Error, signal: undefined,
      gateway: { grantPro: async () => {}, seedSharedWorkspace: async () => fixture },
      async step(name: string, reason: string, action: () => Promise<unknown>) {
        try { const value = await action(); steps[name] = { status: "passed", reason }; return value; }
        catch (error) { steps[name] = { status: "failed", reason }; errors.set(name, error); throw error; }
      },
      desktop: {
        proGrant: async () => true, organization: async () => ({ id: organizationId }),
        sharedWorkspace: async (_organization: unknown, scope: object) => {
          expect(scope).toEqual({ workspaceId, repository, repositoryId: "19", branch: run.branch, baseBranch: run.baseBranch });
          return fixture;
        },
        reconnect: async () => {},
        editFile: () => writeFile(join(checkout, `zd-acceptance-${marker}.txt`), "synthetic fixture"),
        terminal: async () => {},
        async commit() { fixture.commit = String(await execute("commit", fixture)); },
        async push() { expect(await execute("push", fixture)).toBe(true); },
        async openPr() { expect(await execute("pr-open", fixture)).toBe(true); },
        async closePr() { expect(await execute("pr-close", fixture)).toBe(true); },
      },
    });
    for (const stage of ["shared_workspace", "commit", "push", "pr_open", "pr_close"])
      expect(steps[stage]?.status, `${stage}: ${String(errors.get(stage) ?? "did not run")}`).toBe("passed");
    expect(state).toBe("closed");
    expect(requests).toEqual(["pr-list", "pr-open", "pr-list", "pr-close"]);
    expect(desktopRequests).toEqual(["gh.prSync", "gh.repoAccess", "gh.repoAccess", "gh.prCreate", "gh.prSync", "gh.prUpdate"]);
    expect(checkoutReports).toContain(fixture.commit);
    expect(requestsToGit).toContain("/fixture-git/git-receive-pack");
    expect(await git(remote, "rev-parse", "main")).toBe(base);
    expect(await git(remote, "rev-parse", "unrelated")).toBe(base);
  } finally {
    publishCloudRepositoryLayouts(new Map());
    await service?.dispose();
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
});
