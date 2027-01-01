// Replays the requests each kept desktop release, iPhone app and cloud worker
// runtime sends and checks every reply with that release's own parser. A backend change that
// breaks an app still in its support window, or the previous runtime during a
// pin handover, fails here, before Production. *-next.json describe main;
// released/<client>-X.Y.Z.json are shipped releases, copied from their tags with
// `pnpm client-contract:release X.Y.Z`.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { z } from "zod";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cloudAgentModels } from "../agent-credentials/agent-models.js";
import { executionFixture, type ExecutionFixture } from "../cloud/execution/test-fixture.js";
import { CloudProjects, migrateProjects } from "../cloud/projects.js";
import { CloudV2Computers } from "../cloud/computer.js";
import { createRoutes } from "../routes.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const response = z.record(z.string(), z.unknown());
const DesktopContract = z.object({
  version: z.literal(1),
  client: z.literal("desktop"),
  entries: z.array(z.object({
    id: z.string().min(1),
    method: z.literal("GET"),
    path: z.string().startsWith("/v1/"),
    headers: z.record(z.string(), z.string()),
    response,
  })).min(1),
});
const WorkerContract = z.object({
  version: z.literal(1),
  client: z.literal("worker"),
  headers: z.object({ "X-Zeros-Worker-Features": z.string() }),
  entries: z.array(z.object({
    id: z.string().min(1),
    method: z.enum(["GET", "POST"]),
    path: z.string().regex(/^[a-z0-9/-]+$/),
    body: z.record(z.string(), z.unknown()).optional(),
    response,
  })).min(1),
});
// The iPhone app's file is written by its ServerContractTests, from its own requests and its own decoders.
const IosContract = z.object({
  version: z.literal(1),
  client: z.literal("ios"),
  entries: z.array(z.object({
    id: z.string().min(1),
    method: z.enum(["GET", "POST"]),
    path: z.string().startsWith("/v1/"),
    headers: z.record(z.string(), z.string()),
    body: z.record(z.string(), z.unknown()).optional(),
    response,
  })).min(1),
});
const CLIENTS = { desktop: DesktopContract, ios: IosContract, worker: WorkerContract } as const;

function clientContracts<C extends keyof typeof CLIENTS>(client: C, dir = here): { name: string; contract: z.infer<(typeof CLIENTS)[C]> }[] {
  const pattern = new RegExp(`^${client}-[0-9]+\\.[0-9]+\\.[0-9]+\\.json$`);
  const released = readdirSync(path.join(dir, "released")).filter(name => pattern.test(name)).sort();
  return [path.join(dir, `${client}-next.json`), ...released.map(name => path.join(dir, "released", name))]
    .map(file => ({ name: path.basename(file, ".json"), contract: CLIENTS[client].parse(JSON.parse(readFileSync(file, "utf8"))) as z.infer<(typeof CLIENTS)[C]> }));
}

/** Fill {name} placeholders, refusing any the fixture cannot supply. */
function fill<T>(value: T, values: Record<string, string>, id: string, encode = (text: string) => text): T {
  return JSON.parse(JSON.stringify(value).replace(/\{([A-Za-z0-9]+)\}/g, (_match, key: string) => {
    const filled = values[key];
    if (!filled) throw new Error(`${id}: unknown placeholder {${key}}`);
    return encode(filled);
  })) as T;
}

const rejected = (schema: Record<string, unknown>, body: unknown) => {
  const parsed = z.fromJSONSchema(schema as never).safeParse(body);
  return parsed.success ? [] : parsed.error.issues;
};

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;

describe("kept client contracts", () => {
  it("keeps the entire project while a pre-switch computer is active", () => {
    const entries = clientContracts("ios")[0]!.contract.entries;
    const multiple = entries.find(entry => entry.id === "projects.multiple");
    expect(multiple?.body).toEqual({ organizationId: "{organizationId}", projectId: "{projectId}", repositories: [
      { repository: "{repository}", baseBranch: "main" }, { repository: "example/snapshot", baseBranch: "main" },
    ] });
  });

  it.each(["desktop", "ios", "worker"] as const)("parse, and keep at most %s on main plus two releases", client => {
    const contracts = clientContracts(client);
    expect(contracts[0]!.name).toBe(`${client}-next`);
    expect(contracts.length).toBeLessThanOrEqual(3);
  });

  it("round-trip the checks that catch real breaks", () => {
    // The app writes JSON Schema with z.toJSONSchema; this side reads it back.
    const old = z.fromJSONSchema(z.toJSONSchema(z.object({ state: z.enum(["running", "stopped"]), name: z.string() }), { io: "input" }) as never);
    expect(old.safeParse({ state: "running", name: "w", added: 1 }).success).toBe(true);
    expect(old.safeParse({ state: "hibernating", name: "w" }).success).toBe(false);
    expect(old.safeParse({ state: "running" }).success).toBe(false);
    expect(old.safeParse({ state: "running", name: null }).success).toBe(false);
  });
});

