import { EventEmitter } from "node:events";
import { Hono } from "hono";
import type pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withSystemTx } from "./db.js";
import { databaseWorkOrigin, observeBackgroundDatabaseTiming, recordPoolWait, requestTiming } from "./request-timing.js";
import { withWorkOSProviderLocks } from "./workos-provider-locks.js";
import { advisoryLockPurpose, createDatabaseTimingReporter, type RequestDatabaseTiming } from "./database-timing.js";

afterEach(() => vi.restoreAllMocks());

describe("request database spans", () => {
  it("observes fast pool, transaction and lock spans by route without SQL, arguments or raw paths", async () => {
    let clock = 100;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    const client = Object.assign(new EventEmitter(), {
      query: vi.fn(async (sql: string) => { if (sql.includes("pg_advisory")) clock += 7; return { rows: [] }; }),
      release: vi.fn(),
    });
    const pool = { connect: async () => { clock += 3; return client; } } as unknown as pg.Pool;
    const original = client.query, observed: unknown[] = [];
    const app = new Hono();
    app.use("*", requestTiming({ slowMs: 60_000, timingObserver: value => { observed.push(value); } }));
    app.post("/v1/items/:item", async c => {
      await withSystemTx(pool, tx => tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,837412)) /*lock_purpose='agent-credential-owner'*/", ["private-owner"]));
      return c.json({}, 201);
    });
    expect((await app.request("/v1/items/private-item?token=private-query", { method: "POST" })).status).toBe(201);
    expect(observed).toEqual([expect.objectContaining({ method: "POST", route: "/v1/items/:item", status: 201,
      droppedSpans: 0, spans: expect.arrayContaining([
        { kind: "pool-wait", offsetMs: 0, durationMs: 3, purpose: null, failed: false },
        { kind: "transaction", offsetMs: 3, durationMs: 7, purpose: null, failed: false },
        { kind: "advisory-lock", offsetMs: 3, durationMs: 7, purpose: "agent-credential-owner", failed: false },
      ]) })]);
    expect(JSON.stringify(observed)).not.toMatch(/private|SELECT|hashtextextended/);
    expect(client.query).toBe(original);
  });

  it("records failed acquires and lock queries without changing their failure or retaining private errors", async () => {
    const error = new Error("private lock detail"), observed: unknown[] = [];
    const client = Object.assign(new EventEmitter(), {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("pg_advisory")) throw error;
        return { rows: [] };
      }), release: vi.fn(),
    });
    const pool = { connect: async () => client } as unknown as pg.Pool;
    const app = new Hono();
    app.use("*", requestTiming({ slowMs: 60_000, timingObserver: value => { observed.push(value); } }));
    app.get("/v1/busy", async c => {
      recordPoolWait(12);
      await expect(withSystemTx(pool, tx => tx.query("SELECT pg_advisory_xact_lock(1) /*lock_purpose='agent-credential-owner'*/"))).rejects.toBe(error);
      return c.json({}, 503);
    });
    expect((await app.request("/v1/busy")).status).toBe(503);
    expect(observed).toEqual([expect.objectContaining({ spans: expect.arrayContaining([
      expect.objectContaining({ kind: "pool-wait", durationMs: 12, failed: true }),
      expect.objectContaining({ kind: "advisory-lock", purpose: "agent-credential-owner", failed: true }),
      expect.objectContaining({ kind: "transaction", failed: true }),
    ]) })]);
    expect(client.query).toHaveBeenLastCalledWith("ROLLBACK");
    expect(JSON.stringify(observed)).not.toContain("private");
  });

  it("bounds retained spans and ignores late work after the request closes", async () => {
    const observed: unknown[] = [], app = new Hono();
    let late: (() => void) | undefined;
    app.use("*", requestTiming({ slowMs: 60_000, timingObserver: value => { observed.push(value); } }));
    app.get("/v1/many", c => {
      for (let index = 0; index < 70; index++) recordPoolWait(1);
      late = () => recordPoolWait(8);
      return c.text("ok");
    });
    expect((await app.request("/v1/many")).status).toBe(200);
    expect(observed).toEqual([expect.objectContaining({ spans: expect.any(Array), droppedSpans: 6 })]);
    expect((observed[0] as { spans: unknown[] }).spans).toHaveLength(64);
    const before = JSON.stringify(observed);
    late?.();
    expect(JSON.stringify(observed)).toBe(before);
  });

  it("observes WorkOS session-lock acquisition and release without borrowing transaction authority", async () => {
    let clock = 100;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    const client = Object.assign(new EventEmitter(), {
      query: vi.fn(async (sql: string) => {
        clock += 4;
        return { rows: [sql.includes("pg_try_advisory_lock") ? { acquired: true } : { unlocked: true }] };
      }), release: vi.fn(),
    });
    const pool = { options: { max: 4 }, connect: async () => { clock += 3; return client; } } as unknown as pg.Pool;
    const original = client.query, observed: RequestDatabaseTiming[] = [], app = new Hono();
    app.use("*", requestTiming({ slowMs: 60_000, timingObserver: value => { observed.push(value); } }));
    app.get("/v1/provider", async c => c.text(await withWorkOSProviderLocks(pool, ["private-provider-key"], async () => "ok")));
    expect((await app.request("/v1/provider")).status).toBe(200);
    expect(observed[0]?.spans.filter(span => span.kind === "advisory-lock")).toEqual([
      { kind: "advisory-lock", offsetMs: 3, durationMs: 4, purpose: "workos-provider", failed: false },
      { kind: "advisory-lock", offsetMs: 7, durationMs: 4, purpose: "workos-provider", failed: false },
    ]);
    expect(observed[0]?.spans).toContainEqual({ kind: "pool-wait", offsetMs: 0, durationMs: 3, purpose: null, failed: false });
    expect(client.query).toBe(original);
    expect(JSON.stringify(observed)).not.toContain("private");
  });

  it("preserves callback query results and concurrent request attribution", async () => {
    const observed: RequestDatabaseTiming[] = [], app = new Hono();
    const create = () => {
      const query = vi.fn((sql: string, callback?: (error: Error | null, value?: unknown) => void) => {
        const result = { rows: [], command: "SELECT", rowCount: 0 };
        if (callback) { queueMicrotask(() => callback(null, result)); return undefined; }
        return Promise.resolve(result);
      });
      const client = Object.assign(new EventEmitter(), { query, release: vi.fn() });
      return { client, query, pool: { connect: async () => client } as unknown as pg.Pool };
    };
    const first = create(), second = create();
    app.use("*", requestTiming({ slowMs: 60_000, timingObserver: value => { observed.push(value); } }));
    app.get("/v1/first", async c => {
      await withSystemTx(first.pool, tx => new Promise<void>((resolve, reject) => {
        tx.query("SELECT pg_advisory_xact_lock(1) /*lock_purpose='auth-identity'*/", (error, result) => {
          if (error) { reject(error); return; }
          expect(result.rows).toEqual([]); resolve();
        });
      }));
      return c.text("ok");
    });
    app.get("/v1/second", async c => {
      await withSystemTx(second.pool, tx => tx.query("SELECT pg_advisory_xact_lock(1) /*lock_purpose='auth-email'*/"));
      return c.text("ok");
    });
    const responses = await Promise.all([app.request("/v1/first"), app.request("/v1/second")]);
    expect(responses.map(response => response.status)).toEqual([200, 200]);
    expect(observed.map(value => [value.route, value.spans.filter(span => span.kind === "advisory-lock").map(span => span.purpose)]).sort())
      .toEqual([["/v1/first", ["auth-identity"]], ["/v1/second", ["auth-email"]]]);
    expect(first.client.query).toBe(first.query); expect(second.client.query).toBe(second.query);
  });

  it("does not delay or fail a request when the timing observer fails or stops consuming", async () => {
    const app = new Hono(), observer = vi.fn(() => new Promise<void>(() => undefined));
    app.use("*", requestTiming({ slowMs: 60_000, timingObserver: observer }));
    app.get("/v1/fast", c => { recordPoolWait(1); return c.text("ok"); });
    for (let index = 0; index < 20; index++) expect((await app.request("/v1/fast")).status).toBe(200);
    expect(observer).toHaveBeenCalledTimes(16);
    for (const timingObserver of [() => { throw new Error("private observer failure"); }, () => Promise.reject(new Error("private observer failure"))]) {
      const failing = new Hono();
      failing.use("*", requestTiming({ slowMs: 60_000, timingObserver }));
      failing.get("/v1/fast", c => c.text("ok"));
      expect((await failing.request("/v1/fast")).status).toBe(200);
    }
  });
});

