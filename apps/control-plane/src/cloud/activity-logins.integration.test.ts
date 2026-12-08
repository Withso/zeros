import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { observeTransactionTiming } from "../request-timing.js";
import { executionFixture, type ExecutionFixture } from "./execution/test-fixture.js";

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
suite("worker activity's login refresh, remembered per workspace", () => {
  let pool: pg.Pool, listeners: pg.Pool, f: ExecutionFixture;
  // A named LISTEN session, so ending it never touches another file's session in the shared database.
  const listenerName = `activity-logins-${randomUUID().slice(0, 8)}`;
  beforeAll(() => {
    pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 });
    listeners = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 4, application_name: listenerName });
  });
  afterAll(async () => { await pool.end(); await listeners.end(); });
  afterEach(async () => { vi.restoreAllMocks(); await f?.close(); });

  let confirms: ReturnType<typeof vi.spyOn>;
  const setup = async (mode: "off" | "shadow" | "on", options: { heartbeatMs?: number; listenerPool?: pg.Pool } = {}) => {
    f = await executionFixture(pool, { teamOwnership: true, workerSessionCache: mode, listenerPool: options.listenerPool ?? listeners,
      ...(options.heartbeatMs ? { workerSessionHeartbeatMs: options.heartbeatMs } : {}) });
    await f.login(f.creator, "claude"); await f.activate();
    expect((await f.hello()).status).toBe(200);
    await pool.query("UPDATE cloud_v2_workspaces SET state='running' WHERE id=$1", [f.workspace.id]);
    confirms = vi.spyOn(f.cp.execution.deps.logins, "confirmAvailability");
    const cache = f.cp.workers.workerSessionCache;
    if (mode !== "off") { await vi.waitFor(() => expect(cache?.healthy()).toBe(true), { timeout: 10_000 }); await settle(); }
    return cache;
  };
  /** Notices arrive in commit order: once this marker is seen, every earlier commit's notice was too. */
  const settle = async () => {
    const cache = f.cp.workers.workerSessionCache!, marker = randomUUID(), seen: string[] = [];
    const original = cache.invalidate.bind(cache);
    const spy = vi.spyOn(cache, "invalidate").mockImplementation(scope => { if (scope.workspaceId) seen.push(scope.workspaceId); original(scope); });
    try {
      await pool.query("SELECT pg_notify('zeros_cloud_v2_worker_session', $1)", [`w:${marker}`]);
      await vi.waitFor(() => expect(seen).toContain(marker), { timeout: 5_000 });
    } finally { spy.mockRestore(); }
  };
  /** One activity report through HTTP: the reply's login revision and the transactions it cost. */
  const report = async () => {
    let transactions = -1;
    const response = await observeTransactionTiming(() => f.worker("activity", { idle: true }), summary => { transactions = summary.transactions; });
    expect(response.status).toBe(200);
    return { loginRevision: (await response.json() as { loginRevision: string }).loginRevision, transactions };
  };
  const map = async () => (await pool.query("SELECT creator_agent_logins FROM cloud_v2_workspaces WHERE id=$1", [f.workspace.id])).rows[0].creator_agent_logins;
  const hold = (from: string) => pool.query(`INSERT INTO organization_member_seat_periods(org_id,user_id,pro_periods,hold_periods)
    VALUES($1,$2,tstzmultirange(),tstzmultirange(tstzrange(now()+$3::interval,NULL)))
    ON CONFLICT (org_id,user_id) DO UPDATE SET pro_periods=EXCLUDED.pro_periods, hold_periods=EXCLUDED.hold_periods`, [f.organizationId, f.creator.id, from]);
  /** Drops this process's notices from here on, as a lost NOTIFY would. */
  const lose = () => vi.spyOn(f.cp.workers.workerSessionCache!, "invalidate").mockImplementation(() => {});

  it("runs the serializable refresh on every report with the cache off", async () => {
    await setup("off");
    const first = await report(), second = await report();
    expect([first.transactions, second.transactions]).toEqual([2, 2]);
    expect(second.loginRevision).toBe(first.loginRevision);
  });

  it("skips the refresh for a repeated report once a refresh confirmed the map", async () => {
    await setup("on");
    const first = await report();
    expect(first.transactions).toBe(2);
    const second = await report(), third = await report();
    expect([second.transactions, third.transactions]).toEqual([1, 1]);
    expect([second.loginRevision, third.loginRevision]).toEqual([first.loginRevision, first.loginRevision]);
    expect(confirms).toHaveBeenCalledTimes(1);
    expect(await map()).toEqual({ claude: true });
  });

  it("refreshes after a login change whose notice is lost: the activity read sees its login_revision", async () => {
    await setup("on");
    const first = await report();
    lose();
    await f.login(f.creator, "codex");
    const next = await report();
    expect(next.transactions).toBe(2);
    expect(BigInt(next.loginRevision)).toBeGreaterThan(BigInt(first.loginRevision));
    expect(await map()).toEqual({ claude: true, codex: true });
  });

  it.each([
    ["the creator is put on Hold", () => hold("-1 day")],
    ["the creator's account is suspended", () => pool.query("UPDATE users SET auth_status='suspended' WHERE id=$1", [f.creator.id])],
    ["the creator leaves the organization", () => pool.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [f.organizationId, f.creator.id])],
  ])("refreshes once %s, dropped by its notice", async (_name, change) => {
    await setup("on");
    await report(); await report();
    expect(confirms).toHaveBeenCalledTimes(1);
    await change(); await settle();
    await report();
    expect(confirms).toHaveBeenCalledTimes(2);
    expect(await map()).toEqual({});
  });

  it("keeps nothing from a refresh that a change overtook, whichever of its notice and the store comes first", async () => {
    await setup("on");
    const service = f.cp.execution.deps.logins as unknown as { presentationSnapshot(...args: unknown[]): Promise<unknown> };
    const snapshot = service.presentationSnapshot.bind(service);
    let raced = false;
    vi.spyOn(service, "presentationSnapshot").mockImplementation(async (...args: unknown[]) => {
      const value = await snapshot(...args);
      // Hold commits after the refresh's snapshot; its notice may land before or after the refresh stores.
      if (!raced) { raced = true; await hold("-1 day"); }
      return value;
    });
    await report();
    await settle();
    expect(await map()).toEqual({ claude: true });
    const next = await report();
    expect(next.transactions).toBe(2);
    expect(await map()).toEqual({});
  });

  it("keeps nothing past the creator's next Hold boundary, which no write announces", async () => {
    await setup("on");
    await hold("1500 milliseconds"); await settle();
    await report();
    expect((await report()).transactions).toBe(1);
    await new Promise(resolve => setTimeout(resolve, 1_600));
    expect((await report()).transactions).toBe(2);
    expect(await map()).toEqual({});
  });

  it("refreshes within the proof window once its LISTEN session is deaf, and never remembers a workspace left without a Creator", { timeout: 20_000 }, async () => {
    // A pool of its own: a replaced deaf session backs off the next replacement on the same listener.
    const own = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 2, application_name: `${listenerName}-deaf` });
    const sessions: pg.PoolClient[] = [];
    own.on("acquire", client => sessions.push(client));
    try {
      const cache = (await setup("on", { heartbeatMs: 300, listenerPool: own }))!;
      await report();
      expect((await report()).transactions).toBe(1);
      await sessions.at(-1)!.query("UNLISTEN *");
      // Its notice is lost: the remembered map may answer until proof lapses, three beats after the last one heard.
      const published = vi.spyOn(f.cp.execution.maintenance, "publish");
      await hold("-1 day");
      const started = Date.now();
      await vi.waitFor(async () => { await report(); expect(await map()).toEqual({}); }, { timeout: 3_000, interval: 50 });
      expect(Date.now() - started).toBeLessThan(1_500);
      // The refresh came from the lapse itself: no maintenance had run to absent the Creator and bump login_revision.
      expect(published).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(cache.healthy()).toBe(true), { timeout: 5_000 });
      // Maintenance then marks the held Creator absent; a workspace with no Creator is never remembered.
      await f.cp.execution.maintenance.workspace(f.workspace.id);
      expect((await pool.query("SELECT creator_absent_reason FROM cloud_v2_workspaces WHERE id=$1", [f.workspace.id])).rows[0].creator_absent_reason).toBe("hold");
      expect([(await report()).transactions, (await report()).transactions]).toEqual([2, 2]);
      expect(await map()).toEqual({});
    } finally { await f.close(); await own.end(); }
  });

  it("always refreshes in shadow mode, and counts a remembered map the refresh contradicts", async () => {
    const cache = (await setup("shadow"))!;
    await report();
    expect((await report()).transactions).toBe(2);
    expect(cache.counters.mismatches).toBe(0);
    lose();
    await hold("-1 day");
    expect((await report()).transactions).toBe(2);
    expect(await map()).toEqual({});
    expect([...cache.mismatchReasons]).toEqual([["availability", 1]]);
  });
});
