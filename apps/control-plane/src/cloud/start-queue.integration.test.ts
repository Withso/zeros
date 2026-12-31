// Boat runs a limited number of machines and starts. A start it has no place for waits its turn instead of failing.
import { generateKeyPairSync, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { configureCloudPersonal } from "../db-context.js";
import { resetMigratedTestDatabase } from "../test-database.js";
import { grantTestPro } from "../test-pro.js";
import { FakeBoat } from "./__fixtures__/boat-fake.js";
import { BoatCloudV2Compute } from "./boat.js";
import { CloudProviderError } from "./provider-error.js";
import { CloudV2Computers } from "./computer.js";
import { CloudV2Lifecycle, type CloudV2LifecycleDeps } from "./lifecycle.js";
import { CloudV2StartQueue } from "./start-queue.js";
import { CloudV2Store } from "./store.js";

const d = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const MINUTE = 60_000;
const publicKeys = [generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString()];
const runtime = { sha256: "b".repeat(64), url: async () => "https://example.test/runtime.tar.gz" };
type Owner = { org: string; user: string };

d("starts that wait for a place at Boat", () => {
  let pool: pg.Pool, store: CloudV2Store, boat: FakeBoat, queue: CloudV2StartQueue, lifecycle: CloudV2Lifecycle, passed: number;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 }); configureCloudPersonal(pool, true); });
  afterAll(async () => { configureCloudPersonal(pool, false); await pool.end(); });
  beforeEach(async () => {
    await resetMigratedTestDatabase(pool);
    passed = 0; store = new CloudV2Store(pool); boat = new FakeBoat(() => Date.now() + passed);
    vi.spyOn(store, "workspaceImage").mockResolvedValue({ from: "fixture-snapshot", prune: [] });
    restart();
  });

  /** The server starts anew: whatever it only remembered is gone. */
  function restart(extra: Partial<CloudV2LifecycleDeps> = {}) {
    queue = new CloudV2StartQueue();
    lifecycle = new CloudV2Lifecycle({ store: onClock(), compute: boat, runtime, publicKeys, startQueue: queue,
      sealPortToken: () => ({ encrypted: true }), stopWorker: async () => true, bootEnv: () => ({}), wakeBreaker: true,
      sandboxName: workspace => `zeros-fixture-${workspace.id}`, sleep: async () => {}, now: () => Date.now() + passed,
      logger: { warn: () => {}, error: () => {} }, ...extra });
  }
  /** Time passes: the database's times move back, and the lifecycle reads them on its own later clock. */
  const COLUMNS = ["created_at", "updated_at", "next_attempt_at", "lease_renewed_at", "base_ready_at", "running_at"];
  async function later(ms: number) {
    passed += ms;
    await pool.query(`UPDATE cloud_v2_workspaces SET ${COLUMNS.map(name => `${name}=${name}-make_interval(secs=>$1::float8/1000)`).join(",")}`, [ms]);
  }
  function onClock(): CloudV2Store {
    const forward = (iso: string | null | undefined) => iso ? new Date(Date.parse(iso) + passed).toISOString() : iso;
    return new Proxy(store, { get(target, key) {
      const value = Reflect.get(target, key) as unknown;
      if (typeof value !== "function") return value;
      if (key === "claimPending") return async (...args: Parameters<CloudV2Store["claimPending"]>) => (await target.claimPending(...args)).map(row => ({ ...row,
        createdAt: forward(row.createdAt)!, updatedAt: forward(row.updatedAt)!, leaseRenewedAt: forward(row.leaseRenewedAt) ?? null,
        ...(row.baseReadyAt ? { baseReadyAt: forward(row.baseReadyAt)! } : {}) }));
      return (...args: unknown[]) => (value as (...args: unknown[]) => unknown).apply(target,
        args.map(arg => arg instanceof Date ? new Date(arg.getTime() - passed) : arg));
    } });
  }

  async function owner(personal = false): Promise<Owner> {
    const user = randomUUID(), org = randomUUID();
    await pool.query("INSERT INTO users(id,email,display_name) VALUES($1,$2,'User')", [user, `${user}@example.test`]);
    await grantTestPro(pool, user);
    await pool.query(`INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed) VALUES($1,$2,'Org',$3,$4,$5)`,
      [org, `org-${org}`, user, personal, !personal]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner')", [org, user]);
    return { org, user };
  }
  async function creating(who: Owner, count = 1): Promise<string[]> {
    const ids: string[] = [];
    for (let index = 0; index < count; index++) {
      const id = randomUUID(); ids.push(id);
      await store.createWorkspace({ id, organizationId: who.org, creatorUserId: who.user, repository: "example/project",
        branch: `zeros/${id}`, baseBranch: "main", name: "Project", computerBuildId: null });
    }
    return ids;
  }
  /** A workspace that slept: its machine is stopped at Boat, and a person asks for it again. */
  async function waking(who: Owner): Promise<string> {
    const [id] = await creating(who), places = boat.places;
    boat.places = Number.POSITIVE_INFINITY;
    const { sandboxId } = await boat.create({ kind: "workspace", organizationId: who.org, workspaceId: id!, key: `made-${id}`, name: id!, env: {} } as never);
    boat.places = places;
    Object.assign(boat.machines.get(sandboxId)!, { state: "archived", stoppedAt: Date.now() + passed });
    await pool.query(`UPDATE cloud_v2_workspaces SET state='starting',boat_sandbox_id=$2,lease_renewed_at=clock_timestamp()-interval '3 hours',
      updated_at=clock_timestamp(),attempts=0,next_attempt_at=NULL WHERE id=$1`, [id, sandboxId]);
    return id!;
  }
  /** The first starts are refused; the server looks again right after each (settled), here by hand. */
  const refused = async () => { await lifecycle.tick(); await lifecycle.tick(); };
  const row = async (id: string) => (await pool.query<{ state: string; error_code: string | null; boat_sandbox_id: string | null; attempts: number }>(
    "SELECT state,error_code,boat_sandbox_id,attempts FROM cloud_v2_workspaces WHERE id=$1", [id])).rows[0]!;
  const count = async (state: string) => Number((await pool.query("SELECT count(*) FROM cloud_v2_workspaces WHERE state=$1", [state])).rows[0].count);
  const placed = async () => (await pool.query<{ id: string }>("SELECT id FROM cloud_v2_workspaces WHERE state='creating' AND boat_sandbox_id IS NOT NULL ORDER BY lease_renewed_at")).rows.map(entry => entry.id);
  const hello = async (id: string) => store.acceptWorkerHello(await store.rotateWorkerToken(id), randomUUID());
  /** A person is done with a workspace: its machine stops and frees a place. */
  async function sleeps(id: string) {
    const { boat_sandbox_id } = await row(id);
    Object.assign(boat.machines.get(boat_sandbox_id!)!, { state: "archived", stoppedAt: Date.now() + passed });
    await pool.query("UPDATE cloud_v2_workspaces SET state='stopped' WHERE id=$1", [id]);
  }
  const start = (who: Owner, kind: "new" | "wake") => kind === "new" ? creating(who).then(ids => ids[0]!) : waking(who);
  const kinds = [["an organization's", "new", false], ["a person's", "new", true], ["an organization's", "wake", false], ["a person's", "wake", true]] as const;

  it("brings all 40 starts through ten places, with nobody failed and no crowd at the door", async () => {
    const ids = [...await creating(await owner(), 20), ...await creating(await owner(true), 20)], arrived = new Set<string>();
    boat.places = 10;
    let rounds = 0;
    for (; arrived.size < 40 && rounds < 60; rounds++) {
      await lifecycle.tick();
      const now = await placed();
      for (const id of now) { await hello(id); arrived.add(id); }
      // Two people finish in each round.
      for (const { id } of (await pool.query<{ id: string }>("SELECT id FROM cloud_v2_workspaces WHERE state='running' ORDER BY running_at LIMIT 2")).rows)
        if (arrived.size > 9) await sleeps(id);
      await later(21_000);
    }
    expect(arrived).toEqual(new Set(ids));
    expect(await count("failed")).toBe(0);
    // Four can be under way when Boat first says no. After that one asks for all.
    expect(boat.refusedStarts).toBeLessThanOrEqual(rounds + 4);
  }, 60_000);

  it.each(kinds)("doesn't count a refusal as a failed try, for %s workspace (%s)", async (_whose, kind, personal) => {
    boat.places = 0;
    const who = await owner(personal), id = await start(who, kind);
    for (let round = 0; round < 20; round++) { await lifecycle.tick(); await later(21_000); }
    expect(boat.refusedStarts).toBe(20);
    expect(await row(id)).toMatchObject({ state: kind === "new" ? "creating" : "starting", attempts: 0 });
    expect((await store.get(id, who.user)).errorCode).toBeNull();
    boat.places = 1;
    await lifecycle.tick(); await hello(id);
    expect((await row(id)).state).toBe("running");
  });

  it("asks again when Boat says, not before", async () => {
    boat.places = 0; boat.placeWaitMs = 45_000;
    await creating(await owner(), 3);
    await lifecycle.tick();
    const first = boat.refusedStarts;
    await later(40_000); await lifecycle.tick();
    expect(boat.refusedStarts).toBe(first);
    await later(6_000); await lifecycle.tick();
    expect(boat.refusedStarts).toBe(first + 1);
  });

  it("lets one ask for all, and all go on as soon as it gets a place", async () => {
    boat.places = 0;
    await creating(await owner(), 12);
    await lifecycle.tick();
    const first = boat.refusedStarts;
    expect(first).toBeLessThanOrEqual(4);
    for (let round = 1; round <= 3; round++) { await later(21_000); await lifecycle.tick(); expect(boat.refusedStarts).toBe(first + round); }
    boat.places = 100;
    await later(21_000); await lifecycle.tick();
    expect(await placed()).toHaveLength(1);
    // No further wait: the next passes take as many as fit.
    await lifecycle.tick(); await lifecycle.tick(); await lifecycle.tick();
    expect(await placed()).toHaveLength(12);
  });

  it("goes in turns: one organization's 200 don't stand before another's one", async () => {
    boat.places = 0;
    const many = await owner(), one = await owner(), person = await owner(true);
    await creating(many, 200);
    await lifecycle.tick();
    const [single] = await creating(one), [own] = await creating(person);
    const order: string[] = [];
    for (let place = 1; place <= 5; place++) {
      boat.places = place;
      await later(21_000); await lifecycle.tick();
      order.push(...(await placed()).filter(id => !order.includes(id)));
      await lifecycle.tick();
      expect(await placed()).toHaveLength(place);
    }
    // The first of each before the second of any.
    expect(order.slice(0, 3)).toEqual(expect.arrayContaining([single, own]));
    expect(order.slice(3)).not.toContain(single);
  }, 60_000);

  it("keeps turns while everything fits as well", async () => {
    await creating(await owner(), 20);
    const [single] = await creating(await owner());
    await lifecycle.tick(); await lifecycle.tick();
    expect(await placed()).toContain(single);
  });

  it.each(["a missing image", "a failed request"])("never holds others for a refusal that belongs to one workspace: %s", async reason => {
    boat.places = 0;
    const who = await owner(), [broken] = await creating(who), others = await creating(who, 2), create = boat.create.bind(boat);
    await lifecycle.tick();
    boat.places = 10;
    vi.spyOn(boat, "create").mockImplementation(async input => {
      if (input.key === broken) throw new CloudProviderError(reason === "a missing image" ? "provider_not_found" : "provider_request_failed", "refused", reason !== "a missing image",
        { httpStatus: reason === "a missing image" ? 404 : 502 });
      return create(input);
    });
    await later(21_000);
    // The broken one is the oldest, so it asks for all. Its own failure says nothing about places.
    await lifecycle.tick(); await lifecycle.tick(); await lifecycle.tick();
    expect(await placed()).toEqual(expect.arrayContaining(others));
    // Its own failures are counted and end it, as before.
    expect((await row(broken!)).attempts).toBeGreaterThan(0);
    for (let round = 0; round < 12; round++) { await later(5 * MINUTE); await lifecycle.tick(); }
    expect((await row(broken!)).state).toBe("failed");
  });

  it("doesn't let one start that hangs at Boat hold the others back", async () => {
    boat.places = 0;
    const who = await owner(), [hangs] = await creating(who), others = await creating(who, 3), create = boat.create.bind(boat);
    await lifecycle.tick();
    boat.places = 10;
    const release = Promise.withResolvers<void>();
    vi.spyOn(boat, "create").mockImplementation(async input => { if (input.key === hangs) await release.promise; return create(input); });
    await later(21_000);
    const stuck = lifecycle.tick(), passes = [];
    try {
      await vi.waitFor(() => expect(vi.mocked(boat.create)).toHaveBeenCalled());
      await later(31_000);
      for (let round = 0; round < 3; round++) { passes.push(lifecycle.tick()); await new Promise(resolve => setTimeout(resolve, 150)); }
      expect(await placed()).toEqual(expect.arrayContaining(others));
    } finally { release.resolve(); await Promise.all([stuck, ...passes]); }
    expect(await placed()).toContain(hangs);
  });

  it("stops and deletes while others wait, and the ones that wait", async () => {
    const who = await owner(), [running] = await creating(who);
    await lifecycle.tick(); await hello(running!);
    boat.places = 1;
    const [gone] = await creating(who), waits = await waking(who), last = await waking(who);
    await lifecycle.tick();
    await store.transition(gone!, ["creating"], "deleting");
    await store.transition(waits, ["starting"], "stopping");
    await store.transition(running!, ["running"], "deleting");
    await lifecycle.tick();
    expect((await row(gone!)).state).toBe("deleted");
    expect((await row(waits)).state).toBe("stopped");
    expect((await row(running!)).state).toBe("deleted");
    expect((await row(last)).state).toBe("starting");
    await later(21_000); await lifecycle.tick(); await hello(last);
    expect((await row(last)).state).toBe("running");
  });

  it.each(kinds)("waits one hour from the first refusal, over a restart of the server, and a new try works, for %s workspace (%s)", async (_whose, kind, personal) => {
    boat.places = 0;
    const id = await start(await owner(personal), kind);
    await lifecycle.tick();
    await later(30 * MINUTE); await lifecycle.tick();
    restart();
    await lifecycle.tick();
    await later(29 * MINUTE); await lifecycle.tick();
    expect((await row(id)).state).toBe(kind === "new" ? "creating" : "starting");
    await later(1.5 * MINUTE); await lifecycle.tick(); await lifecycle.tick();
    expect(await row(id)).toMatchObject({ state: "failed", error_code: "provider_rate_limited" });
    boat.places = 1;
    if (kind === "wake") {
      await store.transition(id, ["failed"], "starting");
      await later(21_000); await lifecycle.tick(); await hello(id);
      expect((await row(id)).state).toBe("running");
    }
  });

  it("loses nobody who stands behind others when the server is away for longer than ten minutes", async () => {
    boat.places = 0;
    const who = await owner(), ids = await creating(who, 9);
    for (let index = 0; index < 3; index++) ids.push(await waking(await owner(true)));
    await refused();
    // One more comes while nobody may ask.
    await later(5_000); ids.push(...await creating(await owner())); await lifecycle.tick();
    await later(20 * MINUTE); restart();
    boat.places = 50;
    for (let round = 0; round < 6; round++) { await lifecycle.tick(); await later(1_000); }
    for (const id of ids) await hello(id);
    expect(await count("running")).toBe(ids.length);
  });

  it.each(["new", "wake"] as const)("keeps to itself that a start waits, and forgets it with the wait (%s)", async kind => {
    boat.places = 0;
    const who = await owner(), first = await start(who, kind), behind: string[] = [];
    for (let index = 0; index < 5; index++) behind.push(await start(who, kind));
    await refused();
    for (const id of [first, ...behind]) {
      expect((await row(id)).error_code).toBe("provider_place_wait");
      expect((await store.get(id, who.user)).errorCode).toBeNull();
      expect((await store.list(who.org, who.user)).find(workspace => workspace.id === id)?.errorCode).toBeNull();
    }
    if (kind === "wake") {
      // A person's Stop ends the wait; the next start is a new one, with ten minutes of its own.
      await store.requestLifecycle(behind[0]!, who.user, "stop");
      expect(await row(behind[0]!)).toMatchObject({ state: "stopping", error_code: null });
    }
    boat.places = 50;
    await later(21_000); await lifecycle.tick(); await hello(first);
    expect(await row(first)).toMatchObject({ state: "running", error_code: null });
  });

  it("ends everybody's hour, not only the hour of the one that asks", async () => {
    boat.places = 0;
    const ids = await creating(await owner(), 6);
    await refused();
    // Near the end Boat names five minutes, so nobody may ask when the hour is over.
    await later(59 * MINUTE); boat.placeWaitMs = 5 * MINUTE;
    await refused();
    // A younger one of another organization stands before them.
    const [young] = await creating(await owner());
    await later(2 * MINUTE);
    const asked = boat.refusedStarts;
    for (let round = 0; round < 3; round++) await lifecycle.tick();
    expect(boat.refusedStarts).toBe(asked);
    for (const id of ids) expect(await row(id)).toMatchObject({ state: "failed", error_code: "provider_rate_limited" });
    expect((await row(young!)).state).toBe("creating");
  });

  it("still ends a start that failed for its own reason after ten minutes, also while others wait", async () => {
    const who = await owner(), [own] = await creating(who);
    vi.spyOn(boat, "create").mockRejectedValueOnce(new CloudProviderError("provider_request_failed", "down", true, { httpStatus: 502 }));
    await lifecycle.tick();
    boat.places = 0;
    const [waits] = await creating(who);
    await refused();
    await later(11 * MINUTE); await lifecycle.tick();
    expect(await row(own!)).toMatchObject({ state: "failed", error_code: "worker_boot_timeout" });
    expect((await row(waits!)).state).toBe("creating");
  });

  it("counts the hour from the first refusal, not from a failure of its own before it", async () => {
    const [id] = await creating(await owner()), create = boat.create.bind(boat), failing = vi.spyOn(boat, "create");
    failing.mockRejectedValueOnce(new CloudProviderError("provider_request_failed", "down", true, { httpStatus: 502 }));
    await lifecycle.tick();
    await later(8 * MINUTE);
    failing.mockImplementation(create); boat.places = 0;
    await lifecycle.tick();
    await later(55 * MINUTE); await lifecycle.tick();
    expect((await row(id!)).state).toBe("creating");
    await later(6 * MINUTE); await lifecycle.tick(); await lifecycle.tick();
    expect((await row(id!)).state).toBe("failed");
  });

  it.each(kinds.flatMap(([whose, kind, personal]) => [false, true].map(restarted => [whose, kind, personal, restarted] as const)))(
    "gives a start its full ten minutes once it has a place, for %s workspace (%s, personal %s, server restarted %s)", async (_whose, kind, personal, restarted) => {
      boat.places = 0;
      const id = await start(await owner(personal), kind);
      await lifecycle.tick();
      await later(40 * MINUTE);
      boat.places = 1;
      await lifecycle.tick();
      if (restarted) restart();
      await later(9 * MINUTE); await lifecycle.tick();
      expect((await row(id)).state).toBe(kind === "new" ? "creating" : "starting");
      await later(2 * MINUTE); await lifecycle.tick();
      if (restarted && kind === "wake") { await later(9 * MINUTE); await lifecycle.tick(); }
      expect(await row(id)).toMatchObject({ state: "failed", error_code: "worker_boot_timeout" });
    });

  it("still fails a start whose worker never answers after ten minutes", async () => {
    const who = await owner(), ids = [await start(who, "new"), await start(who, "wake")];
    await lifecycle.tick();
    for (let round = 0; round < 6; round++) { await later(2 * MINUTE); await lifecycle.tick(); }
    for (const id of ids) expect(await row(id)).toMatchObject({ state: "failed", error_code: "worker_boot_timeout" });
  });

  it("doesn't make a machine that already runs wait for a place", async () => {
    const who = await owner(), [id] = await creating(who);
    await lifecycle.tick(); await hello(id!);
    boat.places = 1;
    await creating(who); await lifecycle.tick();
    const resumes = boat.calls.filter(call => call.op === "resume").length;
    // The worker's runtime was refused: it starts again on the same, running machine.
    await pool.query("UPDATE cloud_v2_workspaces SET state='starting',updated_at=clock_timestamp()+interval '1 second',attempts=0,next_attempt_at=clock_timestamp(),worker_boot_id=NULL,worker_token_hash=NULL,error_code='worker_runtime_mismatch' WHERE id=$1", [id]);
    await lifecycle.tick();
    expect(boat.calls.filter(call => call.op === "resume")).toHaveLength(resumes + 1);
  });

  it("starts the image build a waiting workspace needs, and no other, while somebody waits", async () => {
    const who = await owner(), other = await owner(), prices = vi.fn(async () => ({ nextStartDollars: 0 }));
    const { freeStarts } = new BoatCloudV2Compute({ request: prices } as never, undefined, undefined, { channel: "alpha", freeStartsOnly: true, peopleWait: () => queue.waiting(), info: () => {} });
    const computers = new CloudV2Computers(pool, pool, (async () => null) as never, (async () => null) as never, { readyCopies: true, runtimeSha256: runtime.sha256 });
    for (const { org } of [who, other]) await pool.query("INSERT INTO cloud_v2_computers (org_id, recipe_revision, install_script) VALUES ($1, 1, 'echo tools')", [org]);
    await computers.ensureBase(other.org);
    boat.places = 0;
    await creating(who); await lifecycle.tick();
    expect(queue.waiting()).toBe(true);
    // Nobody waits for the other organization's build: it is our own upkeep.
    expect(await computers.claim(runtime.sha256, { freeStarts: freeStarts! })).toBeNull();
    const base = await computers.ensureBase(who.org) as { buildId?: string };
    const build = (await pool.query<{ id: string }>("SELECT id FROM cloud_v2_computer_builds WHERE org_id=$1", [who.org])).rows[0]!;
    expect(base).toBeTruthy();
    const [needs] = await creating(who);
    await pool.query("UPDATE cloud_v2_workspaces SET computer_build_id=$2,waiting_for_base_at=clock_timestamp() WHERE id=$1", [needs, build.id]);
    expect((await computers.claim(runtime.sha256, { freeStarts: freeStarts! }))?.id).toBe(build.id);
    expect(await computers.claim(runtime.sha256, { freeStarts: freeStarts! })).toBeNull();
    // Somebody got a place: the upkeep goes on, on a free start.
    boat.places = 10;
    await later(21_000); await lifecycle.tick();
    expect(queue.waiting()).toBe(false);
    expect(await computers.claim(runtime.sha256, { freeStarts: freeStarts! })).toMatchObject({ organizationId: other.org });
  });

  it("looks again when the next one may ask, not all the time, and at once after a place", async () => {
    boat.places = 0;
    await creating(await owner(), 6);
    lifecycle = new CloudV2Lifecycle({ store, compute: boat, runtime, publicKeys, startQueue: queue, sealPortToken: () => ({ encrypted: true }),
      stopWorker: async () => true, bootEnv: () => ({}), sandboxName: workspace => `zeros-fixture-${workspace.id}`, sleep: async () => {} }, 20);
    boat.placeWaitMs = 1_000;
    let done = () => {};
    const busy = new Promise<void>(resolve => { done = resolve; });
    const claims = vi.spyOn(store, "claimPending"), stop = lifecycle.start();
    try {
      await vi.waitFor(() => expect(boat.refusedStarts).toBeGreaterThan(0), { timeout: 5_000 });
      await new Promise(resolve => setTimeout(resolve, 200));
      const before = claims.mock.calls.length;
      await new Promise(resolve => setTimeout(resolve, 500));
      expect(claims.mock.calls.length - before).toBeLessThanOrEqual(4);
      // The one that gets the first place is still busy with its machine when the others go on.
      const record = store.recordInitialSandbox.bind(store), create = boat.create.bind(boat);
      vi.spyOn(boat, "create").mockImplementationOnce(async input => { await new Promise(resolve => setTimeout(resolve, 300)); return create(input); });
      vi.spyOn(store, "recordInitialSandbox").mockImplementationOnce(async (...args) => { const recorded = await record(...args); await busy; return recorded; });
      boat.places = 100;
      await vi.waitFor(async () => expect(await placed()).toHaveLength(6), { timeout: 2_500 });
    } finally { done(); await stop(); }
  });
});
