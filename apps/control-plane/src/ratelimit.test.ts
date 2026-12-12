import { Hono } from "hono";
import { expect, it } from "vitest";
import { BoundedWindows, createPrivateRateLimitKey, rateLimit, rateLimitKeyCount, RATE_LIMIT_MAX_KEYS } from "./ratelimit.js";

it("keeps one limiter's buckets stable without retaining the credential", () => {
  const key = createPrivateRateLimitKey(), credential = "synthetic-worker-credential";
  expect(key(credential)).toBe(key(credential));
  expect(key(credential)).not.toContain(credential);
  expect(key(credential)).not.toBe(key("another-synthetic-credential"));
});

it("does not expose a reusable credential fingerprint across process instances", () => {
  const first = createPrivateRateLimitKey(), second = createPrivateRateLimitKey();
  expect(first("synthetic-worker-credential")).not.toBe(second("synthetic-worker-credential"));
});

it("keeps the limiter's keys under its cap under key churn", async () => {
  const app = new Hono();
  let key = 0;
  app.use("*", rateLimit("churn", 1, 60_000, () => `synthetic-${key++}`));
  app.get("/", c => c.text("ok"));
  for (let index = 0; index < RATE_LIMIT_MAX_KEYS + 5_000; index++) expect((await app.request("/")).status).toBe(200);
  expect(rateLimitKeyCount()).toBeLessThanOrEqual(RATE_LIMIT_MAX_KEYS);
});

it("sweeps expired windows on a cadence and evicts the oldest live ones over the cap", () => {
  const windows = new BoundedWindows<{ resetAt: number }>(10, 1_000);
  for (let index = 0; index < 5; index++) windows.set(`expiring-${index}`, { resetAt: 100 }, 0);
  windows.set("live", { resetAt: 10_000 }, 1_000);
  expect(windows.size).toBe(1);
  for (let index = 0; index < 20; index++) windows.set(`new-${index}`, { resetAt: 10_000 }, 1_001);
  expect(windows.size).toBeLessThanOrEqual(10);
  expect(windows.get("live", 1_001)).toBeUndefined();
  expect(windows.get("new-19", 1_001)).toBeDefined();
  expect(windows.get("new-19", 10_000)).toBeUndefined();
});

it("still limits a key whose window is live", async () => {
  const app = new Hono();
  app.onError((error, c) => c.text("refused", (error as { status?: 429 }).status ?? 500));
  app.use("*", rateLimit("still-limited", 2, 60_000, () => "synthetic-one"));
  app.get("/", c => c.text("ok"));
  expect((await app.request("/")).status).toBe(200);
  expect((await app.request("/")).status).toBe(200);
  const refused = await app.request("/");
  expect(refused.status).toBe(429);
  expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
});