for (const { name, contract } of clientContracts("desktop")) {
  database(`${name} still works against this control plane`, () => {
    let pool: pg.Pool, f: ExecutionFixture;
    beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8, statement_timeout: 5000 }); });
    beforeEach(async () => { f = await executionFixture(pool, { releaseDefaults: true }); });
    afterEach(async () => { await f?.close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
    afterAll(() => pool.end());

    it.each(contract.entries.map(entry => [entry.id, entry] as const))("%s", async (_id, entry) => {
      const values = { organizationId: f.organizationId, workspaceId: f.workspace.id, chatId: "contract-chat" };
      const response = await f.call(fill(entry.path, values, entry.id, encodeURIComponent), entry.method, undefined, f.creator, entry.headers);
      const body: unknown = await response.json().catch(() => null);
      expect(response.status, `${entry.id} answered ${JSON.stringify(body)}`).toBeLessThan(300);
      expect(rejected(entry.response, body), `${name} would reject ${entry.id}`).toEqual([]);
    });
  });
}

/** Whether each list the schema describes came back with rows. Without any, the answer proves nothing about them. */
function rowsSeen(schema: Record<string, unknown>, body: unknown, at = "", seen = new Map<string, boolean>()): Map<string, boolean> {
  for (const option of (schema.anyOf ?? []) as Record<string, unknown>[]) if (body !== null && option.type !== "null") rowsSeen(option, body, at, seen);
  if (Array.isArray(body) && schema.items) {
    seen.set(at, seen.get(at) === true || body.length > 0);
    for (const item of body) rowsSeen(schema.items as Record<string, unknown>, item, `${at}[]`, seen);
  } else if (typeof body === "object" && body !== null) {
    for (const [key, property] of Object.entries((schema.properties ?? {}) as Record<string, Record<string, unknown>>))
      rowsSeen(property, (body as Record<string, unknown>)[key], `${at}.${key}`, seen);
  }
  return seen;
}

function reviewAnswer(path: string, branch: string) {
  const repo = { id: 42, name: "project", owner: { login: "example" } }, url = "https://github.com/example/project/pull/7";
  const at = "2026-01-01T00:00:00Z", head = "a".repeat(40), base = "b".repeat(40);
  const pageInfo = { hasNextPage: false, endCursor: null };
  switch (path) {
    case "/repositories/42/pulls/7":
      return { number: 7, node_id: "PR7", html_url: url, state: "open", draft: true, title: "Example", body: "Description", user: { login: "example" },
        base: { repo, ref: "main", sha: base }, head: { repo, ref: branch, sha: head }, created_at: at, updated_at: at };
    case "/repositories/42/pulls/7/reviews":
      return [{ id: 2, user: null, body: "All good.", html_url: url + "#pullrequestreview-2", state: "APPROVED", submitted_at: at }];
    case "/repositories/42/issues/7/comments":
      return [{ id: 3, user: null, body: "Thanks.", html_url: url + "#issuecomment-3", created_at: at }];
    case `/repositories/42/commits/${head}/check-runs`:
      return { total_count: 1, check_runs: [{ id: 9, name: "Build", status: "completed", conclusion: "failure", app: { slug: "github-actions" } }] };
    case `/repositories/42/commits/${head}/statuses`:
      return [];
    case "/repositories/42/check-runs/9/annotations":
      return [{ annotation_level: "failure", message: "Build failed" }];
    case "/repositories/42/branches/main":
      return { name: "main", commit: { sha: head }, protection: { required_status_checks: { contexts: ["Build", "Test"] } } };
    case "/repositories/42/pulls/7/commits":
      return [{ sha: head, author: null, commit: { message: "Update", author: null, committer: { date: at } } }];
    case "/graphql":
      return { data: { markPullRequestReadyForReview: { pullRequest: { id: "PR7", isDraft: false } }, node: { id: "PR7", headRefOid: head, baseRefOid: base, reviewThreads: { pageInfo, nodes: [{
        id: "T1", path: "Sources/Example.swift", diffSide: "RIGHT", startLine: 1, line: 2, originalStartLine: 1, originalLine: 2,
        isResolved: false, isOutdated: false, viewerCanResolve: true, viewerCanUnresolve: false, comments: { pageInfo, nodes: [{
          id: "C1", databaseId: 1, author: null, originalCommit: null, body: "Keep this.", url: url + "#discussion_r1", createdAt: at, updatedAt: at,
        }] },
      }] } } } };
  }
}

