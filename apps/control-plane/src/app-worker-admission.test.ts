import { randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp, type CreateAppDependencies } from "./app.js";
import { CREDENTIAL_FAILURES_PER_ADDRESS, UNPROVEN_REQUESTS_IN_FLIGHT } from "./cloud/credential-admission.js";
import type { Config } from "./config.js";
import { workosTestAuth } from "./test-workos-env.js";

const pool = { query: () => { throw new Error("no route under test may reach the database"); } } as unknown as pg.Pool;
const config: Config = {
  databaseUrl: "postgres://unused", auth: workosTestAuth(), workos: null, inviteLinkBase: "https://app.example.test/invite",
  port: 8080, isProduction: true, deploymentChannel: "production", github: null, feedback: null,
};
const workerToken = () => `zw2w_${randomBytes(32).toString("base64url")}`;
const proxyToken = () => `zw2p_${randomBytes(32).toString("base64url")}`;

function harness() {
  const valid = new Set<string>();
  const lookups = { delay: undefined as Promise<void> | undefined };
  const workerSession = vi.fn(async (token: string) => {
    if (lookups.delay) await lookups.delay;
    return valid.has(token)
      ? { id: "11111111-1111-4111-8111-111111111111", state: "running", executionMode: "legacy", loginRevision: "1", accessEpoch: "1" }
      : null;
  });
  const verifyProxyToken = vi.fn(async () => null);
  const beginWorkerHello = vi.fn(async () => null);
  const polls = { held: new Promise<void>(() => {}) };
  const reloadWait = vi.fn(() => ({ wait: polls.held, dispose: () => {} }));
  const dependencies = { cloudV2: {
    routes: { store: {}, computers: {}, bridgeBaseUrl: "wss://api.example.test" },
    workers: { store: { workerSession, beginWorkerHello, markActive: vi.fn(async () => {}), failWorkerCheckout: vi.fn(async () => true) },
      environmentReload: { read: vi.fn(async () => []), wait: reloadWait },
      runtimeSha256: "a".repeat(64), logger: { warn: vi.fn() } },
    proxy: { store: { verifyProxyToken }, logins: vi.fn(), logger: { warn: vi.fn() } },
  } } as unknown as CreateAppDependencies;
  const app = createApp(config, pool, { from: null, token: null, apiUrl: "", inviteLinkBase: "" } as never, dependencies);
  const activity = (token: string, address = "203.0.113.7", bootId = randomUUID()) => app.request("/v2/cloud/worker/activity", {
    method: "POST", body: JSON.stringify({ idle: true }),
    headers: { authorization: `Bearer ${token}`, "x-zeros-worker-boot": bootId, "content-type": "application/json", "x-real-ip": address },
  });
  const proxy = (token: string, address = "203.0.113.7") => app.request("/v2/cloud/proxy/openai/responses", {
    method: "POST", body: "{}", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-real-ip": address },
  });
  const worker = (path: string, token: string, body: unknown, headers: Record<string, string> = {}) => app.request(`/v2/cloud/worker/${path}`, {
    method: "POST", body: JSON.stringify(body),
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-real-ip": "203.0.113.7", ...headers },
  });
  const hello = (token: string, bootId: string, bootHeader: boolean) =>
    worker("hello", token, { protocol: 2, runtimeSha256: "a".repeat(64), bootId }, bootHeader ? { "x-zeros-worker-boot": bootId } : {});
  const reload = (token: string) => worker("environment-reload", token, { known: [], waitMs: 1_000 },
    { "x-zeros-worker-boot": randomUUID(), "x-zeros-worker-features": "workspace-environment-reload-v1" });
  const checkoutFailed = (token: string, bootId: string) => worker("checkout-failed", token, {}, { "x-zeros-worker-boot": bootId });
  return { valid, lookups, polls, workerSession, beginWorkerHello, reloadWait, verifyProxyToken, activity, proxy, hello, reload, checkoutFailed };
}

