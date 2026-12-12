// Synthetic cloud v2 load against a target Postgres: the real control plane,
// simulated workers (real HybridTransport) and simulated Macs. See
// scripts/load/README.md. Usage:
//   LOAD_DATABASE_URL=… pnpm exec tsx scripts/load/cloud-v2-load.ts --users 10 --busy 0.5 --out report.json
//   pnpm exec tsx scripts/load/cloud-v2-load.ts --database-url-file ~/.private/branch.env --allow-remote …
import { randomUUID } from "node:crypto";
import { readFileSync, rmSync, writeFileSync, mkdtempSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import type pg from "../../apps/control-plane/node_modules/@types/pg/index.d.ts";
import { startDelayProxy } from "./lib/delay-proxy.ts";
import { assertDisposable, describeTarget, driverDatabaseUrl, parseOptions, readDatabaseUrl, type PhaseName } from "./lib/options.ts";
import { ExternalFakes } from "./lib/fakes.ts";
import { derive, Recorder, tallyTransactions, type PhaseReport } from "./lib/metrics.ts";
import { MacSim, MAC_PROFILE } from "./lib/mac-sim.ts";
import { foreignUsers, pgModule, seedUsers, type SeededUser } from "./lib/seed.ts";
import { ALPHA_FLAGS, CREDENTIAL_KEYS, HARNESS_ONLY, PUBLIC_HOST, publicToLoopback, startControlPlane, type ServerHandle } from "./lib/server.ts";
import { WorkerSim } from "./lib/worker-sim.ts";

type Counters = { at: number; commits: number; rollbacks: number; blocksRead: number; blocksHit: number; tuplesWritten: number; walBytes: number | null; dbCpuUs: number | null;
  serverCpuMs: number | null; lineIndex: number; observerQueries: number };

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer(); server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { const { port } = server.address() as net.AddressInfo; server.close(() => resolve(port)); });
  });
}
function cgroupUsageUs(directory: string | null): number | null {
  if (!directory) return null;
  try { return Number(/usage_usec (\d+)/.exec(readFileSync(join(directory, "cpu.stat"), "utf8"))?.[1] ?? NaN); } catch { return null; }
}
function processCpuMs(pid: number | undefined): number | null {
  if (!pid) return null;
  try {
    const fields = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]!.split(" ");
    return (Number(fields[11]) + Number(fields[12])) * 10; // utime + stime in clock ticks (100 Hz)
  } catch { return null; }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const options = parseOptions(argv);
  const { phases } = options;
  let databaseUrl = driverDatabaseUrl(readDatabaseUrl(options));
  const target = describeTarget(databaseUrl);
  if (!target.loopback && !options.allowRemote) throw new Error("The target is not loopback: pass --allow-remote for a disposable branch");
  if (options.dbDelayMs && !target.loopback) throw new Error("--db-delay-ms is for a loopback target");
  const delayProxy = options.dbDelayMs ? await startDelayProxy({ host: target.host, port: Number(new URL(databaseUrl).port || 5432) }, options.dbDelayMs) : null;
  if (delayProxy) { const url = new URL(databaseUrl); url.hostname = "127.0.0.1"; url.port = String(delayProxy.port); databaseUrl = url.toString(); }
  const runId = randomUUID().slice(0, 8);
  const log = (line: string) => process.stdout.write(`[load ${new Date().toISOString().slice(11, 19)}] ${line}\n`);
  log(`run ${runId} label=${options.label} target=${target.loopback ? "loopback" : "remote"} database=${target.database} users=${options.users} busy=${options.busyFraction}`);

  const recorder = new Recorder();
  const scratch = mkdtempSync(join(tmpdir(), "cloud-v2-load-"));
  const pool = new pgModule.Pool({ connectionString: databaseUrl, max: 2, application_name: "zeros-load-observer" }) as pg.Pool;
  const cleanups: Array<() => Promise<unknown>> = [async () => pool.end(), async () => rmSync(scratch, { recursive: true, force: true }),
    async () => delayProxy?.close()];
  const report: Record<string, unknown> = { runId, label: options.label, startedAt: new Date().toISOString(), options: { ...options, databaseUrlFile: options.databaseUrlFile ? "(file)" : null },
    target: { loopback: target.loopback, database: target.database }, flags: { alpha: ALPHA_FLAGS, harness: HARNESS_ONLY, ...(options.poolMax ? { poolMax: options.poolMax } : {}) }, phases: {} };
  let server: ServerHandle | undefined;
  const workers = new Map<string, WorkerSim>();
  const macs: MacSim[] = [];
  try {
    const version = (await pool.query<{ version: string; max: string }>("SELECT version(), current_setting('max_connections') AS max")).rows[0]!;
    // Round trip from this machine, not from the production service: client latency against a distant branch is not a capacity signal.
    const rtt: number[] = [];
    for (let index = 0; index < 20; index++) { const started = performance.now(); await pool.query("SELECT 1"); rtt.push(performance.now() - started); }
    rtt.sort((a, b) => a - b);
    report.database = { version: version.version.split(" on ")[0], maxConnections: Number(version.max),
      rttMs: { p50: Math.round(rtt[10]! * 10) / 10, max: Math.round(rtt[19]! * 10) / 10 } };
    log(`database round trip p50 ${Math.round(rtt[10]!)} ms`);
    // Before anything writes: the seed's rows are permanent and migrations change the schema.
    assertDisposable(await foreignUsers(pool), options.disposableOverride);
    if (options.migrate) {
      const { runMigrations } = await import("../../apps/control-plane/src/migrate.ts");
      const migrator = new pgModule.Pool({ connectionString: databaseUrl, max: 1 }) as pg.Pool;
      try { const ran = await runMigrations(migrator); log(`migrations applied: ${ran.length}`); } finally { await migrator.end(); }
    }
    const statements = await pool.query("SELECT 1 FROM pg_extension WHERE extname='pg_stat_statements'").then(result => result.rowCount === 1, () => false);

    const tokenTtlSeconds = 300;
    let fakes!: ExternalFakes;
    const usersBySandbox = new Map<string, SeededUser>();
    const turnPlans = new Map<string, Map<string, number>>();
    let apiUrl = "";
    let loopbackPort = 0;
    // The worker calls fetch(url, init) with a string or gzip body; init passes through so Content-Length is kept.
    const loopbackFetch: typeof fetch = async (input, init) => {
      if (input instanceof Request) throw new Error("The worker fetch takes a URL and init.");
      const url = publicToLoopback(String(input), loopbackPort);
      const response = await fetch(url, init);
      if (process.env.LOAD_DEBUG && !response.ok) process.stdout.write(`[worker-http] ${init?.method ?? "GET"} ${new URL(url).pathname} ${response.status}\n`);
      return response;
    };
    fakes = new ExternalFakes({
      started: (sandboxId, token) => {
        const user = usersBySandbox.get(sandboxId);
        if (!user || !server) return;
        workers.get(user.workspaceId)?.stop();
        recorder.event("worker:delivered");
        const sim: WorkerSim = new WorkerSim({ workspaceId: user.workspaceId, apiUrl: `https://${PUBLIC_HOST}`, runtimeSha256: "b".repeat(64), token,
          directory: join(scratch, user.workspaceId), publicKeys: server.publicKeys, recorder, fetch: recorder.instrument(loopbackFetch),
          profile: { rowsPerGather: 7, rowBytes: 1_500, githubTokenEveryMs: options.githubTokenEveryMs, checkoutEveryMs: 4 * 60_000 },
          onPort: port => fakes.routes.set(fakes.routeHost(sandboxId), port),
          onStopped: () => { if (workers.get(user.workspaceId) === sim) workers.delete(user.workspaceId); } });
        const plans = turnPlans.get(user.workspaceId);
        if (plans) for (const [id, ms] of plans) sim.turnMs.set(id, ms);
        workers.set(user.workspaceId, sim);
        void sim.start().catch(error => recorder.error("worker:start", error));
      },
      stopped: sandboxId => { const user = usersBySandbox.get(sandboxId); if (user) void workers.get(user.workspaceId)?.stop(); },
    }, { issuer: "https://identity.example.test/user_management/client_web", audience: "https://api.example.test",
      desktopClientId: "client_desktop", workerPort: 41783, tokenTtlSeconds });
    await fakes.start();
    cleanups.push(() => fakes.stop());

    const seedStarted = Date.now();
    const users = await seedUsers(pool, { users: options.users, runId, keys: CREDENTIAL_KEYS, agent: "cursor",
      githubFetch: async input => { const reply = (await import("./lib/seed.ts")).githubReply(new URL(String(input instanceof Request ? input.url : input)).pathname);
        return Response.json(reply.body, { status: reply.status }); } });
    for (const user of users) usersBySandbox.set(user.sandboxId, user);
    log(`seeded ${users.length} users in ${Math.round((Date.now() - seedStarted) / 1000)} s`);

    const port = await freePort();
    apiUrl = `http://127.0.0.1:${port}`;
    loopbackPort = port;
    const remoteHost = target.loopback ? [] : [target.host];
    server = await startControlPlane({ databaseUrl, allowedHosts: remoteHost, harnessUrl: `http://127.0.0.1:${fakes.port}`, routePort: fakes.routePort,
      jwksUrl: fakes.jwksUrl, port, flags: options.poolMax ? { DATABASE_POOL_MAX: String(options.poolMax) } : {}, onLine: line => {
        if (process.env.LOAD_DEBUG && !line.includes("[database] timing")) process.stdout.write(`[cp] ${line.slice(0, 400)}\n`);
        if (/\b(ERROR|error|FATAL|unhandled)\b/.test(line) && !line.includes("[database] timing") && !line.includes("[http] requests"))
          recorder.event("server:error-line"); } });
    cleanups.unshift(() => server!.stop());
    log(`control plane up on loopback (pid ${server.child.pid})`);

    const lag = monitorEventLoopDelay({ resolution: 20 }); lag.enable();
    // Every observer statement is its own transaction in pg_stat_database; they are counted and taken out of each phase.
    let maxConnections = 0, observerQueries = 0;
    const sampler = setInterval(() => {
      observerQueries++;
      void pool.query<{ n: string }>("SELECT count(*) AS n FROM pg_stat_activity WHERE datname=current_database()")
        .then(result => { maxConnections = Math.max(maxConnections, Number(result.rows[0]!.n)); }, () => undefined);
    }, 5_000);
    sampler.unref();

    // pg_stat_statements is read as before/after deltas: a reset would clear every database's statistics on the cluster.
    const OBSERVER = "pg_stat_(activity|database|statements|wal)";
    type StatementRow = { key: string; calls: number; totalMs: number };
    const statementSnapshot = async (): Promise<Map<string, StatementRow> | null> => {
      if (!statements) return null;
      const result = await pool.query<{ key: string; calls: string; total_ms: string }>(`SELECT userid::text||':'||queryid::text||':'||toplevel::text AS key,
          calls::text, total_exec_time::text AS total_ms FROM pg_stat_statements
          WHERE dbid=(SELECT oid FROM pg_database WHERE datname=current_database()) AND query !~ '${OBSERVER}'`).catch(() => null);
      return result ? new Map(result.rows.map(row => [row.key, { key: row.key, calls: Number(row.calls), totalMs: Number(row.total_ms) }])) : null;
    };
    const statementDelta = async (before: Map<string, StatementRow> | null) => {
      const after = await statementSnapshot();
      if (!before || !after) return null;
      const rows = [...after.values()].map(row => ({ key: row.key, calls: row.calls - (before.get(row.key)?.calls ?? 0),
        totalMs: row.totalMs - (before.get(row.key)?.totalMs ?? 0) })).filter(row => row.calls > 0);
      const calls = rows.reduce((sum, row) => sum + row.calls, 0);
      const top = rows.sort((a, b) => b.totalMs - a.totalMs).slice(0, 25);
      const texts = top.length ? await pool.query<{ key: string; query: string }>(`SELECT userid::text||':'||queryid::text||':'||toplevel::text AS key,
          left(regexp_replace(query,'\\s+',' ','g'),160) AS query FROM pg_stat_statements
          WHERE dbid=(SELECT oid FROM pg_database WHERE datname=current_database()) AND queryid::text = ANY($1)`,
          [top.map(row => row.key.split(":")[1])]).then(result => new Map(result.rows.map(row => [row.key, row.query])), () => new Map<string, string>()) : new Map<string, string>();
      return { calls, top: top.map(row => ({ calls: row.calls, total_ms: Math.round(row.totalMs * 10) / 10,
        mean_ms: Math.round(row.totalMs / row.calls * 1000) / 1000, query: texts.get(row.key) ?? null })) };
    };
    // The control plane writes `[database] timing` when a 60 s window that began with its first span closes. A phase
    // starts and ends on such a flush, so its per-flow tallies cover the same time as its commit counts.
    const timingFlush = async (limitMs = 65_000) => {
      const seen = server!.timing.length, until = Date.now() + limitMs;
      while (server!.timing.length === seen && Date.now() < until) await delay(250);
      await delay(250);
    };

    const counters = async (): Promise<Counters> => {
      // WAL is cluster-wide (pg_stat_wal); a role that cannot read it still gets the database counters.
      const read = (wal: boolean) => pool.query<Record<string, string>>(`SELECT xact_commit, xact_rollback, blks_read, blks_hit,
        tup_inserted+tup_updated+tup_deleted AS written${wal ? ", (SELECT wal_bytes FROM pg_stat_wal)::text AS wal" : ""}
        FROM pg_stat_database WHERE datname=current_database()`);
      const row = (await read(true).catch(() => { observerQueries++; return read(false); })).rows[0]!;
      return { at: Date.now(), commits: Number(row.xact_commit), rollbacks: Number(row.xact_rollback), blocksRead: Number(row.blks_read), blocksHit: Number(row.blks_hit),
        tuplesWritten: Number(row.written), walBytes: row.wal === undefined ? null : Number(row.wal), dbCpuUs: cgroupUsageUs(options.dbCgroup), serverCpuMs: processCpuMs(server?.child.pid), lineIndex: server!.timing.length, observerQueries: ++observerQueries };
    };
    const measure = async (name: PhaseName, ms: number, during?: () => Promise<void>, extra: () => Record<string, unknown> = () => ({})) => {
      await timingFlush();
      const statementsBefore = await statementSnapshot();
      recorder.reset(); recorder.measuring = true; lag.reset(); maxConnections = 0;
      const cpuBefore = process.cpuUsage();
      const before = await counters();
      log(`phase ${name}: ${Math.round(ms / 1000)} s`);
      await Promise.all([delay(ms), during?.()]);
      await timingFlush();
      const after = await counters();
      recorder.measuring = false;
      const minutes = (after.at - before.at) / 60_000;
      const commits = after.commits - before.commits - (after.observerQueries - before.observerQueries), rollbacks = after.rollbacks - before.rollbacks;
      const dbCpuMs = after.dbCpuUs !== null && before.dbCpuUs !== null ? (after.dbCpuUs - before.dbCpuUs) / 1000 : null;
      const serverCpuMs = after.serverCpuMs !== null && before.serverCpuMs !== null ? after.serverCpuMs - before.serverCpuMs : null;
      const statementStats = await statementDelta(statementsBefore);
      const harnessCpu = process.cpuUsage(cpuBefore);
      const phase = {
        windowMs: after.at - before.at, commits, rollbacks, commitsPerMinute: Math.round(commits / minutes * 10) / 10,
        rollbacksPerMinute: Math.round(rollbacks / minutes * 10) / 10,
        dbCpu: dbCpuMs === null ? null : { ms: Math.round(dbCpuMs), vcpu: Math.round(dbCpuMs / (after.at - before.at) * 1000) / 1000,
          msPerTransaction: commits + rollbacks ? Math.round(dbCpuMs / (commits + rollbacks) * 100) / 100 : null },
        serverCpu: serverCpuMs === null ? null : { ms: serverCpuMs, vcpu: Math.round(serverCpuMs / (after.at - before.at) * 1000) / 1000 },
        harnessCpuVcpu: Math.round((harnessCpu.user + harnessCpu.system) / 1000 / (after.at - before.at) * 1000) / 1000,
        harnessEventLoopP99Ms: Math.round(lag.percentile(99) / 1e6), maxConnections,
        blocksReadPerMinute: Math.round((after.blocksRead - before.blocksRead) / minutes), tuplesWrittenPerMinute: Math.round((after.tuplesWritten - before.tuplesWritten) / minutes),
        walBytesPerTransaction: after.walBytes !== null && before.walBytes !== null && commits > 0 ? Math.round((after.walBytes - before.walBytes) / commits) : null,
        statementsPerTransaction: statementStats && commits > 0 ? Math.round(statementStats.calls / commits * 10) / 10 : null,
        instrumented: tallyTransactions(server!.timing.slice(before.lineIndex, after.lineIndex)),
        client: recorder.snapshot(), statements: statementStats?.top ?? null, ...extra(),
      };
      (report.phases as Record<string, unknown>)[name] = phase;
      log(`phase ${name}: ${phase.commitsPerMinute} commits/min, db cpu ${phase.dbCpu?.vcpu ?? "n/a"} vCPU, server cpu ${phase.serverCpu?.vcpu ?? "n/a"} vCPU`);
      writeFileSync(options.out, JSON.stringify(report, null, 2));
      return phase;
    };

    if (phases.includes("empty")) await measure("empty", Math.min(options.durationMs, 5 * 60_000));

    // Every user's app is open; launches spread over a minute.
    const mint = (user: SeededUser) => () => fakes.desktopToken(user);
    for (const user of users) {
      const mac = new MacSim({ user, api: apiUrl, realtime: apiUrl.replace("http:", "ws:"), toLoopback: url => publicToLoopback(url, loopbackPort), recorder, fetch: recorder.instrument(fetch), mint: mint(user),
        profile: MAC_PROFILE, onTurn: (workspaceId, turn) => {
          let plans = turnPlans.get(workspaceId); if (!plans) turnPlans.set(workspaceId, plans = new Map());
          plans.set(turn.userMessageId, turn.turnMs); workers.get(workspaceId)?.turnMs.set(turn.userMessageId, turn.turnMs);
        } });
      macs.push(mac);
    }
    const launchSpread = Math.min(60_000, options.users * 200);
    await Promise.all(macs.map(async (mac, index) => { await delay(launchSpread * index / macs.length); await mac.start(); }));
    cleanups.unshift(async () => { await Promise.all(macs.map(mac => mac.dispose())); });
    log(`${macs.length} Macs launched; warming up ${Math.round(options.warmupMs / 1000)} s`);
    await delay(options.warmupMs);
    if (phases.includes("idle")) await measure("idle", Math.min(options.durationMs, 10 * 60_000));

    const busyCount = Math.round(options.users * options.busyFraction);
    const busy = macs.slice(0, busyCount);
    busy.forEach((mac, index) => { mac.viewing = index < Math.round(busyCount * options.viewing); });
    if (phases.includes("wake") || phases.includes("busy")) {
      const spread = Math.max(10_000, Math.min(5 * 60_000, busyCount * 1_000));
      const opened: boolean[] = [];
      await measure("wake", spread + 120_000, async () => {
        await Promise.all(busy.map(async (mac, index) => { await delay(spread * index / Math.max(1, busy.length)); opened[index] = await mac.openWorkspace(true); }));
      }, () => ({ wakes: busy.length, opened: opened.filter(Boolean).length }));
    }
    if (phases.includes("busy")) {
      const idle = macs.slice(busyCount);
      const stopBusy = new AbortController();
      const stopped = stopBusy.signal;
      const pause = (ms: number) => delay(ms, undefined, { signal: stopped }).catch(() => undefined);
      const loops = busy.map(async mac => {
        await pause(Math.random() * options.turnGapMs);
        while (!stopped.aborted) {
          await mac.prompt(Math.round(options.turnMs * (0.5 + Math.random()))).catch(error => recorder.error("mac:prompt", error));
          await pause(options.turnGapMs * (0.5 + Math.random()));
        }
      });
      // Optional wake churn among idle users: wake, stay open a minute, stop.
      const churn = (async () => {
        if (!options.wakesPerMinute || !idle.length) return;
        let next = 0;
        for (await pause(60_000 / options.wakesPerMinute); !stopped.aborted; await pause(60_000 / options.wakesPerMinute)) {
          const mac = idle[next++ % idle.length]!;
          void (async () => { if (await mac.openWorkspace(true)) { await delay(60_000); await mac.stopWorkspace(); } })();
        }
      })();
      await measure("busy", options.durationMs, undefined, () => ({ busyAgents: busy.length, wakesPerMinute: options.wakesPerMinute,
        workersRunning: workers.size }));
      stopBusy.abort();
      await Promise.race([Promise.all(loops), delay(5_000)]); await churn.catch(() => undefined);
    }
    report.derived = derive(report.phases as Record<string, PhaseReport>, options.users);
    report.fakes = Object.fromEntries(fakes.counts);
    report.serverErrorLines = server.errorLines;
    report.serverErrorSample = server.errors;
    if (options.keepTimingLines) report.timingLines = server.timing;
  } finally {
    for (const sim of workers.values()) await sim.stop().catch(() => undefined);
    for (const cleanup of cleanups) await cleanup().catch(() => undefined);
    report.finishedAt = new Date().toISOString();
    writeFileSync(options.out, JSON.stringify(report, null, 2));
    log(`report written to ${options.out}`);
  }
}

main().then(() => process.exit(0), error => {
  process.stderr.write(`[load] failed: ${String((error as Error)?.message ?? error).replace(/postgres(ql)?:\/\/\S+/gi, "postgres://[redacted]")}\n`);
  process.exit(1);
});