describe("database histogram reporting", () => {
  const timingLines = (log: ReturnType<typeof vi.fn>) => log.mock.calls.map(call => call[0] as string).filter(line => line.startsWith("[database] timing "));
  const request = (route = "/v1/items/:id"): RequestDatabaseTiming => ({ version: 1, scope: "transaction-helpers-and-provider-locks",
    method: "GET", route, status: 200, droppedSpans: 0,
    spans: [{ kind: "pool-wait", offsetMs: 0, durationMs: 12, purpose: null, failed: false }] });

  it("reports bounded disjoint buckets once per active window and performs no idle loop", () => {
    vi.useFakeTimers();
    try {
      const log = vi.fn(), reporter = createDatabaseTimingReporter({ log, intervalMs: 1000 });
      vi.advanceTimersByTime(3000);
      expect(log).not.toHaveBeenCalled();
      reporter.observe(request()); reporter.observe(request());
      vi.advanceTimersByTime(999);
      expect(log).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(timingLines(log)).toHaveLength(1);
      const report = JSON.parse(timingLines(log)[0]!.slice("[database] timing ".length));
      expect(report.series).toEqual([expect.objectContaining({ route: "/v1/items/:id", count: 2, sumMs: 24, maxMs: 12 })]);
      expect(report.series[0].buckets.reduce((total: number, count: number) => total + count, 0)).toBe(2);
      expect(report.series[0].buckets[report.bucketUpperBoundsMs.indexOf(20)]).toBe(2);
      const reported = log.mock.calls.length;
      vi.advanceTimersByTime(10_000);
      expect(log).toHaveBeenCalledTimes(reported);
    } finally { vi.useRealTimers(); }
  });

  it("bounds series cardinality, exposes loss and resets the window even if logging throws", () => {
    const log = vi.fn(), reporter = createDatabaseTimingReporter({ log, maxSeries: 1 });
    reporter.observe(request()); reporter.observe(request("/v1/another"));
    reporter.observe({ ...request(), droppedSpans: 3 });
    reporter.flush();
    const report = JSON.parse(timingLines(log)[0]!.slice("[database] timing ".length));
    expect(report.series).toHaveLength(1);
    expect(report.droppedSpans).toBe(4);
    log.mockImplementationOnce(() => { throw new Error("private logger failure"); });
    reporter.observe(request());
    expect(() => reporter.flush()).not.toThrow();
    const after = log.mock.calls.length;
    reporter.flush();
    expect(log).toHaveBeenCalledTimes(after);
  });

  it("splits a busy window into whole lines under the log line limit, counting loss once", () => {
    const log = vi.fn(), reporter = createDatabaseTimingReporter({ log, maxLineBytes: 2_000 });
    for (let index = 0; index < 40; index++) reporter.observe({ ...request(`/v1/route-${index}/:id`), droppedSpans: index === 0 ? 2 : 0 });
    reporter.flush();
    const lines = timingLines(log);
    expect(lines.length).toBeGreaterThan(1);
    const reports = lines.map(line => {
      expect(Buffer.byteLength(line)).toBeLessThanOrEqual(2_000);
      return JSON.parse(line.slice("[database] timing ".length));
    });
    expect(reports.flatMap(report => report.series)).toHaveLength(40);
    expect(reports.map(report => [report.part, report.parts])).toEqual(reports.map((_report, index) => [index + 1, reports.length]));
    expect(reports.map(report => report.droppedSpans)).toEqual(reports.map((_report, index) => index === 0 ? 2 : 0));
    expect(new Set(reports.map(report => report.windowMs)).size).toBe(1);
  });

  it("keeps the first line under the limit with the window's dropped count on it, for both reports", () => {
    for (let pad = 0; pad < 120; pad++) {
      const log = vi.fn(), reporter = createDatabaseTimingReporter({ log, maxLineBytes: 1_000, maxRequestSeries: 12 });
      for (let index = 0; index < 12; index++)
        reporter.observe({ ...request(`/v1/${"r".repeat(pad)}-${index}`), droppedSpans: index === 0 ? 1e12 : 0 });
      for (let index = 0; index < 100_000; index += 997) reporter.observe({ ...request(`/v1/extra-${index}`), spans: [] });
      reporter.flush();
      const lines = log.mock.calls.map(call => call[0] as string);
      for (const line of lines) expect(Buffer.byteLength(line), line.slice(0, 40)).toBeLessThanOrEqual(1_000);
      expect(lines.filter(line => line.startsWith("[http] requests ")).map(line => JSON.parse(line.slice(16)).droppedRequests)[0]).toBe(101);
    }
  });

  it("counts every completed request once per window, with or without database work, by route, client and status class", () => {
    const log = vi.fn(), reporter = createDatabaseTimingReporter({ log });
    const transaction = { kind: "transaction", offsetMs: 0, durationMs: 3, purpose: null, failed: false } as const;
    reporter.observe({ ...request(), spans: [] });
    reporter.observe({ ...request(), spans: [] });
    reporter.observe({ ...request("/v1/other"), status: 503, client: "desktop", spans: [transaction, transaction] });
    reporter.observe({ ...request("/v1/failed"), status: "error", spans: [] });
    reporter.observe({ ...request("cloud/lifecycle.ts"), method: "BACKGROUND", status: "background", spans: [transaction] });
    reporter.flush();
    const lines = log.mock.calls.map(call => call[0] as string), counted = lines.filter(line => line.startsWith("[http] requests "));
    expect(counted).toHaveLength(1);
    const report = JSON.parse(counted[0]!.slice("[http] requests ".length));
    expect(report).toEqual(expect.objectContaining({ version: 1, part: 1, parts: 1, droppedRequests: 0 }));
    expect(report.series).toEqual([
      { method: "GET", route: "/v1/items/:id", client: "other", status: "2xx", count: 2, transactions: 0 },
      { method: "GET", route: "/v1/other", client: "desktop", status: "5xx", count: 1, transactions: 2 },
      { method: "GET", route: "/v1/failed", client: "other", status: "error", count: 1, transactions: 0 },
    ]);
    // The transaction histogram still reports only spans, background work included.
    const timing = JSON.parse(lines.find(line => line.startsWith("[database] timing "))!.slice("[database] timing ".length));
    expect(timing.series.map((series: { route: string }) => series.route)).toEqual(["/v1/other", "cloud/lifecycle.ts"]);
  });

  it("bounds request series, counting what it could not keep", () => {
    const log = vi.fn(), reporter = createDatabaseTimingReporter({ log, maxRequestSeries: 2 });
    for (const route of ["/v1/a", "/v1/b", "/v1/c", "/v1/c"]) reporter.observe({ ...request(route), spans: [] });
    reporter.flush();
    const report = JSON.parse(log.mock.calls.map(call => call[0] as string).find(line => line.startsWith("[http] requests "))!.slice("[http] requests ".length));
    expect(report.series).toHaveLength(2);
    expect(report.droppedRequests).toBe(2);
  });

  it("keeps a busy minute's distinct series by default", () => {
    const log = vi.fn(), reporter = createDatabaseTimingReporter({ log });
    for (let index = 0; index < 200; index++) reporter.observe(request(`/v1/route-${index}/:id`));
    reporter.flush();
    const reports = log.mock.calls.map(call => call[0] as string).filter(line => line.startsWith("[database] timing "))
      .map(line => JSON.parse(line.slice("[database] timing ".length)));
    expect(reports.flatMap(report => report.series)).toHaveLength(200);
    expect(reports[0].droppedSpans).toBe(0);
  });

  it("reads only registered static tags and never invokes query or argument getters", () => {
    const getter = vi.fn(() => { throw new Error("private getter"); });
    expect(advisoryLockPurpose({ get text() { return getter(); } })).toBeNull();
    expect(advisoryLockPurpose({ text: "SELECT pg_advisory_xact_lock($1) /*lock_purpose='agent-credential-owner'*/", get values() { return getter(); } }))
      .toBe("agent-credential-owner");
    expect(advisoryLockPurpose("SELECT pg_advisory_xact_lock($1) /*lock_purpose='private-value'*/")).toBeNull();
    expect(advisoryLockPurpose("SELECT pg_advisory_xact_lock($1) /*lock_purpose='agent-credential-owner'*/ /*lock_purpose='agent-credential-owner'*/")).toBeNull();
    expect(getter).not.toHaveBeenCalled();
  });
});