for (const { name, contract } of clientContracts("ios")) {
  database(`${name} still works against this control plane`, () => {
    let pool: pg.Pool, f: ExecutionFixture;
    const chatId = "contract-chat", repository = "example/project", model = cloudAgentModels("claude")[0]!;
    beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8, statement_timeout: 5000 }); });
    beforeEach(async context => {
      f = await executionFixture(pool, { releaseDefaults: true, readyCopies: context.task.name.startsWith("projects.") });
      f.app.route("/", createRoutes(pool, undefined, { cloudAgentCredentialKeys: f.keys }));
      const github = f.fetcher.getMockImplementation()!;
      f.fetcher.mockImplementation(async (value, init) => {
        const { pathname } = new URL(String(value)), head = { name: "main", commit: { sha: "a".repeat(40) } };
        if (pathname === "/repositories/42/actions/jobs/9/logs") return Response.redirect("https://storage.example.test/build-log");
        if (String(value) === "https://storage.example.test/build-log") return new Response("Build failed");
        const review = reviewAnswer(pathname, f.workspace.branch);
        if (review) return Response.json(review);
        if (pathname.endsWith("/branches/topic")) return Response.json({ ...head, name: "topic" });
        if (pathname.endsWith("/branches")) return Response.json([head]);
        return pathname.endsWith("/branches/main") ? Response.json(head) : github(value, init);
      });
      // What an organization that uses Cloud already has: an agent login, an icon, a computer with its repository, a chat.
      await f.login();
      const icons = `/v1/cloud-v2/organizations/${f.organizationId}/repository-icons?repository=${repository}`;
      expect((await f.call(icons, "PUT", { icon: { kind: "lucide", value: "rocket" } })).status).toBe(200);
      // Build the pre-project Cloud Computer with the previous recipe format, then run startup migration.
      const computers = new CloudV2Computers(pool, pool, f.github.resolveRepository);
      const build = await computers.enqueue(f.organizationId, f.creator.id, { repositories: [{ repository, branch: "main" }] });
      await computers.claim();
      await computers.activate(build.id, "contract-snapshot");
      await migrateProjects(pool);
      await f.cp.store.writeHistory(f.workspace.id, { chatDeletions: ["deleted-chat"] });
      for (const id of ["message-1", "message-2"]) await f.cp.store.writeHistory(f.workspace.id, { chats: [{ id: chatId }], messages: { chatId,
        rows: [{ msgId: id, kind: "text", createdAt: 1, payload: JSON.stringify({ id, kind: "text", role: "user", text: id, createdAt: 1 }) }] } });
    });
    afterEach(async () => { await f?.close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
    afterAll(() => pool.end());

    if (name === "ios-next") it("distinguishes an unchanged creation from a stopped base wait", async () => {
      const stop = contract.entries.find(entry => entry.id === "workspaces.stop");
      expect(stop).toMatchObject({ method: "POST", path: "/v1/cloud-v2/workspaces/{workspaceId}/stop" });
      const values = { workspaceId: f.workspace.id, requestId: crypto.randomUUID() };
      const call = () => f.call(fill(stop!.path, values, stop!.id, encodeURI), stop!.method,
        stop!.body, f.creator, fill(stop!.headers, values, stop!.id));
      await pool.query(`UPDATE cloud_v2_workspaces SET state='creating', boat_sandbox_id=NULL,
        worker_token_hash=NULL, waiting_for_base_at=NULL WHERE id=$1`, [f.workspace.id]);
      const unchanged = await call();
      expect(unchanged.status).toBe(200);
      expect(await unchanged.json()).toMatchObject({
        workspace: { id: f.workspace.id, state: "creating", personStoppedAt: expect.any(String) },
      });
      await pool.query("UPDATE cloud_v2_workspaces SET waiting_for_base_at=clock_timestamp() WHERE id=$1", [f.workspace.id]);
      const moved = await call();
      expect(moved.status).toBe(202);
      const proof = { workspace: { id: f.workspace.id, state: "failed", errorCode: "cloud_create_stopped" } };
      expect(await moved.json()).toMatchObject(proof);
      expect((await call()).status).toBe(200);
      const detail = contract.entries.find(entry => entry.id === "workspaces.get")!;
      const read = await f.call(fill(detail.path, values, detail.id, encodeURI), detail.method, undefined, f.creator, detail.headers);
      const body = await read.json();
      expect(body).toMatchObject(proof);
      expect(rejected(detail.response, body)).toEqual([]);
    });

    it.each(contract.entries.map(entry => [entry.id, entry] as const))("%s", async (_id, entry) => {
      if (entry.id === "chats.tools") await f.cp.routes.chatTools!.put(f.organizationId, f.creator.id, crypto.randomUUID(), {
        kind: "mcp", owner: "organization", expectedRevision: null, repository: null,
        config: { name: "Calendar", transport: "http", url: "https://mcp.example.test/calendar", auth: "none", enabled: true },
      });
      if (entry.id === "workspaces.archived") await pool.query("UPDATE cloud_v2_workspaces SET archived_at=now(), archive_reason='manual' WHERE id=$1", [f.workspace.id]);
      if (entry.id === "prompts.recover") await pool.query(
        "UPDATE cloud_v2_workspaces SET state='failed', error_code='provider_request_failed', running_at=now() WHERE id=$1", [f.workspace.id]);
      if (entry.id === "prompts.list" || entry.id === "prompts.stop") expect((await f.send(f.prompt(undefined, { chatId }))).status).toBe(201);
      let projectId = "";
      if (entry.id.startsWith("projects.")) {
        const projects = new CloudProjects(pool);
        const [single] = await projects.list(f.organizationId, f.creator.id);
        projectId = single!.id;
        if (entry.id === "projects.multiple" || entry.id === "projects.warm") {
          projectId = (await projects.create(f.organizationId, f.creator.id, { name: "Together", level: "organization",
            repositories: [{ repository, repositoryId: "42" }, { repository: "example/snapshot", repositoryId: "43" }] })).id;
        }
      }
      const values = { organizationId: f.organizationId, workspaceId: f.workspace.id, projectId, chatId, repository, model, requestId: "77777777-7777-4777-8777-777777777777" };
      const route = fill(entry.path, values, entry.id, encodeURI);
      const request = entry.body && fill(entry.body, values, entry.id);
      if (entry.id === "gh.prMarkReady" && request) {
        const read = await f.call(route, "POST", { op: "gh.prGet", repository, params: { prNumber: 7 } }, f.creator, entry.headers);
        const { authority } = await read.json() as { authority: Record<string, string> };
        expect(Object.keys(request.expected as object).sort()).toEqual(Object.keys(authority).sort());
        request.expected = authority;
      }
      const response = await f.call(route, entry.method, request, f.creator, fill(entry.headers, values, entry.id));
      const body: unknown = await response.json().catch(() => null);
      expect(response.status, `${entry.id} answered ${JSON.stringify(body)}`).toBeLessThan(300);
      if (["projects.multiple", "projects.single", "projects.branch", "projects.pull"].includes(entry.id)) {
        const replay = await f.call(fill(entry.path, values, entry.id, encodeURI), entry.method,
          fill(entry.body, values, entry.id), f.creator, fill(entry.headers, values, entry.id));
        expect(replay.status).toBe(201);
        expect(await replay.json()).toEqual(body);
        if (entry.id === "projects.branch" || entry.id === "projects.pull") {
          const pull = entry.id === "projects.pull";
          const id = (body as { workspace: { id: string } }).workspace.id;
          const { rows } = await pool.query("SELECT branch, base_branch, source_existing FROM cloud_v2_workspaces WHERE id=$1", [id]);
          expect(rows).toEqual([{ branch: pull ? "topic" : expect.not.stringMatching(/^topic$/),
            base_branch: pull ? "main" : "topic", source_existing: pull }]);
        }
        if (entry.id === "projects.multiple") {
          expect(body).toMatchObject({ workspace: { projectId } });
          // The receipt has no list of checkouts. Check what was committed while the old computer was active.
          const checkouts = await pool.query(`SELECT r.repository, r.base_branch FROM cloud_v2_workspace_repositories r
            JOIN cloud_v2_workspaces w ON w.id = r.workspace_id WHERE w.project_id = $1 ORDER BY r.position`, [projectId]);
          expect(checkouts.rows).toEqual([{ repository, base_branch: "main" }, { repository: "example/snapshot", base_branch: "main" }]);
        }
      }
      expect(rejected(entry.response, body), `${name} would reject ${entry.id}`).toEqual([]);
      expect([...rowsSeen(entry.response, body)].filter(([, rows]) => !rows), `${entry.id} answered without rows`).toEqual([]);
    });
  });
}

