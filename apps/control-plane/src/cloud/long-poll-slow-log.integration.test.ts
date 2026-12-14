import { Hono } from "hono";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { requestTiming } from "../request-timing.js";
import { executionFixture, type ExecutionFixture } from "./execution/test-fixture.js";

// A worker's delivery and environment polls wait by design; only time beyond that wait is slow.
const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
suite("worker long polls and the slow-request line", () => {
  let pool: pg.Pool, f: ExecutionFixture | undefined;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 }); });
  afterAll(async () => pool.end());
  afterEach(async () => { await f?.close(); f = undefined; });

  const timed = (fixture: ExecutionFixture) => {
    const log = vi.fn(), app = new Hono();
    app.use("*", requestTiming({ slowMs: 150, log }));
    app.route("/", fixture.app);
    return { log, request: (path: string, body: unknown, features: string) => {
      const payload = JSON.stringify(body);
      return app.request(`/v2/cloud/worker/${path}`, { method: "POST", body: payload, headers: {
        authorization: `Bearer ${fixture.token}`, "x-zeros-worker-boot": fixture.boot, "x-zeros-worker-features": features,
        "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) } });
    } };
  };

  it("does not report a delivery poll that waited out its window as slow", async () => {
    f = await executionFixture(pool, { teamOwnership: true });
    await f.login(f.creator, "codex"); await f.activate();
    const features = `${f.features},push-signals-v1`;
    expect((await f.hello(features)).status).toBe(200);
    const { log, request } = timed(f);
    const started = performance.now();
    const response = await request("prompts/pull", { waitMs: 400, held: [] }, features);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(performance.now() - started).toBeGreaterThanOrEqual(350);
    expect(log).not.toHaveBeenCalled();
  });

  // Run 13: one prompts/pull 5xx per relay (re)attach. A worker whose relay attaches moves delivery to the push channel and
  // ends its held HTTPS poll (HybridTransport aborts it); the route answered that abort as a 503.
  it("answers a delivery poll its worker ended with an empty reply, never a 5xx", async () => {
    f = await executionFixture(pool, { teamOwnership: true });
    await f.login(f.creator, "codex"); await f.activate();
    const features = `${f.features},push-signals-v1`;
    expect((await f.hello(features)).status).toBe(200);
    const statuses: number[] = [], app = new Hono();
    app.use("*", async (c, next) => { await next(); statuses.push(c.res.status); });
    app.route("/", f.app);
    const payload = JSON.stringify({ waitMs: 30_000, held: [] }), attached = new AbortController();
    const pending = app.request("/v2/cloud/worker/prompts/pull", { method: "POST", body: payload, signal: attached.signal, headers: {
      authorization: `Bearer ${f.token}`, "x-zeros-worker-boot": f.boot, "x-zeros-worker-features": features,
      "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) } });
    setTimeout(() => attached.abort(), 200);
    const started = performance.now(), response = await pending;
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({ prompts: [], stops: [] });
    expect(statuses).toEqual([200]);
    // A prompt sent after the abort is still offered to the next pull.
    const sent = await f.send(f.prompt(undefined, { agentId: "codex" }));
    expect(sent.status, await sent.clone().text()).toBeLessThan(300);
    const next = await f.worker("prompts/pull", { waitMs: 0, held: [] }, { features });
    expect(((await next.json()) as { prompts: unknown[] }).prompts).toHaveLength(1);
  });

  it("does not report an environment poll that waited out its window as slow", async () => {
    f = await executionFixture(pool, { teamOwnership: true });
    const features = `${f.features.split(",").filter(feature => feature !== "acting-user-v1").join(",")},workspace-environment-reload-v1`;
    expect((await f.hello(features)).status).toBe(200);
    const { log, request } = timed(f);
    const started = performance.now();
    const response = await request("environment-reload", { known: [], waitMs: 400 }, features);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(performance.now() - started).toBeGreaterThanOrEqual(350);
    expect(log).not.toHaveBeenCalled();
  });
});
