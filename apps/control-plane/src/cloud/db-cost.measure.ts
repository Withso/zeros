// Opt-in database cost measurement: `pnpm --dir apps/control-plane measure:db-cost` with TEST_DATABASE_URL and DB_COST_MEASURE=1;
// writes JSON to DB_COST_OUT.
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { executionFixture, type ExecutionFixture } from "./execution/test-fixture.js";
import { cloudV2SharedBaseName } from "./resource-names.js";
import { Hono } from "hono";
import type { AuthedUser } from "../auth.js";
import { grantTestPro } from "../test-pro.js";
import { PostgresSecurityEventBroker, SecurityEventPublisher, createSecurityEventRoutes } from "../security-events.js";
import { startWorkerNotifications } from "../worker-notifications.js";
import { startWorkOSSyncRuntime } from "../workos-sync-runtime.js";
import type { WorkOSManagementProvider } from "../workos-provider.js";

/** `tx` pairs a statement with its own connection's open transaction (statements of concurrent schedulers interleave). */
type Entry = { scenario: string; kind: "tx" | "autocommit" | "stmt"; site: string; sql: string; tx?: number };
const entries: Entry[] = [];
const scope = new AsyncLocalStorage<string>();
let ambient = "setup";
const original = pg.Client.prototype.query;
const inTx = new WeakMap<object, number>();
let transactions = 0;
const IGNORE = /(\/db\.ts|request-timing|database-timing|db-context|sql-fragment|node_modules|node:|db-cost\.measure)/;
function site(stack = ""): string {
  const frames = stack.split("\n").slice(1).map(line => line.trim()).filter(line => line.includes("/apps/control-plane/src/") && !IGNORE.test(line));
  return frames.slice(0, 2).map(frame => frame.replace(/^at (async )?/, "").replace(/\(?\/.*\/apps\/control-plane\/src\//, "").replace(/\)$/, "")).join(" <- ") || "unknown";
}
const shape = (sql: string) => sql.replace(/\s+/g, " ").trim().slice(0, 140);
function install() {
  pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
    const first = args[0] as string | { text?: string };
    const sql = typeof first === "string" ? first : first?.text ?? "";
    const head = sql.trimStart().slice(0, 12).toUpperCase();
    const scenario = scope.getStore() ?? ambient, where = site(new Error().stack);
    if (head.startsWith("BEGIN")) {
      const tx = ++transactions;
      entries.push({ scenario, kind: "tx", site: where, sql: shape(sql), tx });
      if (!/;\s*COMMIT\s*;?\s*$/i.test(sql)) inTx.set(this, tx);
    } else if (head.startsWith("COMMIT") || head.startsWith("ROLLBACK")) inTx.delete(this);
    else {
      const tx = inTx.get(this);
      entries.push({ scenario, kind: tx === undefined ? "autocommit" : "stmt", site: where, sql: shape(sql), ...(tx === undefined ? {} : { tx }) });
    }
    return (original as (...values: unknown[]) => unknown).apply(this, args);
  } as never;
}
function summary(scenario: string) {
  const rows = entries.filter(entry => entry.scenario === scenario);
  const by = (kinds: Entry["kind"][]) => {
    const map = new Map<string, number>();
    for (const entry of rows) if (kinds.includes(entry.kind)) map.set(entry.site, (map.get(entry.site) ?? 0) + 1);
    return Object.fromEntries([...map].sort((a, b) => b[1] - a[1]));
  };
  const statements = new Map<string, number>();
  for (const entry of rows) if (entry.kind !== "tx") statements.set(entry.sql, (statements.get(entry.sql) ?? 0) + 1);
  return { sequence: rows.map(entry => `${entry.kind}: ${entry.sql.slice(0, 110)}`),
    transactions: rows.filter(entry => entry.kind !== "stmt").length,
    explicit: rows.filter(entry => entry.kind === "tx").length, autocommit: rows.filter(entry => entry.kind === "autocommit").length,
    statements: rows.filter(entry => entry.kind !== "tx").length,
    transactionSites: by(["tx", "autocommit"]), topStatements: Object.fromEntries([...statements].sort((a, b) => b[1] - a[1]).slice(0, 40)) };
}
/** The three schedulers the sweep probe gates (sweep-probe.ts), by a transaction's call site. */
const SCHEDULERS = { readyCopies: /ReadyCop/, computers: /CloudV2Computer|cloud\/computer\.ts/, lifecycle: /cloud\/lifecycle\.ts|sweep-probe\.ts/ } as const;
type Scheduler = keyof typeof SCHEDULERS;
const schedulerOf = (where: string) => (Object.keys(SCHEDULERS) as Scheduler[]).find(name => SCHEDULERS[name].test(where)) ?? null;
/** Transactions per minute for each gated scheduler, and their sites (first frame only, without line numbers). */
function schedulers(scenario: string, windowMs: number) {
  const perMinute: Record<Scheduler, number> = { lifecycle: 0, computers: 0, readyCopies: 0 };
  const sites: string[] = [];
  for (const entry of entries) {
    if (entry.scenario !== scenario || entry.kind === "stmt") continue;
    const scheduler = schedulerOf(entry.site);
    if (!scheduler) continue;
    perMinute[scheduler] += 60_000 / windowMs;
    sites.push(`${scheduler}: ${entry.site.split(" <- ")[0]!.replace(/ cloud\/\S+$/, "")}`);
  }
  for (const name of Object.keys(perMinute) as Scheduler[]) perMinute[name] = Math.round(perMinute[name] * 10) / 10;
  return { perMinute, sites: sites.sort(), probes: sites.filter(line => /CloudV2SweepProbe\.(due|read)/.test(line)).length };
}
/** Every idle source, by call site or, where the first frames are only the scheduler's, by statement. First match wins. */
const SOURCES: ReadonlyArray<readonly [string, RegExp, RegExp?]> = [
  ["sharedBase", /CloudV2SharedBaseSweeper|claimSharedBaseBuild|cleanupSharedBaseBuilders|buildSharedBase/],
  ["builder", /cloud\/computer\.ts|CloudV2Computer/],
  ["readyCopies", /ReadyCop/],
  ["lifecycle", /cloud\/lifecycle\.ts|sweep-probe\.ts/],
  ["executionMaintenance", /execution\/maintenance\.ts/, /cloud_v2_execution_invalidations|cloud_v2_reassignments|FROM cloud_v2_execution_contexts c WHERE c\.state='retired'/],
  ["localCommands", /local-commands\/|notify-user\//, /cloud_v2_local_command|cloud_v2_notify_user/],
  ["recovery", /cloud\/recovery\.ts/],
  ["securityPublisher", /SecurityEventPublisher|publishPendingSecurityEvents/, /FROM security_events WHERE delivery_sequence IS NULL/],
  ["workosSync", /workos-|WorkOS/, /workos_|security_notification_outbox|deletion_requests/],
  ["workerNotifications", /worker-notifications/],
];
const sourceOf = (entry: Pick<Entry, "site" | "sql">) =>
  SOURCES.find(([, where, statement]) => where.test(entry.site) || !!statement?.test(entry.sql))?.[0] ?? "unattributed";
/** Transactions per minute by idle source, each with its sites and statement shapes. */
function sources(scenario: string, windowMs: number) {
  const table: Record<string, { perMinute: number; sites: Record<string, number> }> = {};
  for (const entry of entries) {
    if (entry.scenario !== scenario || entry.kind === "stmt") continue;
    const row = table[sourceOf(entry)] ??= { perMinute: 0, sites: {} };
    row.perMinute += 60_000 / windowMs;
    const key = `${entry.site} :: ${entry.kind === "tx" ? "BEGIN" : entry.sql.slice(0, 90)}`;
    row.sites[key] = (row.sites[key] ?? 0) + 1;
  }
  for (const row of Object.values(table)) row.perMinute = Math.round(row.perMinute * 100) / 100;
  // A transaction's first statement names it where its site does not.
  for (const [index, entry] of entries.entries()) {
    if (entry.scenario !== scenario || entry.kind !== "tx" || sourceOf(entry) !== "unattributed") continue;
    const first = entries.slice(index + 1).find(next => next.kind === "stmt" && next.tx === entry.tx);
    if (!first) continue;
    const named = sourceOf(first);
    if (named === "unattributed") continue;
    const from = table.unattributed!, to = table[named] ??= { perMinute: 0, sites: {} };
    from.perMinute = Math.round((from.perMinute - 60_000 / windowMs) * 100) / 100;
    to.perMinute = Math.round((to.perMinute + 60_000 / windowMs) * 100) / 100;
    const key = `${entry.site} :: ${first.sql.slice(0, 90)}`;
    to.sites[key] = (to.sites[key] ?? 0) + 1;
  }
  if (table.unattributed && table.unattributed.perMinute <= 0) delete table.unattributed;
  const total = Math.round(Object.values(table).reduce((sum, row) => sum + row.perMinute, 0) * 100) / 100;
  return { total, table };
}
/** Cluster-side counters for the same window: what pg_stat sees beyond the harness's own count. */
async function databaseCounters(pool: pg.Pool) {
  const row = (await pool.query(`SELECT d.xact_commit+d.xact_rollback AS xacts,
      (SELECT coalesce(sum(autovacuum_count+autoanalyze_count),0) FROM pg_stat_all_tables) AS autovacuum,
      (SELECT count(*) FROM pg_stat_activity WHERE datname=current_database()) AS backends
    FROM pg_stat_database d WHERE d.datname=current_database()`)).rows[0];
  return { xacts: Number(row.xacts), autovacuum: Number(row.autovacuum), backends: Number(row.backends) };
}
async function commits(pool: pg.Pool) {
  return Number((await pool.query("SELECT xact_commit+xact_rollback AS n FROM pg_stat_database WHERE datname=current_database()")).rows[0].n);
}

const suite = process.env.DB_COST_MEASURE && process.env.TEST_DATABASE_URL ? describe : describe.skip;
suite("database cost measurement", () => {
  let pool: pg.Pool, observer: pg.Pool;
  const results: Record<string, unknown> = {};
  beforeAll(() => {
    pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 10 });
    observer = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 1 });
    install();
  });
  afterAll(async () => {
    pg.Client.prototype.query = original;
    writeFileSync(process.env.DB_COST_OUT ?? "/tmp/db-cost.json", JSON.stringify(results, null, 2));
    await pool.end(); await observer.end();
  });

  async function per<T>(_f: ExecutionFixture, name: string, run: () => T | Promise<T>): Promise<T> {
    const before = await commits(observer);
    const value: T = await scope.run(name, () => Promise.resolve(run()));
    if (value instanceof Response) { expect(value.status, `${name} ${await value.clone().text()}`).toBeLessThan(300); }
    await delay(50);
    results[name] = { ...summary(name), pgStatDelta: await commits(observer) - before - 1 };
    return value;
  }

  for (const authCache of ["off", "on"] as const) it(`one Codex turn on the worker routes (authCache ${authCache})`, async () => {
    const f = await executionFixture(pool, { teamOwnership: true, authCache });
    try {
      await f.login(f.creator, "codex"); await f.activate();
      const features = `${f.features},history-replace-v1,history-digest-v1,chat-edit-v1,history-batch-v1,turn-events-v1,message-authority-v1,push-signals-v1,workspace-environment-reload-v1`;
      expect((await f.hello(features)).status).toBe(200);
      const p = `turn.${authCache}.`;
      const input = f.prompt(randomUUID(), { agentId: "codex" });
      await per(f, `${p}mac.send`, () => f.send(input));
      const pulled = await per(f, `${p}worker.prompts/pull`, () => f.worker("prompts/pull", { waitMs: 0, held: [] }, { features })) as Response;
      const delivery = (await pulled.json() as { prompts: Array<{ deliveryId: string }> }).prompts[0]!;
      await per(f, `${p}worker.prompts/ack`, () => f.worker("prompts/ack", { userMessageId: input.userMessageId, deliveryId: delivery.deliveryId }, { features }));
      const begin = { userMessageId: input.userMessageId, deliveryId: delivery.deliveryId, dispatchId: randomUUID() };
      const begun = await (await per(f, `${p}worker.prompts/begin`, () => f.worker("prompts/begin", begin, { features })) as Response).json() as { actingUser: { generation: string }; contextId: string };
      const lease = { chatId: input.chatId, userMessageId: input.userMessageId, dispatchId: begin.dispatchId,
        generation: begun.actingUser.generation, contextId: begun.contextId };
      const leased = await (await per(f, `${p}worker.turn-lease`, () => f.worker("turn-lease", lease, { features })) as Response).json() as { agents: { codex: { token: string } } };
      const access = await f.cp.execution.proxyAccess(leased.agents.codex.token);
      for (let i = 0; i < 3; i++) await per(f, `${p}proxy.check#${i + 1}`, () => access.check());
      const row = (id: string) => ({ msgId: id, kind: "text", payload: JSON.stringify({ text: id }), createdAt: 1 });
      let sequence = 1;
      for (let i = 0; i < 3; i++) {
        const reply = await per(f, `${p}worker.history/batch#${i + 1}`, () => f.worker("history/batch",
          { bootId: f.boot, sequence, frames: [...(i === 0 ? [{ chats: [{ id: "chat" }] }] : []), { messages: { chatId: "chat", rows: [row(`r${i}`)] } }], events: [] }, { features })) as Response;
        sequence = (await reply.json() as { sequence: number }).sequence + 1;
      }
      await per(f, `${p}worker.history/batch+outcome+retired`, () => f.worker("history/batch", { bootId: f.boot, sequence,
        frames: [{ messages: { chatId: "chat", rows: [row("last")] } }], events: [
          { t: "outcome", outcome: { userMessageId: input.userMessageId, dispatchId: begin.dispatchId, state: "completed" } },
          { t: "retired", contextId: begun.contextId, retired: { retirementId: randomUUID(), reason: "outcome", processes: 0 } }] }, { features }));
      await per(f, `${p}worker.prompts/pull(idle)`, () => f.worker("prompts/pull", { waitMs: 0, held: [] }, { features }));
      await per(f, `${p}worker.environment-reload`, () => f.worker("environment-reload", { known: [], waitMs: 0 }, { features }));
      // The next poll of an unchanged environment: answered from memory with TEST_WORKER_SESSION_CACHE=on.
      await per(f, `${p}worker.environment-reload(repeat)`, () => f.worker("environment-reload", { known: [], waitMs: 0 }, { features }));
      await per(f, `${p}worker.activity`, () => f.worker("activity", { idle: true }, { features }));
    } finally { await f.close(); }
  }, 120_000);

  // A wake's boot calls (Run 11: hello, config and environment-reload were ~37 transactions per wake).
  for (const active of [false, true]) it(`one worker boot (${active ? "active" : "legacy"})`, async () => {
    const f = await executionFixture(pool, { teamOwnership: true });
    try {
      await f.login(f.creator, "codex");
      if (active) await f.activate();
      const features = `${f.features},history-replace-v1,history-digest-v1,chat-edit-v1,history-batch-v1,turn-events-v1,message-authority-v1,push-signals-v1,workspace-environment-reload-v1,boot-timings-v1,runtime-update-v1`;
      const p = `boot.${active ? "active" : "legacy"}.`;
      await per(f, `${p}worker.hello`, () => f.worker("hello", { protocol: 2, bootId: f.boot, runtimeSha256: "b".repeat(64) }, { features }));
      if (active) await f.worker("execution-leases/boot-clean", { retirementId: randomUUID(), processes: 0, legacyMaterial: "none" }, { features });
      await per(f, `${p}worker.config`, () => f.worker("config", undefined, { features, method: "GET" }));
      await per(f, `${p}worker.activity`, () => f.worker("activity", { idle: true }, { features }));
      await per(f, `${p}worker.environment-reload`, () => f.worker("environment-reload", { known: [], waitMs: 0 }, { features }));
    } finally { await f.close(); }
  }, 120_000);

  it("account event streams: idle minute and one catalog notice, by number of open streams", async () => {
    const f = await executionFixture(pool, { teamOwnership: true });
    const broker = new PostgresSecurityEventBroker(pool);
    const users: AuthedUser[] = [];
    try {
      // Ten people in ten organizations, none of them in the organization whose catalog changes.
      for (let i = 0; i < 10; i++) {
        const id = randomUUID(), subject = `user_${id}`, sessionId = `session_${randomUUID()}`, org = randomUUID();
        const row = (await pool.query("INSERT INTO users(id,email,display_name) VALUES($1,$2,'Fixture') RETURNING auth_revision", [id, `${id}@example.test`])).rows[0];
        await grantTestPro(pool, id);
        await pool.query("INSERT INTO user_identities(user_id,provider,provider_sub,email_at_link) VALUES($1,'workos',$2,$3)", [id, subject, `${id}@example.test`]);
        await pool.query(`INSERT INTO auth_sessions(provider,provider_session_id,provider_sub,user_id,client_kind,status,provider_session_expires_at)
          VALUES('workos',$1,$2,$3,'desktop','active',now()+interval '1 day')`, [sessionId, subject, id]);
        await pool.query(`INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed) VALUES($1,$2,'Other',$3,false,true)`, [org, `org-${org}`, id]);
        await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner')", [org, id]);
        users.push({ id, identity: { provider: "workos", subject }, email: `${id}@example.test`, displayName: "Fixture", avatarUrl: null,
          accountRevision: Number(row.auth_revision), accountStatus: "active", staffRole: null,
          authentication: { sessionId, clientKind: "desktop", authTime: Math.floor(Date.now() / 1000), tokenExpiresAt: Math.floor(Date.now() / 1000) + 3600 } } as AuthedUser);
      }
      const app = new Hono();
      app.use("*", async (c, next) => { c.set("user", users.find(user => user.id === c.req.header("x-test-actor"))!); await next(); });
      app.route("/", createSecurityEventRoutes(pool, broker));
      let flip = false;
      const notice = () => { flip = !flip; return pool.query("UPDATE cloud_v2_workspaces SET state=$2 WHERE id=$1", [f.workspace.id, flip ? "running" : "stopped"]); };
      for (const count of [1, 2, 10]) {
        const controllers = users.slice(0, count).map(() => new AbortController());
        ambient = `streams.${count}.open`;
        const responses = await Promise.all(users.slice(0, count).map((user, i) => app.request("/v1/auth/events", { headers: { "x-test-actor": user.id }, signal: controllers[i]!.signal })));
        for (const response of responses) { const reader = response.body!.getReader(); void (async () => { try { while (!(await reader.read()).done); } catch { /* aborted */ } })(); }
        await delay(2_000);
        ambient = `streams.${count}.catalog-notice`;
        await notice(); await delay(2_000);
        results[`streams.${count}.catalog-notice`] = summary(`streams.${count}.catalog-notice`);
        // None of these people is in the organization whose catalog changed: no stream runs a transaction for it.
        expect(entries.filter(entry => entry.scenario === `streams.${count}.catalog-notice` && entry.kind !== "stmt" && entry.site.includes("security-events")).length).toBe(0);
        if (process.env.DB_COST_STREAM_IDLE) {
          ambient = `streams.${count}.idle-minute`;
          await delay(61_000);
          results[`streams.${count}.idle-minute`] = summary(`streams.${count}.idle-minute`);
        }
        ambient = "streams.close";
        for (const controller of controllers) controller.abort();
        await delay(500);
      }
    } finally { await broker.stop(); await f.close(); }
  }, 600_000);

  const windowMs = Number(process.env.DB_COST_WINDOW_MS ?? 120_000);
  const gated: Record<string, ReturnType<typeof schedulers> & { woken: ReturnType<typeof schedulers>; sources: ReturnType<typeof sources> }> = {};
  // `probe: false` is today's path: without a probe every timer sweep is full (lifecycle.ts due()).
  for (const running of [false, true]) for (const probe of [false, true]) it(`idle control plane, ${running ? "one running workspace, no client" : "no workspace running"}, probe ${probe ? "on" : "off"}`, async () => {
    const f = await executionFixture(pool, { lifecycle: true, relay: true, teamOwnership: true, readyCopies: true, sharedBase: true });
    const stops: Array<() => unknown> = [];
    try {
      if (running) {
        await f.login(f.creator, "codex"); await f.activate();
        expect((await f.hello(`${f.features},message-authority-v1,push-signals-v1`)).status).toBe(200);
        // Its lease is current: the fake Boat refuses a renewal, which the lease scan would retry every minute.
        await pool.query("UPDATE cloud_v2_workspaces SET state='running', lease_renewed_at=now() WHERE id=$1", [f.workspace.id]);
      } else await pool.query("UPDATE cloud_v2_workspaces SET state='stopped',boat_sandbox_id=NULL WHERE id=$1", [f.workspace.id]);
      // A settled organization: its base is live. Without one the builder queues a base each minute that the fake
      // Boat fails, and each build change notifies the lifecycle into a full sweep: busy, not idle.
      const base = randomUUID();
      await pool.query(`INSERT INTO cloud_v2_computer_builds (id, org_id, version, recipe, state, reason, created_by, base_only, source_targets,
          source_policy_version, snapshot_id, started_at, finished_at)
        VALUES ($1, $2, 1, '{}', 'succeeded', 'manual', $3, true, '[]', 3, 'cv2-measure-base', now(), now())`, [base, f.organizationId, f.creator.id]);
      await pool.query(`INSERT INTO cloud_v2_computers (org_id, active_build_id, snapshot_name) VALUES ($1, $2, 'cv2-measure-base')
        ON CONFLICT (org_id) DO UPDATE SET active_build_id=excluded.active_build_id, snapshot_name=excluded.snapshot_name`, [f.organizationId, base]);
      // And this runtime's shared base is ready. Without it the builder claims one each minute that the fake Boat refuses,
      // leaving a builder create to resolve: due work at every sweep, with the probe on or off.
      await pool.query(`INSERT INTO cloud_v2_shared_bases (name, channel, runtime_sha256, rebuild, state, build_id, heartbeat_at, ready_at, finished_at)
        VALUES ($1, 'alpha', $2, 0, 'ready', $3, now(), now(), now())`, [cloudV2SharedBaseName("alpha", "b".repeat(64)), "b".repeat(64), randomUUID()]);
      const name = `${running ? "idle.running-workspace" : "idle.nothing-running"}${probe ? "" : ".probe-off"}`;
      if (!probe) (f.cp.lifecycle as unknown as { deps: { sweepProbe?: unknown } }).deps.sweepProbe = undefined;
      ambient = `${name}.warmup`;
      stops.push(f.cp.lifecycle!.start(), f.cp.startLocalCommands(), f.cp.startAuthority());
      const publisher = new SecurityEventPublisher(pool, console);
      stops.push(publisher.start(), startWorkerNotifications(pool, { security: () => {}, workos: () => {} }));
      // WorkOS sync as index.ts starts it, against a provider whose Events API is empty.
      const workos = startWorkOSSyncRuntime({ pool, provider: { listEvents: async () => ({ data: [], after: null }) } as unknown as WorkOSManagementProvider,
        email: { apiKey: null, from: null }, logger: { info: () => {}, warn: () => {}, error: () => {} } });
      stops.push(() => workos.stop());
      await delay(15_000);
      // pg_stat_database is flushed by each backend at most once a second: settle before and after reading it.
      await delay(1_500);
      const counters = await databaseCounters(observer);
      const before = await commits(observer);
      ambient = name;
      const window = { start: new Date().toISOString(), end: "" };
      await delay(windowMs);
      window.end = new Date().toISOString();
      ambient = `${name}.after`;
      // No worker pulls in this window, so the pull-driven authority barrier never scans.
      const barrier = entries.filter(entry => entry.scenario === name && entry.kind !== "stmt" && entry.site.includes("AuthorityBarrier")).length;
      await delay(1_500);
      const after = await databaseCounters(observer);
      results[name] = { windowMs, ...summary(name), barrier, pgStatDelta: await commits(observer) - before - 1,
        sources: sources(name, windowMs), window,
        cluster: { xacts: after.xacts - counters.xacts - 2, autovacuum: after.autovacuum - counters.autovacuum, backends: after.backends } };
      expect(barrier).toBe(0);
      // A sweep woken by a lifecycle notice is never gated: the same statements as today's.
      ambient = `${name}.woken`;
      f.cp.lifecycle!.wake();
      await delay(10_000);
      ambient = `${name}.end`;
      gated[name] = { ...schedulers(name, windowMs), woken: schedulers(`${name}.woken`, 60_000), sources: sources(name, windowMs) };
      results[`${name}.schedulers`] = gated[name];
    } finally {
      for (const stop of stops) await stop();
      await f.close();
    }
  }, windowMs + 120_000);

  // A wake as the sweep sees it: the start's notice, a step that holds its slot for STEP_MS (Boat resume, runtime install,
  // token delivery) and defers for the worker's hello, the hello, and the 30 s deadline after it. The step, the hello and
  // the person's start run in their own scopes; what the scenario counts is the control plane's sweeping around them.
  const STEP_MS = Number(process.env.DB_COST_WAKE_STEP_MS ?? 20_000);
  for (const wakes of [1, 5]) it(`${wakes} overlapping workspace wake${wakes > 1 ? "s" : ""}`, async () => {
    const f = await executionFixture(pool, { lifecycle: true, relay: true, teamOwnership: true, readyCopies: true, sharedBase: true });
    const stops: Array<() => unknown> = [];
    const name = `wake.${wakes}`;
    try {
      const base = randomUUID();
      await pool.query(`INSERT INTO cloud_v2_computer_builds (id, org_id, version, recipe, state, reason, created_by, base_only, source_targets,
          source_policy_version, snapshot_id, started_at, finished_at)
        VALUES ($1, $2, 1, '{}', 'succeeded', 'manual', $3, true, '[]', 3, 'cv2-measure-base', now(), now())`, [base, f.organizationId, f.creator.id]);
      await pool.query(`INSERT INTO cloud_v2_computers (org_id, active_build_id, snapshot_name) VALUES ($1, $2, 'cv2-measure-base')
        ON CONFLICT (org_id) DO UPDATE SET active_build_id=excluded.active_build_id, snapshot_name=excluded.snapshot_name`, [f.organizationId, base]);
      await pool.query(`INSERT INTO cloud_v2_shared_bases (name, channel, runtime_sha256, rebuild, state, build_id, heartbeat_at, ready_at, finished_at)
        VALUES ($1, 'alpha', $2, 0, 'ready', $3, now(), now(), now())`, [cloudV2SharedBaseName("alpha", "b".repeat(64)), "b".repeat(64), randomUUID()]);
      const ids = [f.workspace.id];
      for (let i = 1; i < wakes; i++) ids.push((await f.store.createWorkspace({ id: randomUUID(), organizationId: f.organizationId, creatorUserId: f.creator.id,
        name: `Wake ${i}`, repository: "example/project", sourceRepositoryId: "42", branch: `wake-${i}`, baseBranch: "main", computerBuildId: null })).id);
      await pool.query("UPDATE cloud_v2_workspaces SET state='stopped', boat_sandbox_id='bx_' || substr(md5(id::text), 1, 12), lease_renewed_at=now() WHERE id = ANY($1)", [ids]);
      const lifecycle = f.cp.lifecycle!;
      const helloed: Promise<unknown>[] = [];
      (lifecycle as unknown as { step: (workspace: { id: string; state: string }) => Promise<void> }).step = workspace => scope.run(`${name}.step`, async () => {
        if (workspace.state !== "starting") throw new Error(`unexpected ${workspace.state} step`);
        await delay(STEP_MS);
        await f.store.defer(workspace.id, "starting", 30_000);
        helloed.push(scope.run(`${name}.hello`, async () => { await delay(3_000); await f.store.acceptWorkerHello(await f.store.rotateWorkerToken(workspace.id), randomUUID()); }));
      });
      ambient = `${name}.warmup`;
      stops.push(lifecycle.start(), f.cp.startLocalCommands(), f.cp.startAuthority(), f.cp.startOrganizationLimits());
      await delay(15_000);
      ambient = name;
      const started = Date.now();
      for (const [index, id] of ids.entries()) {
        if (index) await delay(5_000);
        await scope.run(`${name}.user`, () => f.store.transition(id, ["stopped"], "starting"));
      }
      await vi.waitFor(() => expect(helloed).toHaveLength(wakes), { timeout: STEP_MS + 60_000, interval: 500 });
      await Promise.all(helloed);
      await delay(35_000);
      const windowMs = Date.now() - started;
      ambient = `${name}.end`;
      const states = (await pool.query<{ state: string }>("SELECT state FROM cloud_v2_workspaces WHERE id = ANY($1)", [ids])).rows.map(row => row.state);
      expect(states).toEqual(ids.map(() => "running"));
      const counted = entries.filter(entry => entry.scenario === name && entry.kind !== "stmt");
      const bySource: Record<string, number> = {};
      for (const entry of counted) bySource[sourceOf(entry)] = (bySource[sourceOf(entry)] ?? 0) + 1;
      const sweep = counted.filter(entry => ["lifecycle", "builder", "sharedBase", "readyCopies"].includes(sourceOf(entry))).length;
      results[name] = { wakes, windowMs, stepMs: STEP_MS, sweepTransactions: sweep, perWake: Math.round(sweep / wakes * 10) / 10, bySource,
        probes: counted.filter(entry => /CloudV2SweepProbe\.(due|read)/.test(entry.site)).length, ...summary(name) };
      // Each start sweeps at its notice, its step's end and its deadline: never on a fast cadence while its step runs.
      expect(sweep / wakes).toBeLessThanOrEqual(10);
    } finally {
      for (const stop of stops) await stop();
      await f.close();
    }
  }, STEP_MS + 240_000);

  it("the sweep probe removes the idle candidate scans and leaves a woken sweep as it was", () => {
    for (const name of ["idle.nothing-running", "idle.running-workspace"]) {
      const on = gated[name], off = gated[`${name}.probe-off`];
      if (!on || !off) throw new Error(`missing ${name}`);
      // One probe per idle sweep, about one a minute; none on a woken sweep.
      expect(on.probes).toBeGreaterThanOrEqual(Math.floor(windowMs / 60_000) - 1);
      expect(on.probes).toBeLessThanOrEqual(Math.ceil(windowMs / 60_000) + 1);
      expect(on.woken.probes).toBe(0);
      // Except the shared base resolver's one-minute cache: with the probe off the minute's base sweep keeps it warm, with
      // it on the woken claim refreshes it.
      const resolver = (sites: string[]) => sites.filter(site => site !== "computers: sharedBaseState");
      expect(resolver(on.woken.sites)).toEqual(resolver(off.woken.sites));
      expect(on.perMinute.readyCopies).toBe(0);
      expect(on.perMinute.computers).toBeLessThan(off.perMinute.computers);
      expect(on.perMinute.lifecycle).toBeLessThan(off.perMinute.lifecycle);
      // At rest (T3f): the base sweep and the shared base's claim and re-point join the probe.
      const rest = (source: string) => on.sources.table[source]?.perMinute ?? 0;
      expect(rest("builder"), `${name} builder`).toBe(0);
      expect(rest("sharedBase"), `${name} shared base`).toBe(0);
      // At most one statement per 60 s tick (a window holds up to one tick more than its minutes).
      const tick = (Math.ceil(windowMs / 60_000) + 1) * 60_000 / windowMs;
      // Execution maintenance reads once in front and sweeps only what that read found (a running workspace has work).
      if (name === "idle.nothing-running") expect(rest("executionMaintenance"), `${name} execution maintenance`).toBeLessThanOrEqual(tick);
      // Local commands read both deadlines in one statement.
      expect(rest("localCommands"), `${name} local commands`).toBeLessThanOrEqual(tick);
      // The lifecycle's probe carries its next deadline; recovery keeps its own read.
      expect(rest("lifecycle"), `${name} lifecycle`).toBeLessThanOrEqual(tick);
      expect(rest("recovery"), `${name} recovery`).toBeLessThanOrEqual(tick);
      // An empty Events API page opens no transaction: what is left is the account-queue deadline read.
      expect(rest("workosSync"), `${name} WorkOS sync`).toBeLessThanOrEqual(tick);
      const floor = ["builder", "sharedBase", "readyCopies", "lifecycle", "localCommands", "recovery", "executionMaintenance"]
        .reduce((sum, source) => sum + rest(source), 0);
      if (name === "idle.nothing-running") expect(floor, `${name} floor`).toBeLessThanOrEqual(4 * tick);
    }
  });
});