/** A deterministic shuffle: the order in which a second's requests reach the process. */
function shuffled<T>(items: T[], seed: { value: number }): T[] {
  const result = [...items];
  for (let index = result.length - 1; index > 0; index--) {
    seed.value = (seed.value * 1103515245 + 12345) % 2 ** 31;
    const other = seed.value % (index + 1);
    [result[index], result[other]] = [result[other]!, result[index]!];
  }
  return result;
}

describe("cloud worker admission slots and refusals", () => {
  it("holds an unproven slot for the whole of a slow credential read, admitting no further read", async () => {
    const f = harness();
    let finish!: () => void;
    f.lookups.delay = new Promise(resolve => { finish = resolve; });
    const slow = Array.from({ length: UNPROVEN_REQUESTS_IN_FLIGHT }, (_, index) => f.activity(workerToken(), `198.51.100.${index}`));
    await vi.waitFor(() => expect(f.workerSession).toHaveBeenCalledTimes(UNPROVEN_REQUESTS_IN_FLIGHT));
    await new Promise(resolve => setTimeout(resolve, 2_100));
    const extra = f.activity(workerToken(), "192.0.2.50");
    await new Promise(resolve => setTimeout(resolve, 50));
    const lookups = f.workerSession.mock.calls.length;
    finish();
    expect(lookups).toBe(UNPROVEN_REQUESTS_IN_FLIGHT);
    expect((await extra).status).toBe(429);
    expect((await Promise.all(slow)).every(reply => reply.status === 401)).toBe(true);
  });

  it("frees an unproven slot once a held poll's credential is verified, while the poll still waits", async () => {
    const f = harness();
    let endPolls!: () => void;
    f.polls.held = new Promise(resolve => { endPolls = resolve; });
    const tokens = Array.from({ length: UNPROVEN_REQUESTS_IN_FLIGHT }, () => { const token = workerToken(); f.valid.add(token); return token; });
    const polls = tokens.map(token => f.reload(token));
    await vi.waitFor(() => expect(f.reloadWait).toHaveBeenCalledTimes(UNPROVEN_REQUESTS_IN_FLIGHT));
    const fresh = workerToken();
    f.valid.add(fresh);
    expect((await f.activity(fresh)).status).toBe(200);
    endPolls();
    expect((await Promise.all(polls)).map(reply => reply.status)).toEqual(tokens.map(() => 200));
  });

  it("lets a fresh worker through an address over its backstop budget within bounded retries", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const f = harness();
    for (let index = 0; index < CREDENTIAL_FAILURES_PER_ADDRESS; index++) await f.activity(workerToken());
    const fresh = workerToken(), seed = { value: 7 };
    f.valid.add(fresh);
    let served = 0;
    for (let second = 1; second <= 30 && !served; second++) {
      vi.setSystemTime(Date.now() + 1_000);
      for (const who of shuffled(["junk", "junk", "junk", "junk", "junk", "fresh"], seed)) {
        const reply = await f.activity(who === "fresh" ? fresh : workerToken());
        if (who === "fresh" && reply.status === 200) served = second;
      }
    }
    expect(served).toBeGreaterThan(0);
    // Past the budget, at most one lookup per second from that address.
    expect(f.workerSession.mock.calls.length).toBeLessThanOrEqual(CREDENTIAL_FAILURES_PER_ADDRESS + served);
  });

  it("never caches a refusal under a boot the request did not name in its header", async () => {
    const f = harness(), token = workerToken();
    expect((await f.hello(token, randomUUID(), false)).status).toBe(401);
    expect((await f.hello(token, randomUUID(), false)).status).toBe(401);
    expect(f.beginWorkerHello).toHaveBeenCalledTimes(2);
    // With the boot in its header, the same refused hello is answered from the refusal cache.
    const bootId = randomUUID();
    expect((await f.hello(token, bootId, true)).status).toBe(401);
    expect((await f.hello(token, bootId, true)).status).toBe(429);
    expect(f.beginWorkerHello).toHaveBeenCalledTimes(3);
  });

  it("admits a previously refused request once its token is proven on another route", async () => {
    const f = harness(), token = workerToken(), bootId = randomUUID();
    expect((await f.activity(token, "203.0.113.7", bootId)).status).toBe(401);
    expect((await f.activity(token, "203.0.113.7", bootId)).status).toBe(429);
    f.valid.add(token);
    expect((await f.checkoutFailed(token, bootId)).status).toBe(200);
    expect((await f.activity(token, "203.0.113.7", bootId)).status).toBe(200);
  });
});

