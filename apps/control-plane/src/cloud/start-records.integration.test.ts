import { generateKeyPairSync, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resetMigratedTestDatabase } from "../test-database.js";
import { HttpError } from "../authz.js";
import { grantTestPro } from "../test-pro.js";
import { withPlanOperator } from "../test-organization-plan.js";
import { cloudUsage } from "../cloud-usage.js";
import { withSystemTx } from "../db.js";
import { BoatCloudV2Compute } from "./boat.js";
import { CloudMachineSizes, machineSizeByPlan } from "./machine-sizes.js";
import { CloudV2Lifecycle } from "./lifecycle.js";
import { CloudV2Store } from "./store.js";
import { CloudStartRecords, START_CHANNEL, startSteps } from "./start-records.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("start records", () => {
  let pool: pg.Pool, listener: pg.PoolClient, store: CloudV2Store, records: CloudStartRecords;
  const attempt = randomUUID(), org = randomUUID(), user = randomUUID(), id = randomUUID(), pin = "a".repeat(64), warn = vi.fn();
  const notices: string[] = [];
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 6 });
    listener = await pool.connect();
    listener.on("notification", message => notices.push(message.payload!));
    await listener.query(`LISTEN ${START_CHANNEL}`);
  });
  afterAll(async () => { listener.release(); await pool.end(); });
  const create = () => store.createWorkspace({ id, organizationId: org, creatorUserId: user, name: "Fixture",
    repository: "fixture/app", branch: "topic", baseBranch: "main", computerBuildId: null });
  const read = async () => (await pool.query("SELECT r.*, pg_column_size(r) AS bytes FROM cloud_v2_start_records r ORDER BY asked_at")).rows;
  async function deliver(...servers: CloudStartRecords[]) {
    await listener.query("SELECT 1");
    for (const notice of notices.splice(0)) for (const server of servers.length ? servers : [records]) server.notice(notice);
    await Promise.all((servers.length ? servers : [records]).map(server => server.drain()));
  }
  beforeEach(async () => {
    await resetMigratedTestDatabase(pool);
    await pool.query("INSERT INTO users(id,email,display_name) VALUES ($1,$2,'Fixture')", [user, `${user}@example.test`]);
    await grantTestPro(pool, user);
    await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed) VALUES ($1,$2,'Fixture',$3,false,true)", [org, `org-${org}`, user]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES ($1,$2,'owner')", [org, user]);
    store = new CloudV2Store(pool);
    records = new CloudStartRecords(pool, warn);
    notices.length = 0; warn.mockClear();
  });
  async function begin() {
    await create(); await deliver();
    return (await store.claimPending(1, 0))[0]!;
  }

  async function running() {
    const w = await begin(), boot = randomUUID();
    records.step(w, "boat_create", 12, "sandbox_starting");
    records.step(w, "boat_create", 23);
    await pool.query("UPDATE cloud_v2_workspaces SET boat_sandbox_id='sandbox-one' WHERE id=$1", [id]);
    const token = await store.rotateWorkerToken(id);
    expect((await store.acceptWorkerHello(token, boot))?.startRequestedAt).toBe(w.startRequestedAt);
    await deliver();
    return { boot, asked: w.startRequestedAt! };
  }

  async function dispatch(boot: string, sent: number) {
    const delivery = randomUUID();
    await pool.query("INSERT INTO cloud_v2_prompt_chats(workspace_id,chat_id) VALUES($1,'chat')", [id]);
    await pool.query(`INSERT INTO cloud_v2_prompt_outbox
      (workspace_id,chat_id,user_message_id,creator_user_id,sequence,epoch,access_epoch,payload_hash,payload_bytes,receipt,
       state,worker_boot_id,delivery_id,dispatch_id,created_at)
      VALUES($1,'chat',$2,$3,1,0,0,repeat('a',64),0,'{}','dispatching',$4,$5,gen_random_uuid(),$6)`,
      [id, randomUUID(), user, boot, delivery, new Date(sent)]);
    return delivery;
  }

  it.each([-500, 60_000, 60_001])("uses the first request across retries and checks server send time (%i)", async offset => {
    const { asked, boot } = await running(), delivery = await dispatch(boot, asked + offset);
    records.firstWords(id, boot, delivery, asked + 72_000);
    records.firstWords(id, boot, delivery, asked + 74_000);
    records.firstFile(id, boot, asked + 9000);
    records.firstFile(id, boot, asked + 8000); // An earlier reply from another replica.
    await records.drain();
    expect(warn).not.toHaveBeenCalled();
    const [row] = await read();
    expect(row.steps).toMatchObject({ boat_create: { attempts: 2 }, first_file: { ms: 8000 } });
    expect(row.steps.first_words).toEqual(offset <= 60_000 ? { ms: 72_000 } : undefined);
    expect(JSON.stringify(row)).not.toContain(delivery);
  });

  it.each([300_000, 300_001, 10_800_000])("counts a first file only through five minutes after asking (%i ms)", async ms => {
    const { asked, boot } = await running();
    records.firstFile(id, boot, asked + ms);
    await records.drain();
    expect(warn).not.toHaveBeenCalled();
    expect((await read())[0].steps.first_file).toEqual(ms <= 300_000 ? { ms } : undefined);
  });

  it("leaves no first words without a message or with an older, silent worker", async () => {
    const { asked, boot } = await running();
    records.firstWords(id, boot, randomUUID(), asked + 5000);
    await records.drain();
    expect((await read())[0].steps.first_words).toBeUndefined();
    await dispatch(boot, asked);
    records.firstFile(id, boot, asked + 6000);
    await records.drain();
    expect((await read())[0]).toMatchObject({ result: "ready", steps: { first_file: { ms: 6000 } } });
    expect((await read())[0].steps.first_words).toBeUndefined();
  });

  it("ignores replies after another sleep and on the wrong boot", async () => {
    const { asked, boot } = await running(), delivery = await dispatch(boot, asked);
    records.firstFile(id, randomUUID(), asked + 500);
    records.firstWords(id, randomUUID(), delivery, asked + 1000);
    await records.drain();
    await store.transition(id, ["running"], "stopping");
    await store.transition(id, ["stopping"], "stopped");
    records.firstWords(id, boot, delivery, asked + 2500);
    records.firstFile(id, boot, asked + 3000);
    await records.drain();
    expect(warn).not.toHaveBeenCalled();
    const [row] = await read();
    expect(row.steps.first_words).toBeUndefined();
    expect(row.steps.first_file).toBeUndefined();
  });

  const assign = (plan: string) => withPlanOperator(pool, user, tx => tx.query(
    "INSERT INTO organization_plans(org_id,plan) VALUES($1,$2) ON CONFLICT(org_id) DO UPDATE SET plan=excluded.plan", [org, plan]));

  it("reads the effective plan on every allocation and leaves a disk alone when the plan is unavailable", async () => {
    await running();
    const request = vi.fn().mockResolvedValue({ sandbox: { id: "bx_child123" } });
    const compute = new BoatCloudV2Compute({ request }, undefined, undefined, { channel: "alpha", largeMachines: machineSizeByPlan(pool, warn) });
    const sizes = new CloudMachineSizes(pool, compute, "plan", warn);
    const check = async (type: string, wake?: string) => {
      const args = { kind: "workspace", organizationId: org, workspaceId: id, key: randomUUID() } as const;
      await compute.create({ ...args, name: "machine", env: {} });
      await compute.fork("bx_source12", { ...args, key: randomUUID(), ttlSeconds: 600 });
      await compute.resume("bx_source12", 600, await sizes.resumeType(id, org, "sandbox-one"));
      expect(request.mock.calls.map(([, options]) => options.body.type)).toEqual([type, type, wake]);
      if (!wake) expect(request.mock.calls[2]![1].body).not.toHaveProperty("type");
      request.mockClear();
    };
    await check("default"); // No plan
    for (const plan of ["free", "lite", "pro"]) {
      await assign(plan);
      await check("default");
    }
    for (const plan of ["max", "ultra", "internal"]) {
      await assign(plan);
      await check("large", "large");
    }
    const stopAtSize = async (cpus: number) => {
      const { rows } = await withSystemTx(pool, tx => tx.query(
        "SELECT cloud_awake_cpus(id,'sandbox-one',$2) AS ok FROM cloud_awake_periods WHERE workspace_id=$1 AND ended_at IS NULL", [id, cpus]));
      expect(rows).toEqual([{ ok: true }]);
      await store.transition(id, ["running"], "stopping");
      await store.transition(id, ["stopping"], "stopped");
    };
    await assign("max");
    await stopAtSize(8);
    await assign("pro");
    await check("default", "default");
    expect(await sizes.resumeType(id, org, "another-disk")).toBeUndefined();
    await store.transition(id, ["stopped"], "starting");
    await store.acceptWorkerHello(await store.rotateWorkerToken(id), randomUUID());
    await stopAtSize(4);
    await assign("max");
    await check("large", "large");
    expect(warn).not.toHaveBeenCalled();
    const unavailable = vi.spyOn(pool, "connect").mockRejectedValue(new Error("unavailable"));
    try { await check("default"); } finally { unavailable.mockRestore(); }
    expect(warn).toHaveBeenCalledTimes(3);
  });

  it.each(["max", "pro"])("counts a minute on eight CPUs as four even when the plan is %s by confirmation", async plan => {
    await assign("max");
    await running();
    const sizes = new CloudMachineSizes(pool, { inspect: async () => ({ name: null, state: "running", cpus: 8 }) }, "plan", warn);
    const from = new Date(Date.now() - 120_000), until = new Date(from.getTime() + 60_000);
    await pool.query("UPDATE cloud_awake_periods SET started_at=$2 WHERE workspace_id=$1", [id, from]);
    await pool.query(`INSERT INTO cloud_first_uses(workspace_id,org_id,first_message_at) VALUES($1,$2,$3)
      ON CONFLICT(workspace_id) DO UPDATE SET first_message_at=excluded.first_message_at`, [id, org, from]);
    if (plan !== "max") await assign(plan);
    await sizes.confirm(id);
    const usage = await withSystemTx(pool, tx => cloudUsage(tx, org, { from, until }));
    expect(usage.bySize.get(8)).toEqual({ seconds: 60, cloudMinutes: 4 });
    expect(usage.cloudMinutes).toBe(4);
  });

  it("fills in confirmed CPUs for this start only, without guessing from a request", async () => {
    await running();
    const inspect = vi.fn(async (): Promise<{ name: null; state: string; cpus?: number }> => ({ name: null, state: "running" }));
    const sizes = new CloudMachineSizes(pool, { inspect }, new Set([org]), warn);
    await sizes.confirm(id);
    expect((await read())[0].machine_size).toBe("provider_default");
    inspect.mockResolvedValue({ name: null, state: "running", cpus: 8 });
    await sizes.confirm(id);
    expect((await read())[0].machine_size).toBe("8");
    expect(warn).not.toHaveBeenCalled();
  });

  it("keeps the first restart failure when a second delivery works", async () => {
    const w = await begin();
    records.phase(w, "token_delivery");
    records.step(w, "token_delivery", 100, undefined, { restart: "failed", restartFailure: "systemctl_exit_1" });
    records.phase(w, "token_delivery");
    records.step(w, "token_delivery", 70, undefined, { restart: "worked" });
    await store.transition(id, ["creating"], "running");
    await deliver();
    expect((await read())[0].steps.token_delivery).toMatchObject({
      attempts: 2, restart: "worked", restartFailure: "systemctl_exit_1",
    });
  });

  it.each(["new", "ready_copy", "wake", "warm_wake", "restore", "maintenance"] as const)("keeps one row for %s with two observers", async kind => {
    const other = new CloudStartRecords(pool, warn);
    await create(); await deliver(records, other);
    if (kind !== "new" && kind !== "ready_copy") {
      await store.transition(id, ["creating"], "running");
      await store.transition(id, ["running"], "stopping");
      await store.transition(id, ["stopping"], "stopped", { stoppedAt: new Date(Date.now() - (kind === "warm_wake" ? 1000 : 700_000)) });
      if (kind !== "maintenance") await store.transition(id, ["stopped"], "starting");
      await deliver(records, other);
    }
    if (kind === "maintenance") {
      const at = Date.now();
      records.maintenance(id, at, attempt);
      records.maintenance(id, at, attempt, "stopped", 100);
      await records.drain();
    } else {
      const w = (await store.claimPending(1, 0))[0]!;
      records.begin(w);
      if (kind === "ready_copy" || kind === "restore") records.kind(w, kind);
      records.step(w, "runtime_install", 37, undefined, { runtimeKept: true, runtimeChanged: false });
      records.runtime(w, pin);
      records.step(w, "token_delivery", 10);
      await store.transition(id, ["creating","starting"], "running");
      await deliver(records, other);
    }
    expect(warn).not.toHaveBeenCalled();
    const rows = await read();
    expect(rows).toHaveLength(kind === "new" || kind === "ready_copy" ? 1 : 2);
    const row = rows.at(-1);
    expect(row).toMatchObject({ kind, result: "ready", workspace_id: id, org_id: org, ready_at: expect.any(Date) });
    if (kind !== "maintenance") expect(row).toMatchObject({ runtime_sha256: pin, runtime_kept: true, runtime_changed: false,
      steps: { runtime_install: { ms: 37, attempts: 1 }, token_delivery: { ms: 10, attempts: 1 }, worker_hello: { attempts: 1 } } });
    expect(row.bytes).toBeLessThan(2048);
  });

  it.each(startSteps)("records a failure during %s without retaining outside text", async step => {
    const w = await begin();
    records.begin(w);
    records.step(w, step, 17, "private_text");
    await records.drain();
    records.step(w, step, 9, "provider_request_failed");
    await store.transition(id, ["creating"], "failed", { errorCode: "provider_request_failed" });
    await deliver();
    const [row] = await read();
    expect(row).toMatchObject({ result: "failed", reason: "provider_request_failed", stuck_in: step,
      steps: { [step]: { ms: 26, attempts: 2 } } });
    expect(JSON.stringify(row)).not.toContain("private_text");
  });

  it("recovers a pending start after a restart, keeps a failed attempt and marks missing steps unknown", async () => {
    const w = await begin();
    records.begin(w);
    records.step(w, "boat_create", 31, "provider_request_timeout");
    await records.drain();
    records.step(w, "runtime_install", 5);
    records = new CloudStartRecords(pool, warn);
    records.begin(w);
    records.step(w, "boat_create", 4);
    await store.transition(id, ["creating"], "running");
    await deliver();
    expect(await read()).toMatchObject([{ result: "ready", unknown_steps: true, steps: { boat_create: { ms: 35, attempts: 2 } } }]);
  });

  it("keeps a given-up start separate from its replacement and removes records on deletion", async () => {
    await begin();
    await store.transition(id, ["creating"], "stopping");
    await store.transition(id, ["stopping"], "stopped");
    await store.transition(id, ["stopped"], "starting");
    await deliver();
    expect(await read()).toMatchObject([{ result: "given_up" }, { result: null }]);
    await store.transition(id, ["starting"], "deleting");
    await deliver();
    expect(await read()).toMatchObject([{ result: "given_up" }, { result: "given_up" }]);
    await store.transition(id, ["deleting"], "deleted");
    await deliver();
    expect(await read()).toEqual([]);
  });

  it.each(["ready", "failed", "left"] as const)("uses the waiting app's relay outcome when it is %s", async outcome => {
    const w = await begin();
    records.begin(w);
    const opened = Date.now();
    const relay = new CloudStartRecords(pool, warn);
    const finish = relay.waiting(id, opened);
    await relay.drain();
    await deliver();
    await store.transition(id, ["creating"], "running");
    await deliver();
    expect((await read())[0].result).toBeNull();
    finish(outcome, opened + 1200, 3);
    await relay.drain();
    await deliver();
    const [row] = await read();
    if (outcome === "left") {
      expect(row.result).toBe("ready");
      expect(row.steps).not.toHaveProperty("relay_ready");
    } else {
      expect(row).toMatchObject({ result: outcome, steps: { relay_ready: { attempts: 3, ms: 1200 } } });
      if (outcome === "ready") expect(row.ready_at.getTime()).toBe(opened + 1200);
      else expect(row).toMatchObject({ stuck_in: "relay_ready", reason: "relay_unavailable" });
    }
  });

  it("finishes after a lost end notice and leaves an older attempt separate from a newer start", async () => {
    await begin();
    await store.transition(id, ["creating"], "stopping");
    await store.transition(id, ["stopping"], "stopped");
    await store.transition(id, ["stopped"], "starting");
    const second = new CloudStartRecords(pool, warn);
    await second.reconnect();
    await second.drain();
    expect(await read()).toMatchObject([{ result: "replaced", unknown_steps: true }]);
  });

  async function startWake() {
    await create(); await deliver();
    await store.transition(id, ["creating"], "running");
    await store.transition(id, ["running"], "stopping");
    await store.transition(id, ["stopping"], "stopped", { stoppedAt: new Date() });
    await store.transition(id, ["stopped"], "starting");
    await deliver();
    const w = (await store.claimPending(1, 0))[0]!;
    records.begin(w);
    return w;
  }

  it.each([300_000, 300_001, 10_800_000])("accepts a loaded sample only through five minutes after asking (%i ms)", async ms => {
    const w = await startWake();
    const boot = randomUUID(), token = await store.rotateWorkerToken(id);
    await store.acceptWorkerHello(token, boot);
    await deliver();
    records.workerLoaded(id, boot, { loadedMs: 320 }, w.startRequestedAt! + ms);
    await records.drain();
    const row = (await read()).at(-1);
    expect(warn).not.toHaveBeenCalled();
    expect(row.result).toBe("ready");
    expect(row.steps.worker_hello?.loaded).toEqual(ms <= 300_000 ? { loadedMs: 320 } : undefined);
  });

  it.each(["token_delivery", "runtime_install"])("keeps samples on the first %s and the right boot across an early reply", async phase => {
    const boot = randomUUID();
    const w = await startWake();
    records.phase(w, "token_delivery");
    records.commandPressure(w, "zeros-psi-before-io-full-2\nzeros-psi-after-io-full-44\nnot saved");
    if (phase === "runtime_install") {
      records.step(w, phase, 150);
      records.step(w, phase, 50);
      records.phase(w, "token_delivery");
    }
    const token = await store.rotateWorkerToken(id);
    await store.acceptWorkerHello(token, boot);
    await deliver(records, new CloudStartRecords(pool, warn));
    records.workerLoaded(id, randomUUID(), { loadedMs: 99 });
    records.workerLoaded(id, boot, { loadedMs: 300, majorPageFaults: 9, ioFullUs: 48 });
    await records.drain();
    records.step(w, "token_delivery", 70);
    await records.drain();
    records.workerLoaded(id, boot, { loadedMs: 42 });
    await records.drain();
    const row = (await read()).at(-1);
    expect(warn).not.toHaveBeenCalled();
    expect(row.result).toBe("ready");
    expect(row.steps[phase]).toMatchObject({ before: { ioFullUs: 2 }, after: { ioFullUs: 44 } });
    expect(row.steps.worker_hello.loaded).toEqual({ loadedMs: 300, majorPageFaults: 9, ioFullUs: 48 });
    expect(row.steps.worker_hello.attempts).toBe(1);
    expect(JSON.stringify(row.steps)).not.toContain("not saved");
  });

  it("observes actual configuration replies, including a confirmed refusal across replicas", async () => {
    const project = randomUUID();
    await pool.query("INSERT INTO cloud_projects(id,org_id,name,level,created_by) VALUES ($1,$2,'Team','organization',$3)", [project, org, user]);
    const w = await begin();
    records.begin(w);
    records.step(w, "token_delivery", 5);
    await pool.query("UPDATE cloud_v2_workspaces SET project_id=$2, boat_sandbox_id='bx_fixture' WHERE id=$1", [id, project]);
    const token = await store.rotateWorkerToken(id), boot = randomUUID();
    for (let n = 0; n < 2; n++) {
      const bound = await store.beginWorkerHello(token, boot);
      await store.refuseWorkerConfiguration(bound!, token, boot, new HttpError(409, "mcp_limit", "private"), false);
      await deliver();
    }
    expect(await read()).toMatchObject([{ result: "failed", reason: "mcp_limit", stuck_in: "worker_hello",
      steps: { worker_hello: { attempts: 2, failure: "mcp_limit" } } }]);
  });

  it("reconciles a missed terminal event even on the same process", async () => {
    await begin();
    await store.transition(id, ["creating"], "failed", { errorCode: "worker_boot_timeout" });
    await records.reconnect();
    await records.drain();
    expect(await read()).toMatchObject([{ result: "failed", reason: "worker_boot_timeout" }]);
  });

  it("uses a single row for an adopted maintenance wake and marks it replaced", async () => {
    await begin();
    const at = Date.now() + 5;
    records.maintenance(id, at, attempt);
    records.maintenance(id, at, attempt, "adopted", 50);
    await records.drain();
    expect((await read()).at(-1)).toMatchObject({ kind: "maintenance", result: "replaced" });
  });

  it("records an actual lifecycle step failure before the workspace changes state", async () => {
    await create(); await deliver();
    await new CloudV2Lifecycle({ store, starts: records, compute: {} as never,
      authorizeWorkspace: async () => { throw new HttpError(409, "cloud_source_checkout_failed", "private"); },
      publicKeys: [generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString()],
      runtime: { sha256: pin, url: async () => "https://example.test/runtime" },
      sealPortToken: () => null, stopWorker: async () => true, bootEnv: () => ({}), sandboxName: () => "fixture" }).tick();
    await deliver();
    expect(await read()).toMatchObject([{ result: "failed", reason: "cloud_source_checkout_failed", stuck_in: "source_authorize",
      steps: { source_authorize: { attempts: 1, failure: "cloud_source_checkout_failed" } } }]);
  });

  it("keeps upkeep separate from a person's request even within the same millisecond", async () => {
    const w = await begin();
    const at = w.startRequestedAt!;
    records.maintenance(id, at, attempt);
    records.maintenance(id, at, attempt, "adopted", 50);
    await records.drain();
    expect(await read()).toHaveLength(2);
  });

  it("uses an independent row ID and stores no user reference", async () => {
    await begin();
    const [row] = await read();
    expect(row.id).toEqual(expect.any(String));
    expect(row).not.toHaveProperty("creator_user_id");
  });

  it("counts a new boot on a running machine as a restart and leaves the original start alone", async () => {
    await begin();
    const token = await store.rotateWorkerToken(id);
    await store.acceptWorkerHello(token, randomUUID());
    await deliver();
    const [first] = await read();
    expect(first).toMatchObject({ kind: "new", result: "ready" });
    const boot = randomUUID();
    const pending = await store.beginWorkerHello(token, boot);
    expect(pending).not.toBeNull();
    await store.acceptWorkerHello(token, boot, pending!);
    await deliver();
    expect(await read()).toEqual([first, expect.objectContaining({ kind: "restart", result: "ready" })]);
  });

  it("retains token delivery when the worker becomes ready before the start command returns", async () => {
    const w = await begin();
    records.begin(w);
    records.phase(w, "token_delivery");
    await store.transition(id, ["creating"], "running");
    await deliver();
    records.step(w, "token_delivery", 126);
    await records.drain();
    expect(await read()).toMatchObject([{ result: "ready", steps: { token_delivery: { ms: 126, attempts: 1 } } }]);
  });

  it("never keeps a start from its claim while the start's record is being written", async () => {
    await create();
    const writer = await pool.connect();
    try {
      // The record belongs to the workspace, so its insert holds the workspace's key until it commits.
      await writer.query("BEGIN");
      await writer.query("INSERT INTO cloud_v2_start_records(workspace_id,org_id,asked_at,kind) VALUES ($1,$2,now(),'new')", [id, org]);
      expect((await store.claimPending(10, 60_000)).map(claimed => claimed.id)).toEqual([id]);
    } finally { await writer.query("ROLLBACK"); writer.release(); }
  });

  it("still gives a start to one claim only", async () => {
    await create();
    const other = await pool.connect();
    try {
      // Another claim holds the row and has not committed: this one passes it by, and never waits.
      await other.query("BEGIN");
      await other.query("UPDATE cloud_v2_workspaces SET attempts=attempts+1 WHERE id=$1", [id]);
      expect(await store.claimPending(10, 60_000)).toEqual([]);
    } finally { await other.query("ROLLBACK"); other.release(); }
    const claims = await Promise.all(Array.from({ length: 5 }, () => store.claimPending(10, 60_000)));
    expect(claims.flat().map(claimed => [claimed.id, claimed.attempts])).toEqual([[id, 1]]);
  });

  it("counts a wake's one command that found no runtime as a look, and writes an end that came meanwhile", async () => {
    const w = await begin();
    records.begin(w);
    records.phase(w, "token_delivery");
    await store.transition(id, ["creating"], "deleting");
    await deliver();
    records.step(w, "runtime_install", 90, undefined, {});
    await records.drain();
    expect(await read()).toMatchObject([{ result: "given_up", stuck_in: "runtime_install", steps: { runtime_install: { ms: 90, attempts: 1 } } }]);
  });

  it("measures the worker's answer from the sign-in that was delivered, not from the look before it", async () => {
    const w = await begin();
    records.begin(w);
    records.phase(w, "token_delivery");
    records.step(w, "runtime_install", 90, undefined, {});
    await store.transition(id, ["creating"], "running");
    await deliver();
    const [row] = await read();
    expect(row).toMatchObject({ result: "ready", steps: { runtime_install: { ms: 90, attempts: 1 } } });
    expect(row.steps).not.toHaveProperty("worker_hello");
  });

  it("keeps which runtime a wake's one command started", async () => {
    const w = await begin();
    records.begin(w);
    records.phase(w, "token_delivery");
    records.step(w, "token_delivery", 80, undefined, { runtimeKept: true });
    await store.transition(id, ["creating"], "running");
    await deliver();
    expect(await read()).toMatchObject([{ result: "ready", runtime_kept: true, runtime_changed: false, steps: { token_delivery: { ms: 80 }, worker_hello: { attempts: 1 } } }]);
  });

  // `waited`: what a start's first command spent waiting for the machine, beside the step's own time.
  it("keeps the waiting of a first command, and adds that of a later try whether or not the first was written", async () => {
    const w = await begin();
    records.begin(w);
    records.step(w, "runtime_install", 4_000, undefined, {}, 3_000);
    records.step(w, "runtime_install", 900, "worker_runtime_install_failed", undefined, 700);
    await records.drain();
    expect((await read())[0].steps.runtime_install).toEqual({ attempts: 2, ms: 4_900, waited: 3_700, failure: "worker_runtime_install_failed" });
    records.step(w, "runtime_install", 500, undefined, {}, 200);
    records.step(w, "token_delivery", 80);
    await store.transition(id, ["creating"], "running");
    await deliver();
    expect((await read())[0]).toMatchObject({ result: "ready", steps: { runtime_install: { attempts: 3, ms: 5_400, waited: 3_900 }, token_delivery: { attempts: 1, ms: 80 } } });
    expect((await read())[0].steps.token_delivery).not.toHaveProperty("waited");
  });

  it("writes the list as before for a machine that does not measure", async () => {
    const w = await begin();
    records.begin(w);
    records.step(w, "runtime_install", 4_000, undefined, {});
    records.step(w, "token_delivery", 80, "start_failed");
    records.step(w, "token_delivery", 70);
    await store.transition(id, ["creating"], "running");
    await deliver();
    const [{ steps }] = await read();
    expect(steps).toEqual({ runtime_install: { attempts: 1, ms: 4_000 }, token_delivery: { attempts: 2, ms: 150, failure: "start_failed" }, worker_hello: expect.anything() });
  });

  it("keeps zero and missing waits distinct even after a later retry", async () => {
    const w = await begin();
    records.phase(w, "token_delivery");
    records.step(w, "runtime_install", 80, undefined, { wakeFallback: "install" }, 0);
    records.step(w, "runtime_install", 900, "worker_runtime_install_failed");
    await records.drain();
    records.step(w, "runtime_install", 500, undefined, {}, 200);
    records.step(w, "token_delivery", 80);
    await store.transition(id, ["creating"], "running");
    await deliver();
    const [{ steps }] = await read();
    expect(steps.wake_command).toEqual({ reason: "install", firstWaited: 0, secondWaited: null });
    expect(steps.runtime_install).not.toHaveProperty("waited");
  });

  it.each([[3_000, undefined], [undefined, 3_000], [3_000, undefined, 200]].flatMap(waits => [[waits, "together"], [waits, "one by one"]] as const))(
    "keeps no waiting when one of the tries could not tell (%j, written %s)", async (waits, written) => {
      const failure = written === "together" ? undefined : "worker_runtime_install_failed", w = await begin();
      records.begin(w);
      // A failure is written at once; without one all tries go out with the end.
      for (const waited of waits) { records.step(w, "runtime_install", 4_000, failure, undefined, waited); await records.drain(); }
      await store.transition(id, ["creating"], "running");
      await deliver();
      expect((await read())[0].steps.runtime_install).toEqual({ attempts: waits.length, ms: 4_000 * waits.length, ...(failure ? { failure } : {}) });
    });

  it.each([true, false])("keeps the waiting of a wake's one command through the two commands of the next try (written in between: %s)", async written => {
    const w = await begin();
    records.begin(w);
    records.phase(w, "token_delivery");
    records.step(w, "token_delivery", 30_000, written ? "start_failed" : undefined, undefined, 30_000);
    if (written) await records.drain();
    records.step(w, "runtime_install", 900, undefined, {}, 300);
    records.phase(w, "token_delivery");
    records.step(w, "token_delivery", 80);
    await store.transition(id, ["creating"], "running");
    await deliver();
    expect((await read())[0].steps).toMatchObject({ token_delivery: { attempts: 2, ms: 30_080, waited: 30_000 }, runtime_install: { attempts: 1, ms: 900, waited: 300 } });
  });

  it("replays a workspace deletion missed by the listener even after a successful start", async () => {
    await begin();
    await store.transition(id, ["creating"], "running");
    await deliver();
    await store.transition(id, ["running"], "deleting");
    await store.transition(id, ["deleting"], "deleted");
    await records.reconnect();
    await records.drain();
    expect(await read()).toHaveLength(0);
  });

  it("keeps known steps from a restarted worker even if another observer finishes first", async () => {
    const w = await begin();
    const afterRestart = new CloudStartRecords(pool, warn);
    afterRestart.begin(w);
    afterRestart.step(w, "runtime_install", 55);
    afterRestart.step(w, "token_delivery", 4);
    await store.transition(id, ["creating"], "running");
    await listener.query("SELECT 1");
    const ready = notices.at(-1)!;
    records.notice(ready);
    await records.drain();
    afterRestart.notice(ready);
    await afterRestart.drain();
    expect(await read()).toMatchObject([{ kind: "new", result: "ready", unknown_steps: true,
      steps: { runtime_install: { ms: 55, attempts: 1 }, worker_hello: { attempts: 1 } } }]);
  });

  it("keeps the unfinished step on a cancellation and does not invent a worker reply", async () => {
    const w = await begin();
    records.phase(w, "boat_create");
    await store.transition(id, ["creating"], "stopping");
    await deliver();
    expect(await read()).toMatchObject([{ result: "given_up", stuck_in: "boat_create", steps: {} }]);
  });

  it("measures Boat's warm window from the latest machine stop, including upkeep", async () => {
    await begin();
    await store.transition(id, ["creating"], "running");
    await store.transition(id, ["running"], "stopping");
    await store.transition(id, ["stopping"], "stopped", { stoppedAt: new Date(Date.now() - 700_000) });
    await pool.query("UPDATE cloud_v2_workspaces SET machine_stopped_at=clock_timestamp() WHERE id=$1", [id]);
    await store.transition(id, ["stopped"], "starting");
    await deliver();
    const w = (await store.claimPending(1, 0))[0]!;
    expect((await read()).at(-1).kind).toBe("warm_wake");
    expect(w.priorStopAt).toBeGreaterThan(Date.now() - 60_000);
  });

  it("leaves starts usable if every record write fails", async () => {
    await pool.query("REVOKE INSERT, UPDATE ON cloud_v2_start_records FROM zeros_app");
    try {
      const w = await begin();
      records.begin(w);
      records.step(w, "boat_create", 10, "provider_request_timeout");
      await store.transition(id, ["creating"], "running");
      await deliver();
      expect((await store.get(id, user)).state).toBe("running");
      expect(await read()).toEqual([]);
      expect(warn).toHaveBeenCalled();
    } finally { await pool.query("GRANT INSERT, UPDATE ON cloud_v2_start_records TO zeros_app"); }
  });
});
