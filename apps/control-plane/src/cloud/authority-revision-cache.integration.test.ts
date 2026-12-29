import { crossBoundary, schedulePlan } from "../test-organization-plan.js";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { withSystemTx } from "../db.js";
import { observeTransactionTiming } from "../request-timing.js";
import { AUTHORITY_REVISION_CACHE_INPUTS, proxyTokenKey } from "./authority-revision-cache.js";
import { executionFixture, type ExecutionFixture } from "./execution/test-fixture.js";
import { createCloudV2ProxyRoutes } from "./proxy.js";
import { workerSessionBounds } from "./worker-session-cache.js";

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
suite("proxy token verdicts for the creator's model proxy", () => {
  let pool: pg.Pool, listeners: pg.Pool, f: ExecutionFixture;
  // This suite's LISTEN session is named, so ending it never touches another file's session in the shared database.
  const listenerName = `authority-revision-cache-${randomUUID().slice(0, 8)}`;
  beforeAll(() => {
    pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 });
    listeners = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 4, application_name: listenerName });
  });
  afterAll(async () => { await pool.end(); await listeners.end(); });
  afterEach(async () => { vi.restoreAllMocks(); await f?.close(); });

  let upstream: ReturnType<typeof vi.fn>, logins: (() => Promise<void>) | undefined, token: string;
  const setup = async (mode: "off" | "shadow" | "on", options: { heartbeatMs?: number; listenerPool?: pg.Pool } = {}) => {
    f = await executionFixture(pool, { teamOwnership: true, authorityRevisionCache: mode, listenerPool: options.listenerPool ?? listeners,
      ...(options.heartbeatMs ? { workerSessionHeartbeatMs: options.heartbeatMs } : {}) });
    await f.login(f.creator, "codex");
    expect((await f.hello()).status).toBe(200);
    token = (await f.cp.store.issueToken({ workspaceId: f.workspace.id, kind: "proxy", userId: null, ttlMs: 60_000 })).token;
    upstream = vi.fn(async () => Response.json({ ok: true }));
    logins = undefined;
    const cache = f.cp.authorityRevisions?.cache;
    if (mode !== "off") { await vi.waitFor(() => expect(cache?.healthy()).toBe(true), { timeout: 10_000 }); await settle(); }
    return cache;
  };
  /** One model request through the creator's proxy: its status and transactions. */
  const request = async () => {
    let transactions = -1;
    const app = createCloudV2ProxyRoutes({ ...f.cp.proxy, fetch: upstream as unknown as typeof fetch, logger: { warn: () => {} },
      logins: async (...args) => { await logins?.(); return f.cp.proxy.logins(...args); } });
    const response = await observeTransactionTiming(() => app.request("/v2/cloud/proxy/openai/responses", { method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}" }), summary => { transactions = summary.transactions; });
    const code = response.status === 200 ? undefined : (await response.json() as { error?: { code?: string } }).error?.code;
    return { status: response.status, code, transactions };
  };
  /** Notices arrive in commit order: once this marker is seen, every earlier commit's notice was too. Other files share
   * the database and its notices, so only the marker itself counts. */
  const settle = async () => {
    const cache = f.cp.authorityRevisions!.cache, marker = randomUUID(), seen: string[] = [];
    const original = cache.invalidate.bind(cache);
    const spy = vi.spyOn(cache, "invalidate").mockImplementation(scope => { if (scope.workspaceId) seen.push(scope.workspaceId); original(scope); });
    try {
      await pool.query("SELECT pg_notify('zeros_cloud_v2_worker_session', $1)", [`w:${marker}`]);
      await vi.waitFor(() => expect(seen).toContain(marker), { timeout: 5_000 });
    } finally { spy.mockRestore(); }
  };
  // Each refuses as proxy_token_invalid, from the authority check itself. The creator leaving the organization is not
  // among them: the login read refuses that one first (agent_login_required), whatever the cache holds.
  const revocations: [string, (x: ExecutionFixture) => Promise<unknown>][] = [
    ["the creator is put on Hold", x => pool.query(`INSERT INTO organization_member_seat_periods(org_id,user_id,pro_periods,hold_periods)
      VALUES($1,$2,tstzmultirange(),tstzmultirange(tstzrange(now()-interval '1 day',NULL)))
      ON CONFLICT (org_id,user_id) DO UPDATE SET pro_periods=EXCLUDED.pro_periods, hold_periods=EXCLUDED.hold_periods`, [x.organizationId, x.creator.id])],
    ["the creator's account is suspended", x => pool.query("UPDATE users SET auth_status='suspended' WHERE id=$1", [x.creator.id])],
    ["the token is cut short", x => pool.query("UPDATE cloud_v2_tokens SET expires_at=clock_timestamp() WHERE workspace_id=$1 AND kind='proxy'", [x.workspace.id])],
    ["the workspace stops", x => pool.query("UPDATE cloud_v2_workspaces SET state='stopping' WHERE id=$1", [x.workspace.id])],
    ["the token is deleted", x => pool.query("DELETE FROM cloud_v2_tokens WHERE workspace_id=$1 AND kind='proxy'", [x.workspace.id])],
    ["the workspace moves to shared execution", x => pool.query("UPDATE cloud_v2_workspaces SET execution_mode='active' WHERE id=$1", [x.workspace.id])],
    ["cloud is turned off for the organization", x => pool.query("UPDATE organizations SET cloud_workspaces_allowed=false WHERE id=$1", [x.organizationId])],
    ["the organization is deleted", x => pool.query("UPDATE organizations SET deleted_at=clock_timestamp() WHERE id=$1", [x.organizationId])],
  ];

  it("rechecks a proxy token on a plan write, start and end", async () => {
    await setup("on");
    const first = await request();
    expect((await request()).transactions).toBe(first.transactions - 1);
    const edges = await schedulePlan(pool, f);
    await settle();
    for (const edge of edges) {
      expect(await request()).toEqual(first);
      expect((await request()).transactions).toBe(first.transactions - 1);
      await crossBoundary(edge);
    }
    expect(await request()).toEqual(first);
  }, 30_000);

  it("reads the token's authority twice per request with the flag off", async () => {
    expect(await setup("off")).toBeUndefined();
    const first = await request(), second = await request();
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(second.transactions).toBe(first.transactions);
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it("answers both checks of a repeated request from memory, so it costs its login read alone", async () => {
    const off = await (async () => { await setup("off"); await request(); const value = (await request()).transactions; await f.close(); return value; })();
    const cache = (await setup("on"))!;
    const first = await request(), repeat = await request();
    expect([first.status, repeat.status]).toEqual([200, 200]);
    // The first request's second check is already a hit; each repeat saves both.
    expect(first.transactions).toBe(off - 1);
    expect(repeat.transactions).toBe(off - 2);
    expect(cache.size).toBe(1);
  });

  it.each(revocations)("refuses the next request once its notice arrives when %s between two requests", async (_name, revoke) => {
    await setup("on");
    expect((await request()).status).toBe(200);
    expect((await request()).transactions).toBeLessThan(2);
    await revoke(f);
    const started = Date.now();
    await vi.waitFor(async () => expect((await request()).code).toBe("proxy_token_invalid"), { timeout: 3_000, interval: 20 });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it("does not start the upstream when a revocation's notice arrives while the vault read is held", async () => {
    await setup("on");
    expect((await request()).status).toBe(200);
    let entered!: () => void, release!: () => void;
    const held = new Promise<void>(resolve => { entered = resolve; }), barrier = new Promise<void>(resolve => { release = resolve; });
    logins = async () => { entered(); await barrier; };
    const pending = request();
    await held;
    try { await revocations[0]![1](f); await settle(); }
    finally { release(); }
    expect((await pending).code).toBe("proxy_token_invalid");
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["access_epoch", "UPDATE cloud_v2_workspaces SET access_epoch=access_epoch+1 WHERE id=$1"],
    ["login_revision", "UPDATE cloud_v2_workspaces SET login_revision=login_revision+1 WHERE id=$1"],
  ])("does not start the upstream when the workspace's %s moves while the vault read is held", async (_name, bump) => {
    await setup("on");
    expect((await request()).status).toBe(200);
    let entered!: () => void, release!: () => void;
    const held = new Promise<void>(resolve => { entered = resolve; }), barrier = new Promise<void>(resolve => { release = resolve; });
    logins = async () => { entered(); await barrier; };
    const pending = request();
    await held;
    try { await pool.query(bump, [f.workspace.id]); await settle(); } finally { release(); }
    expect((await pending).code).toBe("proxy_token_invalid");
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("refuses a cached token once it expires, with no write", async () => {
    await setup("on");
    token = (await f.cp.store.issueToken({ workspaceId: f.workspace.id, kind: "proxy", userId: null, ttlMs: 1_500 })).token;
    expect((await request()).status).toBe(200);
    expect((await request()).transactions).toBeLessThan(2);
    await new Promise(resolve => setTimeout(resolve, 1_600));
    expect((await request()).code).toBe("proxy_token_invalid");
  });

  it("refuses a cached verdict once the creator's Hold window opens, with no write at that instant", async () => {
    await setup("on");
    await pool.query(`INSERT INTO organization_member_seat_periods(org_id,user_id,pro_periods,hold_periods)
      VALUES($1,$2,tstzmultirange(),tstzmultirange(tstzrange(now()+interval '1500 milliseconds',NULL)))
      ON CONFLICT (org_id,user_id) DO UPDATE SET pro_periods=EXCLUDED.pro_periods, hold_periods=EXCLUDED.hold_periods`, [f.organizationId, f.creator.id]);
    await settle();
    expect((await request()).status).toBe(200);
    expect((await request()).transactions).toBeLessThan(2);
    await new Promise(resolve => setTimeout(resolve, 1_600));
    expect((await request()).code).toBe("proxy_token_invalid");
  });

  it("keeps nothing loaded before its trigger check turned true", async () => {
    const cache = (await setup("on", { heartbeatMs: 300 }))!;
    const owner = await pool.connect();
    try {
      await owner.query("ALTER TABLE cloud_v2_tokens DISABLE TRIGGER zz_cloud_v2_proxy_token");
      await vi.waitFor(() => expect(cache.healthy()).toBe(false), { timeout: 5_000 });
      // A load that starts now, then a write that no trigger reports, then the check turns true before the load stores.
      const started = cache.begin();
      await owner.query("UPDATE cloud_v2_tokens SET expires_at=clock_timestamp() WHERE workspace_id=$1 AND kind='proxy'", [f.workspace.id]);
      await owner.query("ALTER TABLE cloud_v2_tokens ENABLE TRIGGER zz_cloud_v2_proxy_token");
      await vi.waitFor(() => expect(cache.healthy()).toBe(true), { timeout: 5_000 });
      cache.store(proxyTokenKey(token), started, { session: { id: f.workspace.id, organizationId: f.organizationId, creatorUserId: f.creator.id,
        state: "running", accessEpoch: "1", loginRevision: "1" }, known: "*", remainingMs: 60_000,
        scopes: { workspaceId: f.workspace.id, organizationId: f.organizationId, userIds: [f.creator.id] } });
      expect(cache.size).toBe(0);
    } finally { await owner.query("ALTER TABLE cloud_v2_tokens ENABLE TRIGGER zz_cloud_v2_proxy_token"); owner.release(); }
  });

  it.each(revocations)("refuses within the proof window when %s while its LISTEN session is deaf, and still after recovery", { timeout: 20_000 }, async (_name, revoke) => {
    // A pool of its own: a replaced deaf session backs off the next replacement on the same listener.
    const own = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 2, application_name: `${listenerName}-deaf` });
    const sessions: pg.PoolClient[] = [];
    own.on("acquire", client => sessions.push(client));
    try {
      const cache = (await setup("on", { heartbeatMs: 300, listenerPool: own }))!;
      expect((await request()).status).toBe(200);
      expect((await request()).transactions).toBeLessThan(2);
      await sessions.at(-1)!.query("UNLISTEN *");
      // Its notice is lost: the cached verdict may answer until proof lapses, three beats after the last one heard.
      await revoke(f);
      const started = Date.now();
      await vi.waitFor(async () => expect((await request()).code).toBe("proxy_token_invalid"), { timeout: 3_000, interval: 50 });
      expect(Date.now() - started).toBeLessThan(1_500);
      await vi.waitFor(() => expect(cache.healthy()).toBe(true), { timeout: 5_000 });
      expect((await request()).code).toBe("proxy_token_invalid");
    } finally { await f.close(); await own.end(); }
  });

  it("serves nothing while the token trigger is disabled, and says so", async () => {
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line: unknown) => { errors.push(String(line)); });
    const cache = (await setup("on", { heartbeatMs: 300 }))!;
    const owner = await pool.connect();
    try {
      await owner.query("ALTER TABLE cloud_v2_tokens DISABLE TRIGGER zz_cloud_v2_proxy_token");
      await vi.waitFor(() => expect(cache.healthy()).toBe(false), { timeout: 5_000 });
      await request();
      expect((await request()).transactions).toBeGreaterThanOrEqual(3);
      expect(errors.some(line => /authority-revision-cache disabled: \d+ of 9 proxy token authority triggers/.test(line))).toBe(true);
    } finally { await owner.query("ALTER TABLE cloud_v2_tokens ENABLE TRIGGER zz_cloud_v2_proxy_token"); owner.release(); }
  });

  it("serves the live read in shadow mode and logs a mismatch with its reason, never the token", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => { lines.push(String(line)); });
    const cache = (await setup("shadow"))!;
    expect((await request()).status).toBe(200);
    expect(cache.size).toBe(1);
    // A change whose notice is suppressed: the cached verdict and the live read disagree, and the live read wins.
    const owner = await pool.connect();
    try {
      await owner.query("BEGIN");
      await owner.query("ALTER TABLE cloud_v2_tokens DISABLE TRIGGER zz_cloud_v2_proxy_token");
      await owner.query("UPDATE cloud_v2_tokens SET expires_at=clock_timestamp() WHERE workspace_id=$1 AND kind='proxy'", [f.workspace.id]);
      await owner.query("ALTER TABLE cloud_v2_tokens ENABLE TRIGGER zz_cloud_v2_proxy_token");
      await owner.query("COMMIT");
    } finally { owner.release(); }
    expect((await request()).status).toBe(401);
    const mismatch = lines.find(line => line.includes("authority-revision-cache mismatch"));
    expect(mismatch).toContain('"reason":"refused"');
    expect(mismatch).not.toContain(token);
    expect(mismatch).not.toContain(proxyTokenKey(token).slice(6));
    expect(cache.size).toBe(0);
  });

  it("covers every table and predicate column the cached reads use, and the token trigger compares its declared columns", async () => {
    await setup("off");
    const statements: { text: string; values: unknown[] }[] = [];
    const original = pg.Client.prototype.query;
    let read = new Set<string>();
    // A fresh backend: pg_stat_xact_user_tables also counts a reused backend's earlier, not yet flushed work.
    const fresh = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 1 });
    await withSystemTx(fresh, async tx => {
      const spy = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (this: pg.Client, ...args: unknown[]) {
        const first = args[0] as string | { text: string; values?: unknown[] };
        statements.push(typeof first === "string" ? { text: first, values: (args[1] as unknown[]) ?? [] } : { text: first.text, values: first.values ?? (args[1] as unknown[]) ?? [] });
        return Reflect.apply(original, this, args) as never;
      });
      try {
        const live = await f.cp.store.verifyProxyTokenIn(tx, token);
        expect(live?.creatorUserId).toBe(f.creator.id);
        await workerSessionBounds(tx, { organizationId: live!.organizationId, creatorUserId: live!.creatorUserId! });
      } finally { spy.mockRestore(); }
      read = new Set((await tx.query<{ relname: string }>(
        "SELECT relname FROM pg_stat_xact_user_tables WHERE coalesce(seq_scan,0)+coalesce(idx_scan,0)>0")).rows.map(row => row.relname));
    }).finally(() => fresh.end());
    const declared = AUTHORITY_REVISION_CACHE_INPUTS as Record<string, { columns: readonly string[] | "all"; insert: boolean }>;
    expect([...read].filter(table => !(table in declared)).sort()).toEqual([]);
    expect(read.has("cloud_v2_tokens")).toBe(true);

    // Predicate columns, per relation, from each statement's verbose plan; plus the columns the cached verdict keeps.
    const used = new Map<string, Set<string>>([["cloud_v2_workspaces", new Set(["id", "org_id", "creator_user_id", "access_epoch", "login_revision"])],
      ["cloud_v2_tokens", new Set(["expires_at"])]]);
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
    for (const [table, columns] of used) {
      if (table.startsWith("pg_")) continue;
      const entry = declared[table];
      expect(entry, `${table} is read but not declared`).toBeDefined();
      if (entry!.columns === "all") continue;
      expect([...columns].filter(column => !entry!.columns.includes(column)).sort(), `${table} predicate columns`).toEqual([]);
    }

    // The other tables' triggers are the 0300 ones, pinned by worker-session-cache.integration.test.ts against the
    // same declarations; the token table's own (0305) is pinned here, and its columns by the notice test below.
    const triggers = (await pool.query<{ relname: string; tgname: string; tgtype: number; tgenabled: string; attributes: number; qualified: boolean }>(
      `SELECT c.relname, t.tgname, t.tgtype, t.tgenabled::text AS tgenabled, coalesce(array_length(t.tgattr::int2[], 1), 0) AS attributes, t.tgqual IS NOT NULL AS qualified
       FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_proc p ON p.oid=t.tgfoid
       WHERE NOT t.tgisinternal AND (p.proname='notify_cloud_v2_worker_session' AND t.tgname='zz_cloud_v2_worker_session'
         OR p.proname='notify_cloud_v2_proxy_token' AND t.tgname='zz_cloud_v2_proxy_token')`)).rows;
    for (const table of Object.keys(declared)) expect(triggers.filter(row => row.relname === table).length, `${table} has one notifying trigger`).toBe(1);
    const tokens = triggers.find(row => row.relname === "cloud_v2_tokens")!;
    expect({ name: tokens.tgname, enabled: tokens.tgenabled, rowLevel: (tokens.tgtype & 1) !== 0, before: (tokens.tgtype & 2) !== 0, insert: (tokens.tgtype & 4) !== 0,
      delete: (tokens.tgtype & 8) !== 0, update: (tokens.tgtype & 16) !== 0, attributes: tokens.attributes, qualified: tokens.qualified })
      .toEqual({ name: "zz_cloud_v2_proxy_token", enabled: "O", rowLevel: true, before: false, insert: false, delete: true, update: true, attributes: 0, qualified: false });
  });

  it("notifies the workspace when a live proxy token's deciding columns change or it is deleted, and not for a use, another kind or the expired sweep", async () => {
    await setup("off");
    const observer = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
    await observer.connect();
    try {
      await observer.query("LISTEN zeros_cloud_v2_worker_session");
      const seen: string[] = [];
      observer.on("notification", notice => { seen.push(notice.payload ?? ""); });
      const between = async (write: () => Promise<unknown>) => {
        const start = `marker-${randomUUID()}`, end = `marker-${randomUUID()}`;
        await pool.query("SELECT pg_notify('zeros_cloud_v2_worker_session', $1)", [start]);
        await write();
        await pool.query("SELECT pg_notify('zeros_cloud_v2_worker_session', $1)", [end]);
        await vi.waitFor(() => expect(seen).toContain(end), { timeout: 5_000 });
        return seen.slice(seen.indexOf(start) + 1, seen.indexOf(end));
      };
      const where = "workspace_id=$1 AND kind='proxy'", notice = [`w:${f.workspace.id}`];
      expect(await between(() => pool.query(`UPDATE cloud_v2_tokens SET used_at=clock_timestamp() WHERE ${where}`, [f.workspace.id]))).toEqual([]);
      // A live proxy token's expiry and hash (its kind cannot change: cloud_v2_tokens_api_material), and its delete.
      expect(await between(() => pool.query(`UPDATE cloud_v2_tokens SET expires_at=expires_at - interval '1 second' WHERE ${where}`, [f.workspace.id]))).toEqual(notice);
      expect(await between(() => pool.query(`UPDATE cloud_v2_tokens SET token_hash=sha256(token_hash) WHERE ${where}`, [f.workspace.id]))).toEqual(notice);
      expect(await between(() => pool.query(`DELETE FROM cloud_v2_tokens WHERE ${where}`, [f.workspace.id]))).toEqual(notice);
      // Another kind, and the sweep of tokens expired long ago (issueToken's), send nothing.
      await f.cp.store.issueToken({ workspaceId: f.workspace.id, kind: "connect", userId: f.creator.id, ttlMs: 60_000 });
      expect(await between(() => pool.query("UPDATE cloud_v2_tokens SET expires_at=clock_timestamp() WHERE workspace_id=$1 AND kind='connect'", [f.workspace.id]))).toEqual([]);
      await f.cp.store.issueToken({ workspaceId: f.workspace.id, kind: "proxy", userId: null, ttlMs: 60_000 });
      await pool.query(`UPDATE cloud_v2_tokens SET expires_at=clock_timestamp() - interval '2 hours' WHERE ${where}`, [f.workspace.id]);
      expect(await between(() => pool.query("DELETE FROM cloud_v2_tokens WHERE expires_at < clock_timestamp() - interval '1 hour'"))).toEqual([]);
      expect(await between(() => f.cp.store.issueToken({ workspaceId: f.workspace.id, kind: "proxy", userId: null, ttlMs: 60_000 }))).toEqual([]);
    } finally { await observer.end(); }
  });
});
