import { Hono, type MiddlewareHandler } from "hono";
import { describe, expect, it } from "vitest";

import { createDatabaseTimingReporter, type RequestDatabaseTiming } from "./database-timing.js";
import { recordTransactionTiming, requestTiming } from "./request-timing.js";

type Event = { client?: string; route: string };

/** An app timed as app.ts times it, with `session` standing in for the auth middleware's verified session. */
function labelled(session?: string) {
  const timings: Event[] = [], costs: Event[] = [], lines: string[] = [];
  const app = new Hono();
  app.use("*", requestTiming({ slowMs: 0, log: line => { lines.push(line); },
    timingObserver: event => { timings.push(event as Event); }, costObserver: event => { costs.push(event as Event); } }));
  if (session !== undefined) {
    const auth: MiddlewareHandler = async (c, next) => {
      c.set("user" as never, { id: "u", authentication: { sessionId: "s", clientKind: session, authTime: null, tokenExpiresAt: null } } as never);
      await next();
    };
    app.use("*", auth);
  }
  app.get("/v1/items/:id", c => { recordTransactionTiming(1, 5); return c.text("ok"); });
  const request = async (header?: string) => {
    await app.request("/v1/items/a", header === undefined ? {} : { headers: { "X-Zeros-Client": header } });
    await new Promise(resolve => setTimeout(resolve, 0));
  };
  return { request, timings, costs, lines };
}

describe("client label on request timing", () => {
  it.each(["ios", "desktop", "web"])("labels a verified %s session by its session's kind, whatever the header claims", async kind => {
    const f = labelled(kind);
    await f.request();
    await f.request(kind === "ios" ? "desktop/alpha/1.0.0" : "ios/alpha/1.0.0");
    for (const event of [...f.timings, ...f.costs]) expect(event.client).toBe(kind);
    expect(f.lines.every(line => line.endsWith(` client=${kind}`))).toBe(true);
  });

  it.each([
    ["ios/alpha/1.0", "ios"], ["desktop/production/0.1.20", "desktop"], ["web/alpha/x", "web"],
    [undefined, "other"], ["", "other"], ["android/alpha/1.0", "other"], ["ios", "other"], ["IOS/alpha/1.0", "other"],
    ["ios/" + "1".repeat(200), "other"],
  ] as const)("labels an unauthenticated request with header %j as %s", async (header, client) => {
    const f = labelled();
    await f.request(header);
    expect(f.timings.map(event => event.client)).toEqual([client]);
    expect(f.costs.map(event => event.client)).toEqual([client]);
    expect(f.lines[0]).toMatch(new RegExp(` client=${client}$`));
  });

  it("labels a legacy session by its header family, else other", async () => {
    const f = labelled("legacy");
    await f.request("desktop/alpha/0.1.0");
    await f.request();
    await f.request("something-else");
    expect(f.timings.map(event => event.client)).toEqual(["desktop", "other", "other"]);
  });
});

describe("client label in the per-minute database report", () => {
  const timing = (route: string, client: RequestDatabaseTiming["client"]): RequestDatabaseTiming => ({ version: 1,
    scope: "transaction-helpers-and-provider-locks", method: "GET", route, status: 200, client, droppedSpans: 0,
    spans: [{ kind: "transaction", offsetMs: 0, durationMs: 4, purpose: null, failed: null }] });
  type Part = { series: { route: string; client: string; count: number }[]; droppedSpans: number };
  /** One window's report, merged across the lines it was split into. */
  const report = (lines: string[]): Part => lines.filter(line => line.startsWith("[database] timing ")).map(line => JSON.parse(line.slice("[database] timing ".length)) as Part)
    .reduce((all, part) => ({ series: [...all.series, ...part.series], droppedSpans: all.droppedSpans + part.droppedSpans }));

  it("counts every helper transaction of a request beyond its retained spans", async () => {
    const lines: string[] = [], reporter = createDatabaseTimingReporter({ log: line => { lines.push(line); } });
    const app = new Hono();
    app.use("*", requestTiming({ slowMs: 60_000, log: () => {}, timingObserver: reporter.observe }));
    app.get("/v1/busy", c => { for (let n = 0; n < 40; n++) recordTransactionTiming(1, 5); return c.text("ok"); });
    await app.request("/v1/busy");
    await new Promise(resolve => setTimeout(resolve, 0));
    reporter.flush();
    const counted = lines.filter(line => line.startsWith("[http] requests ")).map(line => JSON.parse(line.slice("[http] requests ".length)));
    expect(counted.flatMap(part => part.series)).toEqual([expect.objectContaining({ route: "/v1/busy", count: 1, transactions: 40 })]);
  });

  it("keeps one series per client of the same route", () => {
    const lines: string[] = [], reporter = createDatabaseTimingReporter({ log: line => { lines.push(line); } });
    for (const client of ["ios", "desktop", "ios", "web", "other"] as const) reporter.observe(timing("/v1/me", client));
    reporter.flush();
    expect(report(lines).series.map(({ client, count }) => [client, count])).toEqual([["ios", 2], ["desktop", 1], ["web", 1], ["other", 1]]);
  });

  it("stays within its series bound with four clients and counts what it drops", () => {
    const lines: string[] = [], reporter = createDatabaseTimingReporter({ log: line => { lines.push(line); } });
    for (let route = 0; route < 100; route++)
      for (const client of ["ios", "desktop", "web", "other"] as const) reporter.observe(timing(`/v1/r${route}`, client));
    reporter.flush();
    expect(report(lines).series).toHaveLength(384);
    expect(report(lines).droppedSpans).toBe(16);
  });
});
