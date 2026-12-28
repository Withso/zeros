import { crossBoundary, schedulePlan } from "../test-organization-plan.js";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { withSystemTx } from "../db.js";
import { observeTransactionTiming } from "../request-timing.js";
import { APP_ACCESS_CACHE_INPUTS, APP_ACCESS_SESSION_TRIGGERS, appAccessKey, appAccessReader, startAppAccessCache } from "./app-access-cache.js";
import { executionFixture, type ExecutionFixture } from "./execution/test-fixture.js";
import { workerSessionBounds, type WorkerSessionCacheRuntime } from "./worker-session-cache.js";

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
suite("app-room authority verdicts for the relay", () => {
  let pool: pg.Pool, listeners: pg.Pool, f: ExecutionFixture, runtime: WorkerSessionCacheRuntime | undefined;
  // This suite's LISTEN session is named, so ending it never touches another file's session in the shared database.
  const listenerName = `app-access-cache-${randomUUID().slice(0, 8)}`;
  beforeAll(() => {
    pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 });
    listeners = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 4, application_name: listenerName });
  });
  afterAll(async () => { await pool.end(); await listeners.end(); });
  afterEach(async () => { vi.restoreAllMocks(); await runtime?.stop(); runtime = undefined; await f?.close(); });

  const LIVE_SESSION = "app-access-session";
  const setup = async (logger: Pick<Console, "log" | "error"> = { log: () => {}, error: () => {} }) => {
    f = await executionFixture(pool, { teamOwnership: true });
    const { rows: [identity] } = await pool.query<{ provider_sub: string }>("SELECT provider_sub FROM user_identities WHERE user_id=$1 AND status='active'", [f.creator.id]);
    await pool.query(`INSERT INTO auth_sessions(provider_session_id,provider_sub,user_id,provider_session_expires_at)
      VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')`, [LIVE_SESSION, identity!.provider_sub, f.creator.id]);
    runtime = startAppAccessCache("on", listeners, pool, { logger, heartbeatMs: 200 });
    await vi.waitFor(() => expect(runtime!.cache.healthy()).toBe(true), { timeout: 10_000 });
    return { cache: runtime!.cache, reader: appAccessReader(pool, f.cp.store, runtime!.cache) };
  };
  /** Stores the read the relay would keep, as relay.ts does after an allowed window. A notice of an earlier write still
   * in flight makes the cache refuse the load as overlapped, so this reads again until one is kept. */
  const keep = async (access: Awaited<ReturnType<typeof setup>>) => {
    let entry: ReturnType<typeof access.cache.store>;
    await vi.waitFor(async () => {
      const begun = access.cache.begin();
      const read = (await access.reader.read(f.workspace.id, [LIVE_SESSION]))!;
      expect(read.snapshot.activeSessionIds).toEqual([LIVE_SESSION]);
      entry = access.cache.store(appAccessKey(f.workspace.id), begun, { known: "*", scopes: read.scopes, remainingMs: read.remainingMs,
        session: { id: f.workspace.id, organizationId: f.workspace.organizationId, creatorUserId: f.creator.id, state: "running",
          accessEpoch: read.snapshot.accessEpoch, loginRevision: read.snapshot.loginRevision! } });
      expect(entry).toBeDefined();
    }, { timeout: 5_000 });
    return entry!;
  };

  it("bounds the relay snapshot and its extended window at a plan write, start and end", async () => {
    const access = await setup();
    const key = appAccessKey(f.workspace.id);
    const entry = await keep(access);
    expect(access.cache.still(key, entry)).toBe(true);
    const edges = await schedulePlan(pool, f);
    await vi.waitFor(() => expect(access.cache.still(key, entry)).toBe(false), { timeout: 5_000 });
    for (const edge of edges) {
      const kept = await keep(access);
      const snapshot = await f.cp.store.appAccessSnapshot(f.workspace.id, []);
      expect(snapshot!.validUntil).toBeLessThanOrEqual(edge.getTime() + 2);
      expect(access.cache.still(key, kept)).toBe(true);
      await crossBoundary(edge);
      expect(access.cache.still(key, kept)).toBe(false);
    }
    expect(await keep(access)).toBeDefined();
  }, 30_000);

  it("reads the snapshot and its clock bounds in one transaction, bounded by the session's expiry", async () => {
    const access = await setup();
    let transactions = -1;
    const read = await observeTransactionTiming(() => access.reader.read(f.workspace.id, [LIVE_SESSION, "absent"]), summary => { transactions = summary.transactions; });
    expect(transactions).toBe(1);
    expect(read!.snapshot.activeSessionIds).toEqual([LIVE_SESSION]);
    expect(read!.remainingMs).toBeGreaterThan(3_500_000);
    expect(read!.remainingMs).toBeLessThanOrEqual(3_600_000);
    expect(read!.scopes).toEqual({ workspaceId: f.workspace.id, organizationId: f.workspace.organizationId, userIds: expect.arrayContaining([f.creator.id]) });
    // The relay's own read is unchanged.
    const legacy = await f.cp.store.appAccessSnapshot(f.workspace.id, [LIVE_SESSION]);
    expect(Object.keys(legacy!).sort()).toEqual(["accessEpoch", "activeSessionIds", "loginRevision", "validUntil"]);
  });

  it("drops the creator's entry when a session of theirs is shortened, and keeps it for an extension", async () => {
    const access = await setup();
    let entry = await keep(access);
    await pool.query("UPDATE auth_sessions SET provider_session_expires_at=provider_session_expires_at+interval '1 hour' WHERE provider_session_id=$1", [LIVE_SESSION]);
    await pool.query("SELECT pg_notify('zeros_cloud_v2_worker_session', $1)", [`w:${randomUUID()}`]);
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(access.cache.still(appAccessKey(f.workspace.id), entry)).toBe(true);
    entry = await keep(access);
    await pool.query("UPDATE auth_sessions SET provider_session_expires_at=clock_timestamp()+interval '1 minute' WHERE provider_session_id=$1", [LIVE_SESSION]);
    await vi.waitFor(() => expect(access.cache.still(appAccessKey(f.workspace.id), entry)).toBe(false), { timeout: 5_000 });
  });

  it("drops the creator's entry when a session ends with no security event, an identity is disabled or a session is deleted", async () => {
    const access = await setup();
    const key = appAccessKey(f.workspace.id);
    const invalidate = vi.spyOn(access.cache, "invalidate");
    const dropped = async (entry: Awaited<ReturnType<typeof keep>>) => {
      await vi.waitFor(() => expect(invalidate).toHaveBeenCalledWith({ userId: f.creator.id }), { timeout: 5_000 });
      expect(access.cache.healthy()).toBe(true);
      expect(access.cache.still(key, entry)).toBe(false);
    };
    // Notices arrive in commit order: once this marker is heard, every earlier write's notice has been, so only the
    // write after keep() can drop its entry.
    const kept = async () => {
      const marker = randomUUID();
      await pool.query("SELECT pg_notify('zeros_cloud_v2_worker_session', $1)", [`w:${marker}`]);
      await vi.waitFor(() => expect(invalidate).toHaveBeenCalledWith({ workspaceId: marker }), { timeout: 5_000 });
      const entry = await keep(access); invalidate.mockClear(); return entry;
    };
    // As zeros-dev-auth-repository.ts revoke(): status and revoked_at only.
    let entry = await kept();
    await pool.query("UPDATE auth_sessions SET status='revoked', revoked_at=clock_timestamp() WHERE provider_session_id=$1", [LIVE_SESSION]);
    await dropped(entry);
    await pool.query("UPDATE auth_sessions SET status='active', revoked_at=NULL WHERE provider_session_id=$1", [LIVE_SESSION]);
    entry = await kept();
    await pool.query("UPDATE user_identities SET status='revoked', disabled_at=clock_timestamp() WHERE user_id=$1 AND status='active'", [f.creator.id]);
    await dropped(entry);
    await pool.query("UPDATE user_identities SET status='active', disabled_at=NULL WHERE user_id=$1 AND status='revoked'", [f.creator.id]);
    entry = await kept();
    await pool.query("DELETE FROM auth_sessions WHERE provider_session_id=$1", [LIVE_SESSION]);
    await dropped(entry);
  });

  it("sends nothing for a session's bookkeeping writes", async () => {
    await setup();
    const observer = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
    await observer.connect();
    try {
      const heard: string[] = [];
      observer.on("notification", notice => { if (notice.payload === f.creator.id) heard.push(notice.channel); });
      await observer.query("LISTEN zeros_security_stream_scope");
      await pool.query(`UPDATE auth_sessions SET last_seen_at=clock_timestamp(), last_token_expires_at=clock_timestamp()+interval '5 minutes',
        provider_session_expires_at=provider_session_expires_at+interval '1 minute' WHERE provider_session_id=$1`, [LIVE_SESSION]);
      await pool.query("UPDATE user_identities SET last_provider_event_at=clock_timestamp() WHERE user_id=$1", [f.creator.id]);
      await pool.query("UPDATE auth_sessions SET status='revoked', revoked_at=clock_timestamp() WHERE provider_session_id=$1", [LIVE_SESSION]);
      await vi.waitFor(() => expect(heard).toEqual(["zeros_security_stream_scope"]), { timeout: 5_000 });
    } finally { await observer.end(); }
  });

  it("drops the entry at a 0300 notice for its workspace", async () => {
    const access = await setup();
    const entry = await keep(access);
    await pool.query("UPDATE cloud_v2_workspaces SET login_revision=login_revision+1 WHERE id=$1", [f.workspace.id]);
    await vi.waitFor(() => expect(access.cache.still(appAccessKey(f.workspace.id), entry)).toBe(false), { timeout: 5_000 });
  });

  it("refuses to serve while a session trigger is missing", async () => {
    const errors: string[] = [];
    const access = await setup({ log: () => {}, error: line => errors.push(line) });
    try {
      await pool.query("ALTER TABLE auth_sessions DISABLE TRIGGER security_stream_session_shortened");
      await vi.waitFor(() => expect(access.cache.healthy()).toBe(false), { timeout: 10_000 });
      expect(errors.join("\n")).toContain("app-access-cache disabled: 10 of 11 app access triggers");
    } finally { await pool.query("ALTER TABLE auth_sessions ENABLE TRIGGER security_stream_session_shortened"); }
    await vi.waitFor(() => expect(access.cache.healthy()).toBe(true), { timeout: 10_000 });
  });

  it("covers every table the cached read uses; sessions and identities only through the session triggers", async () => {
    await setup();
    let read = new Set<string>();
    // A fresh backend: pg_stat_xact_user_tables also counts a reused backend's earlier, not yet flushed work.
    const fresh = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 1 });
    await withSystemTx(fresh, async tx => {
      const live = await f.cp.store.appAccessSnapshotIn(tx, f.workspace.id, [LIVE_SESSION]);
      expect(live?.creatorUserId).toBe(f.creator.id);
      await workerSessionBounds(tx, { organizationId: live!.organizationId, creatorUserId: live!.creatorUserId! });
      read = new Set((await tx.query<{ relname: string }>(
        "SELECT relname FROM pg_stat_xact_user_tables WHERE coalesce(seq_scan,0)+coalesce(idx_scan,0)>0")).rows.map(row => row.relname));
    }).finally(() => fresh.end());
    const covered = new Set([...Object.keys(APP_ACCESS_CACHE_INPUTS), "auth_sessions", "user_identities"]);
    expect([...read].filter(table => !covered.has(table)).sort()).toEqual([]);
    expect(read.has("auth_sessions")).toBe(true);
    // Each session trigger the run-time check counts exists as named, on its table, row-level and AFTER.
    const { rows } = await pool.query<{ tgname: string; proname: string; relname: string; tgtype: number }>(
      `SELECT t.tgname, p.proname, c.relname, t.tgtype FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_proc p ON p.oid=t.tgfoid
       WHERE t.tgname = ANY($1::text[])`, [APP_ACCESS_SESSION_TRIGGERS.map(([name]) => name)]);
    expect(rows.map(row => [row.tgname, row.proname, row.relname, (row.tgtype & 1) === 1 && (row.tgtype & 66) === 0]).sort())
      .toEqual(APP_ACCESS_SESSION_TRIGGERS.map(trigger => [...trigger, true]).sort());
  });
});