it("keeps one series per operation of a multiplexed route, under the same route template", () => {
  const lines: string[] = [];
  const reporter = createDatabaseTimingReporter({ log: line => { lines.push(line); } });
  const span = { kind: "transaction", purpose: null, durationMs: 10, failed: false } as never;
  for (const operation of ["gh.prSync", "gh.prChecks", "gh.prSync"])
    reporter.observe({ version: 1, scope: "transaction-helpers-and-provider-locks", method: "POST", route: "/v1/x/:id/github",
      status: 200, operation, spans: [span], droppedSpans: 0 });
  reporter.flush();
  const series = JSON.parse(lines[0]!.replace("[database] timing ", "")).series as { route: string; operation?: string; count: number }[];
  expect(series).toEqual([
    expect.objectContaining({ route: "/v1/x/:id/github", operation: "gh.prSync", count: 2 }),
    expect.objectContaining({ route: "/v1/x/:id/github", operation: "gh.prChecks", count: 1 }),
  ]);
});

describe("database work outside an open request", () => {
  const fakePool = () => {
    const client = Object.assign(new EventEmitter(), { query: vi.fn(async () => ({ rows: [] })), release: vi.fn() });
    return { connect: async () => client } as unknown as pg.Pool;
  };
  async function backgroundJobWithPrivateData(pool: pg.Pool) {
    return withSystemTx(pool, tx => tx.query("SELECT $1", ["private-owner"]));
  }

  it("attributes a background transaction to its calling code location, never to data", async () => {
    const observed: RequestDatabaseTiming[] = [];
    const stop = observeBackgroundDatabaseTiming(value => { observed.push(value); });
    try { await backgroundJobWithPrivateData(fakePool()); } finally { stop(); }
    expect(observed).toEqual([expect.objectContaining({ method: "BACKGROUND", route: "database-timing.test:backgroundJobWithPrivateData",
      status: "background", client: "other", droppedSpans: 0,
      spans: [expect.objectContaining({ kind: "pool-wait" }), expect.objectContaining({ kind: "transaction" })] })]);
    expect(JSON.stringify(observed)).not.toContain("private-owner");
  });

  it("attributes work that outlives its request to that request's route and calling code", async () => {
    const observed: RequestDatabaseTiming[] = [], requests: RequestDatabaseTiming[] = [], pool = fakePool(), app = new Hono();
    let detached: Promise<unknown> | undefined;
    app.use("*", requestTiming({ slowMs: 60_000, timingObserver: value => { requests.push(value); } }));
    app.get("/v1/streams/:id", c => {
      detached = new Promise(resolve => setImmediate(resolve)).then(() => backgroundJobWithPrivateData(pool));
      return c.text("ok");
    });
    const stop = observeBackgroundDatabaseTiming(value => { observed.push(value); });
    try {
      expect((await app.request("/v1/streams/private-stream")).status).toBe(200);
      await detached;
    } finally { stop(); }
    expect(requests.flatMap(request => request.spans)).toEqual([]);
    expect(observed).toEqual([expect.objectContaining({ method: "DETACHED", route: "/v1/streams/:id",
      operation: "database-timing.test:backgroundJobWithPrivateData", status: "background" })]);
    expect(JSON.stringify(observed)).not.toContain("private");
  });

  it("keeps request transactions on the request and away from the background observer", async () => {
    const observed: RequestDatabaseTiming[] = [], pool = fakePool(), app = new Hono();
    app.use("*", requestTiming({ slowMs: 60_000, timingObserver: () => {} }));
    app.get("/v1/items", async c => { await backgroundJobWithPrivateData(pool); return c.text("ok"); });
    const stop = observeBackgroundDatabaseTiming(value => { observed.push(value); });
    try { expect((await app.request("/v1/items")).status).toBe(200); } finally { stop(); }
    expect(observed).toEqual([]);
  });

  it("reduces a stack to the first frame outside the database helpers", () => {
    expect(databaseWorkOrigin([
      "Error",
      "    at backgroundDatabaseOrigin (file:///app/apps/control-plane/dist/request-timing.js:10:5)",
      "    at withSystemTx (file:///app/apps/control-plane/dist/db.js:300:18)",
      "    at withDbRetry (file:///app/apps/control-plane/dist/db-retry.js:20:3)",
      "    at async WorkerReady.sweep (file:///app/apps/control-plane/dist/cloud/worker-ready.js:88:7)",
    ].join("\n"))).toBe("cloud/worker-ready:WorkerReady.sweep");
    expect(databaseWorkOrigin("Error\n    at file:///app/apps/control-plane/dist/cloud/composition.js:5:1")).toBe("cloud/composition:anonymous");
    expect(databaseWorkOrigin("Error\n    at run (node:internal/timers:1:1)")).toBe("unknown");
    expect(databaseWorkOrigin(undefined)).toBe("unknown");
  });
});
