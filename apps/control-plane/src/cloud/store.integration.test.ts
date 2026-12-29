import { generateKeyPairSync, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resetMigratedTestDatabase } from "../test-database.js";
import { CloudV2Store, setCloudV2SleepRuleDocuments } from "./store.js";
import { createCloudV2Routes, type CloudV2RouteDeps } from "./routes.js";
import { createCloudV2WorkerRoutes } from "./worker-routes.js";
import { CLOUD_V2_IDLE_STOP_MS, CloudV2Lifecycle } from "./lifecycle.js";
import type { CloudV2Compute } from "./boat.js";
import { HttpError } from "../authz.js";
import { grantTestPro } from "../test-pro.js";

const d = process.env.TEST_DATABASE_URL ? describe : describe.skip;

d("cloud v2 store", () => {
  let pool: pg.Pool;
  let store: CloudV2Store;
  let org: string;
  let creator: string;
  let member: string;

  async function user(): Promise<string> {
    const id = randomUUID();
    await pool.query(`INSERT INTO users (id, email, display_name) VALUES ($1, $2, 'User')`, [id, `u-${id}@example.test`]);
    await grantTestPro(pool, id);
    return id;
  }

  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 3 }); });
  afterAll(async () => { await pool.end(); });
  beforeEach(async () => {
    await resetMigratedTestDatabase(pool);
    store = new CloudV2Store(pool);
    creator = await user();
    member = await user();
    org = randomUUID();
    await pool.query(`INSERT INTO organizations (id, slug, name, created_by, is_personal, cloud_workspaces_allowed)
      VALUES ($1, $2, 'Org', $3, false, true)`, [org, `org-${org}`, creator]);
    await pool.query(`INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner'), ($1, $3, 'member')`, [org, creator, member]);
  });

  const create = () => store.createWorkspace({
    id: randomUUID(), organizationId: org, creatorUserId: creator, name: "zeros", repository: "withso/zeros", branch: "zeros/w", baseBranch: "main",
    computerBuildId: null,
  });

  it("omits the wake window until the first stop and keeps the field through a wake", async () => {
    setCloudV2SleepRuleDocuments(true);
    try {
      const w = await create();
      expect(w.state).toBe("creating");
      expect(w).not.toHaveProperty("wakesOnUseUntil");
      expect(await store.transition(w.id, ["creating"], "starting", { boatSandboxId: "bx_first" })).toMatchObject({ state: "starting" });
      expect(await store.get(w.id, creator)).not.toHaveProperty("wakesOnUseUntil");
      expect(await store.transition(w.id, ["starting"], "running")).toMatchObject({ state: "running" });
      expect(await store.get(w.id, creator)).not.toHaveProperty("wakesOnUseUntil");
      expect(await store.transition(w.id, ["running"], "stopping")).toMatchObject({ state: "stopping" });
      expect(await store.get(w.id, creator)).not.toHaveProperty("wakesOnUseUntil");
      expect(await store.transition(w.id, ["stopping"], "stopped", { stoppedAt: new Date("2026-01-02T12:00:00Z") })).toMatchObject({ state: "stopped" });
      expect(await store.get(w.id, creator)).toHaveProperty("wakesOnUseUntil", "2026-01-02T12:10:00.000Z");
      expect(await store.transition(w.id, ["stopped"], "starting")).toMatchObject({ state: "starting" });
      expect(await store.get(w.id, creator)).toHaveProperty("wakesOnUseUntil", null);
      expect(await store.transition(w.id, ["starting"], "running")).toMatchObject({ state: "running" });
      expect(await store.get(w.id, creator)).toHaveProperty("wakesOnUseUntil", null);
    } finally { setCloudV2SleepRuleDocuments(false); }
  });

  function checkoutFailureApi() {
    const app = new Hono();
    app.onError((error, c) => error instanceof HttpError ? c.json({ error: { code: error.code } }, error.status) : c.json({ error: "internal" }, 500));
    app.route("/", createCloudV2WorkerRoutes({ store, runtimeSha256: "a".repeat(64),
      config: async () => { throw new Error("Unexpected config read"); },
      githubToken: async () => { throw new Error("Unexpected credential read"); } }));
    return (token: string, boot: string) => app.request("/v2/cloud/worker/checkout-failed", { method: "POST",
      headers: { authorization: `Bearer ${token}`, "x-zeros-worker-boot": boot, "content-type": "application/json" }, body: "{}" });
  }

  function heldHello(w: Awaited<ReturnType<typeof create>>, authorizeSource = async () => {}) {
    let entered!: () => void, release!: () => void;
    const configuring = new Promise<void>(resolve => { entered = resolve; });
    const hold = new Promise<void>(resolve => { release = resolve; });
    const app = new Hono();
    app.onError((error, c) => error instanceof HttpError ? c.json({ error: { code: error.code } }, error.status) : c.json({ error: "internal" }, 500));
    app.route("/", createCloudV2WorkerRoutes({ store, runtimeSha256: "a".repeat(64),
      authorizeSource,
      config: async () => {
        entered(); await hold;
        return { t: "config", workspace: { id: w.id, organizationId: w.organizationId, repository: w.repository,
          branch: w.branch, baseBranch: w.baseBranch, checkoutPath: "/home/user/withso/zeros" }, agents: {} };
      }, githubToken: async () => { throw new Error("Unexpected credential read"); } }));
    return { configuring, release, request: (token: string, bootId: string) => app.request("/v2/cloud/worker/hello", {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ bootId, protocol: 2, runtimeSha256: "a".repeat(64) }),
    }) };
  }

  it.each(["creating", "starting"] as const)("keeps %s private until the exact boot configuration completes", async state => {
    const w = await create();
    if (state === "starting") await store.transition(w.id, ["creating"], "starting");
    const token = await store.rotateWorkerToken(w.id), boot = randomUUID(), hello = heldHello(w);
    const response = hello.request(token, boot);
    await hello.configuring;
    const pending = await store.get(w.id, creator);
    hello.release();
    expect((await response).status).toBe(200);
    expect(pending.state).toBe(state);
    expect((await store.get(w.id, creator)).state).toBe("running");
  });

  it("marks a refused runtime once for an unbound starting boot and wakes the lifecycle", async () => {
    const workspace = await create();
    const token = await store.rotateWorkerToken(workspace.id);
    await pool.query("UPDATE cloud_v2_workspaces SET state='starting', next_attempt_at=clock_timestamp()+interval '30 seconds' WHERE id=$1", [workspace.id]);
    const listener = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
    await listener.connect();
    let notices = 0;
    listener.on("notification", () => { notices++; });
    await listener.query("LISTEN zeros_cloud_v2_lifecycle");
    try {
      await store.refuseWorkerRuntime(token);
      await store.refuseWorkerRuntime(token);
      const row = (await pool.query("SELECT error_code, next_attempt_at <= clock_timestamp() AS due FROM cloud_v2_workspaces WHERE id=$1", [workspace.id])).rows[0];
      expect(row).toEqual({ error_code: "worker_runtime_mismatch", due: true });
      await listener.query("SELECT 1");
      expect(notices).toBe(1);
      await pool.query("UPDATE cloud_v2_workspaces SET error_code=NULL, worker_boot_id=$2 WHERE id=$1", [workspace.id, randomUUID()]);
      await store.refuseWorkerRuntime(token);
      expect((await pool.query("SELECT error_code FROM cloud_v2_workspaces WHERE id=$1", [workspace.id])).rows[0].error_code).toBeNull();
    } finally { await listener.end(); }
  });

  it("clears an earlier boot's failure code once a fresh boot is running, but keeps a running boot's own condition", async () => {
    const workspace = await create();
    await pool.query("UPDATE cloud_v2_workspaces SET error_code='execution_not_retired' WHERE id=$1", [workspace.id]);
    const token = await store.rotateWorkerToken(workspace.id), boot = randomUUID();
    expect((await store.acceptWorkerHello(token, boot))?.errorCode).toBeNull();
    await pool.query("UPDATE cloud_v2_workspaces SET error_code='live_connection_unavailable' WHERE id=$1", [workspace.id]);
    expect((await store.acceptWorkerHello(token, boot))?.errorCode).toBe("live_connection_unavailable");
  });

  it("keeps a restarted worker's bound boot and route while lifecycle polls its held configuration", async () => {
    const w = await create(), sandboxId = "bx_fixture";
    const routeUrl = "https://fixture-41783.on.boat.dev", portToken = { encrypted: "synthetic-port-material" };
    await store.defer(w.id, "creating", 0, { boatSandboxId: sandboxId });
    await store.setWorkerRoute(w.id, sandboxId, routeUrl, portToken);
    const token = await store.rotateWorkerToken(w.id), oldBoot = randomUUID();
    await store.acceptWorkerHello(token, oldBoot);
    const boot = randomUUID(), hello = heldHello(w), response = hello.request(token, boot);
    await hello.configuring;
    const rotate = vi.spyOn(store, "rotateWorkerToken"), routes = vi.spyOn(store, "setWorkerRoute");
    const claims = vi.spyOn(store, "claimPending");
    const unexpected = async (): Promise<never> => { throw new Error("Unexpected VM mutation"); };
    const compute: CloudV2Compute = {
      create: vi.fn(unexpected), fork: vi.fn(unexpected), inspect: vi.fn(unexpected), findSandbox: vi.fn(unexpected),
      resume: vi.fn(async () => {}), extendLease: vi.fn(unexpected), stop: vi.fn(unexpected), delete: vi.fn(unexpected),
      exec: vi.fn(async () => ({ exitCode: 0, stdout: "", timedOut: false })), execLong: vi.fn(unexpected),
      saveSnapshot: vi.fn(unexpected), deleteSnapshot: vi.fn(unexpected),
      hostPort: vi.fn(async () => ({ url: routeUrl, token: "synthetic-port-token" })),
    };
    const sealPortToken = vi.fn(() => portToken);
    try {
      expect((await store.get(w.id, creator)).state).toBe("starting");
      await new CloudV2Lifecycle({ store, compute, sealPortToken, stopWorker: vi.fn(unexpected),
        publicKeys: [generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString()],
        runtime: { sha256: "a".repeat(64), url: async () => "https://fixture.example.test/runtime.tar.gz" },
        bootEnv: () => ({}), sandboxName: () => "fixture" }).tick();
      const claimed = (await claims.mock.results[0]!.value).find(row => row.id === w.id);
      expect(claimed?.state).toBe("starting");
      expect(compute.resume).toHaveBeenCalledExactlyOnceWith(sandboxId);
      expect(compute.hostPort).toHaveBeenCalledExactlyOnceWith(sandboxId, { port: 41783, localhost: true, title: "Zeros worker" });
      expect(sealPortToken).toHaveBeenCalledExactlyOnceWith("synthetic-port-token", w.id);
      expect(routes).toHaveBeenCalledExactlyOnceWith(w.id, sandboxId, routeUrl, portToken);
      expect(rotate).toHaveBeenCalledExactlyOnceWith(w.id, { state: "starting", sandboxId, stopGeneration: "0" });
      expect(await rotate.mock.results[0]!.value === null).toBe(true);
      // Only the same-runtime installer ran; no token-delivery command can restart this boot.
      expect(compute.exec).toHaveBeenCalledTimes(1);
      expect(vi.mocked(compute.exec).mock.calls[0]![1]).toContain(`/opt/zeros/runtime/${"a".repeat(64)}`);
      expect(vi.mocked(compute.exec).mock.calls[0]![1]).not.toContain("/home/user/.config/zeros/worker-token.next");
      expect(await store.workerRoute(w.id)).toMatchObject({ url: routeUrl, portToken, bootId: boot, workspace: { state: "starting" } });
      expect(await store.workerSession(token, boot) !== null).toBe(true);
      expect(await store.workerSession(token, oldBoot)).toBeNull();
      expect(compute.create).not.toHaveBeenCalled();
      expect(compute.stop).not.toHaveBeenCalled();
    } finally { hello.release(); }
    expect((await response).status).toBe(200);
    expect((await store.get(w.id, creator)).state).toBe("running");
  });

  it("does not let stale token delivery replace a boot whose configuration is in flight", async () => {
    const w = await create();
    await store.defer(w.id, "creating", 0, { boatSandboxId: "bx_fixture" });
    const token = await store.rotateWorkerToken(w.id), boot = randomUUID(), hello = heldHello(w);
    const response = hello.request(token, boot);
    await hello.configuring;
    let replaced: string | null;
    try {
      replaced = await store.rotateWorkerToken(w.id, { state: "creating", sandboxId: "bx_fixture", stopGeneration: "0" });
    } finally { hello.release(); }
    expect((await response).status).toBe(200);
    expect(replaced === null).toBe(true);
    expect(await store.workerSession(token, boot) !== null).toBe(true);
  });

  it.each(["stop", "checkout failure"] as const)("never publishes ready after %s wins during configuration", async change => {
    const w = await create();
    await store.transition(w.id, ["creating"], "starting");
    const token = await store.rotateWorkerToken(w.id), boot = randomUUID(), hello = heldHello(w);
    const response = hello.request(token, boot);
    await hello.configuring;
    try {
      if (change === "stop") await store.requestLifecycle(w.id, creator, "stop");
      else expect(await store.failWorkerCheckout(token, boot)).toBe(true);
    } finally { hello.release(); }
    expect((await response).status).toBe(401);
    expect((await store.get(w.id, creator)).state).toBe(change === "stop" ? "stopping" : "failed");
  });

  it("honors Stop while the first allocated boot is still configuring", async () => {
    const w = await create();
    await store.defer(w.id, "creating", 0, { boatSandboxId: "bx_fixture" });
    const token = await store.rotateWorkerToken(w.id), boot = randomUUID(), hello = heldHello(w);
    const response = hello.request(token, boot); await hello.configuring;
    let stopped;
    try { stopped = await store.requestLifecycle(w.id, creator, "stop"); }
    finally { hello.release(); }
    expect((await response).status).toBe(401);
    expect(stopped).toMatchObject({ moved: true, workspace: { state: "stopping" } });
  });

  it.each(["allocation", "stop generation", "state"])("fences stale lifecycle token delivery after %s changes", async change => {
    const w = await create();
    await store.defer(w.id, "creating", 0, { boatSandboxId: "bx_fixture" });
    const token = await store.rotateWorkerToken(w.id);
    if (change === "allocation") await store.defer(w.id, "creating", 0, { boatSandboxId: "bx_successor" });
    else if (change === "stop generation") await pool.query("UPDATE cloud_v2_workspaces SET stop_generation=stop_generation+1 WHERE id=$1", [w.id]);
    else await store.transition(w.id, ["creating"], "running");
    expect(await store.rotateWorkerToken(w.id, { state: "creating", sandboxId: "bx_fixture", stopGeneration: "0" }) === null).toBe(true);
    expect(await store.beginWorkerHello(token, randomUUID()) !== null).toBe(true);
  });

  it.each(["boot", "access epoch", "login revision"])("refuses final readiness when the %s proof was superseded", async change => {
    const w = await create(), token = await store.rotateWorkerToken(w.id), boot = randomUUID();
    const pending = await store.beginWorkerHello(token, boot); expect(pending).not.toBeNull();
    if (change === "boot") await store.beginWorkerHello(token, randomUUID());
    else if (change === "access epoch") await pool.query("UPDATE cloud_v2_workspaces SET access_epoch=access_epoch+1 WHERE id=$1", [w.id]);
    else await pool.query("UPDATE cloud_v2_workspaces SET login_revision=login_revision+1 WHERE id=$1", [w.id]);
    expect(await store.acceptWorkerHello(token, boot, pending!)).toBeNull();
    expect((await store.get(w.id, creator)).state).toBe("creating");
  });

  it.each(["creating", "starting"] as const)("keeps %s out of prompt dispatch, activity and idle-stop until configuration finishes", async state => {
    const w = await create(), head = "c".repeat(40);
    await store.setBaseCommit(w.id, head);
    if (state === "starting") await store.transition(w.id, ["creating"], "starting");
    const token = await store.rotateWorkerToken(w.id), boot = randomUUID(), hello = heldHello(w);
    const response = hello.request(token, boot); await hello.configuring;
    try {
      const userMessageId = randomUUID();
      const queued = await store.prompts.enqueue(w.id, creator, { chatId: "pending-chat", userMessageId, agentId: "codex",
        model: "gpt-6-luna", effort: "low", prompt: [{ type: "text", text: "fixture" }], startedAt: 1 });
      expect(queued.receipt.workspaceState).toBe(state);
      const activity = (await store.get(w.id, creator)).activeAt;
      await expect(store.prompts.pull(token, boot)).rejects.toMatchObject({ code: "worker_unauthorized" });
      await expect(store.prompts.begin(token, boot, { userMessageId, deliveryId: randomUUID(), dispatchId: randomUUID() }))
        .rejects.toMatchObject({ code: "worker_unauthorized" });
      await store.prompts.wakePending(); await store.markActive(w.id);
      const cutoff = new Date(Date.now() + 60_000);
      expect(await store.idleSince(cutoff)).toEqual([]); await store.stopIdle(w.id, cutoff);
      expect(await store.get(w.id, creator)).toMatchObject({ state, activeAt: activity });
      expect(await store.workerRoute(w.id)).toMatchObject({ bootId: boot, workspace: { state } });
      expect(await store.baseCommit(w.id)).toBe(head);
    } finally { hello.release(); }
    expect((await response).status).toBe(200);
    expect((await store.prompts.pull(token, boot)).prompts).toHaveLength(1);
    expect((await store.get(w.id, creator)).activeAt).not.toBeNull();
  });

  it("admits first connect without GitHub while hello still waits for configuration", async () => {
    const w = await create(), token = await store.rotateWorkerToken(w.id), boot = randomUUID();
    const authorizeSource = vi.fn(async () => { throw new HttpError(503, "github_unavailable", "fixture"); });
    const hello = heldHello(w, authorizeSource);
    const response = hello.request(token, boot);
    await pool.query(`INSERT INTO user_identities (user_id,provider,provider_sub,email_at_link)
      VALUES ($1::uuid,'workos',($1::uuid)::text,'fixture@example.test')`, [creator]);
    const app = new Hono();
    app.use("*", async (c, next) => { c.set("user", { id: creator, accountRevision: 1,
      identity: { provider: "workos", subject: creator }, authentication: { sessionId: null, tokenExpiresAt: null } } as never); await next(); });
    app.onError((error, c) => error instanceof HttpError ? c.json({ error: { code: error.code } }, error.status) : c.json({ error: "internal" }, 500));
    app.route("/", createCloudV2Routes({ store, bridgeBaseUrl: "wss://api.example.test", authorizeSource } as CloudV2RouteDeps));
    try {
      await hello.configuring;
      const connect = await app.request(`/v1/cloud-v2/workspaces/${w.id}/connect?wakePolicy=explicit`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ wake: true }),
      });
      expect(connect.status).toBe(200);
      expect((await store.get(w.id, creator)).state).toBe("creating");
      expect(authorizeSource).not.toHaveBeenCalled();
    } finally { hello.release(); }
    expect((await response).status).toBe(200);
    expect(authorizeSource).not.toHaveBeenCalled();
    expect((await store.get(w.id, creator)).state).toBe("running");
  });

  it("hints waiting relays once, on commit, when a worker hello makes the workspace running", async () => {
    const listener = await pool.connect(), notices: string[] = [];
    try {
      listener.on("notification", notice => { if (notice.channel === "zeros_cloud_v2_ready") notices.push(notice.payload ?? ""); });
      await listener.query("LISTEN zeros_cloud_v2_ready");
      const w = await create(), token = await store.rotateWorkerToken(w.id), boot = randomUUID();
      await store.acceptWorkerHello(token, boot);
      await vi.waitFor(() => expect(notices).toEqual([w.id]));
      expect(await store.acceptWorkerHello(token, boot)).not.toBeNull();
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(notices).toEqual([w.id]);
    } finally { await listener.query("UNLISTEN *").catch(() => {}); listener.release(); }
  });

  it("records a checkout failure after hello and preserves the first failure on an HTTP retry", async () => {
    const w = await create(), token = await store.rotateWorkerToken(w.id), boot = randomUUID();
    await store.acceptWorkerHello(token, boot);
    const report = checkoutFailureApi();
    expect((await report(token, boot)).status).toBe(200);
    const failed = await store.get(w.id, creator);
    expect(failed).toMatchObject({ state: "failed", errorCode: "cloud_source_checkout_failed", repository: w.repository });
    expect(await store.acceptWorkerHello(token, boot)).toBeNull();
    expect((await report(token, boot)).status).toBe(200);
    expect(await store.get(w.id, creator)).toEqual(failed);
  });

  it.each(["new boot", "new wake", "stop", "membership"] as const)("fences checkout failure when %s changes during its session read", async change => {
    const w = await create(), token = await store.rotateWorkerToken(w.id), boot = randomUUID();
    await store.acceptWorkerHello(token, boot);
    const original = store.workerSession.bind(store);
    let changed = false;
    vi.spyOn(store, "workerSession").mockImplementationOnce(async (...args) => {
      const session = await original(...args);
      expect(session).not.toBeNull();
      if (change === "new boot") expect(await store.acceptWorkerHello(token, randomUUID())).not.toBeNull();
      else if (change === "new wake") {
        await store.transition(w.id, ["running"], "stopped");
        expect((await store.requestLifecycle(w.id, creator, "start")).workspace.state).toBe("starting");
      } else if (change === "stop") expect((await store.requestLifecycle(w.id, creator, "stop")).workspace.state).toBe("stopping");
      else await pool.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [org, creator]);
      changed = true;
      return session;
    });
    expect((await checkoutFailureApi()(token, boot)).status).toBe(401);
    expect(changed).toBe(true);
    const current = (await pool.query("SELECT state,error_code FROM cloud_v2_workspaces WHERE id=$1", [w.id])).rows[0];
    expect(current.state).not.toBe("failed");
    expect(current.error_code).toBeNull();
  });

  it("never restores an archive committed while explicit connect is awaiting the workspace read", async () => {
    const workspace = await create();
    await store.transition(workspace.id, ["creating"], "stopped");
    let release!: () => void, authorizing = false;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const read = store.get.bind(store);
    vi.spyOn(store, "get").mockImplementationOnce(async (...args) => {
      const result = await read(...args);
      authorizing = true; await gate;
      return result;
    });
    await pool.query(`INSERT INTO user_identities (user_id, provider, provider_sub, email_at_link)
      VALUES ($1::uuid, 'workos', ($1::uuid)::text, 'fixture@example.test')`, [creator]);
    const app = new Hono();
    app.use("*", async (c, next) => { c.set("user", { id: creator, accountRevision: 1,
      identity: { provider: "workos", subject: creator }, authentication: { sessionId: null, tokenExpiresAt: null } } as never); await next(); });
    app.onError((error, c) => error instanceof HttpError ? c.json({ error: { code: error.code } }, error.status) : c.json({ error: "internal" }, 500));
    app.route("/", createCloudV2Routes({ store, bridgeBaseUrl: "wss://api.example.test" } as CloudV2RouteDeps));
    const connecting = app.request(`/v1/cloud-v2/workspaces/${workspace.id}/connect?wakePolicy=explicit`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ wake: true }),
    });
    try {
      await vi.waitFor(() => expect(authorizing).toBe(true));
      expect((await store.requestLifecycle(workspace.id, creator, "archive")).workspace.archivedAt).not.toBeNull();
    } finally { release(); }
    expect((await connecting).status).toBe(409);
    expect(await store.get(workspace.id, creator)).toMatchObject({ state: "stopped", archivedAt: expect.any(String) });
    expect((await pool.query("SELECT count(*)::int AS n FROM cloud_v2_tokens WHERE workspace_id=$1 AND kind='connect'", [workspace.id])).rows[0].n).toBe(0);
  });

  it("normally stops a busy machine at the twelve-hour person activity cap", async () => {
    const w = await create();
    await store.transition(w.id, ["creating"], "running");
    const cutoff = new Date(Date.now() - CLOUD_V2_IDLE_STOP_MS);
    await pool.query("UPDATE cloud_v2_workspaces SET running_at=now()-interval '11 hours' WHERE id=$1", [w.id]);
    expect((await store.idleSince(cutoff)).map(row => row.id)).not.toContain(w.id);
    const userMessageId = randomUUID();
    await store.prompts.enqueue(w.id, creator, { chatId: "busy-chat", userMessageId, agentId: "codex",
      model: "gpt-6-luna", effort: "low", prompt: [{ type: "text", text: "fixture" }], startedAt: Date.now() });
    await pool.query(`UPDATE cloud_v2_workspaces
      SET running_at=now()-interval '13 hours', machine_person_activity_at=now()-interval '12 hours 1 second' WHERE id=$1`, [w.id]);
    await store.markActive(w.id);
    expect((await store.idleSince(cutoff)).map(row => row.id)).toContain(w.id);
    await store.stopIdle(w.id, cutoff);
    expect(await store.get(w.id, creator)).toMatchObject({ state: "stopping", archivedAt: null });
    expect((await pool.query("SELECT cancel_requested FROM cloud_v2_prompt_outbox WHERE workspace_id=$1 AND user_message_id=$2",
      [w.id, userMessageId])).rows).toEqual([{ cancel_requested: true }]);
  });

  it("gives existing creating, starting, and running machines twelve hours of deployment grace", async () => {
    const workspaces = await Promise.all([create(), create(), create(), create()]);
    const states = ["creating", "starting", "running", "stopped"];
    for (const [index, w] of workspaces.entries()) {
      await pool.query("UPDATE cloud_v2_workspaces SET state=$2, running_at=now()-interval '13 hours' WHERE id=$1",
        [w.id, states[index]]);
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // A later trigger watches the column, so it goes first in this rolled-back rewind to before 0278.
      await client.query("DROP TRIGGER cloud_first_person_activity ON cloud_v2_workspaces");
      await client.query("ALTER TABLE cloud_v2_workspaces DROP COLUMN machine_person_activity_at");
      await client.query(readFileSync(new URL("../../migrations/0278_cloud_v2_machine_person_activity.sql", import.meta.url), "utf8"));
      const { rows } = await client.query(`SELECT state, machine_person_activity_at = now() AS fresh
        FROM cloud_v2_workspaces WHERE id=ANY($1::uuid[]) ORDER BY state`, [workspaces.map(w => w.id)]);
      expect(rows).toEqual([
        { state: "creating", fresh: true }, { state: "running", fresh: true },
        { state: "starting", fresh: true }, { state: "stopped", fresh: null },
      ]);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("rechecks the cap after trusted relay activity and ignores worker activity headers", async () => {
    const w = await create(), token = await store.rotateWorkerToken(w.id), boot = randomUUID();
    await store.acceptWorkerHello(token, boot);
    await pool.query("UPDATE cloud_v2_workspaces SET running_at=now()-interval '13 hours' WHERE id=$1", [w.id]);
    const cutoff = new Date(Date.now() - CLOUD_V2_IDLE_STOP_MS);
    const app = new Hono();
    app.onError((error, c) => error instanceof HttpError ? c.json({ error: { code: error.code } }, error.status) : c.json({ error: "internal" }, 500));
    app.route("/", createCloudV2WorkerRoutes({ store, runtimeSha256: "a".repeat(64),
      config: async () => { throw new Error("unused"); }, githubToken: async () => { throw new Error("unused"); } }));
    const report = (idle: boolean, time?: number) => app.request("/v2/cloud/worker/activity", { method: "POST", headers: {
      authorization: `Bearer ${token}`, "x-zeros-worker-boot": boot, "content-type": "application/json",
      ...(time === undefined ? {} : { "x-zeros-person-activity-at": String(time) }),
    }, body: JSON.stringify({ idle }) });
    expect((await report(false)).status).toBe(200);
    expect((await store.idleSince(cutoff)).map(row => row.id)).toContain(w.id);
    const readClock = async () => (await pool.query("SELECT machine_person_activity_at FROM cloud_v2_workspaces WHERE id=$1", [w.id])).rows[0].machine_person_activity_at;
    expect((await report(true, Date.now())).status).toBe(200);
    expect(await readClock()).toBeNull();
    expect((await store.idleSince(cutoff)).map(row => row.id)).toContain(w.id);
    await store.markMachinePersonActivity(w.id, (await store.accessEpoch(w.id))!);
    const typedAt = await readClock();
    expect(typedAt).toBeInstanceOf(Date);
    await store.stopIdle(w.id, cutoff);
    expect((await store.get(w.id, creator)).state).toBe("running");

    await store.acceptWorkerHello(token, randomUUID());
    expect((await report(true, Date.now())).status).toBe(401);
    expect(await readClock()).toEqual(typedAt);
  });

  it("uses the control plane's client and prompt activity with a worker that sends only busy or idle", async () => {
    const w = await create();
    await store.transition(w.id, ["creating"], "running");
    const cutoff = new Date(Date.now() - CLOUD_V2_IDLE_STOP_MS);
    const capped = async () => (await store.idleSince(cutoff)).some(row => row.id === w.id);
    await pool.query("UPDATE cloud_v2_workspaces SET running_at=now()-interval '13 hours' WHERE id=$1", [w.id]);
    expect(await capped()).toBe(true);
    await store.markMachinePersonActivity(w.id, (await store.accessEpoch(w.id))!);
    expect(await capped()).toBe(false);

    await pool.query("UPDATE cloud_v2_workspaces SET machine_person_activity_at=NULL WHERE id=$1", [w.id]);
    expect(await capped()).toBe(true);
    await store.prompts.enqueue(w.id, creator, { chatId: "wake-chat", userMessageId: randomUUID(), agentId: "codex",
      model: "gpt-6-luna", effort: "low", prompt: [{ type: "text", text: "fixture" }], startedAt: Date.now() });
    expect(await capped()).toBe(false);
    expect((await pool.query("SELECT machine_person_activity_at FROM cloud_v2_workspaces WHERE id=$1", [w.id])).rows[0].machine_person_activity_at).toBeInstanceOf(Date);
  });

  it.each([false, true])("records real worker activity through a GitHub outage before an idle-stop race (outbox=%s)", async promptOutbox => {
    const w = await create(), token = await store.rotateWorkerToken(w.id), boot = randomUUID();
    await store.acceptWorkerHello(token, boot);
    await pool.query("UPDATE cloud_v2_workspaces SET active_at=clock_timestamp()-interval '11 minutes' WHERE id=$1", [w.id]);
    const cutoff = new Date(Date.now() - 10 * 60_000);
    expect((await store.idleSince(cutoff)).map(row => row.id)).toContain(w.id);
    const authorizeSource = vi.fn(async () => { throw new HttpError(503, "github_unavailable", "unavailable"); });
    const app = createCloudV2WorkerRoutes({ store, authorizeSource, continueSource: async () => { throw new HttpError(503, "github_unavailable", "unavailable"); },
      runtimeSha256: "a".repeat(64), promptOutbox, config: async () => { throw new Error("unused"); }, githubToken: async () => { throw new Error("unused"); } });
    const response = await app.request("/v2/cloud/worker/activity", { method: "POST", headers: {
      authorization: `Bearer ${token}`, "x-zeros-worker-boot": boot, "content-type": "application/json",
    }, body: JSON.stringify({ idle: false }) });
    expect(response.status).toBe(200);
    await store.stopIdle(w.id, cutoff);
    expect((await store.get(w.id, creator)).state).toBe("running");
    expect((await store.idleSince(cutoff)).map(row => row.id)).not.toContain(w.id);
    expect(authorizeSource).not.toHaveBeenCalled();
  });

  it("excludes in-flight workspaces before applying the claim limit even when their lease has expired", async () => {
    const first = await create(), second = await create();
    expect((await store.claimPending(1, 0, [first.id])).map(row => row.id)).toEqual([second.id]);
    expect((await store.claimPending(4, 0, [first.id, second.id]))).toEqual([]);
    expect((await store.claimPending(1, 0)).map(row => row.id)).toEqual([first.id]);
  });

  it("returns hello latency from the state entry exactly once, retaining the first boot deadline", async () => {
    const w = await create(), token = await store.rotateWorkerToken(w.id), bootId = randomUUID();
    await pool.query("UPDATE cloud_v2_workspaces SET updated_at=clock_timestamp()-interval '5 seconds' WHERE id=$1", [w.id]);
    const hello = await store.acceptWorkerHello(token, bootId);
    expect(hello?.helloTiming?.state).toBe("creating");
    expect(hello?.helloTiming?.durationMs).toBeGreaterThanOrEqual(5000);
    expect(hello?.helloTiming?.durationMs).toBeLessThan(10_000);
    expect((await store.acceptWorkerHello(token, bootId))?.helloTiming).toBeUndefined();
  });

  it("renews only due running leases and fences the result by sandbox and lifecycle state", async () => {
    const a = await create(), b = await create();
    await store.transition(a.id, ["creating"], "running", { boatSandboxId: "bx_first" });
    await store.transition(b.id, ["creating"], "running", { boatSandboxId: "bx_other" });
    const due = new Date(Date.now() - 13 * 60 * 60_000), recent = new Date();
    expect(await store.markLeaseRenewed(a.id, "bx_first", due)).toBe(true);
    expect(await store.markLeaseRenewed(b.id, "bx_other", recent)).toBe(true);
    expect((await store.leasesDue(new Date(Date.now() - 12 * 60 * 60_000), 4)).map(w => w.id)).toEqual([a.id]);
    expect(await store.markLeaseRenewed(a.id, "bx_replaced", recent)).toBe(false);
    await store.transition(a.id, ["running"], "stopping");
    expect(await store.markLeaseRenewed(a.id, "bx_first", recent)).toBe(false);
    expect(await store.leasesDue(recent, 4)).toEqual([]);
    expect(await store.get(a.id, creator)).not.toHaveProperty("leaseRenewedAt");
  });

  const attemptRequest = () => { const attempt = randomUUID(); return { attempt, name: `zeros-alpha-ws-r${attempt.slice(0, 8)}`, env: { CLOUD_V2_RUNTIME_SHA256: "0".repeat(64) } }; };
  let request = attemptRequest();
  const checkpoint = (workspaceId: string, bytes = 4096) =>
    ({ object: `cloud-v2/checkpoints/${workspaceId}/${randomUUID()}.zck`, key: { version: 1, sealed: true }, sha256: "a".repeat(64), bytes });

  const generation = async (id: string) => (await pool.query<{ g: string }>("SELECT stop_generation::text AS g FROM cloud_v2_workspaces WHERE id=$1", [id])).rows[0]!.g;
  const save = async (id: string, sandboxId: string, value: ReturnType<typeof checkpoint>) => store.saveCheckpoint(id, sandboxId, await generation(id), value);

  async function stopping(sandboxId: string) {
    const w = await create();
    await store.transition(w.id, ["creating"], "running", { boatSandboxId: sandboxId });
    await store.transition(w.id, ["running"], "stopping");
    return w;
  }

  async function activeComputer(snapshot = `zeros-alpha-${org.replace(/-/g, "").slice(0, 12)}-v1`) {
    const buildId = randomUUID();
    await pool.query(`INSERT INTO cloud_v2_computer_builds(id,org_id,version,recipe,state,builder_sandbox_id,snapshot_id,created_by,source_policy_version)
      VALUES($1,$2,1,'{}','succeeded','bx_33333333',$3,$4,2)`, [buildId, org, snapshot, creator]);
    await pool.query("INSERT INTO cloud_v2_computers(org_id,active_build_id,snapshot_name) VALUES($1,$2,$3)", [org, buildId, snapshot]);
    return { buildId, snapshot };
  }

  it("records a checkpoint only for the stop still stopping that VM, and returns the one it replaced", async () => {
    const w = await stopping("bx_first"), first = checkpoint(w.id), second = checkpoint(w.id, 8192);
    expect(await save(w.id, "bx_other", first)).toBe(false);
    expect(await save(w.id, "bx_first", first)).toEqual({ replaced: null });
    expect(await save(w.id, "bx_first", second)).toEqual({ replaced: first.object });
    await store.checkpointFailed(w.id, "bx_first", await generation(w.id), "checkpoint_too_large");
    const claimed = (await store.claimPending(4, 0)).find(row => row.id === w.id)!;
    expect(claimed.checkpoint).toEqual({ ...second, savedAt: expect.any(String), stopGeneration: claimed.stopGeneration });
    expect((await pool.query("SELECT checkpoint_error FROM cloud_v2_workspaces WHERE id=$1", [w.id])).rows[0].checkpoint_error).toBe("checkpoint_too_large");
    // Internal metadata never reaches the public document.
    const document = await store.get(w.id, creator);
    for (const field of ["checkpoint", "restorePending", "baseCommit"]) expect(document).not.toHaveProperty(field);
    await store.transition(w.id, ["stopping"], "stopped");
    expect(await save(w.id, "bx_first", checkpoint(w.id))).toBe(false);
    // A stored key and digest only ever describe a complete checkpoint.
    await expect(pool.query("UPDATE cloud_v2_workspaces SET checkpoint_key=NULL WHERE id=$1", [w.id])).rejects.toThrow(/cloud_v2_checkpoint_complete/);
    await expect(pool.query("UPDATE cloud_v2_workspaces SET checkpoint_object='cloud-v2/checkpoints/../x.zck' WHERE id=$1", [w.id])).rejects.toThrow();
  });

  it("refuses a legacy shared image for both workspace creation and checkpoint restore", async () => {
    const image = await activeComputer();
    await pool.query("UPDATE cloud_v2_computer_builds SET source_policy_version=1 WHERE id=$1", [image.buildId]);
    expect(await store.activeComputer(org)).toBeNull();
    await expect(store.createWorkspace({ id: randomUUID(), organizationId: org, creatorUserId: creator,
      name: "Blocked", repository: "withso/zeros", branch: "work", baseBranch: "main", computerBuildId: image.buildId }))
      .rejects.toMatchObject({ code: "cloud_computer_changed" });
    const w = await stopping("bx_legacy");
    const saved = checkpoint(w.id);
    await save(w.id, "bx_legacy", saved);
    await store.transition(w.id, ["stopping"], "stopped");
    await store.transition(w.id, ["stopped"], "starting");
    expect(await store.beginRestore(w.id, "bx_legacy", attemptRequest())).toBe("no_computer");
    expect((await pool.query("SELECT checkpoint_object,source_repositories FROM cloud_v2_workspaces WHERE id=$1", [w.id])).rows[0])
      .toEqual({ checkpoint_object: saved.object, source_repositories: ["withso/zeros"] });
  });

  it("admits only one ordinary workspace for a Dev fixture receipt and restores it without a Computer", async () => {
    const input = { organizationId: org, creatorUserId: creator, name: "Dev fixture",
      repository: "zeros-dev-tester-1/zd-fixture-1", branch: `zd-ghfix001-${"a".repeat(32)}`, baseBranch: "main",
      computerBuildId: null, sourceRepositoryId: "19", devFixture: true as const };
    const results = await Promise.allSettled([1, 2].map(() => store.createWorkspace({ ...input, id: randomUUID() })));
    const workspaces = results.flatMap(result => result.status === "fulfilled" ? [result.value] : []);
    expect(workspaces).toHaveLength(1);
    const refused = results.find(result => result.status === "rejected");
    expect(refused?.reason).toMatchObject({ code: "idempotency_conflict" });
    const w = workspaces[0]!;
    await store.transition(w.id, ["creating"], "running", { boatSandboxId: "bx_fixture" });
    await store.transition(w.id, ["running"], "stopping");
    await save(w.id, "bx_fixture", checkpoint(w.id));
    await store.transition(w.id, ["stopping"], "stopped");
    await store.transition(w.id, ["stopped"], "starting");
    const request = attemptRequest();
    expect(await store.beginRestore(w.id, "bx_fixture", { ...request, stockFixture: true }))
      .toMatchObject({ attempt: request.attempt, create: { from: null, name: request.name, env: request.env } });
  });

  function fixtureRoute({ promptOutbox = true, broker = true, actor = creator } = {}) {
    const repository = "zeros-dev-tester-1/zd-fixture-1", branch = `zd-ghfix002-${"b".repeat(32)}`;
    const receipt = { repository, branch, baseBranch: "main", repositoryId: 19 };
    const prepare = vi.fn(async () => receipt);
    const app = new Hono();
    app.use("*", async (c, next) => { c.set("user", { id: actor } as never); await next(); });
    app.onError((error, c) => {
      if (error instanceof HttpError) return c.json({ code: error.code }, error.status);
      throw error;
    });
    app.route("/", createCloudV2Routes({
      store, bridgeBaseUrl: "wss://api.example.test", computers: { requireMember: vi.fn() }, promptOutbox,
      devGithub: broker ? { prepare, isFixtureRepository: (name: string) => name === repository } : undefined,
      authorizeSource: vi.fn(),
    } as unknown as CloudV2RouteDeps));
    const post = (key?: string, peer?: string, repo = repository) => app.request("/v1/cloud-v2/workspaces", {
      method: "POST", headers: { "content-type": "application/json", ...(key && { "Idempotency-Key": key }), authorization: "Bearer synthetic" },
      body: JSON.stringify({ organizationId: org, repository: repo, name: peer ? "Target" : "Source", devFixturePeerOf: peer }),
    });
    return { post, receipt, prepare, branch };
  }

  it("limits a fixture peer request to keyed creation on an opted-in Dev fixture", async () => {
    const { post, prepare } = fixtureRoute();
    const id = randomUUID();
    expect((await fixtureRoute({ promptOutbox: false }).post("peer", id)).status).toBe(400);
    expect((await fixtureRoute({ broker: false }).post("peer", id)).status).toBe(400);
    expect((await post(undefined, id)).status).toBe(400);
    expect((await post("peer", id, "example/project")).status).toBe(400);
    expect(prepare).not.toHaveBeenCalled();
  });

  it("allows one explicitly paired Dev fixture workspace and replays its receipt without allocating another VM", async () => {
    const { post, receipt, prepare, branch } = fixtureRoute();
    const source = await post("source");
    expect(source.status).toBe(201);
    const first = (await source.json()).workspace.id;
    expect((await post("source", first)).status).toBe(409);
    expect((await post("unknown", randomUUID())).status).toBe(409);
    expect((await fixtureRoute({ actor: member }).post("foreign", first)).status).toBe(409);
    prepare.mockResolvedValueOnce({ ...receipt, repositoryId: 20 });
    expect((await post("changed", first)).status).toBe(409);
    const attempts = await Promise.all(["target-a", "target-b"].map(key => post(key, first)));
    expect(attempts.map(r => r.status).sort()).toEqual([201, 409]);
    const winner = attempts.findIndex(r => r.status === 201);
    const second = (await attempts[winner]!.json()).workspace.id;
    expect(second).not.toBe(first);
    const retry = await post(winner === 0 ? "target-a" : "target-b", first);
    expect(retry.status).toBe(201);
    expect((await retry.json()).workspace.id).toBe(second);
    expect((await post("third", second)).status).toBe(409);
    await pool.query("UPDATE cloud_v2_workspaces SET state='deleted' WHERE id=$1", [second]);
    expect((await post("replacement", first)).status).toBe(409);
    const rows = await pool.query("SELECT id,branch FROM cloud_v2_workspaces WHERE org_id=$1", [org]);
    expect(rows.rows).toHaveLength(2);
    expect(rows.rows).toEqual(expect.arrayContaining([{ id: first, branch }, { id: second, branch }]));
  });

  it("refuses a late save from an earlier stop, so it can never replace a newer checkpoint", async () => {
    const w = await stopping("bx_gen"), first = await generation(w.id);
    // Stop 1's save is held; its retry completes the stop without it.
    await store.transition(w.id, ["stopping"], "stopped");
    await store.transition(w.id, ["stopped"], "starting");
    await store.transition(w.id, ["starting"], "running");
    // Stop 2, through the idle path, saves B.
    await pool.query("UPDATE cloud_v2_workspaces SET active_at=clock_timestamp()-interval '1 hour' WHERE id=$1", [w.id]);
    await store.stopIdle(w.id, new Date());
    const second = await generation(w.id);
    expect(BigInt(second)).toBe(BigInt(first) + 1n);
    const b = checkpoint(w.id);
    expect(await store.saveCheckpoint(w.id, "bx_gen", second, b)).toEqual({ replaced: null });
    // Stop 1's held save arrives while stop 2 is still stopping.
    expect(await store.saveCheckpoint(w.id, "bx_gen", first, checkpoint(w.id))).toBe(false);
    expect(await store.checkpointUpload(w.id, "bx_gen", first, checkpoint(w.id).object, new Date(Date.now() + 60_000))).toBe(false);
    expect((await store.claimPending(4, 0)).find(row => row.id === w.id)?.checkpoint?.object).toBe(b.object);
    // An archive during the stop changes the document's time, not the stop.
    await store.requestLifecycle(w.id, creator, "archive");
    expect(await generation(w.id)).toBe(second);
    // The earlier stop can neither keep the VM's stop nor complete this one.
    expect(await store.stopCurrent(w.id, first)).toBe(false);
    expect(await store.stopCurrent(w.id, second)).toBe(true);
    expect(await store.transition(w.id, ["stopping"], "stopped", { stopGeneration: first })).toBeNull();
    expect(await store.transition(w.id, ["stopping"], "stopped", { stopGeneration: second })).toMatchObject({ state: "stopped" });
  });

  it("revokes a worker only when its own stop completes, never a worker a newer wake started", async () => {
    const w = await stopping("bx_revoke"), stop = await generation(w.id);
    // The stop's retry completes it; the workspace wakes and its new worker connects.
    await store.transition(w.id, ["stopping"], "stopped", { stopGeneration: stop, revoke: true });
    await store.transition(w.id, ["stopped"], "starting");
    const fresh = await store.rotateWorkerToken(w.id), boot = randomUUID();
    expect(await store.acceptWorkerHello(fresh, boot)).toMatchObject({ state: "running" });
    // The original stop's held reply finally completes: it moves nothing and revokes nothing.
    expect(await store.transition(w.id, ["stopping"], "stopped", { stopGeneration: stop, revoke: true })).toBeNull();
    expect(await store.workerSession(fresh, boot)).not.toBeNull();
    // A backoff from that stop cannot reschedule a newer one either.
    await store.transition(w.id, ["running"], "stopping");
    await store.defer(w.id, "stopping", 60_000, { failure: true, stopGeneration: stop });
    expect((await pool.query("SELECT next_attempt_at FROM cloud_v2_workspaces WHERE id=$1", [w.id])).rows[0].next_attempt_at).toBeNull();
  });

  it("restores only a starting workspace with a checkpoint, pinning the active Cloud Computer against cleanup", async () => {
    const w = await stopping("bx_lost");
    await save(w.id, "bx_lost", checkpoint(w.id));
    await store.transition(w.id, ["stopping"], "stopped");
    const stoppedAt = async () => (await pool.query("SELECT stopped_at FROM cloud_v2_workspaces WHERE id=$1", [w.id])).rows[0].stopped_at;
    const stop = await stoppedAt();
    expect(stop).toBeInstanceOf(Date);
    expect(await store.beginRestore(w.id, "bx_lost", request = attemptRequest())).toBeNull();
    await store.transition(w.id, ["stopped"], "starting");
    expect(await store.beginRestore(w.id, "bx_lost", request = attemptRequest())).toBe("no_computer");
    const computer = await activeComputer();
    expect(await store.beginRestore(w.id, "bx_other", request = attemptRequest())).toBeNull();
    const begun = await store.beginRestore(w.id, "bx_lost", request = attemptRequest());
    const { attempt: _attempt, ...requested } = request;
    expect(begun).toEqual({ attempt: request.attempt, create: { from: computer.snapshot, ...requested, requestedAt: expect.any(String) } });
    const pending = (await store.claimPending(4, 0)).find(row => row.id === w.id)!;
    expect(pending).toMatchObject({ restorePending: true, boatSandboxId: null, computerBuildId: computer.buildId,
      restoreAttempt: request.attempt, restoreCreate: { from: computer.snapshot, name: request.name, env: request.env } });
    // Cleanup sees the pin until the replacement exists.
    const { CloudV2Computers } = await import("./computer.js");
    const computers = new CloudV2Computers(pool);
    await pool.query("UPDATE cloud_v2_computers SET active_build_id=NULL WHERE org_id=$1", [org]);
    expect((await computers.resources(computer.buildId))?.pinned).toBe(true);
    // A late reply from another attempt cannot take this attempt's slot.
    expect(await store.replaceSandbox(w.id, randomUUID(), "bx_late", new Date())).toBeNull();
    expect(await store.replaceSandbox(w.id, request.attempt, "bx_new1", new Date())).toBe("starting");
    expect((await computers.resources(computer.buildId))?.pinned).toBe(false);
    expect(await store.replaceSandbox(w.id, request.attempt, "bx_new2", new Date())).toBeNull();
    expect(await store.finishRestore(w.id, "bx_other")).toBe(false);
    expect(await store.finishRestore(w.id, "bx_new1")).toBe(true);
    expect(await stoppedAt()).toEqual(stop);
    expect((await store.claimPending(4, 0)).find(row => row.id === w.id)).toMatchObject({ restorePending: false, boatSandboxId: "bx_new1" });
  });

  it("keeps a replacement findable when a stop or deletion wins the race, and forgets the checkpoint once deleted", async () => {
    await activeComputer();
    const w = await stopping("bx_lost");
    const original = checkpoint(w.id);
    await save(w.id, "bx_lost", original);
    await store.transition(w.id, ["stopping"], "stopped");
    await store.transition(w.id, ["stopped"], "starting");
    expect(await store.beginRestore(w.id, "bx_lost", request = attemptRequest())).toMatchObject({ attempt: request.attempt, create: { from: expect.any(String) } });
    await store.transition(w.id, ["starting"], "deleting");
    expect(await store.replaceSandbox(w.id, request.attempt, "bx_new1", new Date())).toBe("deleting");
    expect((await store.claimPending(4, 0)).find(row => row.id === w.id)).toMatchObject({ state: "deleting", boatSandboxId: "bx_new1", restorePending: true });
    // A replacement that never received the checkpoint can never replace it.
    expect(await save(w.id, "bx_new1", checkpoint(w.id))).toBe(false);
    const read = async () => (await pool.query("SELECT checkpoint_object, checkpoint_key, restore_pending FROM cloud_v2_workspaces WHERE id=$1", [w.id])).rows[0];
    expect(await store.transition(w.id, ["deleting"], "deleted")).toBeNull();
    expect(await read()).toEqual({ checkpoint_object: original.object, checkpoint_key: original.key, restore_pending: true });
    expect(await store.keptMachinesForDeletion(w.id)).toEqual(["bx_lost"]);
    await store.keptMachineRemoved(w.id, "bx_lost");
    await store.transition(w.id, ["deleting"], "deleted");
    expect(await read()).toEqual({ checkpoint_object: null, checkpoint_key: null, restore_pending: false });
  });

  it("records the base commit once while creating and serves it to the first worker's configuration", async () => {
    const w = await create(), head = "c".repeat(40);
    await store.setBaseCommit(w.id, "not-a-commit");
    expect(await store.baseCommit(w.id)).toBeNull();
    await store.setBaseCommit(w.id, head);
    await store.setBaseCommit(w.id, "d".repeat(40));
    expect(await store.baseCommit(w.id)).toBe(head);
    expect((await store.claimPending(4, 0)).find(row => row.id === w.id)?.baseCommit).toBe(head);
    // Initial retries retain the pin until a checkpoint confirms the branch.
    await store.defer(w.id, "creating", 0, { boatSandboxId: "bx_base" });
    expect(await store.acceptWorkerHello(await store.rotateWorkerToken(w.id), randomUUID())).toMatchObject({ state: "running" });
    expect(await store.baseCommit(w.id)).toBe(head);
    await store.setBaseCommit(w.id, "e".repeat(40));
    expect(await store.baseCommit(w.id)).toBe(head);
    // A restored workspace's branch already exists; the creation-time pin is never offered again.
    await store.transition(w.id, ["running"], "stopping");
    await save(w.id, "bx_base", checkpoint(w.id));
    await store.transition(w.id, ["stopping"], "stopped");
    await store.transition(w.id, ["stopped"], "starting");
    await store.transition(w.id, ["starting"], "running");
    expect(await store.baseCommit(w.id)).toBeNull();
  });

  it("restores with a new attempt identity each time, and keeps its recorded request through build cleanup", async () => {
    const computer = await activeComputer();
    const w = await stopping("bx_lost");
    await save(w.id, "bx_lost", checkpoint(w.id));
    await store.transition(w.id, ["stopping"], "stopped");
    await store.transition(w.id, ["stopped"], "starting");
    const first = await store.beginRestore(w.id, "bx_lost", request = attemptRequest());
    if (!first || first === "no_computer") throw new Error("restore did not begin");
    expect(first.attempt).toBe(request.attempt);
    expect((await store.claimPending(4, 0)).find(row => row.id === w.id)?.restoreAttempt).toBe(first.attempt);
    expect(await store.replaceSandbox(w.id, first.attempt, "bx_first", new Date())).toBe("starting");
    // The replacement is lost as well: a second restore never reuses the first's identity.
    const second = await store.beginRestore(w.id, "bx_first", request = attemptRequest());
    if (!second || second === "no_computer") throw new Error("second restore did not begin");
    expect(second.attempt).not.toBe(first.attempt);
    // Organization deletion asks for cleanup: the recorded request still names the
    // pinned snapshot, which cleanup keeps while the replacement is unknown.
    await pool.query("UPDATE cloud_v2_computer_builds SET cleanup_requested_at=clock_timestamp() WHERE id=$1", [computer.buildId]);
    const pending = (await store.claimPending(4, 0)).find(row => row.id === w.id)!;
    expect(pending).toMatchObject({ restorePending: true, boatSandboxId: null, restoreAttempt: second.attempt, restoreCreate: { from: computer.snapshot, name: request.name } });
    const { CloudV2Computers } = await import("./computer.js");
    expect((await new CloudV2Computers(pool).resources(computer.buildId))?.pinned).toBe(true);
    // The replacement has its own boot deadline once the checkpoint is on it.
    await pool.query("UPDATE cloud_v2_workspaces SET updated_at=clock_timestamp()-interval '20 minutes' WHERE id=$1", [w.id]);
    expect(await store.replaceSandbox(w.id, second.attempt, "bx_second", new Date())).toBe("starting");
    expect(await store.finishRestore(w.id, "bx_second")).toBe(true);
    const restarted = (await store.claimPending(4, 0)).find(row => row.id === w.id)!;
    expect(Date.now() - Date.parse(restarted.updatedAt)).toBeLessThan(60_000);
  });

  it("admits an upload only while its stop owns the VM, and settling one keeps another's horizon", async () => {
    const w = await stopping("bx_upload"), a = checkpoint(w.id).object, b = checkpoint(w.id).object;
    const early = new Date(Date.now() + 25 * 60_000), later = new Date(early.getTime() + 60_000);
    expect(await store.checkpointUpload(w.id, "bx_other", await generation(w.id), a, early)).toBe(false);
    expect(await store.checkpointUpload(w.id, "bx_upload", await generation(w.id), a, early)).toBe(true);
    expect(await store.checkpointUpload(w.id, "bx_upload", await generation(w.id), b, later)).toBe(true);
    // B settles first: A's outcome is still unknown, so its horizon stays.
    await store.checkpointUploadDone(w.id, b);
    expect((await store.claimPending(4, 0)).find(row => row.id === w.id)?.checkpointUploadUntil).toBe(early.toISOString());
    expect(await store.checkpointUploadHorizon(w.id)).toBe(early.toISOString());
    await store.checkpointUploadDone(w.id, a);
    expect((await store.claimPending(4, 0)).find(row => row.id === w.id)?.checkpointUploadUntil).toBeNull();
    // An expired entry is dropped when the next is recorded; deletion never admits one.
    await pool.query(`UPDATE cloud_v2_workspaces SET checkpoint_uploads=jsonb_build_object('gone', clock_timestamp()-interval '1 minute') WHERE id=$1`, [w.id]);
    expect(await store.checkpointUpload(w.id, "bx_upload", await generation(w.id), a, early)).toBe(true);
    expect((await pool.query("SELECT checkpoint_uploads FROM cloud_v2_workspaces WHERE id=$1", [w.id])).rows[0].checkpoint_uploads).not.toHaveProperty("gone");
    await store.transition(w.id, ["stopping"], "deleting");
    expect(await store.checkpointUpload(w.id, "bx_upload", await generation(w.id), b, later)).toBe(false);
  });

  it.each(["creator", "relay"] as const)("fences the suspended process before a %s wake can race runtime installation", async source => {
    const w = await create(), oldToken = await store.rotateWorkerToken(w.id), oldBoot = randomUUID();
    await store.acceptWorkerHello(oldToken, oldBoot);
    await store.transition(w.id, ["running"], "stopped");
    if (source === "creator") await store.requestLifecycle(w.id, creator, "start");
    else await store.transition(w.id, ["stopped"], "starting");
    // Boat can restart the old service immediately on resume, before hostPort
    // and token delivery. Its old hello must not mark the workspace ready.
    expect(await store.acceptWorkerHello(oldToken, randomUUID())).toBeNull();
    expect(await store.workerSession(oldToken, oldBoot)).toBeNull();
    expect((await store.get(w.id, creator)).state).toBe("starting");
    expect((await store.workerRoute(w.id))?.bootId).toBeNull();
    const freshToken = await store.rotateWorkerToken(w.id);
    expect(await store.acceptWorkerHello(freshToken, randomUUID())).toMatchObject({ state: "running" });
  });

  it("revokes the stopped worker credential while retaining mirrored history", async () => {
    const w = await create(), token = await store.rotateWorkerToken(w.id);
    await store.acceptWorkerHello(token, randomUUID());
    await store.writeHistory(w.id, { chats: [{ id: "retained" }] });
    await store.revoke(w.id, false);
    expect(await store.byWorkerToken(token)).toBeNull();
    expect((await store.listChats(w.id)).chats).toEqual([{ id: "retained" }]);
  });

  it("replaces a route asked for again only while the workspace runs on that machine", async () => {
    const w = await create(), token = await store.rotateWorkerToken(w.id);
    await store.defer(w.id, "creating", 0, { boatSandboxId: "bx_test" });
    await store.setWorkerRoute(w.id, "bx_test", "https://fixture-41783.on.boat.dev", { encrypted: 1 });
    expect(await store.replaceWorkerRoute(w.id, "bx_test", "https://other-41783.on.boat.dev", { encrypted: 2 })).toBe(false);
    await store.acceptWorkerHello(token, randomUUID());
    expect(await store.replaceWorkerRoute(w.id, "bx_other", "https://other-41783.on.boat.dev", { encrypted: 2 })).toBe(false);
    expect(await store.replaceWorkerRoute(w.id, "bx_test", "https://other-41783.on.boat.dev", { encrypted: 2 })).toBe(true);
    expect(await store.workerRoute(w.id)).toMatchObject({ url: "https://other-41783.on.boat.dev", portToken: { encrypted: 2 } });
  });

  it("stores private routing separately and fences ordered history by boot after a lost response", async () => {
    const w = await create(), token = await store.rotateWorkerToken(w.id), bootId = randomUUID();
    await store.defer(w.id, "creating", 0, { boatSandboxId: "bx_test" });
    await store.setWorkerRoute(w.id, "bx_test", "https://fixture-41783.on.boat.dev", { encrypted: true });
    expect(await store.acceptWorkerHello(token, bootId)).toMatchObject({ state: "running" });
    expect(await store.workerRoute(w.id)).toMatchObject({ url: "https://fixture-41783.on.boat.dev", bootId, portToken: { encrypted: true } });
    expect(await store.get(w.id, creator)).not.toHaveProperty("portToken");
    const history = { chats: [{ id: "chat", title: "first" }] };
    await store.writeWorkerHistory(token, bootId, 1, history);
    // A committed response was lost. The same request is acknowledged once;
    // its first-insert ordering and row timestamps are retained.
    const before = await pool.query("SELECT updated_at FROM cloud_v2_chats WHERE workspace_id=$1", [w.id]);
    await store.writeWorkerHistory(token, bootId, 1, history);
    expect((await pool.query("SELECT updated_at FROM cloud_v2_chats WHERE workspace_id=$1", [w.id])).rows).toEqual(before.rows);
    await expect(store.writeWorkerHistory(token, bootId, 3, history)).rejects.toMatchObject({ code: "history_sequence_gap" });
    await expect(store.writeWorkerHistory(token, bootId, 1, { chats: [{ id: "other" }] })).rejects.toMatchObject({ code: "history_sequence_conflict" });
    const nextBoot = randomUUID();
    await store.acceptWorkerHello(token, nextBoot);
    await expect(store.writeWorkerHistory(token, bootId, 2, history)).rejects.toMatchObject({ code: "worker_boot_changed" });
    await store.writeWorkerHistory(token, nextBoot, 1, { chats: [{ id: "chat", title: "second" }] });
    expect((await store.listChats(w.id)).chats).toMatchObject([{ id: "chat", title: "second" }]);
  });

  it("creates a workspace only its creator can read, and returns the worker token once", async () => {
    const workspace = await create();
    expect(workspace.state).toBe("creating");
    const workerToken = await store.rotateWorkerToken(workspace.id);
    expect(workerToken).toMatch(/^zw2w_/);
    expect((await store.get(workspace.id, creator)).id).toBe(workspace.id);
    await expect(store.get(workspace.id, member)).rejects.toMatchObject({ status: 404 });
    expect(await store.list(org, member)).toEqual([]);
    expect((await store.byWorkerToken(workerToken))?.id).toBe(workspace.id);
    const stored = await pool.query(`SELECT worker_token_hash FROM cloud_v2_workspaces WHERE id = $1`, [workspace.id]);
    expect(stored.rows[0].worker_token_hash.toString("utf8")).not.toContain(workerToken);
  });

  it("refuses non-members, personal organizations and organizations without cloud", async () => {
    const outsider = await user();
    await expect(store.createWorkspace({ id: randomUUID(), organizationId: org, creatorUserId: outsider, name: "x", repository: "o/r",
      branch: "main", baseBranch: "main", computerBuildId: null })).rejects.toMatchObject({ status: 404 });
    await pool.query(`UPDATE organizations SET cloud_workspaces_allowed = false WHERE id = $1`, [org]);
    await expect(create()).rejects.toMatchObject({ status: 404 });
  });

  it("moves state only from the expected states and forgets the worker on delete", async () => {
    const workspace = await create();
    const workerToken = await store.rotateWorkerToken(workspace.id);
    expect(await store.transition(workspace.id, ["stopped"], "starting")).toBeNull();
    expect((await store.transition(workspace.id, ["creating"], "running", { boatSandboxId: "bx_abc" }))?.boatSandboxId).toBe("bx_abc");
    expect((await store.transition(workspace.id, ["running"], "deleted"))?.state).toBe("deleted");
    expect(await store.byWorkerToken(workerToken)).toBeNull();
    await expect(store.get(workspace.id, creator)).rejects.toMatchObject({ status: 404 });
  });

  it("starts a fresh idle window each time the workspace runs; waiting keeps the state's start and resets failures", async () => {
    const workspace = await create();
    await store.transition(workspace.id, ["creating"], "running");
    await pool.query(`UPDATE cloud_v2_workspaces SET active_at = now() - interval '1 hour' WHERE id = $1`, [workspace.id]);
    for (const [from, to] of [["running", "stopping"], ["stopping", "stopped"], ["stopped", "starting"]] as const) await store.transition(workspace.id, [from], to);
    const entered = (await store.get(workspace.id, creator)).updatedAt;
    expect((await store.claimPending(10, 0))[0]!.attempts).toBe(1);
    await store.defer(workspace.id, "starting", 0, { failure: true });
    expect((await store.claimPending(10, 0))[0]!.attempts).toBe(2);
    await store.defer(workspace.id, "starting", 0);
    expect((await store.claimPending(10, 0))[0]!.attempts).toBe(1);
    expect((await store.get(workspace.id, creator)).updatedAt).toBe(entered);
    await store.transition(workspace.id, ["starting"], "running");
    expect(await store.idleSince(new Date(Date.now() - 10 * 60_000))).toEqual([]);
  });

  it("consumes a connect ticket exactly once, and only for its workspace and creator", async () => {
    const workspace = await create();
    const other = await create();
    const { token } = await store.issueToken({ workspaceId: workspace.id, kind: "connect", userId: creator, ttlMs: 60_000 });
    expect(await store.consumeConnectTicket(token, other.id)).toBeNull();
    expect(await store.consumeConnectTicket(token, workspace.id)).toEqual({ userId: creator, accessEpoch: "0", wake: true, sessionId: null });
    expect(await store.consumeConnectTicket(token, workspace.id)).toBeNull();
    const expired = await store.issueToken({ workspaceId: workspace.id, kind: "connect", userId: creator, ttlMs: -1 });
    expect(await store.consumeConnectTicket(expired.token, workspace.id)).toBeNull();
  });

  it("mirrors chats and rows in Local's order, keeping first-insert position on update", async () => {
    const workspace = await create();
    await store.writeHistory(workspace.id, { chats: [{ id: "c1", title: "One" } as { id: string }] });
    const row = (msgId: string, text: string) => ({ msgId, kind: "agent", payload: JSON.stringify({ id: msgId, text }), createdAt: 1 });
    await store.writeHistory(workspace.id, { messages: { chatId: "c1", rows: [row("m1", "a"), row("m2", "b")] } });
    await store.writeHistory(workspace.id, { messages: { chatId: "c1", rows: [row("m1", "a, edited")] } });
    expect((await store.windowMessages(workspace.id, "c1", 10)).map(r => [r.msgId, JSON.parse(r.payload).text])).toEqual([["m1", "a, edited"], ["m2", "b"]]);
    expect((await store.windowMessages(workspace.id, "c1", 1)).map(r => r.msgId)).toEqual(["m2"]);
    await store.writeHistory(workspace.id, { chatDeletions: ["c1"] });
    expect(await store.listChats(workspace.id)).toEqual({ chats: [], chatDeletions: ["c1"] });
    expect(await store.windowMessages(workspace.id, "c1", 10)).toEqual([]);
  });

  it.each([false, true, undefined])("persists HTTP connect wake intent without restarting passive workspaces (%s)", async wake => {
    const created = await create();
    await store.transition(created.id, ["creating"], "stopped");
    await store.requestLifecycle(created.id, creator, "archive");
    const before = await store.get(created.id, creator);
    await pool.query(`INSERT INTO user_identities (user_id, provider, provider_sub, email_at_link)
      VALUES ($1::uuid, 'workos', ($1::uuid)::text, 'fixture@example.test')`, [creator]);
    const app = new Hono();
    app.use("*", async (c, next) => { c.set("user", { id: creator, accountRevision: 1,
      identity: { provider: "workos", subject: creator }, authentication: { sessionId: null, tokenExpiresAt: null } } as never); await next(); });
    app.route("/", createCloudV2Routes({ store, bridgeBaseUrl: "wss://dev.example.test" } as CloudV2RouteDeps));
    const response = await app.request(`/v1/cloud-v2/workspaces/${created.id}/connect`, { method: "POST",
      ...(wake === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify({ wake }) }) });
    expect(response.status).toBe(200);
    const after = await store.get(created.id, creator);
    if (wake === false) expect(after).toEqual(before);
    else expect(after).toMatchObject({ state: "starting", archivedAt: null });
    const { protocols } = await response.json();
    const token = protocols[1].slice("ticket.".length);
    expect(await store.consumeConnectTicket(token, created.id)).toEqual({ userId: creator, accessEpoch: "0", wake: wake !== false, sessionId: null });
    expect(await store.consumeConnectTicket(token, created.id)).toBeNull();
  });

  it("verifies proxy tokens only while the workspace runs", async () => {
    const workspace = await create();
    const { token } = await store.issueToken({ workspaceId: workspace.id, kind: "proxy", userId: null, ttlMs: 60_000 });
    expect(await store.verifyProxyToken(token)).toBeNull();
    await store.transition(workspace.id, ["creating"], "running");
    expect((await store.verifyProxyToken(token))?.id).toBe(workspace.id);
  });

  it.each(["organization.access_revoked", "workspace.authorization_changed", "account.revoked", "account.authorization_changed"])("revokes worker, proxy and outstanding tickets atomically for %s", async kind => {
    const w = await create();
    await store.transition(w.id, ["creating"], "running");
    const worker = await store.rotateWorkerToken(w.id);
    const proxy = await store.issueToken({ workspaceId: w.id, kind: "proxy", userId: null, ttlMs: 60_000 });
    const ticket = await store.issueToken({ workspaceId: w.id, kind: "connect", userId: creator, ttlMs: 60_000 });
    await pool.query(`INSERT INTO security_events (kind, user_id, org_id, workspace_id) VALUES ($1, $2, $3, $4)`,
      [kind, creator, org, kind === "workspace.authorization_changed" ? w.id : null]);
    expect(await store.byWorkerToken(worker)).toBeNull();
    expect(await store.verifyProxyToken(proxy.token)).toBeNull();
    expect(await store.consumeConnectTicket(ticket.token, w.id)).toBeNull();
    expect((await store.get(w.id, creator)).state).toBe("stopping");
  });

  it("never treats a session event without a sid as account-wide sign-out", async () => {
    const w = await create();
    await store.transition(w.id, ["creating"], "running");
    const worker = await store.rotateWorkerToken(w.id);
    const proxy = await store.issueToken({ workspaceId: w.id, kind: "proxy", userId: null, ttlMs: 60_000 });
    const ticket = await store.issueToken({ workspaceId: w.id, kind: "connect", userId: creator, ttlMs: 60_000 });
    const epoch = await store.accessEpoch(w.id);
    await pool.query("INSERT INTO security_events (kind, user_id) VALUES ('session.revoked', $1)", [creator]);
    expect(await store.byWorkerToken(worker)).toMatchObject({ id: w.id, state: "running" });
    expect(await store.verifyProxyToken(proxy.token)).toMatchObject({ id: w.id });
    expect(await store.accessEpoch(w.id)).toBe(epoch);
    expect(await store.consumeConnectTicket(ticket.token, w.id)).toMatchObject({ userId: creator, sessionId: null });
  });

  it("refuses existing worker and proxy credentials when membership disappears without a notification", async () => {
    const w = await create();
    await store.transition(w.id, ["creating"], "running");
    const worker = await store.rotateWorkerToken(w.id);
    const proxy = await store.issueToken({ workspaceId: w.id, kind: "proxy", userId: null, ttlMs: 60_000 });
    await pool.query(`DELETE FROM organization_members WHERE org_id = $1 AND user_id = $2`, [org, creator]);
    expect(await store.byWorkerToken(worker)).toBeNull();
    expect(await store.verifyProxyToken(proxy.token)).toBeNull();
  });

  it("archives every accepted state, retains the timestamp on retry, and persists it in list/get", async () => {
    for (const state of ["running", "starting", "stopping", "stopped", "failed"] as const) {
      const created = await create();
      expect(created.archivedAt).toBeNull();
      await store.transition(created.id, ["creating"], state);
      const moved = state === "running" || state === "starting";
      const archived = await store.requestLifecycle(created.id, creator, "archive");
      expect(archived.moved).toBe(moved);
      expect(archived.workspace.state).toBe(moved ? "stopping" : state);
      const timestamp = archived.workspace.archivedAt!;
      expect(new Date(timestamp).toISOString()).toBe(timestamp);
      expect((await store.get(created.id, creator)).archivedAt).toBe(timestamp);
      expect((await store.list(org, creator)).find(row => row.id === created.id)?.archivedAt).toBe(timestamp);
      expect(await store.requestLifecycle(created.id, creator, "archive"))
        .toMatchObject({ moved: false, workspace: { archivedAt: timestamp } });
      if (archived.workspace.state === "stopping") {
        expect(await store.transition(created.id, ["stopping"], "stopped"))
          .toMatchObject({ state: "stopped", archivedAt: timestamp });
      }
    }
  });

  it("refuses archive during creation/deletion and for another member or a departed creator", async () => {
    const created = await create();
    for (const state of ["creating", "deleting"] as const) {
      await store.transition(created.id, ["creating"], state);
      await expect(store.requestLifecycle(created.id, creator, "archive"))
        .rejects.toMatchObject({ status: 409, code: "workspace_unavailable" });
      expect((await store.get(created.id, creator)).archivedAt).toBeNull();
    }
    await store.transition(created.id, ["deleting"], "stopped");
    await expect(store.requestLifecycle(created.id, member, "archive")).rejects.toMatchObject({ status: 404 });
    await pool.query(`DELETE FROM organization_members WHERE org_id = $1 AND user_id = $2`, [org, creator]);
    await expect(store.requestLifecycle(created.id, creator, "archive")).rejects.toMatchObject({ status: 404 });
    const { rows } = await pool.query(`SELECT state, archived_at FROM cloud_v2_workspaces WHERE id = $1`, [created.id]);
    expect(rows[0]).toMatchObject({ state: "stopped", archived_at: null });
  });

  it("restores archived stopped/failed workspaces and clears archive while a stop is pending", async () => {
    for (const state of ["stopped", "failed", "stopping"] as const) {
      const created = await create();
      await store.transition(created.id, ["creating"], state);
      await store.requestLifecycle(created.id, creator, "archive");
      const moved = state !== "stopping";
      const restored = await store.requestLifecycle(created.id, creator, "start");
      expect(restored).toMatchObject({ moved, workspace: { state: moved ? "starting" : state, archivedAt: null } });
      expect((await store.get(created.id, creator)).archivedAt).toBeNull();
    }
  });

  it("keeps ordinary/idle stop unarchived and clears archive on a successful connect wake only", async () => {
    const created = await create();
    await store.transition(created.id, ["creating"], "running");
    expect(await store.requestLifecycle(created.id, creator, "stop"))
      .toMatchObject({ moved: true, workspace: { state: "stopping", archivedAt: null } });
    expect(await store.transition(created.id, ["stopping"], "stopped"))
      .toMatchObject({ state: "stopped", archivedAt: null });
    await store.transition(created.id, ["stopped"], "running");
    expect(await store.transition(created.id, ["running"], "stopping"))
      .toMatchObject({ state: "stopping", archivedAt: null });
    await store.transition(created.id, ["stopping"], "stopped");
    await store.requestLifecycle(created.id, creator, "archive");
    expect(await store.transition(created.id, ["running"], "starting")).toBeNull();
    expect((await store.get(created.id, creator)).archivedAt).not.toBeNull();

    const app = new Hono();
    await pool.query(`INSERT INTO user_identities (user_id, provider, provider_sub, email_at_link) VALUES ($1::uuid, 'workos', ($1::uuid)::text, 'fixture@example.test')`, [creator]);
    app.use("*", async (c, next) => { c.set("user", { id: creator, accountRevision: 1,
      identity: { provider: "workos", subject: creator }, authentication: { sessionId: null, tokenExpiresAt: null } } as never); await next(); });
    app.route("/", createCloudV2Routes({ store, bridgeBaseUrl: "wss://dev.example.test" } as CloudV2RouteDeps));
    expect((await app.request(`/v1/cloud-v2/workspaces/${created.id}/connect`, { method: "POST" })).status).toBe(200);
    expect(await store.get(created.id, creator)).toMatchObject({ state: "starting", archivedAt: null });
  });

  it("versions archive metadata without rescheduling a stop already in progress", async () => {
    const created = await create();
    await store.transition(created.id, ["creating"], "stopping");
    await store.defer(created.id, "stopping", 60_000, { failure: true });
    await pool.query(`UPDATE cloud_v2_workspaces SET updated_at = clock_timestamp() - interval '1 hour' WHERE id = $1`, [created.id]);
    const scheduling = async () => (await pool.query(
      `SELECT attempts, next_attempt_at, updated_at FROM cloud_v2_workspaces WHERE id = $1`, [created.id],
    )).rows[0];
    const before = await scheduling();
    const archived = await store.requestLifecycle(created.id, creator, "archive");
    expect(archived.moved).toBe(false);
    expect(Date.parse(archived.workspace.updatedAt)).toBeGreaterThan(before.updated_at.getTime());
    const after = await scheduling();
    expect(after).toMatchObject({ attempts: before.attempts, next_attempt_at: before.next_attempt_at });
    expect((await store.requestLifecycle(created.id, creator, "archive")).workspace.updatedAt).toBe(archived.workspace.updatedAt);
    expect((await store.requestLifecycle(created.id, creator, "start")).moved).toBe(false);
    expect(await scheduling()).toMatchObject({ attempts: before.attempts, next_attempt_at: before.next_attempt_at });
  });

  it("rechecks the state after a concurrent deletion wins the workspace lock", async () => {
    const created = await create();
    await store.transition(created.id, ["creating"], "running");
    const blocker = await pool.connect();
    let result: Promise<unknown> | undefined;
    try {
      await blocker.query("BEGIN");
      const pid = (await blocker.query(`SELECT pg_backend_pid() AS pid`)).rows[0].pid;
      await blocker.query(`UPDATE cloud_v2_workspaces SET state = 'deleting' WHERE id = $1`, [created.id]);
      result = store.requestLifecycle(created.id, creator, "archive").catch(error => error);
      await expect.poll(async () => (await pool.query(
        `SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))) AS waiting`, [pid],
      )).rows[0].waiting).toBe(true);
      await blocker.query("COMMIT");
      await expect(result).resolves.toMatchObject({ status: 409 });
      expect(await store.get(created.id, creator)).toMatchObject({ state: "deleting", archivedAt: null });
    } finally {
      await blocker.query("ROLLBACK");
      blocker.release();
      await result;
    }
  });

  const fingerprint = "f".repeat(64), base = "b".repeat(40);
  const reuseOf = async (id: string) => (await pool.query("SELECT checkpoint_reuse FROM cloud_v2_workspaces WHERE id=$1", [id])).rows[0].checkpoint_reuse;
  const lifecycleRow = async (id: string) => (await store.claimPending(10, 0, [], ["stopping", "creating", "starting", "deleting"])).find(row => row.id === id);

  /** A workspace whose latest stop finished, on VM `sandboxId`. */
  async function stopped(sandboxId: string, saved?: ReturnType<typeof checkpoint> & { reuse?: { fingerprint: string; base: string | null } }) {
    const w = await stopping(sandboxId);
    if (saved) await save(w.id, sandboxId, saved);
    await store.transition(w.id, ["stopping"], "stopped");
    return w;
  }
  const retryInput = { leaseMs: 60_000, firstDelayMs: 0, windowMs: 12 * 86_400_000 };

  it("compares with a checkpoint only by what was recorded for that exact object", async () => {
    const w = await stopping("bx_first"), first = { ...checkpoint(w.id), reuse: { fingerprint, base } };
    expect(await save(w.id, "bx_first", first)).toEqual({ replaced: null });
    expect(await reuseOf(w.id)).toEqual({ object: first.object, fingerprint, base });
    expect((await lifecycleRow(w.id))?.checkpoint?.reuse).toEqual({ fingerprint, base });
    // A release that knows nothing of fingerprints saves another object: the old one no longer applies.
    const legacy = checkpoint(w.id);
    await pool.query(`UPDATE cloud_v2_workspaces SET checkpoint_object=$2, checkpoint_sha256=$3, checkpoint_bytes=$4, checkpoint_key=$5,
      checkpoint_saved_at=clock_timestamp(), checkpoint_stop_generation=stop_generation WHERE id=$1`,
      [w.id, legacy.object, legacy.sha256, legacy.bytes, JSON.stringify(legacy.key)]);
    const row = await lifecycleRow(w.id);
    expect(row?.checkpoint?.object).toBe(legacy.object);
    expect(row?.checkpoint).not.toHaveProperty("reuse");
    expect(await store.checkpointUnchanged(w.id, "bx_first", await generation(w.id), legacy.object)).toBe(false);
    // A save without a fingerprint clears it; a malformed record is never trusted.
    await save(w.id, "bx_first", { ...checkpoint(w.id), reuse: { fingerprint, base: null } });
    expect((await lifecycleRow(w.id))?.checkpoint?.reuse).toEqual({ fingerprint, base: null });
    await save(w.id, "bx_first", checkpoint(w.id));
    expect(await reuseOf(w.id)).toBeNull();
    const current = (await lifecycleRow(w.id))!.checkpoint!.object;
    await pool.query("UPDATE cloud_v2_workspaces SET checkpoint_reuse=$2 WHERE id=$1", [w.id, JSON.stringify({ object: current, fingerprint: "x", base })]);
    expect((await lifecycleRow(w.id))?.checkpoint).not.toHaveProperty("reuse");
  });

  it("lets an unchanged stop keep the checkpoint only while that stop still owns the VM and the checkpoint is the one compared", async () => {
    const w = await stopping("bx_first"), kept = { ...checkpoint(w.id), reuse: { fingerprint, base } };
    await save(w.id, "bx_first", kept);
    await store.transition(w.id, ["stopping"], "stopped");
    await store.transition(w.id, ["stopped"], "starting"); await store.transition(w.id, ["starting"], "running");
    await store.transition(w.id, ["running"], "stopping");
    const g = await generation(w.id);
    await store.checkpointFailed(w.id, "bx_first", g, "checkpoint_upload_failed");
    expect(await store.checkpointUnchanged(w.id, "bx_other", g, kept.object)).toBe(false);
    expect(await store.checkpointUnchanged(w.id, "bx_first", String(BigInt(g) - 1n), kept.object)).toBe(false);
    expect(await store.checkpointUnchanged(w.id, "bx_first", g, checkpoint(w.id).object)).toBe(false);
    expect(await store.checkpointUnchanged(w.id, "bx_first", g, kept.object)).toBe(true);
    const row = (await pool.query("SELECT checkpoint_stop_generation::text AS c, checkpoint_error, checkpoint_object FROM cloud_v2_workspaces WHERE id=$1", [w.id])).rows[0];
    expect(row).toEqual({ c: g, checkpoint_error: null, checkpoint_object: kept.object });
    await store.transition(w.id, ["stopping"], "stopped");
    expect(await store.checkpointUnchanged(w.id, "bx_first", g, kept.object)).toBe(false);
  });

  it("records when each stop finished and forgets fingerprints on deletion", async () => {
    const w = await stopping("bx_first");
    await save(w.id, "bx_first", { ...checkpoint(w.id), reuse: { fingerprint, base } });
    const before = Date.now();
    await store.transition(w.id, ["stopping"], "stopped");
    const at = (await pool.query("SELECT stopped_at FROM cloud_v2_workspaces WHERE id=$1", [w.id])).rows[0].stopped_at as Date;
    expect(at.getTime()).toBeGreaterThanOrEqual(before - 1000);
    await store.transition(w.id, ["stopped"], "deleting");
    await store.transition(w.id, ["deleting"], "deleted");
    expect(await reuseOf(w.id)).toBeNull();
  });

  it("retries only a stopped workspace whose latest stop has no checkpoint, after the first delay and within the window", async () => {
    await stopped("bx_covered", checkpoint(randomUUID()));
    const failed = await stopped("bx_failed");
    const old = await stopped("bx_old");
    await pool.query("UPDATE cloud_v2_workspaces SET stopped_at=clock_timestamp()-interval '13 days' WHERE id=$1", [old.id]);
    const waiting = await stopped("bx_waiting");
    await pool.query("UPDATE cloud_v2_workspaces SET stopped_at=clock_timestamp()+interval '1 hour' WHERE id=$1", [waiting.id]);
    const claimed = await store.claimCheckpointRetry(retryInput);
    expect(claimed?.id).toBe(failed.id);
    expect(claimed?.retry).toEqual({ generation: await generation(failed.id), attempts: 0, stoppedAt: expect.any(String), exhaustedAt: null });
    // The lease keeps another replica from taking it meanwhile; nothing else is due.
    expect(await store.claimCheckpointRetry(retryInput)).toBeNull();
    expect(await store.claimCheckpointRetry({ ...retryInput, leaseMs: 0, excludeIds: [failed.id] })).toBeNull();
  });

  it("records a retry's fork before asking for it, fenced to the stop it retries", async () => {
    const w = await stopped("bx_stopped", checkpoint(randomUUID()));
    // Stop 1 had a checkpoint; stop 2 does not.
    await store.transition(w.id, ["stopped"], "starting"); await store.transition(w.id, ["starting"], "running");
    await store.transition(w.id, ["running"], "stopping");
    await store.transition(w.id, ["stopping"], "stopped");
    const claimed = (await store.claimCheckpointRetry(retryInput))!, g = claimed.retry.generation, attempt = randomUUID();
    const fork = { attempt, name: `zeros-alpha-ws-c${attempt.slice(0, 8)}`, source: "bx_stopped" };
    expect(await store.beginCheckpointFork(w.id, g, { ...fork, source: "bx_other" })).toBeNull();
    expect(await store.beginCheckpointFork(w.id, String(BigInt(g) - 1n), fork)).toBeNull();
    expect(await store.beginCheckpointFork(w.id, g, fork)).toEqual({ ...fork, requestedAt: expect.any(String), sandboxId: null });
    // Only one fork at a time.
    expect(await store.beginCheckpointFork(w.id, g, { ...fork, attempt: randomUUID() })).toBeNull();
    expect(await store.checkpointForkCreated(w.id, randomUUID(), "bx_fork1")).toBe(false);
    expect(await store.checkpointForkCreated(w.id, attempt, "bx_fork1")).toBe(true);
    // Deletion and cleanup find it with the workspace.
    await store.transition(w.id, ["stopped"], "deleting");
    expect((await lifecycleRow(w.id))?.checkpointRetryFork).toEqual({ ...fork, requestedAt: expect.any(String), sandboxId: "bx_fork1" });
    await store.checkpointForkGone(w.id, attempt);
    expect((await lifecycleRow(w.id))?.checkpointRetryFork).toBeNull();
  });

  it("saves a retry's checkpoint while the stop it retries is the latest, even if the VM was woken, and never after a newer stop", async () => {
    const w = await stopped("bx_vm"), g = await generation(w.id), upload = checkpoint(w.id);
    expect(await store.checkpointUpload(w.id, "bx_vm", g, upload.object, new Date(Date.now() + 60_000), "retry")).toBe(true);
    // A stop's own scope no longer applies to a stopped VM.
    expect(await store.saveCheckpoint(w.id, "bx_vm", g, upload)).toBe(false);
    await store.transition(w.id, ["stopped"], "starting");
    expect(await store.saveCheckpoint(w.id, "bx_other", g, upload, "retry")).toBe(false);
    expect(await store.saveCheckpoint(w.id, "bx_vm", g, upload, "retry")).toEqual({ replaced: null });
    // Once this stop has a checkpoint, a second retry write is refused.
    expect(await store.saveCheckpoint(w.id, "bx_vm", g, checkpoint(w.id), "retry")).toBe(false);
    await store.transition(w.id, ["starting"], "running");
    await store.transition(w.id, ["running"], "stopping");
    const newer = await generation(w.id);
    await store.transition(w.id, ["stopping"], "stopped");
    for (const scope of ["retry", "stop"] as const) expect(await store.saveCheckpoint(w.id, "bx_vm", g, checkpoint(w.id), scope)).toBe(false);
    expect(await store.checkpointUpload(w.id, "bx_vm", g, checkpoint(w.id).object, new Date(Date.now() + 60_000), "retry")).toBe(false);
    expect(await store.saveCheckpoint(w.id, "bx_vm", newer, checkpoint(w.id), "retry")).toMatchObject({ replaced: upload.object });
    // Deletion fences every retry write.
    const gone = await stopped("bx_gone"), gg = await generation(gone.id);
    await store.transition(gone.id, ["stopped"], "deleting");
    expect(await store.checkpointUpload(gone.id, "bx_gone", gg, checkpoint(gone.id).object, new Date(Date.now() + 60_000), "retry")).toBe(false);
    expect(await store.saveCheckpoint(gone.id, "bx_gone", gg, checkpoint(gone.id), "retry")).toBe(false);
  });

  it("schedules, ends and exhausts only the stop it belongs to, and starts over for a newer stop", async () => {
    const w = await stopped("bx_sched");
    let claimed = (await store.claimCheckpointRetry(retryInput))!;
    const g = claimed.retry.generation, attempt = randomUUID();
    await store.beginCheckpointFork(w.id, g, { attempt, name: "zeros-alpha-ws-c1", source: "bx_sched" });
    await store.checkpointForkGone(w.id, attempt);
    await store.checkpointRetryNext(w.id, g, { at: new Date(Date.now() - 1000) });
    claimed = (await store.claimCheckpointRetry(retryInput))!;
    expect(claimed.retry).toMatchObject({ generation: g, attempts: 1, exhaustedAt: null });
    await store.checkpointRetryNext(w.id, g, { exhausted: true });
    expect(await store.claimCheckpointRetry({ ...retryInput, leaseMs: 0 })).toBeNull();
    // An older stop's late outcome changes nothing.
    await store.checkpointRetryNext(w.id, String(BigInt(g) - 1n), { at: new Date(Date.now() - 1000) });
    expect(await store.claimCheckpointRetry({ ...retryInput, leaseMs: 0 })).toBeNull();
    // A newer stop is retried from the start.
    await store.transition(w.id, ["stopped"], "starting"); await store.transition(w.id, ["starting"], "running");
    await store.transition(w.id, ["running"], "stopping"); await store.transition(w.id, ["stopping"], "stopped");
    const next = (await store.claimCheckpointRetry(retryInput))!;
    expect(next.retry).toMatchObject({ generation: await generation(w.id), attempts: 0, exhaustedAt: null });
    expect(next.retry.generation).not.toBe(g);
  });

  it("claims a fork an earlier attempt left in any live state, once its lease has passed", async () => {
    const w = await stopped("bx_left");
    const g = (await store.claimCheckpointRetry(retryInput))!.retry.generation, attempt = randomUUID();
    await store.beginCheckpointFork(w.id, g, { attempt, name: "zeros-alpha-ws-c2", source: "bx_left" });
    await store.checkpointForkCreated(w.id, attempt, "bx_fork2");
    // The user woke the workspace meanwhile.
    await store.transition(w.id, ["stopped"], "starting"); await store.transition(w.id, ["starting"], "running");
    expect(await store.claimCheckpointRetry(retryInput)).toBeNull();
    await pool.query("UPDATE cloud_v2_workspaces SET checkpoint_retry_at=clock_timestamp()-interval '1 second' WHERE id=$1", [w.id]);
    const claimed = await store.claimCheckpointRetry(retryInput);
    expect(claimed).toMatchObject({ id: w.id, state: "running", checkpointRetryFork: { attempt, sandboxId: "bx_fork2" } });
  });
});
