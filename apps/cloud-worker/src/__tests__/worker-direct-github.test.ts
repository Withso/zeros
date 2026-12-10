import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { DIRECT_GITHUB_CAPABILITY, DIRECT_GITHUB_FEATURE, DIRECT_GITHUB_PR_OPERATION, DIRECT_GITHUB_PR_PARTS, READ_BRIDGE_PATH, READ_BRIDGE_PROTOCOL,
  directGithubPrUnanswered, type DirectGithubPrReadParams } from "@zeros/protocol/cloud-v2-reads";
import { CloudWorker } from "../worker";
import { HybridTransport } from "../hybrid-transport";
import { InboundBridge } from "../inbound-bridge";
import { CLOUD_WORKER_FEATURES } from "../worker-features";
import { config } from "./worker-fixtures";
import { repositoryFixture } from "../workspace/__tests__/repository-fixture";
// Test-only: the control plane's own PR route, given the same GitHub, is the value the worker must return.
import { CloudGithubApi } from "../../../control-plane/src/cloud/github-api";
import { CloudGithubPrService } from "../../../control-plane/src/cloud/github-pr-service";

const BRANCH = "workspace/fixture", REPOSITORY_ID = "42", PR = 7;
const head = "a".repeat(40), base = "b".repeat(40);
const repository = { id: 42, name: "repo", owner: { login: "fixture" }, default_branch: "main", private: true, archived: false, permissions: { push: true } };
const fork = { ...repository, id: 77, owner: { login: "someone" } };
const pull = (fields: Record<string, unknown> = {}) => ({ number: PR, node_id: "PR_7", html_url: `https://github.com/fixture/repo/pull/${PR}`, state: "open", draft: false,
  title: "Change", body: "Body", user: { login: "author" }, base: { sha: base, ref: "main", repo: repository }, head: { sha: head, ref: BRANCH, repo: repository },
  created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-02T00:00:00Z", merged_at: null, closed_at: null, mergeable: true, mergeable_state: "clean", ...fields });
const pageInfo = { hasNextPage: false, endCursor: null };
const thread = { id: "PRRT_1", path: "readme.txt", diffSide: "RIGHT", line: 1, startLine: null, originalLine: 1, originalStartLine: null, isResolved: false,
  isOutdated: false, viewerCanResolve: true, viewerCanUnresolve: false, comments: { pageInfo, nodes: [{ id: "PRRC_1", databaseId: 10,
    author: { login: "review-bot", avatarUrl: "https://avatars.githubusercontent.com/1", __typename: "Bot" }, body: "A finding",
    url: `https://github.com/fixture/repo/pull/${PR}#discussion_r10`, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    originalCommit: { oid: head }, diffHunk: "@@ -1 +1 @@\n-initial\n+changed" }] } };

/** One synthetic GitHub, shared by the worker and the control-plane route. `calls` lists every path it served. */
function github(current: () => Record<string, unknown> = () => pull()) {
  const calls: string[] = [], failing = new Set<string>();
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const { pathname: path } = new URL(String(url));
    calls.push(path);
    if ([...failing].some(suffix => path.endsWith(suffix))) return new Response(null, { status: 404 });
    const r = "/repositories/42";
    if (path === r) return Response.json(repository);
    if (path === `${r}/pulls/${PR}`) return Response.json(current());
    if (path === `${r}/pulls/${PR}/commits`) return Response.json([{ sha: head, author: { login: "author", avatar_url: null },
      commit: { message: "Change", author: { name: "Author", date: "2026-01-01T00:00:00Z" }, committer: { date: "2026-01-01T00:00:00Z" } } }]);
    if (path === `${r}/pulls/${PR}/reviews`) return Response.json([{ id: 3, user: { login: "reviewer", avatar_url: null }, body: "Looks good",
      html_url: `https://github.com/fixture/repo/pull/${PR}#pullrequestreview-3`, state: "APPROVED", submitted_at: "2026-01-03T00:00:00Z" }]);
    if (path === `${r}/issues/${PR}/comments`) return Response.json([{ id: 4, user: null, body: "A comment",
      html_url: `https://github.com/fixture/repo/pull/${PR}#issuecomment-4`, created_at: "2026-01-02T00:00:00Z" }]);
    if (path === `${r}/commits/${head}/check-runs`) return Response.json({ total_count: 2, check_runs: [{ id: 5, name: "ci", status: "completed",
      conclusion: "success", details_url: "https://github.com/fixture/repo/actions/runs/5", started_at: "2026-01-01T00:00:00Z",
      completed_at: "2026-01-01T00:01:00Z", app: { slug: "github-actions" }, output: { annotations_count: 0 } }, { id: 6, name: "deploy-job",
      status: "completed", conclusion: "startup_failure", details_url: null, started_at: null, completed_at: null, app: { slug: "github-actions" },
      output: { title: "Job **not started**", summary: "<p>No runner matches the label `gpu`.</p>", annotations_count: 0 } }] });
    if (path === `${r}/commits/${head}/statuses`) return Response.json([{ context: "deploy", state: "success", target_url: null, description: null }]);
    if (path === `${r}/branches/main`) return Response.json({ protection: { required_status_checks: { contexts: ["ci"] } } });
    if (path === `${r}/rules/branches/main`) return Response.json([]);
    if (path === "/graphql") {
      const query = String(JSON.parse(String(init?.body)).query);
      if (query.includes("reviewThreads"))
        return Response.json({ data: { viewer: { login: "fixture-owner", avatarUrl: "https://avatars.githubusercontent.com/u/2" },
          node: { id: "PR_7", headRefOid: head, baseRefOid: base, reviewThreads: { pageInfo, nodes: [thread] } } } });
      return Response.json({ data: { node: { id: "PR_7", commits: { nodes: [{ commit: { oid: head, statusCheckRollup: { state: "SUCCESS" } } }] } } } });
    }
    return new Response(null, { status: 404 });
  };
  return { fetch, calls, failing };
}

/** What the control plane's PR route returns for each op, for the same checkout, PR and GitHub. */
async function routeValues(fetch: typeof globalThis.fetch) {
  const userId = config.workspace.id;
  const service = new CloudGithubPrService({
    open: async () => ({
      context: { workspaceId: config.workspace.id, organizationId: config.workspace.organizationId, creatorUserId: userId, repository: "fixture/repo",
        repositoryId: REPOSITORY_ID, repositoryBound: true, branch: BRANCH, baseBranch: "main", headSha: head, revision: "1" },
      access: { api: new CloudGithubApi({ apiBaseUrl: "https://api.github.com", token: "synthetic-github-token", fetch, assertCurrent: async () => {} }),
        generation: "1", assertCurrent: async () => {} },
    }),
    repository: async () => {}, recordPr: async () => {}, mutate: (_id, _user, action) => action(),
  });
  const op = async (name: string) => ((await service.execute(config.workspace.id, userId, { op: name, params: { prNumber: PR } })) as { result: unknown }).result;
  return { pr: await op("gh.prGet"), checks: await op("gh.prChecks"), commits: await op("gh.prCommits"), timeline: await op("gh.prReviews"),
    inline: await op("gh.prInlineReview") };
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** A worker on its real hybrid transport and inbound listener; the Mac dials the read path with a signed read grant. */
async function fixture(options: { directGithub?: 1; devFixture?: boolean; repositoryId?: string; pull?: () => Record<string, unknown> } = {}) {
  const f = await repositoryFixture();
  const directory = await mkdtemp(join(tmpdir(), "direct-github-")), tokenFile = join(directory, "worker-token");
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  await writeFile(tokenFile, "synthetic-worker-token", { mode: 0o600 });
  const keys = generateKeyPairSync("ed25519");
  const workspace = { ...config.workspace, checkoutPath: f.root, repository: "fixture/repo",
    ...(options.repositoryId === "" ? {} : { github: { repositoryId: options.repositoryId ?? REPOSITORY_ID, repository: "fixture/repo", previousRepositories: [] } }),
    ...(options.devFixture ? { devFixture: { url: "https://dev-api.zeros.build/p/zd-abcdefgh/0123456789ab/v1/github/fixture/git", capability: "c".repeat(64) } } : {}) };
  const configuration = { ...config, workspace, ...(options.directGithub ? { directGithub: options.directGithub } : {}) };
  const tokenPurposes: string[] = [];
  let bootId = "", port = 0, activity = 0;
  const start = InboundBridge.prototype.start;
  vi.spyOn(InboundBridge.prototype, "start").mockImplementationOnce(async function (this: InboundBridge, receive) {
    const address = await start.call(this, receive); port = address.port; return address;
  });
  const api: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname.split("/").at(-1);
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (path === "hello") { bootId = body.bootId; return Response.json({ config: configuration }); }
    if (path === "config") return Response.json({ config: configuration });
    if (path === "activity") return activity++, Response.json({ state: "running", loginRevision: configuration.loginRevision });
    if (path === "github-token") { tokenPurposes.push(body.purpose ?? "git"); return Response.json({ token: "synthetic-github-token", expiresAt: Date.now() + 120_000 }); }
    return Response.json({ sequence: body.sequence });
  };
  const gh = github(options.pull);
  const transport = new HybridTransport({ apiUrl: "https://api.example.test", workspaceId: config.workspace.id, runtimeSha256: "a".repeat(64),
    tokenFile, publicKeys: [keys.publicKey.export({ type: "spki", format: "pem" }).toString()], port: 0, fetch: api, retryBaseMs: 1 });
  const worker = new CloudWorker({ directory: f.state, homeDirectory: f.directory, transport, githubFetch: gh.fetch, prepareCheckout: async () => {},
    drivers: {}, workspaceServices: { watch: false } });
  cleanups.push(() => worker.dispose());
  worker.start();
  // Online once its first activity report is answered: a client opened before then gets no ENGINE_READY.
  await expect.poll(() => port && bootId && activity).toBeTruthy();
  await worker.flush();
  const grant = () => {
    const now = Math.floor(Date.now() / 1000);
    const body = `v1.${Buffer.from(JSON.stringify({ iss: "zeros-cp", aud: config.workspace.id, boot: bootId, iat: now, exp: now + 60, jti: randomUUID(),
      scope: "read", sub: config.workspace.id, dev: "22222222-2222-4222-8222-222222222222" })).toString("base64url")}`;
    return `${body}.${sign(null, Buffer.from(body), keys.privateKey).toString("base64url")}`;
  };
  const socket = await new Promise<{ ws: WebSocket; frames: Array<Record<string, any>> }>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${READ_BRIDGE_PATH}`, READ_BRIDGE_PROTOCOL, { headers: { "X-Zeros-Worker-Auth": grant() } });
    const frames: Array<Record<string, any>> = [];
    ws.on("message", raw => frames.push(JSON.parse(raw.toString())));
    ws.on("unexpected-response", (_request, response) => reject(new Error(`read socket refused: ${response.statusCode}`)));
    ws.on("open", () => resolve({ ws, frames }));
  });
  cleanups.push(async () => { socket.ws.terminate(); });
  await expect.poll(() => socket.frames.some(frame => frame.type === "ENGINE_READY")).toBe(true);
  const read = async (params: unknown, op = DIRECT_GITHUB_PR_OPERATION) => {
    const id = randomUUID();
    socket.ws.send(JSON.stringify({ type: "WORKSPACE_REQUEST", id, source: "browser", timestamp: Date.now(), op, params }));
    await expect.poll(() => socket.frames.find(frame => frame.requestId === id), { timeout: 10_000 }).toBeTruthy();
    return socket.frames.find(frame => frame.requestId === id)!;
  };
  const ready = socket.frames.find(frame => frame.type === "ENGINE_READY")!;
  return { ...f, worker, gh, read, ready, tokenPurposes };
}

const everything: DirectGithubPrReadParams = { prNumber: PR, parts: [...DIRECT_GITHUB_PR_PARTS], expected: { repositoryId: REPOSITORY_ID, branch: BRANCH } };

it("advertises the feature on hello", () => {
  expect(CLOUD_WORKER_FEATURES.split(",")).toContain(DIRECT_GITHUB_FEATURE);
});

it("answers github.prRead on the read socket with the values the control-plane PR route returns", async () => {
  const f = await fixture({ directGithub: 1 });
  expect(f.ready.capabilities).toContain(DIRECT_GITHUB_CAPABILITY);
  const reply = await f.read(everything);
  expect(reply).toMatchObject({ type: "WORKSPACE_RESPONSE", op: DIRECT_GITHUB_PR_OPERATION });
  const result = reply.result;
  expect(result.declined).toEqual([]);
  expect(result.target).toEqual({ repository: "fixture/repo", repositoryId: REPOSITORY_ID, branch: BRANCH, baseBranch: "main", headSha: await f.git("rev-parse", "HEAD") });
  expect(result.pull).toEqual({ number: PR, baseRepositoryId: REPOSITORY_ID, headRepositoryId: REPOSITORY_ID, headBranch: BRANCH });
  // The client takes every part from this reply.
  expect(directGithubPrUnanswered(everything, result)).toEqual([]);
  const route = await routeValues(github().fetch);
  expect({ pr: result.pr, checks: result.checks, commits: result.commits, timeline: result.timeline, inline: result.inline }).toEqual(route);
  // Real values reached the comparison, inline review results included.
  expect(result.checks).toMatchObject({ checks: [expect.objectContaining({ name: "ci", required: true }),
    expect.objectContaining({ name: "deploy-job", reason: "Job not started\nNo runner matches the label gpu." })],
  deployments: [expect.objectContaining({ environment: "deploy" })] });
  expect(result.checks.checks[0]).not.toHaveProperty("reason");
  expect(result.inline.threads).toHaveLength(1);
  expect(f.tokenPurposes).toContain("gh");
});

it("reads only the asked parts", async () => {
  const f = await fixture({ directGithub: 1 });
  const before = f.gh.calls.length;
  const reply = await f.read({ ...everything, parts: ["commits"] });
  expect(reply.result.declined).toEqual([]);
  expect(Object.keys(reply.result).sort()).toEqual(["commits", "declined", "pull", "target"]);
  const calls = f.gh.calls.slice(before);
  expect(calls.some(path => path.includes("/reviews") || path.includes("/check-runs") || path.includes("/issues/"))).toBe(false);
});

it.each([
  ["another head branch (the branch's PR changed)", { head: { sha: head, ref: "workspace/other", repo: repository } }],
  ["a fork's head", { head: { sha: head, ref: BRANCH, repo: fork } }],
  ["another base repository", { base: { sha: base, ref: "main", repo: fork } }],
  ["another number at that path", { number: PR + 1 }],
])("declines every part, with no PR, for %s", async (_name, fields) => {
  const f = await fixture({ directGithub: 1, pull: () => pull(fields) });
  const reply = await f.read(everything);
  expect(reply.type).toBe("WORKSPACE_RESPONSE");
  expect(reply.result).toEqual({ target: expect.objectContaining({ repositoryId: REPOSITORY_ID, branch: BRANCH }), pull: null, declined: [...DIRECT_GITHUB_PR_PARTS] });
  expect(directGithubPrUnanswered(everything, reply.result)).toEqual([...DIRECT_GITHUB_PR_PARTS]);
});

it("declines only the part GitHub failed, so the client reads that one through the control plane", async () => {
  const f = await fixture({ directGithub: 1 });
  f.gh.failing.add("/reviews");
  const reply = await f.read(everything);
  expect(reply.result.declined).toEqual(["timeline"]);
  expect(reply.result.timeline).toBeUndefined();
  expect(reply.result.commits).toHaveLength(1);
  expect(directGithubPrUnanswered(everything, reply.result)).toEqual(["timeline"]);
});

it("refuses a pin for another branch or repository, which the client reads through the control plane", async () => {
  const f = await fixture({ directGithub: 1 });
  for (const expected of [{ repositoryId: REPOSITORY_ID, branch: "workspace/other" }, { repositoryId: "43", branch: BRANCH }])
    expect(await f.read({ ...everything, expected })).toMatchObject({ type: "WORKSPACE_ERROR", code: "DIRECT_READ_REFUSED", op: DIRECT_GITHUB_PR_OPERATION });
  // After a branch change on the VM, the old pin no longer matches.
  await f.git("switch", "-c", "workspace/next");
  expect(await f.read(everything)).toMatchObject({ type: "WORKSPACE_ERROR", code: "DIRECT_READ_REFUSED" });
});

it.each([
  ["without config.directGithub (control plane flag off, or an N-1 control plane)", {}, false],
  ["for a Dev fixture, whose GitHub is its broker", { directGithub: 1 as const, devFixture: true }, false],
  // Advertised for the boot, refused per request: the identity is read when the request arrives.
  ["without the checkout's repository identity", { directGithub: 1 as const, repositoryId: "" }, true],
] as const)("refuses github.prRead unrun %s", async (name, options, advertised) => {
  const f = await fixture(options);
  expect(f.ready.capabilities.includes(DIRECT_GITHUB_CAPABILITY)).toBe(advertised);
  const before = f.gh.calls.length;
  expect(await f.read(everything), name).toMatchObject({ type: "WORKSPACE_ERROR", code: "DIRECT_READ_REFUSED", op: DIRECT_GITHUB_PR_OPERATION });
  expect(f.gh.calls.length).toBe(before);
});

it("refuses a malformed github.prRead and keeps the read list unchanged", async () => {
  const f = await fixture({ directGithub: 1 });
  expect(await f.read({ ...everything, folder: "api" })).toMatchObject({ type: "WORKSPACE_ERROR", code: "DIRECT_READ_REFUSED" });
  expect(await f.read({ prNumber: PR }, "gh.prGet")).toMatchObject({ type: "WORKSPACE_ERROR", code: "DIRECT_READ_REFUSED" });
  expect((await f.read({ path: "readme.txt" }, "file.read")).type).toBe("WORKSPACE_RESPONSE");
});
