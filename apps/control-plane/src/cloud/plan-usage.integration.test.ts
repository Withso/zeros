import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DatabaseCloudAgentCredentialService } from "../agent-credentials/agent-credentials.js";
import { syntheticCodexCache } from "../agent-credentials/codex-auth-test-fixture.js";
import { cloudAgentModels } from "../agent-credentials/agent-models.js";
import { withSystemTx } from "../db.js";
import { CloudPlanUsage } from "./plan-usage.js";
import { CloudAgentOptionsSchema } from "./agent-options.js";
import { executionFixture, type ExecutionFixture } from "./execution/test-fixture.js";

describe.skipIf(!process.env.TEST_DATABASE_URL)("private plan usage through worker activity and agent options", () => {
  let pool: pg.Pool, f: ExecutionFixture;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 }); });
  beforeEach(async () => { f = await executionFixture(pool, { teamOwnership: true }); });
  afterEach(async () => { await f?.close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  afterAll(() => pool.end());

  async function select(provider: "claude" | "codex", expectedRevision = 0, account = "synthetic-account") {
    await pool.query("UPDATE user_identities SET email_verified_at=clock_timestamp() WHERE user_id=$1", [f.creator.id]);
    const credentialId = randomUUID(), input = { credentialId, ownerUserId: f.creator.id, organizationId: f.organizationId,
      operationId: randomUUID(), expectedRevision: 0, displayName: "Fixture" };
    if (provider === "codex") {
      const vault = new DatabaseCloudAgentCredentialService(pool, { ...f.keys, refreshFingerprints: f.keys });
      await vault.importCodex({ ...input, nativeCache: syntheticCodexCache({ account, refresh: randomUUID() }) });
    } else {
      await f.vault.put({ ...input, material: { kind: "claude-setup-token", accessToken: randomUUID() } });
    }
    await f.vault.setOrganizationConnection(f.creator.id, f.organizationId, provider, {
      credentialId, expectedRevision, credentialRevision: 1, models: [cloudAgentModels(provider)[0]], consent: "zeros-managed" });
    return credentialId;
  }
  const features = () => f.features + ",plan-usage-v1";
  async function hello(enabled = true) {
    const reply = await f.hello(enabled ? features() : f.features);
    expect(reply.status).toBe(200);
    const { config } = await reply.json();
    return config.loginRevision as string;
  }
  async function report(observations: unknown[], enabled = true) {
    const response = await f.worker("activity", { idle: true, planUsage: observations }, { features: enabled ? features() : f.features });
    expect(response.status).toBe(200);
    expect(await response.json()).not.toHaveProperty("planUsage");
  }
  const snapshot = (loginRevision: string, observedAt = Date.now(), resetsAt = observedAt + 3600000) => ({
    loginRevision, observedAt, provider: "claude", plan: null, windows: [{ id: "five-hour", usedPercent: 90, resetsAt }],
  });
  async function read(user = f.creator, feature = "other, plan-usage-v1") {
    const response = await f.call(`/v1/cloud-v2/workspaces/${f.workspace.id}/agent-options`, "GET", undefined, user,
      feature ? { "X-Zeros-Client-Features": feature } : {});
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const { agents } = CloudAgentOptionsSchema.parse(await response.json());
    return Object.fromEntries(agents.map(agent => [agent.id, agent.usage]));
  }

  it.each([false, true])("offers private activity only when the worker advertises it (%s)", async enabled => {
    const reply = await f.hello(enabled ? features() : f.features);
    expect((await reply.json()).config.planUsage).toBe(enabled ? 1 : undefined);
  });

  it("reports a pending inbox only on negotiated HTTP activity carrying readings", async () => {
    await select("claude");
    await f.activate();
    const observation = snapshot(await hello());
    const activity = async (usage: boolean) => {
      const reply = await f.worker("activity", { idle: true, ...(usage ? { planUsage: [observation] } : {}) }, { features: features() });
      expect(reply.status).toBe(200);
      return reply.json();
    };
    expect(await activity(true)).toHaveProperty("prompts", false);
    expect([200, 201]).toContain((await f.send()).status);
    expect(await activity(false)).not.toHaveProperty("prompts");
    expect(await activity(true)).toHaveProperty("prompts", true);
  });

  it("keeps a Codex cycle across fresh credentials for one account but separates another account", async () => {
    await select("codex");
    const observation = { ...snapshot(await hello()), provider: "codex" };
    await report([observation]);
    const cycle = async () => (await read()).codex?.windows?.[0]?.cycleId;
    const original = await cycle();
    expect(original).toMatch(/^w_[A-Za-z0-9_-]{22}$/);
    const reconnect = async (revision: number, account: string) => {
      await select("codex", revision, account);
      await report([observation]);
      expect((await read()).codex).toBeNull();
      const reply = await f.worker("config", undefined, { features: features(), method: "GET" });
      await report([{ ...observation, loginRevision: (await reply.json()).config.loginRevision }]);
      return cycle();
    };
    expect(await reconnect(1, "synthetic-account")).toBe(original);
    const other = await reconnect(2, "another-account");
    expect(other).toBeTruthy();
    expect(other).not.toBe(original);
  });

  it("only shows the payer a shared turn's reading, even when a member sent it or an admin asks", async () => {
    await select("claude");
    await f.activate();
    const observation = snapshot(await hello());
    const { begun } = await f.dispatch(f.prompt(), f.viewer);
    await report([observation]);
    expect((await read()).claude).toBeNull();
    await report([{ ...observation, contextId: begun.contextId }]);
    expect((await read()).claude?.windows?.[0]).toMatchObject({ usedPercent: 90 });
    for (const actor of [f.viewer, f.admin]) expect(await read(actor)).toEqual({ claude: null, codex: null, cursor: null });
    await f.login(f.viewer);
    await withSystemTx(pool, tx => tx.query("UPDATE cloud_v2_workspaces SET creator_user_id=$2 WHERE id=$1", [f.workspace.id, f.viewer.id]));
    expect((await read(f.viewer)).claude).toBeNull();
    expect((await read()).claude).toBeNull();
  });

  it("accepts a newer workspace revision only for the original leased payer and connection", async () => {
    await select("claude");
    await f.activate();
    const opening = await hello();
    const { begun } = await f.dispatch(f.prompt(), f.viewer);
    const revision = async () => {
      const reply = await f.worker("config", undefined, { features: features(), method: "GET" });
      return (await reply.json()).config.loginRevision as string;
    };
    await select("codex");
    const current = await revision();
    expect(current).not.toBe(opening);
    const observe = (loginRevision: string) => report([{ ...snapshot(loginRevision), contextId: begun.contextId }]);
    await observe(opening);
    expect((await read()).claude).toBeNull();
    await observe(current);
    expect((await read()).claude?.windows?.[0]?.usedPercent).toBe(90);
    expect((await read(f.viewer)).claude).toBeNull();
    await select("claude", 1);
    await observe(await revision());
    expect((await read()).claude).toBeNull();
  });

  it("keeps old shapes and treats a missing observation as unknown, including an old worker", async () => {
    await f.login();
    const revision = await hello(false);
    expect((await f.worker("activity", { idle: true })).status).toBe(200);
    for (const feature of ["", "plan-usage-v10"]) {
      expect(Object.values(await read(f.creator, feature))).toEqual([undefined, undefined, undefined]);
    }
    expect((await read()).claude).toBeNull();
    await report([snapshot(revision)], false);
    expect((await read()).claude).toBeNull();
  });

  it("answers no plan limits only for confirmed API credentials and never for Cursor", async () => {
    await f.login(); await f.login(f.creator, "codex"); await f.login(f.creator, "cursor");
    const loginRevision = await hello();
    expect((await read()).codex).toBeNull();
    await report(["claude", "codex"].map(provider => ({ ...snapshot(loginRevision), provider, windows: null })));
    const result = await read();
    for (const provider of ["claude", "codex"]) expect(result[provider]).toEqual({ provider, plan: null, windows: [] });
    expect(result.cursor).toBeNull();
  });

  it("does not reassign a cached or late observation to a changed account or connection", async () => {
    const first = await select("claude"), old = snapshot(await hello());
    await report([old]);
    const cycle = (await read()).claude?.windows?.[0]?.cycleId;
    expect(cycle).toBeTruthy();
    expect(cycle).not.toContain(first);
    expect(cycle).not.toContain(f.creator.id);
    await f.vault.setOrganizationConnection(f.creator.id, f.organizationId, "claude", { credentialId: first,
      expectedRevision: 1, credentialRevision: 1, models: [cloudAgentModels("claude")[1]], consent: "zeros-managed" });
    expect((await read()).claude).toBeNull();
    await select("claude", 2);
    await report([old]);
    expect((await read()).claude).toBeNull();
    const config = await f.worker("config", undefined, { features: features(), method: "GET" });
    await report([{ ...old, loginRevision: (await config.json()).config.loginRevision }]);
    const next = (await read()).claude?.windows?.[0]?.cycleId;
    expect(next).toBeTruthy();
    expect(next).not.toBe(cycle);
  });

  it("expires each window at reset or after five minutes without refreshing a sparse sibling", async () => {
    await select("codex");
    const loginRevision = await hello(), now = Date.now(), reset = now + 2000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const observation = { ...snapshot(loginRevision, now, reset), provider: "codex", plan: "plus" };
    await report([observation]);
    const first = (await read()).codex;
    expect(first).toEqual({ provider: "codex", plan: "plus",
      windows: [{ ...observation.windows[0], observedAt: now, cycleId: expect.any(String) }] });
    clock.mockReturnValue(now + 1000);
    await report([{ ...observation, observedAt: now + 1000, windows: [{ id: "weekly", usedPercent: 7, resetsAt: null }] }]);
    const both = (await read()).codex;
    expect(both?.windows).toEqual([first!.windows![0], { id: "weekly", usedPercent: 7, resetsAt: null, observedAt: now + 1000, cycleId: null }]);
    clock.mockReturnValue(reset);
    expect((await read()).codex?.windows?.map(w => w.id)).toEqual(["weekly"]);
    await report([{ ...observation, observedAt: reset, windows: [{ id: "five-hour", usedPercent: 1, resetsAt: reset + 3600000 }] }]);
    const next = (await read()).codex?.windows?.find(w => w.id === "five-hour");
    expect(next?.cycleId).toBeTruthy();
    expect(next?.cycleId).not.toBe(first?.windows?.[0]?.cycleId);
    clock.mockReturnValue(reset + 300000);
    expect((await read()).codex).toBeNull();
    await report([observation]);
    expect((await read()).codex).toBeNull();
  });

  it("evicts at capacity and preserves unknown windows on a plan-only update", async () => {
    await select("codex"); await select("claude");
    const loginRevision = await hello();
    const cache = new CloudPlanUsage(f.keys, 1);
    const worker = (await f.cp.store.workerSession(f.token, f.boot))!;
    const readCache = () => withSystemTx(pool, tx => cache.read(tx, f.workspace.id, f.creator.id));
    const observedAt = Date.now();
    await withSystemTx(pool, tx => cache.observe(tx, worker, f.boot, [
      { ...snapshot(loginRevision), provider: "claude" },
      { provider: "codex", loginRevision, plan: "plus", windows: null, observedAt },
    ]));
    expect(await readCache()).toEqual({ codex: { provider: "codex", plan: "plus", windows: null } });
  });

  it("keeps the newest reading and its cycle across late arrivals and ignores future timestamps", async () => {
    await select("claude");
    const latest = snapshot(await hello());
    await report([latest]);
    const first = (await read()).claude?.windows?.[0];
    expect(first?.cycleId).toBeTruthy();
    await report([
      snapshot(latest.loginRevision, latest.observedAt - 1000),
      snapshot(latest.loginRevision, latest.observedAt + 60000),
    ]);
    expect((await read()).claude?.windows?.[0]).toEqual(first);
    await report([{ ...latest, windows: [{ ...latest.windows[0], usedPercent: 95 }] }]);
    expect((await read()).claude?.windows?.[0]).toEqual({ ...first, usedPercent: 95 });
  });

  it("shares the activity transaction and the options access recheck", async () => {
    await select("claude");
    const observation = snapshot(await hello());
    const transactions = vi.spyOn(pool, "connect");
    await report([observation]);
    const activity = transactions.mock.calls.length;
    transactions.mockClear();
    expect((await read()).claude?.windows?.[0]?.usedPercent).toBe(90);
    expect({ activity, options: transactions.mock.calls.length }).toEqual({ activity: 1, options: 2 });
  });

  it("does not revive earlier observations after a worker is replaced", async () => {
    await select("claude");
    const observation = snapshot(await hello());
    await report([observation]);
    expect((await read()).claude?.windows?.[0]?.usedPercent).toBe(90);
    await pool.query("UPDATE cloud_v2_workspaces SET worker_boot_id=$2 WHERE id=$1", [f.workspace.id, randomUUID()]);
    expect((await read()).claude).toBeNull();
  });

  it("leaves a stopped workspace asleep and never adds usage to an unnegotiated response", async () => {
    await select("claude");
    const observation = snapshot(await hello());
    await report([observation]);
    await pool.query("UPDATE cloud_v2_workspaces SET state='stopped' WHERE id=$1", [f.workspace.id]);
    expect((await read()).claude?.windows?.[0]?.usedPercent).toBe(90);
    expect((await read(f.creator, "")).claude).toBeUndefined();
    expect((await pool.query("SELECT state FROM cloud_v2_workspaces WHERE id=$1", [f.workspace.id])).rows[0].state).toBe("stopped");
  });
});