afterEach(() => { vi.useRealTimers(); });

describe("cloud worker admission", () => {
  it("refuses unknown worker credentials from one address after its backstop budget, before any lookup", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const f = harness();
    for (let index = 0; index < CREDENTIAL_FAILURES_PER_ADDRESS; index++) expect((await f.activity(workerToken())).status).toBe(401);
    expect(f.workerSession).toHaveBeenCalledTimes(CREDENTIAL_FAILURES_PER_ADDRESS);
    // Past the budget the address gets one unproven request a second.
    expect((await f.activity(workerToken())).status).toBe(401);
    for (let index = 0; index < 20; index++) {
      const refused = await f.activity(workerToken());
      expect(refused.status).toBe(429);
      expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
    }
    expect(f.workerSession).toHaveBeenCalledTimes(CREDENTIAL_FAILURES_PER_ADDRESS + 1);
    // Another address keeps its own budget.
    expect((await f.activity(workerToken(), "198.51.100.4")).status).toBe(401);
  });

  it("serves a recently proven worker credential from an address over its budget", async () => {
    const f = harness(), token = workerToken(), bootId = randomUUID();
    f.valid.add(token);
    expect((await f.activity(token, "203.0.113.7", bootId)).status).toBe(200);
    for (let index = 0; index < CREDENTIAL_FAILURES_PER_ADDRESS + 5; index++) await f.activity(workerToken());
    expect((await f.activity(workerToken())).status).toBe(429);
    for (let index = 0; index < 50; index++) expect((await f.activity(token, "203.0.113.7", bootId)).status).toBe(200);
  });

  it("never counts successful worker traffic from a shared address against the budget", async () => {
    const f = harness();
    const tokens = Array.from({ length: 30 }, () => { const token = workerToken(); f.valid.add(token); return token; });
    for (let round = 0; round < 10; round++)
      for (const token of tokens) expect((await f.activity(token)).status).toBe(200);
    expect(f.workerSession).toHaveBeenCalledTimes(300);
  });

  it("serves a fresh worker's first request within a few retries while stale workers behind its address keep retrying", async () => {
    const f = harness();
    const stale = Array.from({ length: 60 }, () => ({ token: workerToken(), bootId: randomUUID() }));
    const fresh = workerToken();
    f.valid.add(fresh);
    let served = 0, lookups = 0;
    for (let round = 1; round <= 6 && !served; round++) {
      let finish!: () => void;
      f.lookups.delay = new Promise(resolve => { finish = resolve; });
      const before = f.workerSession.mock.calls.length;
      const staleReplies = stale.map(worker => f.activity(worker.token, "203.0.113.7", worker.bootId));
      const freshReply = f.activity(fresh);
      await new Promise(resolve => setTimeout(resolve, 5));
      lookups = Math.max(lookups, f.workerSession.mock.calls.length - before);
      finish();
      const statuses = await Promise.all(staleReplies);
      // Stale workers never see a 401 from admission, only their own lookup's.
      expect(statuses.every(reply => reply.status === 401 || reply.status === 429)).toBe(true);
      if ((await freshReply).status === 200) served = round;
    }
    expect(served).toBeGreaterThan(0);
    expect(served).toBeLessThanOrEqual(5);
    expect(lookups).toBeLessThanOrEqual(UNPROVEN_REQUESTS_IN_FLIGHT);
  });

  it("bounds concurrent unproven lookups under a flood of random tokens", async () => {
    const f = harness();
    let finish!: () => void;
    f.lookups.delay = new Promise(resolve => { finish = resolve; });
    const replies = Array.from({ length: 300 }, (_, index) => f.activity(workerToken(), `198.51.100.${index % 200}`));
    await vi.waitFor(() => expect(f.workerSession).toHaveBeenCalledTimes(UNPROVEN_REQUESTS_IN_FLIGHT));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(f.workerSession).toHaveBeenCalledTimes(UNPROVEN_REQUESTS_IN_FLIGHT);
    finish();
    const settled = await Promise.all(replies);
    expect(settled.filter(reply => reply.status === 401)).toHaveLength(UNPROVEN_REQUESTS_IN_FLIGHT);
    const busy = settled.filter(reply => reply.status === 429);
    expect(busy).toHaveLength(300 - UNPROVEN_REQUESTS_IN_FLIGHT);
    expect(busy.every(reply => reply.headers.get("retry-after") === "1")).toBe(true);
  });

  it("answers a repeated refused worker request from the refusal cache with a retryable 429, never a 401", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const f = harness(), token = workerToken(), bootId = randomUUID();
    expect((await f.activity(token, "198.51.100.9", bootId)).status).toBe(401);
    for (let index = 0; index < 10; index++) expect((await f.activity(token, "192.0.2.1", bootId)).status).toBe(429);
    expect(f.workerSession).toHaveBeenCalledOnce();
    // The token became valid (for example a recovery cut over to it): served once the short refusal ends.
    f.valid.add(token);
    vi.setSystemTime(Date.now() + 31_000);
    expect((await f.activity(token, "192.0.2.1", bootId)).status).toBe(200);
    expect(f.workerSession).toHaveBeenCalledTimes(2);
  });

  it("does not let a refused boot of a token hold back another boot of the same token", async () => {
    const f = harness(), token = workerToken();
    expect((await f.activity(token)).status).toBe(401);
    f.valid.add(token);
    expect((await f.activity(token)).status).toBe(200);
  });
});

