import { generateKeyPairSync, randomUUID } from "node:crypto";
import { Hono } from "hono";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "../authz.js";
import { resetMigratedTestDatabase } from "../test-database.js";
import { grantTestPro } from "../test-pro.js";
import { installedRuntime, requiredWakeFeatures } from "./installed-runtime.js";
import { recordReleasedRuntime } from "./released-runtimes.js";
import { RuntimeHandoffStore } from "./runtime-handoff-store.js";
import { CloudV2Lifecycle } from "./lifecycle.js";
import { CloudV2Store } from "./store.js";
import { createCloudV2WorkerRoutes } from "./worker-routes.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const current = "a".repeat(64), previous = "b".repeat(64);
database("configuration refusals on a bound cloud boot", () => {
  let pool: pg.Pool;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 5 }); });
  beforeEach(() => resetMigratedTestDatabase(pool));
  afterAll(() => pool.end());

  async function fixture(kind: "new" | "wake" | "copy" | "restore" | "legacy" = "wake", fromDisk = false) {
    const store = new CloudV2Store(pool), org = randomUUID(), user = randomUUID(), project = randomUUID(), id = randomUUID();
    await pool.query("INSERT INTO users(id,email,display_name) VALUES ($1,$2,'Fixture')", [user, `${user}@example.test`]);
    await grantTestPro(pool, user);
    await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed) VALUES ($1,$2,'Fixture',$3,false,true)", [org, `org-${org}`, user]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES ($1,$2,'owner')", [org, user]);
    await pool.query("INSERT INTO cloud_projects(id,org_id,name,level,created_by) VALUES ($1,$2,'Team','organization',$3)", [project, org, user]);
    const workspace = await store.createWorkspace({ id, organizationId: org, creatorUserId: user, name: "Fixture",
      repository: "fixture/app", branch: "topic", baseBranch: "main", computerBuildId: null });
    const state = kind === "new" || kind === "copy" ? "creating" : "starting";
    await pool.query(`UPDATE cloud_v2_workspaces SET state=$2, project_id=$3, boat_sandbox_id='bx_machine',
      running_at=CASE WHEN $2='starting' THEN now()-interval '2 hours' END,
      stopped_at=CASE WHEN $2='starting' THEN now()-interval '1 hour' END,
      updated_at=now()-interval '1 minute' WHERE id=$1`, [id, state, kind === "legacy" ? null : project]);
    if (kind === "copy") {
      const copy = randomUUID();
      await pool.query(`INSERT INTO cloud_v2_ready_copies(id,org_id,project_id,generation,state,idempotency_key,machine_id)
        VALUES ($1,$2,$3,1,'ready','copy','bx_source')`, [copy, org, project]);
      await pool.query(`INSERT INTO cloud_v2_ready_copy_forks(workspace_id,org_id,copy_id,fork_key,sandbox_id,completed_at)
        VALUES ($1,$2,$3,'fork','bx_machine',now())`, [id, org, copy]);
    }
    if (kind === "restore") {
      const attempt = randomUUID();
      await pool.query(`UPDATE cloud_v2_workspaces SET boat_sandbox_id='bx_earlier',
        checkpoint_object='cloud-v2/checkpoints/' || id || '/' || gen_random_uuid() || '.zck',checkpoint_key='{"sealed":"fixture"}',
        checkpoint_sha256=repeat('a',64),checkpoint_bytes=100,checkpoint_saved_at=now() WHERE id=$1`, [id]);
      await store.beginRestore(id, "bx_earlier", { attempt, stockFixture: true, name: "fixture", env: {} });
      expect(await store.replaceSandbox(id, attempt, "bx_machine", new Date())).toBe("starting");
      expect(await store.finishRestore(id, "bx_machine")).toBe(true);
    }
    const token = await store.rotateWorkerToken(id), boot = randomUUID();
    const compute = { inspect: vi.fn(async () => ({ name: null, state: "archived" })), stop: vi.fn(async () => {}) };
    const app = new Hono();
    app.onError((error, c) => error instanceof HttpError ? c.json({ code: error.code }, error.status) : c.json({}, 500));
    let reason: string | null = "cloud_source_review_required";
    const config = vi.fn(async () => {
      if (reason) throw new HttpError(409, reason, "private failure detail");
      return { t: "config" as const, workspace: { id, organizationId: org, repository: workspace.repository, branch: workspace.branch,
        baseBranch: workspace.baseBranch, checkoutPath: "/home/user/fixture/app" }, agents: {} };
    });
    const warn = vi.fn();
    app.route("/", createCloudV2WorkerRoutes({ store, compute, logger: { warn }, runtimeSha256: current, previousRuntimeSha256: previous,
      ...(fromDisk ? { runtimeHandoffs: new RuntimeHandoffStore(pool), runtimeSha256ForWorkspace: async () => current,
        installedRuntime: installedRuntime(pool, { sha256: current, previousSha256: previous }, async () => requiredWakeFeatures(false)) } : {}),
      config, githubToken: async () => { throw new Error("unexpected"); } }));
    const hello = (bootId = boot, runtimeSha256 = current, credential = token) => app.request("/v2/cloud/worker/hello", {
      method: "POST", headers: { authorization: `Bearer ${credential}`, "content-type": "application/json",
        ...(fromDisk ? { "x-zeros-worker-features": requiredWakeFeatures(false).join(",") } : {}) },
      body: JSON.stringify({ bootId, protocol: 2, runtimeSha256 }),
    });
    const read = () => store.get(id, user);
    const timeout = async () => {
      await pool.query("UPDATE cloud_v2_workspaces SET created_at=now()-interval '12 minutes',updated_at=now()-interval '11 minutes',next_attempt_at=NULL WHERE id=$1", [id]);
      await new CloudV2Lifecycle({ store, compute: compute as never, sealPortToken: () => null, stopWorker: async () => true,
        publicKeys: [generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString()],
        runtime: { sha256: current, url: async () => "https://example.test/runtime" }, bootEnv: () => ({}), sandboxName: () => "fixture" }).tick();
    };
    return { store, user, id, state, hello, read, compute, warn, timeout, config, boot, token, refuse: (code: string | null) => { reason = code; } };
  }

  it.each([false, true])("binds the first hello to the installed release and checks a late block (%s)", async block => {
    const f = await fixture("copy", true), older = "d".repeat(64);
    f.refuse(null);
    await recordReleasedRuntime(pool, older);
    const { stop_generation: stopGeneration } = (await pool.query("SELECT stop_generation::text FROM cloud_v2_workspaces WHERE id=$1", [f.id])).rows[0];
    const token = await f.store.rotateWorkerToken(f.id, { state: "creating", stopGeneration,
      sandboxId: "bx_machine", creationRuntimeSha256: older });
    expect(token).toBeTruthy();
    if (block) await pool.query("UPDATE cloud_v2_released_runtimes SET blocked_at=now() WHERE sha256=$1", [older]);
    expect((await f.hello(f.boot, older, token!)).status).toBe(block ? 409 : 200);
    if (block) {
      expect(await f.read()).toMatchObject({ state: "creating", errorCode: "worker_runtime_mismatch" });
      const now = await f.store.rotateWorkerToken(f.id, { state: "creating", stopGeneration, sandboxId: "bx_machine" });
      expect((await f.hello(randomUUID(), current, now!)).status).toBe(200);
    }
    expect((await f.read()).state).toBe("running");
  });

  it("admits a new boot and its replay after a service or VM restart, then replaces a blocked release at once", async () => {
    const f = await fixture("wake", true), older = "d".repeat(64);
    f.refuse(null);
    await recordReleasedRuntime(pool, older);
    await pool.query("UPDATE cloud_v2_workspaces SET worker_runtime_sha256=$2 WHERE id=$1", [f.id, older]);
    expect((await f.hello(f.boot, older)).status).toBe(200);
    const restarted = randomUUID();
    expect((await f.hello(restarted, older)).status).toBe(200);
    expect((await f.hello(restarted, older)).status).toBe(200);
    expect((await f.read()).state).toBe("running");
    await pool.query("UPDATE cloud_v2_released_runtimes SET blocked_at=now() WHERE sha256=$1", [older]);
    expect((await f.hello(randomUUID(), older)).status).toBe(409);
    const row = (await pool.query(`SELECT state,worker_boot_id,error_code,next_attempt_at<=now() AS due
      FROM cloud_v2_workspaces WHERE id=$1`, [f.id])).rows[0];
    expect(row).toEqual({ state: "starting", worker_boot_id: null, error_code: "worker_runtime_mismatch", due: true });
    expect((await f.hello(restarted, older)).status).toBe(401);
    const token = await f.store.rotateWorkerToken(f.id);
    expect((await f.hello(randomUUID(), current, token)).status).toBe(200);
    expect(await f.read()).toMatchObject({ state: "running", errorCode: null });
  });

  it("a stale refusal cannot disturb a newer boot of the same release or replace another runtime", async () => {
    const f = await fixture("wake", true);
    f.refuse(null);
    await recordReleasedRuntime(pool, previous);
    expect((await f.hello(f.boot, previous)).status).toBe(200);
    const next = randomUUID();
    expect((await f.hello(next, previous)).status).toBe(200);
    await f.store.refuseWorkerRuntime(f.token, { bootId: f.boot, sha256: previous });
    expect((await f.hello(randomUUID(), "d".repeat(64))).status).toBe(409);
    expect((await f.read()).state).toBe("running");
    expect(await f.store.workerSession(f.token, next)).not.toBeNull();
  });

  it.each(["new", "wake", "copy", "restore"] as const)("fails only the second matching hello on a %s and stops once", async kind => {
    const f = await fixture(kind);
    expect((await f.hello()).status).toBe(409);
    expect((await f.read()).state).toBe(f.state);
    expect(f.compute.stop).not.toHaveBeenCalled();
    expect((await f.hello()).status).toBe(409);
    const failure = await f.read();
    expect(failure).toMatchObject({ state: "failed", errorCode: "cloud_source_review_required", boatSandboxId: "bx_machine" });
    expect(!!failure.recoverable).toBe(f.state === "starting");
    await expect.poll(() => f.compute.stop.mock.calls.length).toBe(1);
    expect(f.compute.stop).toHaveBeenCalledWith("bx_machine");
    expect(await f.store.healCandidates(new Date(Date.now() + 60_000), 5)).toEqual([]);
    if (f.state === "starting") {
      await f.store.recoverFailedWorkspace(f.id, f.user, {});
      f.refuse(null);
      expect((await f.hello(randomUUID(), current, await f.store.rotateWorkerToken(f.id))).status).toBe(200);
      expect(await f.read()).toMatchObject({ state: "running", errorCode: null });
    } else await expect(f.store.recoverFailedWorkspace(f.id, f.user, {})).rejects.toMatchObject({ code: "workspace_not_recoverable" });
  });

  it.each(["cloud_repository_setup_review_required", "cloud_environment_not_found", "workspace_creator_required",
    "member_access_revoked", "mcp_repository_identity_required", "mcp_limit"])("keeps %s manual even if stop fails", async code => {
    const f = await fixture();
    f.compute.stop.mockRejectedValueOnce(new Error("unavailable"));
    f.refuse(code);
    await f.hello(); await f.hello();
    expect(await f.read()).toMatchObject({ state: "failed", errorCode: code, recoverable: true });
    await expect.poll(() => f.compute.stop.mock.calls.length).toBe(1);
    expect(await f.store.healCandidates(new Date(Date.now() + 60_000), 5)).toEqual([]);
  });

  it("starts a new pair for a new boot, changed reason or unknown failure, and clears it on success", async () => {
    const f = await fixture(), next = randomUUID();
    await f.hello(); await f.hello(next);
    f.refuse("mcp_limit"); await f.hello(next);
    f.refuse("outside_text"); await f.hello(next);
    f.refuse("mcp_limit"); await f.hello(next);
    expect((await f.read()).state).toBe("starting");
    f.refuse(null); expect((await f.hello(next)).status).toBe(200);
    f.refuse("mcp_limit"); await f.hello(next); await f.hello(next);
    expect(await f.read()).toMatchObject({ state: "running", errorCode: null });
    expect(f.compute.stop).not.toHaveBeenCalled();
  });

  it.each(["new", "wake", "copy", "restore"] as const)("reports a temporary GitHub refusal only at the %s deadline", async kind => {
    const f = await fixture(kind);
    f.refuse("github_verification_failed");
    await f.hello(); await f.hello();
    expect((await f.read()).state).toBe(f.state);
    await f.timeout();
    const failed = await f.read();
    expect(failed).toMatchObject({ state: "failed", errorCode: "github_verification_failed" });
    expect(!!failed.recoverable).toBe(f.state === "starting");
    expect(await f.store.healCandidates(new Date(Date.now() + 60_000), 5)).toHaveLength(f.state === "starting" ? 1 : 0);
  });

  it("treats even a project Bot's repeated review refusal as passing", async () => {
    const f = await fixture();
    await pool.query("UPDATE cloud_v2_workspaces SET bot_parent=$2,private_owner_user_id=creator_user_id WHERE id=$1",
      [f.id, { id: randomUUID(), chatId: randomUUID(), agent: "codex" }]);
    for (let i = 0; i < 2; i++) {
      const bound = await f.store.beginWorkerHello(f.token, f.boot);
      expect(await f.store.refuseWorkerConfiguration(bound!, f.token, f.boot, new HttpError(409, "mcp_limit", "private"), false)).toBe(false);
    }
    await f.timeout();
    const row = (await pool.query("SELECT state,error_code FROM cloud_v2_workspaces WHERE id=$1", [f.id])).rows[0];
    expect(row).toMatchObject({ state: "failed", error_code: "mcp_limit" });
    expect(await f.store.healCandidates(new Date(Date.now() + 60_000), 5)).toHaveLength(1);
  });

  it.each(["recent", "stale", "none", "unknown", "legacy"])("ends a %s passing failure at the ordinary boot deadline", async mode => {
    const f = await fixture(mode === "legacy" ? "legacy" : "wake");
    const reason = mode === "legacy" ? "mcp_limit" : mode === "unknown" ? "outside_text" : "configuration_changing";
    f.refuse(reason);
    if (mode !== "none") { await f.hello(); await f.hello(); }
    expect((await f.read()).state).toBe("starting");
    if (mode === "stale") await pool.query("UPDATE cloud_v2_workspaces SET worker_refused_at=now()-interval '2 minutes' WHERE id=$1", [f.id]);
    await f.timeout();
    const expected = mode === "none" || mode === "stale" ? "worker_boot_timeout" : mode === "unknown" ? "worker_configuration_failed" : reason;
    expect(await f.read()).toMatchObject({ state: "failed", errorCode: expected, recoverable: true });
    expect(f.compute.stop).not.toHaveBeenCalled();
  });

  it("keeps a single lasting reply at timeout manual, without acting on it before the deadline", async () => {
    const f = await fixture();
    await f.hello();
    expect((await f.read()).state).toBe("starting");
    await f.timeout();
    expect(await f.read()).toMatchObject({ state: "failed", errorCode: "cloud_source_review_required", recoverable: true });
    expect(await f.store.healCandidates(new Date(Date.now() + 60_000), 5)).toEqual([]);
  });

  it("a Start while the failed machine settles cancels its stop", async () => {
    const f = await fixture();
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    f.compute.inspect.mockImplementationOnce(async () => { await wait; return { name: null, state: "running" }; });
    const check = vi.spyOn(f.store, "refusedBootCurrent");
    await f.hello(); await f.hello();
    expect(f.compute.inspect).toHaveBeenCalledOnce();
    await f.store.recoverFailedWorkspace(f.id, f.user, {});
    release();
    await expect.poll(() => check.mock.calls.length).toBe(1);
    expect(await check.mock.results[0]!.value).toBe(false);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(f.compute.inspect).toHaveBeenCalledOnce();
    expect(f.warn).not.toHaveBeenCalled();
    expect(f.compute.stop).not.toHaveBeenCalled();
    expect((await f.read()).state).toBe("starting");
  });

  it.each(["token", "boot", "stop", "machine", "revision", "access", "success"])("ignores the second reply after a newer %s", async change => {
    const f = await fixture();
    await f.hello();
    const bound = await f.store.beginWorkerHello(f.token, f.boot);
    if (change === "token") await f.store.rotateWorkerToken(f.id);
    if (change === "boot") await f.store.beginWorkerHello(f.token, randomUUID());
    if (change === "stop") await pool.query("UPDATE cloud_v2_workspaces SET stop_generation=stop_generation+1 WHERE id=$1", [f.id]);
    if (change === "machine") await pool.query("UPDATE cloud_v2_workspaces SET boat_sandbox_id='bx_another' WHERE id=$1", [f.id]);
    if (change === "access") await pool.query("UPDATE cloud_v2_workspaces SET access_epoch=access_epoch+1 WHERE id=$1", [f.id]);
    if (change === "revision") await pool.query("UPDATE cloud_v2_workspaces SET login_revision=login_revision+1 WHERE id=$1", [f.id]);
    if (change === "success") await f.store.acceptWorkerHello(f.token, f.boot);
    expect(await f.store.refuseWorkerConfiguration(bound!, f.token, f.boot, new HttpError(409, "cloud_source_review_required", "private"), false)).toBe(false);
    expect((await f.read()).state).toBe(change === "success" ? "running" : "starting");
    expect(f.compute.stop).not.toHaveBeenCalled();
  });

  it("clears a passing refusal on a successful hello and never saves an unknown reason or its detail", async () => {
    const f = await fixture();
    f.refuse("outside_text"); await f.hello();
    const record = async () => (await pool.query("SELECT worker_refusal_code, worker_refused_at FROM cloud_v2_workspaces WHERE id=$1", [f.id])).rows[0];
    expect(await record()).toEqual({ worker_refusal_code: "worker_configuration_failed", worker_refused_at: expect.any(Date) });
    await pool.query("UPDATE cloud_v2_workspaces SET worker_refused_at=now()-interval '2 minutes' WHERE id=$1", [f.id]);
    f.refuse(null); await f.hello();
    expect(await record()).toEqual({ worker_refusal_code: null, worker_refused_at: null });
    expect(await f.read()).toMatchObject({ state: "running", errorCode: null });
  });

  it.each(["cloud_environment_runtime_required", "cloud_repository_setup_runtime_required", "cloud_repositories_runtime_required"]
    .flatMap(code => [current, previous].map(runtime => ({ code, runtime }))))("requests the current runtime for $code only on an older pin ($runtime)", async ({ code, runtime }) => {
    const f = await fixture();
    f.refuse(code);
    await f.hello(f.boot, runtime);
    const row = (await pool.query("SELECT worker_boot_id,error_code,next_attempt_at<=now() AS due FROM cloud_v2_workspaces WHERE id=$1", [f.id])).rows[0];
    if (runtime === previous) expect(row).toMatchObject({ worker_boot_id: null, error_code: "worker_runtime_mismatch", due: true });
    else expect(row).toMatchObject({ worker_boot_id: f.boot, error_code: null });
  });
});
