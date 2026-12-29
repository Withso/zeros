import { crossBoundary, schedulePlan } from "../test-organization-plan.js";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { withSystemTx } from "../db.js";
import { observeTransactionTiming } from "../request-timing.js";
import { CloudEnvironments } from "./environment-store.js";
import { executionFixture, type ExecutionFixture } from "./execution/test-fixture.js";
import { grantTestPro } from "../test-pro.js";
import { WORKER_SESSION_CACHE_INPUTS, workerSessionBounds } from "./worker-session-cache.js";

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
suite("worker session verdicts for environment reload", () => {
  let pool: pg.Pool, listeners: pg.Pool, f: ExecutionFixture;
  // This suite's LISTEN session is named, so ending it never touches another file's session in the shared database.
  const listenerName = `worker-session-cache-${randomUUID().slice(0, 8)}`;
  const features = () => `${f.features.split(",").filter(feature => feature !== "acting-user-v1").join(",")},workspace-environment-reload-v1`;
  beforeAll(() => {
    pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 });
    listeners = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 4, application_name: listenerName });
  });
  afterAll(async () => { await pool.end(); await listeners.end(); });
  afterEach(async () => { vi.restoreAllMocks(); await f?.close(); });

  const setup = async (workerSessionCache: "off" | "shadow" | "on",
    options: { personal?: boolean; heartbeatMs?: number; listenerPool?: pg.Pool } = {}) => {
    const heartbeat = options.heartbeatMs ? { workerSessionHeartbeatMs: options.heartbeatMs } : {};
    const listenerPool = options.listenerPool ?? listeners;
    f = await executionFixture(pool, options.personal ? { personal: true, workerSessionCache, listenerPool, ...heartbeat }
      : { teamOwnership: true, workerSessionCache, listenerPool, ...heartbeat });
    expect((await f.hello(features())).status).toBe(200);
    const cache = f.cp.workers.workerSessionCache;
    if (workerSessionCache !== "off") { await vi.waitFor(() => expect(cache?.healthy()).toBe(true), { timeout: 10_000 }); await settle(); }
    return cache;
  };
  /** Notices arrive in commit order: once this marker is seen, every earlier commit's notice was too. Other files share
   * the database and its notices, so only the marker itself counts. */
  const settle = async () => {
    const cache = f.cp.workers.workerSessionCache!, marker = randomUUID(), seen: string[] = [];
    const original = cache.invalidate.bind(cache);
    const spy = vi.spyOn(cache, "invalidate").mockImplementation(scope => { if (scope.workspaceId) seen.push(scope.workspaceId); original(scope); });
    try {
      await pool.query("SELECT pg_notify('zeros_cloud_v2_worker_session', $1)", [`w:${marker}`]);
      await vi.waitFor(() => expect(seen).toContain(marker), { timeout: 5_000 });
    } finally { spy.mockRestore(); }
  };
  /** One poll's status, body and transactions; `during` runs while a held poll waits. */
  const poll = async (options: { known?: string[]; waitMs?: number; during?: () => Promise<void> } = {}) => {
    let transactions = -1;
    const response = await observeTransactionTiming(async () => {
      const pending = f.worker("environment-reload", { known: options.known ?? [], waitMs: options.waitMs ?? 0 }, { features: features() });
      if (options.during) { await new Promise(resolve => setTimeout(resolve, 150)); await options.during(); }
      return pending;
    }, summary => { transactions = summary.transactions; });
    return { status: response.status, body: await response.json() as { updates?: unknown[] }, transactions };
  };
  /** A notice is delivered asynchronously after its commit: run `write`, then wait until the cache has handled it. */
  const invalidating = async (write: () => Promise<unknown>) => { await write(); await settle(); };
  /** The creator's Pro from a staff benefit alone. */
  const staffPro = async (x: ExecutionFixture) => {
    await pool.query("UPDATE users SET staff_role='developer' WHERE id=$1", [x.creator.id]);
    await pool.query("INSERT INTO staff_pro_benefits(user_id) VALUES($1) ON CONFLICT (user_id) DO UPDATE SET revoked_at=NULL", [x.creator.id]);
    await pool.query("DELETE FROM account_entitlements WHERE user_id=$1", [x.creator.id]);
  };
  const environments = () => new CloudEnvironments(pool, f.keys, async () => ({ repositoryId: "42", assertCurrent: async () => {}, assertReadable: async () => {} }));

  it("rechecks a quiet poll on a plan write, start and end", async () => {
    await setup("on");
    expect((await poll()).transactions).toBe(1);
    expect((await poll()).transactions).toBe(0);
    const edges = await schedulePlan(pool, f);
    await settle();
    for (const edge of edges) {
      expect((await poll()).transactions).toBe(1);
      expect((await poll()).transactions).toBe(0);
      await crossBoundary(edge);
    }
    expect((await poll()).transactions).toBe(1);
  }, 30_000);

  it("reads on every poll with the flag off", async () => {
    expect(await setup("off")).toBeUndefined();
    expect(await poll()).toEqual({ status: 200, body: { updates: [] }, transactions: 1 });
    expect(await poll()).toEqual({ status: 200, body: { updates: [] }, transactions: 1 });
  });

  it("answers a repeated quiet poll from memory, held or not, and reads again for another known set", async () => {
    const cache = (await setup("on"))!;
    expect(await poll()).toEqual({ status: 200, body: { updates: [] }, transactions: 1 });
    expect(await poll()).toEqual({ status: 200, body: { updates: [] }, transactions: 0 });
    expect(await poll({ waitMs: 300 })).toEqual({ status: 200, body: { updates: [] }, transactions: 0 });
    expect((await poll({ known: [randomUUID()] })).transactions).toBe(1);
    expect(cache.counters).toMatchObject({ hits: 2, loads: 2, mismatches: 0 });
  });

  it.each([
    ["the creator leaves the organization", (x: ExecutionFixture) => pool.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [x.organizationId, x.creator.id])],
    ["the creator's account is suspended", (x: ExecutionFixture) => pool.query("UPDATE users SET auth_status='suspended' WHERE id=$1", [x.creator.id])],
    ["the organization turns cloud workspaces off", (x: ExecutionFixture) => pool.query("UPDATE organizations SET cloud_workspaces_allowed=false WHERE id=$1", [x.organizationId])],
    ["another boot replaces the worker", (x: ExecutionFixture) => pool.query("UPDATE cloud_v2_workspaces SET worker_boot_id=$2 WHERE id=$1", [x.workspace.id, randomUUID()])],
    ["the creator is put on Hold", (x: ExecutionFixture) => pool.query(`INSERT INTO organization_member_seat_periods(org_id,user_id,pro_periods,hold_periods)
      VALUES($1,$2,tstzmultirange(),tstzmultirange(tstzrange(now(),NULL))) ON CONFLICT (org_id,user_id) DO UPDATE SET pro_periods=EXCLUDED.pro_periods, hold_periods=EXCLUDED.hold_periods`, [x.organizationId, x.creator.id])],
  ])("refuses the next poll after a commit that ends access: %s", async (_name, revoke) => {
    await setup("on");
    expect((await poll()).transactions).toBe(1);
    expect((await poll()).transactions).toBe(0);
    await invalidating(() => revoke(f));
    const after = await poll();
    expect(after.status).toBe(401);
    expect(after.transactions).toBe(1);
  });

  // Inputs the session read reaches only inside SQL functions (account_pro_active, staff_pro_live), which a plan does
  // not show: a Personal organization's access is its owner's Pro, from an entitlement or a staff benefit.
  it.each([
    ["the owner's entitlement lapses", async () => {}, (x: ExecutionFixture) => pool.query("UPDATE account_entitlements SET status='expired' WHERE user_id=$1", [x.creator.id])],
    ["the owner's entitlement is removed", async () => {}, (x: ExecutionFixture) => pool.query("DELETE FROM account_entitlements WHERE user_id=$1", [x.creator.id])],
    ["the owner's staff benefit is revoked", staffPro, (x: ExecutionFixture) => pool.query("UPDATE staff_pro_benefits SET revoked_at=now() WHERE user_id=$1", [x.creator.id])],
    ["the owner's staff role is removed", staffPro, (x: ExecutionFixture) => pool.query("UPDATE users SET staff_role=NULL WHERE id=$1", [x.creator.id])],
  ])("refuses the next poll in a Personal organization after a commit that ends the owner's Pro: %s", async (_name, prepare, revoke) => {
    await setup("on", { personal: true });
    await invalidating(() => prepare(f));
    expect((await poll()).transactions).toBe(1);
    expect((await poll()).transactions).toBe(0);
    await invalidating(() => revoke(f));
    const after = await poll();
    expect(after.status).toBe(401);
    expect(after.transactions).toBe(1);
  });

  it("serves nothing once this process's own beat stops arriving, and again once it is back", async () => {
    const cache = (await setup("on", { heartbeatMs: 300 }))!;
    // An N-1 process's heartbeat on this channel proves nothing about this session.
    await pool.query("SELECT pg_notify('zeros_cloud_v2_worker_session', $1)", [`h:${randomUUID()}`]);
    expect((await poll()).transactions).toBe(1);
    expect((await poll()).transactions).toBe(0);
    expect(cache.counters.heartbeatsSeen).toBeGreaterThanOrEqual(1);
    // The listener pool's beat fails (its connection is refused); every request's still succeeds.
    const connect = pool.connect.bind(pool);
    let blocked = true;
    vi.spyOn(pool, "connect").mockImplementation(((...args: unknown[]) => blocked && new Error().stack?.includes("postgres-notifications.ts")
      ? Promise.reject(new Error("fixture: heartbeat refused")) : (connect as (...a: unknown[]) => unknown)(...args)) as never);
    await vi.waitFor(() => expect(cache.healthy()).toBe(false), { timeout: 5_000 });
    expect((await poll()).transactions).toBe(1);
    expect((await poll()).transactions).toBe(1);
    expect(cache.size).toBe(0);
    await vi.waitFor(() => expect(cache.counters.triggerCheckFailures).toBeGreaterThanOrEqual(1), { timeout: 3_000 });
    blocked = false;
    await vi.waitFor(() => expect(cache.healthy()).toBe(true), { timeout: 5_000 });
    expect((await poll()).transactions).toBe(1);
    expect((await poll()).transactions).toBe(0);
  });

  it("serves nothing while its LISTEN session is deaf with the socket up, and again once that session is replaced", async () => {
    // A pool of its own: a replaced deaf session backs off the next replacement on the same listener.
    const own = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 2, application_name: `${listenerName}-deaf` });
    const sessions: pg.PoolClient[] = [];
    own.on("acquire", client => sessions.push(client));
    try {
      const cache = (await setup("on", { heartbeatMs: 300, listenerPool: own }))!;
      expect((await poll()).transactions).toBe(1);
      expect((await poll()).transactions).toBe(0);
      const deaf = sessions.at(-1)!, before = sessions.length;
      await deaf.query("UNLISTEN *");
      // Lost within the proof window: every poll reads, and nothing cached survives. healthy() turns false as the
      // window passes; the lapse empties the cache from its timer just after, so both are awaited together.
      await vi.waitFor(() => expect({ healthy: cache.healthy(), size: cache.size }).toEqual({ healthy: false, size: 0 }), { timeout: 1_500 });
      expect((await poll()).transactions).toBe(1);
      expect((await poll()).transactions).toBe(1);
      await vi.waitFor(() => expect(cache.healthy()).toBe(true), { timeout: 5_000 });
      expect(sessions.length).toBeGreaterThan(before);
      expect((await poll()).transactions).toBe(1);
      expect((await poll()).transactions).toBe(0);
    } finally { await f.close(); await own.end(); }
  });

  it.each([
    ["the creator leaves the organization", (x: ExecutionFixture) => pool.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [x.organizationId, x.creator.id])],
    ["another boot replaces the worker", (x: ExecutionFixture) => pool.query("UPDATE cloud_v2_workspaces SET worker_boot_id=$2 WHERE id=$1", [x.workspace.id, randomUUID()])],
  ])("refuses within the proof window when %s while its LISTEN session is deaf, and still after recovery", { timeout: 20_000 }, async (_name, revoke) => {
    // A pool of its own: a replaced deaf session backs off the next replacement on the same listener.
    const own = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 2, application_name: `${listenerName}-deaf` });
    const sessions: pg.PoolClient[] = [];
    own.on("acquire", client => sessions.push(client));
    try {
      const cache = (await setup("on", { heartbeatMs: 300, listenerPool: own }))!;
      expect((await poll()).transactions).toBe(1);
      expect((await poll()).transactions).toBe(0);
      await sessions.at(-1)!.query("UNLISTEN *");
      // Its notice is lost: the cached verdict may answer until proof lapses, three beats after the last one heard.
      await revoke(f);
      const started = Date.now();
      await vi.waitFor(async () => expect((await poll()).status).toBe(401), { timeout: 3_000, interval: 50 });
      expect(Date.now() - started).toBeLessThan(1_500);
      await vi.waitFor(() => expect(cache.healthy()).toBe(true), { timeout: 5_000 });
      const after = await poll();
      expect(after.status).toBe(401);
      expect(after.transactions).toBe(1);
    } finally { await f.close(); await own.end(); }
  });

  it("serves nothing while any worker session trigger is disabled, and says so", async () => {
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(" ")); });
    const cache = (await setup("on", { heartbeatMs: 300 }))!;
    expect((await poll()).transactions).toBe(1);
    expect((await poll()).transactions).toBe(0);
    // Committed, so the heartbeat's check sees it; only this suite relies on staff_pro_benefits' worker session notices.
    await pool.query("ALTER TABLE staff_pro_benefits DISABLE TRIGGER zz_cloud_v2_worker_session");
    try {
      await vi.waitFor(() => expect(cache.healthy()).toBe(false), { timeout: 5_000 });
      expect(cache.size).toBe(0);
      expect((await poll()).transactions).toBe(1);
      expect((await poll()).transactions).toBe(1);
      expect(errors.some(line => line.includes("worker-session-cache disabled: 9 of 10 worker session triggers"))).toBe(true);
    } finally { await pool.query("ALTER TABLE staff_pro_benefits ENABLE TRIGGER zz_cloud_v2_worker_session"); }
    await vi.waitFor(() => expect(cache.healthy()).toBe(true), { timeout: 5_000 });
    expect((await poll()).transactions).toBe(1);
    expect((await poll()).transactions).toBe(0);
  });

  it("wakes a held cached poll on an environment save and returns the update", { timeout: 30_000 }, async () => {
    await setup("on");
    expect((await poll()).transactions).toBe(1);
    const started = Date.now();
    const woken = await poll({ waitMs: 20_000, during: async () => {
      await environments().patch(f.organizationId, f.creator.id, "42", "example/project", { expectedRevision: 0, variables: { SYNTHETIC: "value" } });
    } });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(woken.status).toBe(200);
    expect(woken.body.updates).toHaveLength(1);
    expect(woken.transactions).toBeGreaterThanOrEqual(1);
  });

  it("ends an entry at a Hold window's start, with no write at that instant", async () => {
    await setup("on");
    // Hold begins two seconds from now: the session read allows it, and the boundary read ends the entry then.
    await invalidating(() => pool.query(`INSERT INTO organization_member_seat_periods(org_id,user_id,pro_periods,hold_periods)
      VALUES($1,$2,tstzmultirange(),tstzmultirange(tstzrange(now()+interval '2 seconds',NULL))) ON CONFLICT (org_id,user_id) DO UPDATE SET pro_periods=EXCLUDED.pro_periods, hold_periods=EXCLUDED.hold_periods`,
    [f.organizationId, f.creator.id]));
    expect((await poll()).status).toBe(200);
    expect((await poll()).transactions).toBe(0);
    await new Promise(resolve => setTimeout(resolve, 2_100));
    const after = await poll();
    expect(after.status).toBe(401);
    expect(after.transactions).toBe(1);
  });

  it("drops every verdict when the LISTEN session is lost, and reads until it is back", async () => {
    const cache = (await setup("on"))!;
    expect((await poll()).transactions).toBe(1);
    expect((await poll()).transactions).toBe(0);
    const ended = await pool.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity
      WHERE datname=current_database() AND application_name=$1 AND query ILIKE '%LISTEN %zeros_cloud_v2_worker_session%'`, [listenerName]);
    expect(ended.rowCount).toBe(1);
    await vi.waitFor(() => expect(cache.size).toBe(0), { timeout: 5_000 });
    expect((await poll()).transactions).toBe(1);
    await vi.waitFor(() => expect(cache.healthy()).toBe(true), { timeout: 10_000 });
    expect((await poll()).transactions).toBe(1);
    expect((await poll()).transactions).toBe(0);
  });

  it("serves the live read in shadow mode and logs a mismatch with its reason, never the token", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(" ")); });
    const cache = (await setup("shadow"))!;
    expect((await poll()).transactions).toBe(1);
    expect((await poll()).transactions).toBe(1);
    expect(cache.counters).toMatchObject({ hits: 1, mismatches: 0 });
    // A missed notification, which shadow mode exists to find: the trigger is off for this one write. The removal
    // also rewrites the member's seat periods, whose own notice names the organization; it is off too, or that notice
    // would drop the cached verdict before the poll compares it.
    const owner = await pool.connect();
    try {
      await owner.query("BEGIN");
      for (const table of ["organization_members", "organization_member_seat_periods"])
        await owner.query(`ALTER TABLE ${table} DISABLE TRIGGER zz_cloud_v2_worker_session`);
      await owner.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [f.organizationId, f.creator.id]);
      for (const table of ["organization_members", "organization_member_seat_periods"])
        await owner.query(`ALTER TABLE ${table} ENABLE TRIGGER zz_cloud_v2_worker_session`);
      await owner.query("COMMIT");
    } finally { owner.release(); }
    expect((await poll()).status).toBe(401);
    expect(cache.counters.mismatches).toBe(1);
    expect(lines.filter(line => line.includes("worker-session-cache mismatch")))
      .toEqual([`[cloud-v2] worker-session-cache mismatch {"workspaceId":"${f.workspace.id}","reason":"refused"}`]);
    expect(lines.join("\n")).not.toContain(f.token);
  });

  it("covers every table and predicate column the cached reads use with a notifying trigger", async () => {
    await setup("off");
    await environments().patch(f.organizationId, f.creator.id, "42", "example/project", { expectedRevision: 0, variables: { SYNTHETIC: "value" } });
    await pool.query(`INSERT INTO organization_member_seat_periods(org_id,user_id,pro_periods,hold_periods)
      VALUES($1,$2,tstzmultirange(),tstzmultirange(tstzrange(now()+interval '1 day',NULL))) ON CONFLICT (org_id,user_id) DO UPDATE SET pro_periods=EXCLUDED.pro_periods, hold_periods=EXCLUDED.hold_periods`,
    [f.organizationId, f.creator.id]);
    const store = f.cp.store, reload = environments() as unknown as { reloadIn(tx: unknown, workspace: unknown, known: string[]): Promise<unknown[]> };
    const statements: { text: string; values: unknown[] }[] = [];
    const original = pg.Client.prototype.query;
    let read: Set<string> = new Set();
    // A fresh backend: pg_stat_xact_user_tables also counts a reused backend's earlier, not yet flushed work.
    const fresh = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 1 });
    await withSystemTx(fresh, async tx => {
      const spy = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (this: pg.Client, ...args: unknown[]) {
        const first = args[0] as string | { text: string; values?: unknown[] };
        statements.push(typeof first === "string" ? { text: first, values: (args[1] as unknown[]) ?? [] } : { text: first.text, values: first.values ?? (args[1] as unknown[]) ?? [] });
        return Reflect.apply(original, this, args) as never;
      });
      let session;
      try {
        session = await store.workerSessionIn(tx, f.token, f.boot);
        expect(session).not.toBeNull();
        await workerSessionBounds(tx, session as { organizationId: string; creatorUserId: string });
        expect(await reload.reloadIn(tx, session, [])).toHaveLength(1);
      } finally { spy.mockRestore(); }
      read = new Set((await tx.query<{ relname: string }>(
        "SELECT relname FROM pg_stat_xact_user_tables WHERE coalesce(seq_scan,0)+coalesce(idx_scan,0)>0")).rows.map(row => row.relname));
    }).finally(() => fresh.end());
    const declared = WORKER_SESSION_CACHE_INPUTS as Record<string, { columns: readonly string[] | "all"; insert: boolean }>;
    expect([...read].filter(table => !(table in declared)).sort()).toEqual([]);

    // Predicate columns, per relation, from each statement's verbose plan; plus the columns the cached projection keeps.
    const used = new Map<string, Set<string>>([["cloud_v2_workspaces", new Set(["id", "org_id", "creator_user_id", "state", "execution_mode",
      "access_epoch", "login_revision", "execution_transition_id"])]]);
    const PREDICATES = ["Filter", "Index Cond", "Join Filter", "Hash Cond", "Merge Cond", "Recheck Cond", "One-Time Filter"];
    await withSystemTx(pool, async tx => {
      for (const statement of statements.filter(value => /^\s*(SELECT|WITH)/i.test(value.text))) {
        const plan = (await tx.query<{ "QUERY PLAN": unknown }>(`EXPLAIN (VERBOSE, FORMAT JSON) ${statement.text}`, statement.values)).rows[0]!["QUERY PLAN"];
        const aliases = new Map<string, string>(), predicates: string[] = [];
        const walk = (node: Record<string, unknown>) => {
          if (typeof node["Relation Name"] === "string") aliases.set(String(node.Alias ?? node["Relation Name"]), node["Relation Name"]);
          for (const key of PREDICATES) if (typeof node[key] === "string") predicates.push(node[key]);
          for (const child of (node.Plans as Record<string, unknown>[] | undefined) ?? []) walk(child);
        };
        for (const root of plan as { Plan: Record<string, unknown> }[]) walk(root.Plan);
        for (const text of predicates) for (const match of text.matchAll(/\b([a-z_][a-z0-9_]*)\.([a-z_][a-z0-9_]*)\b/g)) {
          const table = aliases.get(match[1]!);
          if (table) { const set = used.get(table) ?? new Set(); set.add(match[2]!); used.set(table, set); }
        }
      }
    });
    // Versions are only LEFT JOINed for material, so they never decide which pins a poll returns.
    expect(statements.some(value => /LEFT JOIN cloud_environment_versions v/.test(value.text))).toBe(true);
    expect(statements.some(value => /(?<!LEFT )JOIN cloud_environment_versions/.test(value.text))).toBe(false);
    for (const [table, columns] of used) {
      if (table.startsWith("pg_")) continue;
      const entry = declared[table];
      if (entry && entry.columns !== "all" && !entry.columns.length) continue;
      expect(entry, `${table} is read but not declared`).toBeDefined();
      if (entry!.columns === "all") continue;
      expect([...columns].filter(column => !entry!.columns.includes(column)).sort(), `${table} predicate columns`).toEqual([]);
    }

    // Each declared table with deciding columns carries one enabled, row-level, AFTER, unconditional 0300 trigger with no
    // column list (a BEFORE trigger can rewrite a column the statement did not name), on DELETE and UPDATE, and on
    // INSERT where a new row can end a verdict; its arguments name every declared column, and each exists.
    const triggers = (await pool.query<{ relname: string; tgtype: number; tgenabled: string; args: string[]; attributes: number;
      qualified: boolean; existing: string[] }>(
      `SELECT c.relname, t.tgtype, t.tgenabled::text AS tgenabled, coalesce(array_length(t.tgattr::int2[], 1), 0) AS attributes, t.tgqual IS NOT NULL AS qualified,
         array_remove(string_to_array(encode(t.tgargs, 'escape'), chr(92) || '000'), '') AS args,
         (SELECT array_agg(a.attname::text) FROM pg_attribute a WHERE a.attrelid=t.tgrelid AND a.attnum>0 AND NOT a.attisdropped) AS existing
       FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_proc p ON p.oid=t.tgfoid
       WHERE NOT t.tgisinternal AND p.proname='notify_cloud_v2_worker_session'`)).rows;
    for (const [table, entry] of Object.entries(declared)) {
      const own = triggers.filter(row => row.relname === table);
      if (entry.columns !== "all" && !entry.columns.length) { expect(own, table).toEqual([]); continue; }
      expect(own.length, `${table} has one worker-session trigger`).toBe(1);
      const [row] = own as [typeof own[number]];
      expect(row.tgenabled, `${table} enabled`).toBe("O");
      expect({ rowLevel: (row.tgtype & 1) !== 0, before: (row.tgtype & 2) !== 0, insteadOf: (row.tgtype & 64) !== 0 }, table)
        .toEqual({ rowLevel: true, before: false, insteadOf: false });
      expect({ attributes: row.attributes, qualified: row.qualified }, `${table}: UPDATE OF or WHEN could skip a change`)
        .toEqual({ attributes: 0, qualified: false });
      expect({ delete: (row.tgtype & 8) !== 0, update: (row.tgtype & 16) !== 0, insert: (row.tgtype & 4) !== 0 }, table)
        .toEqual({ delete: true, update: true, insert: entry.insert });
      const [kind, idColumn, ...covered] = row.args;
      expect(kind, table).toBe(NOTICE_KEYS[table]![0]);
      expect(idColumn, table).toBe(NOTICE_KEYS[table]![1]);
      expect([idColumn!, ...covered].filter(column => !row.existing.includes(column)), `${table} names a missing column`).toEqual([]);
      if (entry.columns === "all") expect(covered, `${table} compares every column`).toEqual([]);
      else expect(entry.columns.filter(column => !covered.includes(column)), `${table} compares every declared column`).toEqual([]);
    }
  });

  /** Every payload on the channel between markers sent before and after the commits `write` makes: notices arrive in
   * commit order, so nothing from an earlier commit (the fixture's own) is counted. */
  const noticesOf = async (write: (client: pg.PoolClient) => Promise<unknown>) => {
    const start = `marker-${randomUUID()}`, end = `marker-${randomUUID()}`, seen: string[] = [];
    let done = false;
    const onNotification = (notice: pg.Notification) => { if (!done && notice.channel === "zeros_cloud_v2_worker_session") seen.push(notice.payload ?? ""); };
    observer.on("notification", onNotification);
    const owner = await pool.connect();
    try {
      await owner.query("SELECT pg_notify('zeros_cloud_v2_worker_session', $1)", [start]);
      await vi.waitFor(() => expect(seen).toContain(start), { timeout: 5_000 });
      await write(owner);
      await owner.query("SELECT pg_notify('zeros_cloud_v2_worker_session', $1)", [end]);
      await vi.waitFor(() => expect(seen).toContain(end), { timeout: 5_000 });
    } finally { done = true; observer.off("notification", onNotification); owner.release(); }
    return seen.slice(seen.indexOf(start) + 1, seen.indexOf(end));
  };
  /** One committed transaction on `table` with only the worker session trigger enabled (or none): no foreign key,
   * fence or seat trigger acts, so a scratch change and its restoration touch nothing else. */
  const isolated = async (client: pg.PoolClient, table: string, notify: boolean, sql: string, values: unknown[] = []) => {
    await client.query("BEGIN");
    try {
      await client.query(`ALTER TABLE ${table} DISABLE TRIGGER ALL`);
      if (notify) await client.query(`ALTER TABLE ${table} ENABLE TRIGGER zz_cloud_v2_worker_session`);
      const result = await client.query(sql, values);
      await client.query(`ALTER TABLE ${table} ENABLE TRIGGER ALL`);
      await client.query("COMMIT");
      return result;
    } catch (error) { await client.query("ROLLBACK"); throw error; }
  };
  let observer: pg.Client;
  beforeAll(async () => {
    observer = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
    await observer.connect();
    await observer.query("LISTEN zeros_cloud_v2_worker_session");
  });
  afterAll(() => observer.end());

  it("notifies on INSERT, DELETE and an UPDATE of each declared column of every declared table, with the row's own key", { timeout: 120_000 }, async () => {
    await setup("off");
    await environments().patch(f.organizationId, f.creator.id, "42", "example/project", { expectedRevision: 0, variables: { SYNTHETIC: "value" } });
    await pool.query("UPDATE users SET staff_role='developer' WHERE id=$1", [f.creator.id]);
    await pool.query("INSERT INTO staff_pro_benefits(user_id) VALUES($1) ON CONFLICT (user_id) DO UPDATE SET revoked_at=NULL", [f.creator.id]);
    await pool.query(`INSERT INTO organization_member_seat_periods(org_id,user_id,pro_periods,hold_periods)
      VALUES($1,$2,tstzmultirange(),tstzmultirange(tstzrange(now()+interval '1 day',NULL)))
      ON CONFLICT (org_id,user_id) DO UPDATE SET pro_periods=EXCLUDED.pro_periods, hold_periods=EXCLUDED.hold_periods`, [f.organizationId, f.creator.id]);
    // A Pro entitlement that is not cloud-enabled, so the plan may change.
    await grantTestPro(pool, f.creator.id);
    await pool.query("UPDATE account_entitlements SET cloud_workspaces_allowed=false WHERE user_id=$1", [f.creator.id]);
    await schedulePlan(pool, f);
    const rows: Record<string, [string, unknown[]]> = {
      organization_plans: ["org_id=$1", [f.organizationId]],
      cloud_v2_workspaces: ["id=$1", [f.workspace.id]],
      cloud_workspace_environment_current_pins: ["workspace_id=$1", [f.workspace.id]],
      cloud_v2_github_sources: ["workspace_id=$1", [f.workspace.id]],
      organizations: ["id=$1", [f.organizationId]],
      organization_members: ["org_id=$1 AND user_id=$2", [f.organizationId, f.creator.id]],
      organization_member_seat_periods: ["org_id=$1 AND user_id=$2", [f.organizationId, f.creator.id]],
      users: ["id=$1", [f.creator.id]],
      account_entitlements: ["user_id=$1", [f.creator.id]],
      staff_pro_benefits: ["user_id=$1", [f.creator.id]],
    };
    // A different value each column's type and constraints accept; the original is restored after each case.
    const OVERRIDES: Record<string, string> = {
      "cloud_v2_workspaces.state": "CASE WHEN state='running' THEN 'stopped' ELSE 'running' END",
      "cloud_v2_workspaces.execution_mode": "CASE WHEN execution_mode='legacy' THEN 'prepared' ELSE 'legacy' END",
      "cloud_v2_workspaces.bot_parent": "jsonb_build_object('id',gen_random_uuid(),'chatId',gen_random_uuid(),'agent','cursor')",
      "organization_plans.valid_from": "valid_from - interval '1 minute'",
      "account_entitlements.plan": "CASE WHEN plan='pro' THEN 'free' ELSE 'pro' END",
      "account_entitlements.status": "CASE WHEN status='active' THEN 'paused' ELSE 'active' END",
      "cloud_v2_github_sources.source_repository": "source_repository || '-x'",
      "cloud_workspace_environment_current_pins.source_repository": "source_repository || '-x'",
    };
    // Constraints that tie a column to another: a Personal organization cannot allow cloud workspaces, and Hold cannot
    // overlap Pro. The other column changes first, silently.
    const PREPARE: Record<string, string> = { "organizations.is_personal": "UPDATE organizations SET cloud_workspaces_allowed=false WHERE id=$1",
      "organization_member_seat_periods.hold_periods": "UPDATE organization_member_seat_periods SET pro_periods=tstzmultirange() WHERE org_id=$1 AND user_id=$2" };
    const declared = WORKER_SESSION_CACHE_INPUTS as Record<string, { columns: readonly string[] | "all"; insert: boolean }>;
    expect(Object.keys(rows).sort()).toEqual(Object.keys(declared).filter(table => declared[table]!.columns === "all" || declared[table]!.columns.length).sort());
    const failures: string[] = [];
    for (const [table, [where, values]] of Object.entries(rows)) {
      const [kind, idColumn] = NOTICE_KEYS[table]!;
      const columns = (await pool.query<{ name: string; type: string; enum: boolean }>(
        `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, t.typtype='e' AS enum
         FROM pg_attribute a JOIN pg_type t ON t.oid=a.atttypid
         WHERE a.attrelid=$1::regclass AND a.attnum>0 AND NOT a.attisdropped AND a.attgenerated=''`, [table])).rows;
      const all = columns.map(column => `"${column.name}"`).join(",");
      const original = (await pool.query<{ row: Record<string, unknown> }>(`SELECT to_jsonb(t.*) AS row FROM ${table} t WHERE ${where}`, values)).rows;
      expect(original, table).toHaveLength(1);
      const row = original[0]!.row, id = String(row[idColumn]);
      const restore = (client: pg.PoolClient, current: Record<string, unknown>) => isolated(client, table, false,
        `UPDATE ${table} t SET (${all}) = (SELECT ${all} FROM jsonb_populate_record(NULL::${table}, $1::jsonb))
         WHERE to_jsonb(t.*) = $2::jsonb`, [JSON.stringify(row), JSON.stringify(current)]);
      const expectNotice = (label: string, seen: string[], expected: string[]) => {
        for (const payload of expected) if (!seen.includes(payload)) failures.push(`${table} ${label}: no ${payload} in ${JSON.stringify(seen)}`);
      };
      // DELETE, then INSERT the same row back: each in its own commit, the other silent.
      expectNotice("DELETE", await noticesOf(client => isolated(client, table, true, `DELETE FROM ${table} WHERE ${where}`, values)), [`${kind}:${id}`]);
      const insert = await noticesOf(client => isolated(client, table, true,
        `INSERT INTO ${table} (${all}) SELECT ${all} FROM jsonb_populate_record(NULL::${table}, $1::jsonb)`, [JSON.stringify(row)]));
      if (declared[table]!.insert) expectNotice("INSERT", insert, [`${kind}:${id}`]);
      else expect(insert.filter(payload => payload === `${kind}:${id}`), `${table} INSERT`).toEqual([]);
      const covered = declared[table]!.columns === "all" ? columns.map(column => column.name) : declared[table]!.columns as readonly string[];
      for (const name of covered) {
        const column = columns.find(value => value.name === name)!;
        const byType: Record<string, string> = { uuid: "gen_random_uuid()", bytea: `sha256(coalesce("${name}", ''::bytea) || '\\x01'::bytea)`,
          bigint: `coalesce("${name}", 0) + 1`, boolean: `NOT coalesce("${name}", false)`,
          "timestamp with time zone": `coalesce("${name}", now()) + interval '1 second'`,
          tstzmultirange: "tstzmultirange(tstzrange('1999-01-01', '1999-01-02'))" };
        const alternative = OVERRIDES[`${table}.${name}`] ?? (column.enum
          ? `(SELECT v FROM unnest(enum_range(NULL::${column.type})) v WHERE v IS DISTINCT FROM "${name}" LIMIT 1)` : byType[column.type]);
        expect(alternative, `${table}.${name} (${column.type}) needs a test value`).toBeDefined();
        let changed: Record<string, unknown> | undefined;
        const seen = await noticesOf(async client => {
          const prepare = PREPARE[`${table}.${name}`];
          if (prepare) await isolated(client, table, false, prepare, values);
          const result = await isolated(client, table, true, `UPDATE ${table} SET "${name}" = ${alternative} WHERE ${where} RETURNING to_jsonb(${table}.*) AS row`, values)
            .catch((error: Error) => { throw new Error(`${table}.${name}: ${error.message} (row ${JSON.stringify(row)})`); });
          changed = result.rows[0]?.row;
        });
        if (!changed || JSON.stringify(changed[name]) === JSON.stringify(row[name])) { failures.push(`${table}.${name}: the test value did not change it`); continue; }
        const next = String(changed[idColumn]);
        expectNotice(`UPDATE ${name}`, seen, next === id ? [`${kind}:${id}`] : [`${kind}:${next}`, `${kind}:${id}`]);
        const owner = await pool.connect();
        try { await restore(owner, changed); } finally { owner.release(); }
      }
      // A column no cached read uses changes nothing it could serve: no notice.
      const unused = columns.find(column => declared[table]!.columns !== "all" && !covered.includes(column.name) && column.type === "bigint"
        && /revision$/.test(column.name));
      if (unused) {
        const seen = await noticesOf(client => isolated(client, table, true, `UPDATE ${table} SET "${unused.name}" = "${unused.name}" + 1 WHERE ${where}`, values));
        if (seen.some(payload => payload === `${kind}:${id}`)) failures.push(`${table}.${unused.name}: an unused column notified`);
        const owner = await pool.connect();
        try {
          const current = (await owner.query<{ row: Record<string, unknown> }>(`SELECT to_jsonb(t.*) AS row FROM ${table} t WHERE ${where}`, values)).rows[0]!.row;
          await restore(owner, current);
        } finally { owner.release(); }
      }
    }
    expect(failures).toEqual([]);
  });

  it("notifies when a BEFORE trigger rewrites a covered column the statement did not name", async () => {
    await setup("off");
    // As guard_cloud_v2_recovery_workspace (0250) sets state on an UPDATE that names only error_code or attempts.
    const seen = await noticesOf(async client => {
      await client.query("BEGIN");
      try {
        // Only the worker session trigger and the rewriting one act, so no other trigger's notice can stand in.
        await client.query("ALTER TABLE cloud_v2_workspaces DISABLE TRIGGER ALL");
        await client.query("ALTER TABLE cloud_v2_workspaces ENABLE TRIGGER zz_cloud_v2_worker_session");
        await client.query(`CREATE FUNCTION worker_session_rewrite_fixture() RETURNS trigger LANGUAGE plpgsql AS
          $$ BEGIN NEW.state := 'failed'; RETURN NEW; END $$`);
        await client.query(`CREATE TRIGGER a_worker_session_rewrite_fixture BEFORE UPDATE OF error_code ON cloud_v2_workspaces
          FOR EACH ROW WHEN (OLD.id = '${f.workspace.id}') EXECUTE FUNCTION worker_session_rewrite_fixture()`);
        expect((await client.query("UPDATE cloud_v2_workspaces SET error_code='fixture' WHERE id=$1 RETURNING state", [f.workspace.id])).rows)
          .toEqual([{ state: "failed" }]);
        await client.query("DROP TRIGGER a_worker_session_rewrite_fixture ON cloud_v2_workspaces");
        await client.query("DROP FUNCTION worker_session_rewrite_fixture()");
        await client.query("ALTER TABLE cloud_v2_workspaces ENABLE TRIGGER ALL");
        await client.query("COMMIT");
      } catch (error) { await client.query("ROLLBACK"); throw error; }
    });
    expect(seen).toContain(`w:${f.workspace.id}`);
  });

  it("sends a bare flush for a row without an id, nothing for an unchanged covered column, and both ids when the id moves", async () => {
    const first = randomUUID(), second = randomUUID();
    const seen = await noticesOf(async client => {
      await client.query("CREATE TEMP TABLE worker_session_fixture(id uuid, covered int, other int)");
      await client.query(`CREATE TRIGGER t AFTER INSERT OR UPDATE OR DELETE ON pg_temp.worker_session_fixture
        FOR EACH ROW EXECUTE FUNCTION notify_cloud_v2_worker_session('w', 'id', 'id', 'covered')`);
      await client.query("INSERT INTO pg_temp.worker_session_fixture VALUES(NULL, 1, 1)");
      await client.query("UPDATE pg_temp.worker_session_fixture SET other = 2");
      await client.query("UPDATE pg_temp.worker_session_fixture SET id = $1", [first]);
      await client.query("UPDATE pg_temp.worker_session_fixture SET other = 3");
      await client.query("UPDATE pg_temp.worker_session_fixture SET id = $1", [second]);
      await client.query("DROP TABLE pg_temp.worker_session_fixture");
    });
    expect(seen).toContain("flush");
    expect(seen.filter(payload => payload === `w:${first}` || payload === `w:${second}`)).toEqual([`w:${first}`, `w:${second}`, `w:${first}`]);
  });
});

/** The notice each table's trigger sends: its kind and the column holding the id. */
const NOTICE_KEYS: Record<string, [string, string]> = {
  cloud_v2_workspaces: ["w", "id"], cloud_workspace_environment_current_pins: ["w", "workspace_id"], cloud_v2_github_sources: ["w", "workspace_id"],
  organizations: ["o", "id"], organization_plans: ["o", "org_id"], organization_members: ["o", "org_id"], organization_member_seat_periods: ["o", "org_id"],
  users: ["u", "id"], account_entitlements: ["u", "user_id"], staff_pro_benefits: ["u", "user_id"],
};
