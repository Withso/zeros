import { generateKeyPairSync, randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resetMigratedTestDatabase } from "../test-database.js";
import { grantTestPro } from "../test-pro.js";
import { PIN, closeMachines, machine } from "./__fixtures__/wake-machine.js";
import type { CloudV2Compute } from "./boat.js";
import { WORKER_OFF_COMMAND } from "./checkpoint.js";
import { CloudV2Lifecycle } from "./lifecycle.js";
import { CloudStartRecords } from "./start-records.js";
import { CloudV2Store } from "./store.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const sandbox = "bx_wake1234", KEY = 2;
const sealed = (keyVersion: number) => ({ version: 1, keyVersion, ciphertext: "fixture" });
const late = /^(?:zeros-psi-before-(?:io|cpu)-(?:some|full)-\d+\n){0,4}zeros-wake-late\n(?:zeros-psi-after-(?:io|cpu)-(?:some|full)-\d+\n){0,4}(?:zeros-ran-\d+\n)?$/;
const TODAY = ["resume", "install", "host", "sign-in"], ONE = ["resume", "one command"];

/** The real commands on a real shell, and the real store. A worker says hello with the sign-in it was started with, and a
 * new boot for each start. */
database("sign-in delivery on a wake with CLOUD_V2_FAST_WAKE_ENABLED", () => {
  let pool: pg.Pool, store: CloudV2Store, vm: ReturnType<typeof machine>, lifecycle: CloudV2Lifecycle;
  let records: CloudStartRecords, timings: unknown[];
  let calls: string[], delivered: string[], held: string[], lose: "before" | "after" | null, boots: Map<number, string>;
  const id = randomUUID(), org = randomUUID(), user = randomUUID();
  const publicKeys = [generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString()];
  const compute = {
    resume: async () => { calls.push("resume"); },
    exec: async (_id: string, command: string) => {
      const kind = command === "systemctl is-active zeros-worker.service" ? "probe" : command.includes("zeros-wake-") ? "one command" : command.includes("restart zeros-worker.service") ? "sign-in" : "install";
      calls.push(kind);
      if (kind !== "install" && lose === "before") { held.push(command); throw new Error("the answer got lost"); }
      const result = await vm.exec(command);
      if (kind === "probe") return { ...result, timedOut: false };
      if (kind !== "install") delivered.push(command);
      if (kind !== "install" && lose === "after") { lose = null; throw new Error("the answer got lost"); }
      return { exitCode: result.exitCode ?? -1, stdout: result.stdout, timedOut: false };
    },
    execLong: async () => ({ exitCode: 0, stdout: "", timedOut: false }),
    hostPort: async () => { calls.push("host"); return { url: "https://asked-41783.on.boat.dev", token: "synthetic-port-token" }; },
  } as unknown as CloudV2Compute;
  const makeLifecycle = (fastWake: boolean, now = () => Date.now()) =>
    new CloudV2Lifecycle({ store, compute, publicKeys, fixtureImage: () => ({ from: "fixture", prune: [] }),
      starts: records, timing: record => timings.push(record), sleep: async () => {}, logger: { warn: () => {} }, fastWake, now, portKeyVersion: KEY,
      runtime: { sha256: PIN, url: async () => "https://example.test/runtime.tar.gz" },
      sealPortToken: () => sealed(KEY), stopWorker: async () => true, bootEnv: () => ({ ZEROS_WORKSPACE_ID: id }), sandboxName: () => "fixture" });
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 6 }); });
  afterAll(async () => { await pool.end(); });
  afterEach(async () => { await records.drain(); await closeMachines(); });
  beforeEach(async () => {
    await resetMigratedTestDatabase(pool);
    await pool.query("INSERT INTO users(id,email,display_name) VALUES ($1,$2,'Fixture')", [user, `${user}@example.test`]);
    await grantTestPro(pool, user);
    await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed) VALUES ($1,$2,'Fixture',$3,false,true)", [org, `org-${org}`, user]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES ($1,$2,'owner')", [org, user]);
    calls = []; delivered = []; held = []; lose = null; boots = new Map();
    store = new CloudV2Store(pool);
    vm = machine({ publicKeys });
    records = new CloudStartRecords(pool, () => {});
    timings = [];
    lifecycle = makeLifecycle(true);
    await store.createWorkspace({ id, organizationId: org, creatorUserId: user, name: "Fixture", repository: "fixture/app", branch: "topic", baseBranch: "main", computerBuildId: null });
    await store.recordInitialSandbox(id, "0", sandbox, new Date());
    await store.setWorkerRoute(id, sandbox, "https://stored-41783.on.boat.dev", sealed(KEY));
    await store.transition(id, ["creating"], "running");
    await stopAndStart();
  });
  const stopAndStart = async () => {
    await store.transition(id, ["running"], "stopping");
    await vm.exec(WORKER_OFF_COMMAND);
    await store.transition(id, ["stopping"], "stopped", { revoke: true });
    await store.transition(id, ["stopped"], "starting");
    calls.length = 0;
  };
  /** The next look, as if its wait had passed. */
  const look = async () => {
    calls.length = 0;
    await pool.query("UPDATE cloud_v2_workspaces SET next_attempt_at=clock_timestamp() WHERE id=$1 AND state='starting'", [id]);
    await lifecycle.tick();
  };
  const boot = () => { const at = vm.starts(); if (!boots.has(at)) boots.set(at, randomUUID()); return boots.get(at)!; };
  /** The worker's hello: whether the server took it. `accept` also lets it finish its configuration. */
  const hello = async (accept = true) => {
    const session = await store.beginWorkerHello(vm.startedWith(), boot());
    if (!session) return false;
    return !accept || Boolean(await store.acceptWorkerHello(vm.startedWith(), boot(), session));
  };
  const state = async () => (await store.get(id, user)).state;
  const readySteps = async (at = Date.now()) => {
    const asked = (await pool.query("SELECT start_requested_at FROM cloud_v2_workspaces WHERE id=$1", [id])).rows[0].start_requested_at.getTime();
    records.notice(JSON.stringify({ id, asked, stopped: null, event: "ready", at }));
    await records.drain();
    return (await pool.query("SELECT steps FROM cloud_v2_start_records WHERE workspace_id=$1 AND asked_at=$2", [id, new Date(asked)])).rows[0].steps;
  };
  const route = async () => (await pool.query("SELECT worker_route_url AS url, worker_port_token AS token FROM cloud_v2_workspaces WHERE id=$1", [id])).rows[0];
  /** A first try Boat holds, whose answers are lost; then a second step that arrives. */
  const lostThenDelivered = async () => {
    lose = "before"; await look();
    expect(calls).toEqual(["resume", ...Array(6).fill("one command")]);
    // Every try of the step is the same command with the same sign-in.
    expect(new Set(held).size).toBe(1);
    lose = null; await look();
    expect(calls).toEqual(TODAY);
  };

  it("wakes with one command on the stored address, and refuses the sign-in of the start before", async () => {
    await look();
    expect(calls).toEqual(ONE);
    expect(await route()).toMatchObject({ url: "https://stored-41783.on.boat.dev" });
    expect(await hello()).toBe(true);
    expect(await state()).toBe("running");
    const before = vm.startedWith(), beforeBoot = boot();
    // Two wakes right after each other: each has its own sign-in, and the earlier one never works again.
    await stopAndStart();
    expect(await store.beginWorkerHello(before, beforeBoot)).toBeNull();
    await look();
    expect(calls).toEqual(ONE);
    expect(vm.startedWith()).not.toBe(before);
    expect(await store.beginWorkerHello(before, randomUUID())).toBeNull();
    expect(await hello()).toBe(true);
    expect(await state()).toBe("running");
  });

  it.each([["before the worker signed in", null], ["while the worker is configuring", false], ["while the workspace runs", true]] as const)(
    "is not undone by a first command that arrives late, %s", async (_name, signedIn) => {
      await lostThenDelivered();
      if (signedIn !== null) expect(await hello(signedIn)).toBe(true);
      const good = vm.startedWith(), starts = vm.starts();
      expect((await vm.exec(held.at(-1)!)).stdout).toMatch(late);
      expect([vm.startedWith(), vm.starts(), vm.read("home/.config/zeros/worker-token")]).toEqual([good, starts, good]);
      expect(await hello()).toBe(true);
      expect(await state()).toBe("running");
    });

  it("is not undone by a command of an earlier start", async () => {
    await lostThenDelivered();
    expect(await hello()).toBe(true);
    await stopAndStart(); await look();
    expect(calls).toEqual(ONE);
    const good = vm.startedWith();
    expect((await vm.exec(held.at(-1)!)).stdout).toMatch(late);
    expect(vm.startedWith()).toBe(good);
    expect(await hello()).toBe(true);
    expect(await state()).toBe("running");
  });

  it("does not start the worker again when the same command arrives after the workspace runs", async () => {
    await look();
    expect(await hello()).toBe(true);
    expect((await vm.exec(delivered.at(-1)!)).stdout.split("\n")).toContain("zeros-wake-running-pin");
    expect(vm.starts()).toBe(1);
    expect(await state()).toBe("running");
  });

  it("counts a command as delivered when only its answer was lost", async () => {
    lose = "after"; await look();
    expect(calls).toEqual([...ONE, "one command"]);
    expect(vm.starts()).toBe(1);
    expect(await hello()).toBe(true);
    expect(await state()).toBe("running");
    expect(await readySteps()).not.toHaveProperty("wake_command");
  });

  it("keeps unknown when no answer came back and the next lifecycle attempt delivers the sign-in", async () => {
    await lostThenDelivered();
    expect(await hello()).toBe(true);
    const steps = await readySteps();
    expect(steps.wake_command).toEqual({ reason: "unknown", firstWaited: steps.token_delivery.waited, secondWaited: steps.runtime_install.waited ?? null });
  });

  it.each(["creating", "starting"] as const)("checks a missing hello at ten seconds and starts a dead worker just once (%s)", async state => {
    if (state === "creating") await pool.query("UPDATE cloud_v2_workspaces SET state='creating',next_attempt_at=NULL WHERE id=$1", [id]);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await lifecycle.tick();
      expect(vm.starts()).toBe(1);
      await vm.exec("systemctl stop zeros-worker.service");
      calls.length = 0;
      await vi.advanceTimersByTimeAsync(9_999);
      expect(calls).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(async () => {
        expect(calls).toEqual(["probe"]);
        expect(await store.nextLifecycleDue()).toBe(0);
      });
      await lifecycle.tick();
      expect(vm.starts()).toBe(2);
      expect(timings).toContainEqual(expect.objectContaining({ phase: "token_delivery", restart: "worked" }));
      const next = vi.spyOn(store, "missingWorkerHello");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(next).not.toHaveBeenCalled();
      expect(await hello()).toBe(true);
      expect((await store.get(id, user)).state).toBe("running");
    } finally { vi.useRealTimers(); }
  });

  it.each(["active", "activating", "unknown"])("leaves a slow worker alone at ten seconds (%s) and accepts its hello at fifteen", async activity => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await look();
      vm.write("active", activity + "\n");
      calls.length = 0;
      await vi.advanceTimersByTimeAsync(10_000);
      await vi.waitFor(() => expect(calls).toEqual(["probe"]));
      await vi.advanceTimersByTimeAsync(5_000);
      await lifecycle.tick();
      expect(vm.starts()).toBe(1);
      expect(await hello()).toBe(true);
      expect(calls).toEqual(["probe"]);
    } finally { vi.useRealTimers(); }
  });

  it("omits the wake command entry with fast wake off", async () => {
    lifecycle = makeLifecycle(false);
    await look();
    expect(calls).toEqual(TODAY);
    expect(await hello()).toBe(true);
    expect(await readySteps()).not.toHaveProperty("wake_command");
  });

  it.each([
    ["install", "zeros-wake-install", 0],
    ["late", "zeros-wake-late", 0],
    ["restart_failed", "zeros-restart-failed-17", 17],
    ["exit", "zeros-wake-install", 2],
    ["timeout", "zeros-wake-started-pin", -1],
    ["unknown", "zeros-restart-failed-999", 0],
  ] as const)("keeps just the first wake reason %s and the two waits through a successful fallback", async (reason, marker, exitCode) => {
    let now = Date.now();
    lifecycle = makeLifecycle(true, () => now);
    const exec = vi.spyOn(compute, "exec")
      .mockImplementationOnce(async () => {
        now += 4_000;
        return { exitCode, timedOut: reason === "timeout", stdout: `private/file\n${marker}\nzeros-ran-1000\n` };
      })
      .mockImplementationOnce(async () => {
        now += 900;
        return { exitCode: 0, timedOut: false, stdout: "zeros-ran-700\n" };
      });
    try { await look(); } finally { exec.mockRestore(); }
    expect(await hello()).toBe(true);
    const steps = await readySteps(now + 1_000);
    expect(steps.wake_command).toEqual({ reason, firstWaited: reason === "timeout" ? null : 3_000, secondWaited: 200,
      ...(reason === "restart_failed" ? { restartFailure: "systemctl_exit_17", restartAttempts: 1, restartFirstExit: 17 } : {}) });
    expect(steps.runtime_install.waited).toBe(reason === "timeout" ? undefined : reason === "restart_failed" ? 200 : 3_200);
    expect(JSON.stringify({ steps, timings })).not.toContain("private/file");
  });

  it.each(["combined", "separate"] as const)("retries two restart failures in one %s call and accepts hello immediately", async path => {
    if (path === "separate") await pool.query("UPDATE cloud_v2_workspaces SET worker_route_url=NULL,worker_port_token=NULL WHERE id=$1", [id]);
    vm.failRestarts(17, 5);
    await look();
    expect(calls).toEqual(path === "combined" ? ONE : TODAY);
    expect(vm.starts()).toBe(1);
    expect(vm.calls().filter(call => call === "restart zeros-worker.service")).toHaveLength(3);
    expect(await hello()).toBe(true);
    const steps = await readySteps();
    expect(steps.token_delivery).toMatchObject({ attempts: 1, restart: "worked", restartAttempts: 3, restartFirstExit: 17 });
    expect(steps.wake_command).toBeUndefined();
  });

  it("keeps the original restart count and first exit across a fallback", async () => {
    vm.failRestarts(5, 7, 7, 7, 7, 7, 9);
    await look();
    expect(calls).toEqual(["resume", "one command", "install", "host", "sign-in"]);
    expect(vm.starts()).toBe(1);
    expect(await hello()).toBe(true);
    const steps = await readySteps();
    expect(steps.wake_command).toMatchObject({ reason: "restart_failed", restartAttempts: 6, restartFirstExit: 5 });
    expect(steps.token_delivery).toMatchObject({ attempts: 2, restart: "worked", restartAttempts: 8, restartFirstExit: 5 });
  }, 12_000);

  it("records the restart exit code, then recovers at the early check", async () => {
    vm.fail("restart zeros-worker.service");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await look();
      expect(vm.starts()).toBe(0);
      const failed = { restart: "failed", restartFailure: "systemctl_exit_1" };
      expect(timings).toContainEqual(expect.objectContaining({ ...failed, phase: "token_delivery" }));
      await records.drain();
      const { rows } = await pool.query("SELECT steps FROM cloud_v2_start_records WHERE workspace_id=$1", [id]);
      expect(rows[0].steps.wake_command).toMatchObject({ restartAttempts: 6, restartFirstExit: 1 });
      expect(rows[0].steps.token_delivery).toMatchObject({ ...failed, restartAttempts: 12, restartFirstExit: 1 });
      vm.mend("restart zeros-worker.service");
      await vi.advanceTimersByTimeAsync(10_000);
      await vi.waitFor(async () => expect(await store.nextLifecycleDue()).toBe(0));
      await lifecycle.tick();
      expect(vm.starts()).toBe(1);
      expect(await hello()).toBe(true);
      expect(await state()).toBe("running");
    } finally { vi.useRealTimers(); }
  }, 18_000);

  it("cannot advance a poll if hello binds the boot during the read", async () => {
    const check = store.missingWorkerHello.bind(store);
    const pending = vi.spyOn(store, "missingWorkerHello").mockImplementation(async (...args) => {
      if (args[3]) await hello(false);
      return check(...args);
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await look();
      await vm.exec("systemctl stop zeros-worker.service");
      await vi.advanceTimersByTimeAsync(10_000);
      await vi.waitFor(() => expect(pending).toHaveBeenCalledTimes(2));
      expect(await pending.mock.results[1]!.value).toBe(false);
      expect(await hello()).toBe(true);
      expect(vm.starts()).toBe(1);
    } finally { vi.useRealTimers(); }
  });

  it("still ends a wake when every restart fails through the boot deadline", async () => {
    vm.fail("restart zeros-worker.service");
    await look();
    expect(await state()).toBe("starting");
    await pool.query("UPDATE cloud_v2_workspaces SET updated_at=clock_timestamp()-interval '11 minutes' WHERE id=$1", [id]);
    await look();
    expect(await store.get(id, user)).toMatchObject({ state: "failed", errorCode: "worker_boot_timeout" });
  }, 18_000);

  it("takes the two commands when the worker did not say hello after the first", async () => {
    await look();
    expect(calls).toEqual(ONE);
    const first = vm.startedWith();
    await look();
    expect(calls).toEqual(TODAY);
    // The first command once more, late: the two commands' sign-in stays.
    expect((await vm.exec(delivered[0]!)).stdout).toMatch(late);
    expect(vm.startedWith()).not.toBe(first);
    expect(await hello()).toBe(true);
  });

  it.each([
    ["no address is stored", "worker_route_url=NULL, worker_port_token=NULL"],
    ["the stored address was sealed with an earlier key", `worker_port_token='${JSON.stringify(sealed(KEY - 1))}'`],
  ])("asks for the address and takes the two commands when %s", async (_name, change) => {
    await pool.query(`UPDATE cloud_v2_workspaces SET ${change} WHERE id=$1`, [id]);
    await look();
    expect(calls).toEqual(TODAY);
    expect(await route()).toEqual({ url: "https://asked-41783.on.boat.dev", token: sealed(KEY) });
    expect(await hello()).toBe(true);
    await stopAndStart(); await look();
    expect(calls).toEqual(ONE);
  });

  it("forgets the address with its machine", async () => {
    for (const change of [() => store.transition(id, ["starting"], "starting", { boatSandboxId: "bx_other1234" }),
      () => store.defer(id, "starting", 0, { boatSandboxId: "bx_third1234" })]) {
      expect((await route()).url).not.toBeNull();
      await change();
      expect(await route()).toEqual({ url: null, token: null });
      await pool.query("UPDATE cloud_v2_workspaces SET worker_route_url='https://stored-41783.on.boat.dev', worker_port_token=$2 WHERE id=$1", [id, sealed(KEY)]);
    }
    // The same machine named again keeps it.
    await store.defer(id, "starting", 0, { boatSandboxId: "bx_third1234" });
    expect((await route()).url).toBe("https://stored-41783.on.boat.dev");
  });

  it("forgets an address an earlier machine left behind when the next machine is recorded", async () => {
    // As rows are today: the machine is gone from the row and its address is still there.
    const attempt = randomUUID(), left = (extra: string, values: unknown[] = []) => pool.query(`UPDATE cloud_v2_workspaces SET boat_sandbox_id=NULL,
      worker_route_url='https://stored-41783.on.boat.dev', worker_port_token=$2, ${extra} WHERE id=$1`, [id, sealed(KEY), ...values]);
    await left("restore_pending=false, restore_attempt=NULL");
    const { rows: [row] } = await pool.query<{ generation: string }>("SELECT stop_generation::text AS generation FROM cloud_v2_workspaces WHERE id=$1", [id]);
    expect(await store.recordInitialSandbox(id, row!.generation, "bx_other1234", new Date())).not.toBeNull();
    expect(await route()).toEqual({ url: null, token: null });
    await left(`checkpoint_object=$4, checkpoint_key='{}', checkpoint_sha256=$5, checkpoint_bytes=1, checkpoint_saved_at=clock_timestamp(),
      restore_pending=true, restore_attempt=$3, restore_create='{}'`, [attempt, `cloud-v2/checkpoints/${id}/${attempt}.zck`, "a".repeat(64)]);
    expect(await store.replaceSandbox(id, attempt, "bx_third1234", new Date())).toBe("starting");
    expect(await route()).toEqual({ url: null, token: null });
  });

  it("asks for the address when only its key is stored", async () => {
    await pool.query("UPDATE cloud_v2_workspaces SET worker_route_url=NULL WHERE id=$1", [id]);
    await look();
    expect(calls).toEqual(TODAY);
    expect((await route()).url).toBe("https://asked-41783.on.boat.dev");
  });

  it("keeps an address asked for again only for the start and the machine it was asked for", async () => {
    await look(); expect(await hello()).toBe(true);
    const current = await store.workerRoute(id);
    const replace = (sandboxId: string, generation: string) => store.replaceWorkerRoute(id, sandboxId, "https://again-41783.on.boat.dev", sealed(KEY), generation);
    expect(await replace("bx_other1234", current!.stopGeneration)).toBe(false);
    expect(await replace(sandbox, "0")).toBe(false);
    expect(await replace(sandbox, current!.stopGeneration)).toBe(true);
    expect((await route()).url).toBe("https://again-41783.on.boat.dev");
    await store.transition(id, ["running"], "stopping");
    expect(await replace(sandbox, (await store.workerRoute(id))!.stopGeneration)).toBe(false);
  });
});

it("never writes a workspace's machine without deciding about its address", () => {
  const sources = (directory: string): string[] => readdirSync(directory, { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() ? sources(join(directory, entry.name)) : /(?<!\.test|\.measure)\.ts$/.test(entry.name) ? [join(directory, entry.name)] : []);
  const writes = sources(join(import.meta.dirname, "..")).filter(path => !/(?:__fixtures__|test-fixture\.ts$)/.test(path)).flatMap(path =>
    [...readFileSync(path, "utf8").matchAll(/UPDATE cloud_v2_workspaces(?: w)? SET([\s\S]*?)\bWHERE\b/g)]
      .filter(([, set]) => /(?<![\w.])boat_sandbox_id\s*=\s*(?!\$\d+\s+THEN)/.test(set!.replace(/CASE WHEN[\s\S]*?THEN/g, "")))
      .map(([, set]) => ({ path: path.split("/").at(-1)!, decides: /worker_route_url\s*=/.test(set!) && /worker_port_token\s*=/.test(set!) })));
  expect(writes.length).toBeGreaterThanOrEqual(8);
  expect(writes.filter(write => !write.decides)).toEqual([]);
});