for (const { name, contract } of clientContracts("worker")) {
  database(`${name} still boots against this control plane`, () => {
    let pool: pg.Pool, f: ExecutionFixture;
    beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8, statement_timeout: 5000 }); });
    beforeEach(async () => { f = await executionFixture(pool, { releaseDefaults: true }); });
    afterEach(async () => { await f?.close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
    afterAll(() => pool.end());

    // One boot, in order: config and activity need the boot hello registered.
    it(contract.entries.map(entry => entry.id).join(" → "), async () => {
      const values = { runtimeSha256: "b".repeat(64), bootId: f.boot };
      for (const entry of contract.entries) {
        const response = await f.worker(entry.path, entry.body === undefined ? undefined : fill(entry.body, values, entry.id),
          { method: entry.method, features: contract.headers["X-Zeros-Worker-Features"] });
        const body: unknown = await response.json().catch(() => null);
        expect(response.status, `${entry.id} answered ${JSON.stringify(body)}`).toBeLessThan(300);
        expect(rejected(entry.response, body), `${name} would reject ${entry.id}`).toEqual([]);
      }
    });
  });
}

// A workspace of several repositories stays listed for every kept desktop, and
// only a desktop that declares several repositories may open it. A release
// sends no client features on an ordinary connect, so it gets the one refusal
// it shows as its open failure.
for (const { name, contract } of clientContracts("desktop")) {
  database(`${name} lists a workspace of several repositories, and opens it only if it declares them`, () => {
    let pool: pg.Pool, f: ExecutionFixture;
    beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8, statement_timeout: 5000 }); });
    beforeEach(async () => {
      f = await executionFixture(pool, { releaseDefaults: true });
      await pool.query("UPDATE cloud_v2_workspaces SET checkout_path='zeros-app/api', folder='zeros-app' WHERE id=$1", [f.workspace.id]);
      await pool.query(`INSERT INTO cloud_v2_workspace_repositories (workspace_id, position, repository, folder, branch, base_branch)
        VALUES ($1, 0, $2, 'api', $3, $4) ON CONFLICT (workspace_id, position) DO UPDATE SET folder='api'`,
        [f.workspace.id, f.workspace.repository, f.workspace.branch, f.workspace.baseBranch]);
      await pool.query(`INSERT INTO cloud_v2_workspace_repositories (workspace_id, position, repository, folder, branch, base_branch)
        VALUES ($1, 1, 'example/web', 'web', $2, 'main')`, [f.workspace.id, f.workspace.branch]);
    });
    afterEach(async () => { await f?.close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
    afterAll(() => pool.end());

    it.each(contract.entries.filter(entry => entry.id.startsWith("cloud-v2.workspaces.")).map(entry => [entry.id, entry] as const))("%s parses it", async (_id, entry) => {
      const values = { organizationId: f.organizationId, workspaceId: f.workspace.id, chatId: "contract-chat" };
      const response = await f.call(fill(entry.path, values, entry.id, encodeURIComponent), entry.method, undefined, f.creator, entry.headers);
      const body: unknown = await response.json().catch(() => null);
      expect(response.status).toBeLessThan(300);
      expect(rejected(entry.response, body), `${name} would reject ${entry.id}`).toEqual([]);
    });

    it(name === "desktop-next" ? "opens it, declaring several repositories" : "is refused, with the message it shows, before any ticket", async () => {
      const headers = name === "desktop-next" ? { "X-Zeros-Client-Features": "workspace-repositories-v1" } : {};
      const response = await f.call(`/v1/cloud-v2/workspaces/${f.workspace.id}/connect?wakePolicy=explicit`, "POST", { wake: false }, f.creator, headers);
      const body = await response.json() as { error?: { code: string; message: string } };
      if (name === "desktop-next") expect(response.status).toBe(200);
      else {
        expect(response.status).toBe(409);
        expect(body.error).toEqual(expect.objectContaining({ code: "client_update_required", message: "Update Zeros to open this workspace." }));
        expect((await pool.query("SELECT count(*)::int AS n FROM cloud_v2_tokens WHERE workspace_id=$1 AND kind='connect'", [f.workspace.id])).rows[0].n).toBe(0);
      }
    });
  });
}