describe("cloud model proxy admission", () => {
  it("refuses unknown proxy credentials from one address after its backstop budget, before any lookup", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const f = harness();
    for (let index = 0; index < CREDENTIAL_FAILURES_PER_ADDRESS; index++) expect((await f.proxy(proxyToken())).status).toBe(401);
    expect(f.verifyProxyToken).toHaveBeenCalledTimes(CREDENTIAL_FAILURES_PER_ADDRESS);
    expect((await f.proxy(proxyToken())).status).toBe(401);
    expect((await f.proxy(proxyToken())).status).toBe(429);
    expect(f.verifyProxyToken).toHaveBeenCalledTimes(CREDENTIAL_FAILURES_PER_ADDRESS + 1);
  });

  it("does not count a verified proxy credential's missing Codex login as a refused credential", async () => {
    const f = harness();
    f.verifyProxyToken.mockResolvedValue({ id: "11111111-1111-4111-8111-111111111111", organizationId: "org", creatorUserId: "user",
      accessEpoch: "1", loginRevision: "1" } as never);
    for (let index = 0; index < CREDENTIAL_FAILURES_PER_ADDRESS + 20; index++) {
      const response = await f.proxy(proxyToken());
      expect(response.status).toBe(401);
      expect(await response.json()).toMatchObject({ error: { code: "agent_login_required" } });
    }
  });

  it("looks up a repeated unknown proxy credential once", async () => {
    const f = harness(), token = proxyToken();
    expect((await f.proxy(token, "198.51.100.9")).status).toBe(401);
    expect((await f.proxy(token, "192.0.2.1")).status).toBe(429);
    expect(f.verifyProxyToken).toHaveBeenCalledOnce();
  });
});
