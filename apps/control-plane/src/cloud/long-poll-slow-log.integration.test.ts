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
