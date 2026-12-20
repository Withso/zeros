import { AsyncLocalStorage } from "node:async_hooks";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket } from "ws";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resetMigratedTestDatabase } from "../test-database.js";
import { executionFixture } from "./execution/test-fixture.js";
import { teamSharingFixture } from "./team-sharing/test-fixture.js";
import { ACCOUNT_STREAM_PATH, ACCOUNT_STREAM_PROTOCOL } from "./account-stream-contract.js";
import { AccountStream } from "./account-stream.js";
import { createDeviceTopic } from "./local-commands/device-topic.js";
import { localCommandsFixture } from "./local-commands/test-fixture.js";
import { DEVICE_PRESENCE_HOLDER, PROCESS_LEASE_HOLDERS, ProcessLease } from "./process-lease.js";
import { RuntimeHandoffStore } from "./runtime-handoff-store.js";
import { createCloudV2ProxyRoutes } from "./proxy.js";
import { Hono } from "hono";
import { ensureUser } from "../auth.js";
import { createPool, withSystemTx } from "../db.js";
import { createSecurityEventRoutes, PostgresSecurityEventBroker } from "../security-events.js";
import { McpStore } from "../mcp/store.js";
import { sealMcpMaterial } from "../mcp/envelope.js";

/** Transactions each recurring cloud call may cost, through the real HTTP path. The live census
 * (`[database] timing`) measures how often each call happens; this file pins what one call costs.
 * Ratchet: a call over its ceiling fails, and a call under it fails until the ceiling is lowered. */
/** `workerSessionCache`: environment-reload and activity with CLOUD_V2_WORKER_SESSION_CACHE=on (worker-session-cache.ts,
 * activity-logins.ts); the turn above runs with it off. */
/** `creatorProxy`: one model request through a creator (legacy) workspace's proxy, flags off; `authorityRevisionCache`: the
 * same with CLOUD_V2_AUTHORITY_REVISION_CACHE=on (authority-revision-cache.ts). */
type Budget = { actions: Record<string, number>; turn: number; workerSessionCache: Record<string, number>;
  creatorProxy: Record<string, number>; authorityRevisionCache: Record<string, number>;
  /** A creator (legacy) workspace's send and begin, flags off and with CLOUD_V2_AUTHORITY_REVISION_CACHE=on. */
  creatorTurn: Record<string, number>; creatorTurnCached: Record<string, number>;
  /** A creator (legacy) workspace's worker GitHub credential: a repeat, and one minutes later once the source lease ran out. */
  creatorGithubToken: Record<string, number>;
  /** The same request once its source verification is due (the in-memory lease ran out and the stored one is past its
   * renewal age but inside its grace) or expired (past its grace): the request and every renewal it starts. */
  creatorGithubTokenRenewal: Record<string, number>;
  /** A worker's MCP sign-in for a server the workspace delivers, with a usable token (no provider call): on an active turn, and
   * in a creator (legacy) workspace. Each is a gateway authorization cache miss or refresh. */
  mcpAuthorization: Record<string, number>;
  /** What an idle connection costs per minute: transactions and the statements inside them (not BEGIN/COMMIT). */
  idle: Record<string, { transactions: number; statements: number }>;
  /** One heartbeat of an idle /v1/auth/events stream, without AUTH_EVENTS_PUSH and with proven delivery. */
  authEvents: Record<string, { transactions: number; statements: number }>;
  /** A Mac's `messages.since` through the history route on a 10,000-message chat: already current, and one message behind. */
  history: Record<string, { transactions: number; statements: number }> };
const budget = JSON.parse(readFileSync(new URL("./db-budget.json", import.meta.url), "utf8")) as Budget;

const scope = new AsyncLocalStorage<string>();
const counts = new Map<string, number>(), statements = new Map<string, number>();
const original = pg.Client.prototype.query;
const open = new WeakSet<object>();
function install() {
  pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
    const name = scope.getStore();
    if (name !== undefined) {
      const first = args[0] as string | { text?: string } | undefined;
      const head = (typeof first === "string" ? first : first?.text ?? "").trimStart().slice(0, 8).toUpperCase();
      if (head.startsWith("BEGIN")) {
        counts.set(name, (counts.get(name) ?? 0) + 1);
        const sql = typeof first === "string" ? first : first?.text ?? "";
        if (!/;\s*COMMIT\s*;?\s*$/i.test(sql)) open.add(this);
      } else if (head.startsWith("COMMIT") || head.startsWith("ROLLBACK")) open.delete(this);
      else {
        if (!open.has(this)) counts.set(name, (counts.get(name) ?? 0) + 1);
        statements.set(name, (statements.get(name) ?? 0) + 1);
      }
    }
    return (original as (...values: unknown[]) => unknown).apply(this, args);
  } as never;
}

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
suite("cloud database budget per call", () => {
  let pool: pg.Pool;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 10 }); install(); });
  beforeEach(async () => { await resetMigratedTestDatabase(pool); });
  afterAll(async () => { pg.Client.prototype.query = original; await pool.end(); });

  it("keeps every call of one Codex turn within its transaction ceiling", async () => {
    const f = await executionFixture(pool, { teamOwnership: true });
    const measured: Record<string, number> = {};
    const call = async (name: string, run: () => Promise<Response>) => {
      counts.set(name, 0);
      const response = await scope.run(name, run);
      expect(response.status, `${name} ${await response.clone().text()}`).toBeLessThan(300);
      measured[name] = (measured[name] ?? 0) + counts.get(name)!;
      return response;
    };
    try {
      await f.login(f.creator, "codex"); await f.activate();
      const features = `${f.features},history-replace-v1,history-digest-v1,chat-edit-v1,history-batch-v1,turn-events-v1,message-authority-v1,push-signals-v1,workspace-environment-reload-v1`;
      expect((await f.hello(features)).status).toBe(200);
      const input = f.prompt(randomUUID(), { agentId: "codex" });
      await call("mac.send", () => f.send(input));
      const pulled = await call("worker.prompts/pull", () => f.worker("prompts/pull", { waitMs: 0, held: [] }, { features }));
      const delivery = (await pulled.json() as { prompts: Array<{ deliveryId: string }> }).prompts[0]!;
      await call("worker.prompts/ack", () => f.worker("prompts/ack", { userMessageId: input.userMessageId, deliveryId: delivery.deliveryId }, { features }));
      const begin = { userMessageId: input.userMessageId, deliveryId: delivery.deliveryId, dispatchId: randomUUID() };
      const begun = await (await call("worker.prompts/begin", () => f.worker("prompts/begin", begin, { features }))).json() as
        { actingUser: { generation: string }; contextId: string };
      await call("worker.turn-lease", () => f.worker("turn-lease", { chatId: input.chatId, userMessageId: input.userMessageId,
        dispatchId: begin.dispatchId, generation: begun.actingUser.generation, contextId: begun.contextId }, { features }));
      const row = (id: string) => ({ msgId: id, kind: "text", payload: JSON.stringify({ text: id }), createdAt: 1 });
      let sequence = 1;
      for (let i = 0; i < 3; i++) {
        const name = i === 0 ? "worker.history/batch(first)" : "worker.history/batch";
        const reply = await call(name, () => f.worker("history/batch", { bootId: f.boot, sequence,
          frames: [...(i === 0 ? [{ chats: [{ id: "chat" }] }] : []), { messages: { chatId: "chat", rows: [row(`r${i}`)] } }], events: [] }, { features }));
        sequence = (await reply.json() as { sequence: number }).sequence + 1;
      }
      await call("worker.history/batch(outcome)", () => f.worker("history/batch", { bootId: f.boot, sequence,
        frames: [{ messages: { chatId: "chat", rows: [row("last")] } }], events: [
          { t: "outcome", outcome: { userMessageId: input.userMessageId, dispatchId: begin.dispatchId, state: "completed" } },
          { t: "retired", contextId: begun.contextId, retired: { retirementId: randomUUID(), reason: "outcome", processes: 0 } }] }, { features }));
      await call("worker.prompts/pull(idle)", () => f.worker("prompts/pull", { waitMs: 0, held: [] }, { features }));
      await call("worker.environment-reload", () => f.worker("environment-reload", { known: [], waitMs: 0 }, { features }));
      await call("worker.activity", () => f.worker("activity", { idle: true }, { features }));
    } finally { await f.close(); }

    // The repeated batch is measured twice; its ceiling is per call.
    const perCall = { ...measured, "worker.history/batch": measured["worker.history/batch"]! / 2 };
    const turn = Object.values(measured).reduce((sum, value) => sum + value, 0);
    const report = JSON.stringify({ perCall, turn });
    expect(Object.keys(perCall).sort(), report).toEqual(Object.keys(budget.actions).sort());
    for (const [name, ceiling] of Object.entries(budget.actions)) {
      expect(perCall[name], `${name} costs more than its ceiling: ${report}`).toBeLessThanOrEqual(ceiling);
      expect(perCall[name], `${name} got cheaper: lower its ceiling in db-budget.json. ${report}`).toBe(ceiling);
    }
    expect(turn, `one turn: ${report}`).toBe(budget.turn);
  }, 120_000);

  it("answers a repeated environment reload, and a repeated activity report's login refresh, from memory with the worker session cache on", async () => {
    const f = await executionFixture(pool, { teamOwnership: true, workerSessionCache: "on" });
    const measured: Record<string, number> = {};
    try {
      await f.login(f.creator, "codex"); await f.activate();
      const features = `${f.features},workspace-environment-reload-v1`;
      expect((await f.hello(features)).status).toBe(200);
      const cache = f.cp.workers.workerSessionCache!;
      await vi.waitFor(() => expect(cache.healthy()).toBe(true), { timeout: 10_000 });
      // Notices arrive in commit order: once this marker is seen, the hello's own notices were too. Other files share
      // the database and its notices, so only the marker itself counts.
      const marker = randomUUID(), seen: string[] = [], invalidate = cache.invalidate.bind(cache);
      const spy = vi.spyOn(cache, "invalidate").mockImplementation(scope => { if (scope.workspaceId) seen.push(scope.workspaceId); invalidate(scope); });
      try {
        await pool.query("SELECT pg_notify('zeros_cloud_v2_worker_session', $1)", [`w:${marker}`]);
        await vi.waitFor(() => expect(seen).toContain(marker), { timeout: 5_000 });
      } finally { spy.mockRestore(); }
      for (const name of ["worker.environment-reload(first)", "worker.environment-reload(repeat)"]) {
        counts.set(name, 0);
        const response = await scope.run(name, () => f.worker("environment-reload", { known: [], waitMs: 0 }, { features }));
        expect(response.status, `${name} ${await response.clone().text()}`).toBe(200);
        measured[name] = counts.get(name)!;
      }
      for (const name of ["worker.activity(first)", "worker.activity(repeat)"]) {
        counts.set(name, 0);
        const response = await scope.run(name, () => f.worker("activity", { idle: true }, { features }));
        expect(response.status, `${name} ${await response.clone().text()}`).toBe(200);
        measured[name] = counts.get(name)!;
      }
    } finally { await f.close(); }
    const report = JSON.stringify(measured);
    expect(Object.keys(measured).sort(), report).toEqual(Object.keys(budget.workerSessionCache).sort());
    for (const [name, ceiling] of Object.entries(budget.workerSessionCache)) {
      expect(measured[name], `${name} costs more than its ceiling: ${report}`).toBeLessThanOrEqual(ceiling);
      expect(measured[name], `${name} got cheaper: lower its ceiling in db-budget.json. ${report}`).toBe(ceiling);
    }
  }, 120_000);

  it.each([["creatorProxy", "off"], ["authorityRevisionCache", "on"]] as const)("keeps a creator's proxy request within %s", async (section, mode) => {
    const f = await executionFixture(pool, { teamOwnership: true, authorityRevisionCache: mode });
    const measured: Record<string, number> = {};
    try {
      await f.login(f.creator, "codex");
      expect((await f.hello()).status).toBe(200);
      const cache = f.cp.authorityRevisions?.cache;
      if (cache) await vi.waitFor(() => expect(cache.healthy()).toBe(true), { timeout: 10_000 });
      const { token } = await f.cp.store.issueToken({ workspaceId: f.workspace.id, kind: "proxy", userId: null, ttlMs: 60_000 });
      const app = createCloudV2ProxyRoutes({ ...f.cp.proxy, fetch: (async () => Response.json({ ok: true })) as typeof fetch });
      const names = Object.keys(budget[section]);
      for (const name of names) {
        counts.set(name, 0);
        const response = await scope.run(name, () => app.request("/v2/cloud/proxy/openai/responses", { method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}" }));
        expect(response.status, `${name} ${await response.clone().text()}`).toBe(200);
        measured[name] = counts.get(name)!;
      }
    } finally { await f.close(); }
    const report = JSON.stringify(measured);
    for (const [name, ceiling] of Object.entries(budget[section])) {
      expect(measured[name], `${name} costs more than its ceiling: ${report}`).toBeLessThanOrEqual(ceiling);
      expect(measured[name], `${name} got cheaper: lower its ceiling in db-budget.json. ${report}`).toBe(ceiling);
    }
  }, 60_000);

  it.each([["creatorTurn", "off"], ["creatorTurnCached", "on"]] as const)("keeps a creator workspace's send and begin within %s", async (section, mode) => {
    const f = await executionFixture(pool, { teamOwnership: true, authorityRevisionCache: mode });
    const measured: Record<string, number> = {};
    const call = async (name: string, run: () => Promise<Response>) => {
      counts.set(name, 0);
      const response = await scope.run(name, run);
      expect(response.status, `${name} ${await response.clone().text()}`).toBeLessThan(300);
      measured[name] = counts.get(name)!;
      return response;
    };
    try {
      await f.login(f.creator, "codex");
      // A creator-only workspace's worker: no shared execution.
      const features = f.features.split(",").filter(feature => feature !== "acting-user-v1").join(",");
      expect((await f.hello(features)).status).toBe(200);
      const input = f.prompt(randomUUID(), { agentId: "codex" });
      await call("mac.send", () => f.send(input));
      const pulled = await f.worker("prompts/pull", { waitMs: 0, held: [] }, { features });
      const delivery = (await pulled.json() as { prompts: Array<{ deliveryId: string }> }).prompts[0]!;
      expect((await f.worker("prompts/ack", { userMessageId: input.userMessageId, deliveryId: delivery.deliveryId }, { features })).status).toBe(200);
      await call("worker.prompts/begin", () => f.worker("prompts/begin", { userMessageId: input.userMessageId, deliveryId: delivery.deliveryId,
        dispatchId: randomUUID() }, { features }));
    } finally { await f.close(); }
    const report = JSON.stringify(measured);
    expect(Object.keys(measured).sort(), report).toEqual(Object.keys(budget[section]).sort());
    for (const [name, ceiling] of Object.entries(budget[section])) {
      expect(measured[name], `${name} costs more than its ceiling: ${report}`).toBeLessThanOrEqual(ceiling);
      expect(measured[name], `${name} got cheaper: lower its ceiling in db-budget.json. ${report}`).toBe(ceiling);
    }
  }, 60_000);

  it("keeps a creator workspace's GitHub credential request within its ceiling", async () => {
    const f = await executionFixture(pool, { teamOwnership: true });
    const measured: Record<string, number> = {};
    try {
      const features = `${f.features.split(",").filter(feature => feature !== "acting-user-v1").join(",")},github-token-hold-v1`;
      expect((await f.hello(features)).status).toBe(200);
      const request = () => f.worker("github-token", { purpose: "git" }, { features });
      // The first request verifies the source; the ceilings are for the requests that follow it.
      expect((await request()).status).toBe(200);
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
      for (const [name, laterMs] of [["worker.github-token(repeat)", 0], ["worker.github-token(later)", 9 * 60_000]] as const) {
        // A held credential is renewed minutes later, once the in-memory source lease ran out; the stored verification is
        // still fresh here (a due one is renewed through the lease: worker-route-costs.integration.test.ts).
        vi.setSystemTime(Date.now() + laterMs);
        counts.set(name, 0);
        const response = await scope.run(name, request);
        expect(response.status, `${name} ${await response.clone().text()}`).toBe(200);
        measured[name] = counts.get(name)!;
      }
    } finally { vi.useRealTimers(); await f.close(); }
    const report = JSON.stringify(measured);
    expect(Object.keys(measured).sort(), report).toEqual(Object.keys(budget.creatorGithubToken).sort());
    for (const [name, ceiling] of Object.entries(budget.creatorGithubToken)) {
      expect(measured[name], `${name} costs more than its ceiling: ${report}`).toBeLessThanOrEqual(ceiling);
      expect(measured[name], `${name} got cheaper: lower its ceiling in db-budget.json. ${report}`).toBe(ceiling);
    }
  }, 60_000);

  it.each([["worker.mcp-authorization(turn)", true], ["worker.mcp-authorization(creator)", false]] as const)("keeps %s within its ceiling", async (name, active) => {
    const f = await executionFixture(pool, { teamOwnership: true });
    let measured: number;
    try {
      const store = new McpStore(pool, f.keys, async () => []), id = randomUUID();
      const server = await store.put(f.organizationId, f.creator.id, id, { kind: "mcp", owner: "organization", repository: null, expectedRevision: null,
        config: { name: "service", transport: "http", url: "https://mcp.example.test/mcp", auth: "oauth" } });
      const binding = (await pool.query("SELECT oauth_binding FROM organization_extensions WHERE id=$1", [id])).rows[0].oauth_binding as string;
      await pool.query(`INSERT INTO organization_mcp_oauth(extension_id,owner_user_id,org_id,binding,revision,envelope,access_expires_at,refreshable)
        VALUES($1,$2,$3,$4,1,$5,$6,false)`, [id, f.creator.id, f.organizationId, binding, sealMcpMaterial({ tokens: { access_token: "synthetic-mcp-access", token_type: "Bearer" },
        expiresAt: Date.now() + 3_600_000 }, { organizationId: f.organizationId, ownerUserId: f.creator.id, id, revision: 1, purpose: "oauth" }, f.keys),
      new Date(Date.now() + 3_600_000)]);
      expect(server.oauth.status).toBe("needs-auth");
      let body: Record<string, unknown> = {}, features = f.features.split(",").filter(feature => feature !== "acting-user-v1").join(",");
      if (active) {
        await f.login(); await f.activate(); features = f.features;
        expect((await f.hello()).status).toBe(200);
        const turn = await f.dispatch(), lease = await f.worker("turn-lease", turn.lease);
        expect(lease.status).toBe(200);
        expect((await lease.json()).mcpServers).toMatchObject([{ id }]);
        body = { contextId: turn.begun.contextId };
      } else expect((await f.hello(features)).status).toBe(200);
      counts.set(name, 0);
      const response = await scope.run(name, () => f.worker(`mcp/${id}/authorization`, body, { features }));
      expect(response.status, `${name} ${await response.clone().text()}`).toBe(200);
      expect((await response.json()).headers.Authorization).toBe("Bearer synthetic-mcp-access");
      measured = counts.get(name)!;
    } finally { await f.close(); }
    expect(Object.keys(budget.mcpAuthorization).sort()).toEqual(["worker.mcp-authorization(creator)", "worker.mcp-authorization(turn)"]);
    const ceiling = budget.mcpAuthorization[name]!, report = JSON.stringify({ [name]: measured });
    expect(measured, `${name} costs more than its ceiling: ${report}`).toBeLessThanOrEqual(ceiling);
    expect(measured, `${name} got cheaper: lower its ceiling in db-budget.json. ${report}`).toBe(ceiling);
  }, 60_000);

  it("keeps a held GitHub credential's renewal within its ceiling once its source verification is due or expired", async () => {
    const f = await executionFixture(pool, { teamOwnership: true });
    const measured: Record<string, number> = {};
    try {
      const features = `${f.features.split(",").filter(feature => feature !== "acting-user-v1").join(",")},github-token-hold-v1,github-token-hold-v2`;
      expect((await f.hello(features)).status).toBe(200);
      const request = () => f.worker("github-token", { purpose: "git" }, { features });
      expect((await request()).status).toBe(200);
      const verification = async () => (await pool.query<{ verified_at: Date; repository_observed_at: Date | null }>(
        `SELECT v.verified_at,g.repository_observed_at FROM cloud_github_source_verifications v
         LEFT JOIN cloud_v2_github_workspaces g ON g.workspace_id=$2 WHERE v.owner_user_id=$1`, [f.creator.id, f.workspace.id])).rows[0]!;
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
      // A two-hour hold renews on its worker's next Git request. `due`: the workspace's other source checks kept the stored
      // verification inside its grace, so the request is served while a renewal (and the binding refresh after it) runs
      // in the background. `expired`: nothing did, so the request verifies the source itself.
      for (const [name, ageMinutes] of [["worker.github-token(due)", 9], ["worker.github-token(expired)", 122]] as const) {
        await pool.query(`UPDATE cloud_github_source_verifications SET verified_at=clock_timestamp()-make_interval(mins=>$2)
          WHERE owner_user_id=$1`, [f.creator.id, ageMinutes]);
        const stale = (await verification()).verified_at.getTime();
        vi.setSystemTime(Date.now() + ageMinutes * 60_000);
        counts.set(name, 0);
        const response = await scope.run(name, request);
        expect(response.status, `${name} ${await response.clone().text()}`).toBe(200);
        // Every renewal the request started has written its outcome and the workspace's binding.
        await vi.waitFor(async () => {
          const current = await verification();
          expect(current.verified_at.getTime()).toBeGreaterThan(stale);
          expect(current.repository_observed_at?.getTime() ?? 0).toBeGreaterThanOrEqual(ageMinutes > 60 ? 0 : current.verified_at.getTime());
        }, { timeout: 10_000 });
        await new Promise(resolve => setTimeout(resolve, 250));
        measured[name] = counts.get(name)!;
      }
    } finally { vi.useRealTimers(); await f.close(); }
    const report = JSON.stringify(measured);
    expect(Object.keys(measured).sort(), report).toEqual(Object.keys(budget.creatorGithubTokenRenewal).sort());
    for (const [name, ceiling] of Object.entries(budget.creatorGithubTokenRenewal)) {
      expect(measured[name], `${name} costs more than its ceiling: ${report}`).toBeLessThanOrEqual(ceiling);
      expect(measured[name], `${name} got cheaper: lower its ceiling in db-budget.json. ${report}`).toBe(ceiling);
    }
  }, 60_000);

  it("keeps an idle device stream's presence minute within its ceiling", async () => {
    const f = await localCommandsFixture(pool, { push: true });
    try {
      const deviceId = randomUUID(), input = { requestId: randomUUID(), name: "Fixture Mac",
        capabilities: ["local-commands-v1", "local-commands-reason-v1", "device-liveness-v1"] };
      const registered = await f.call(`/v1/cloud-v2/devices/${deviceId}`, "PUT", input, { "x-test-actor": f.owner.id });
      expect(registered.status).toBe(200);
      const { device } = await registered.json() as { device: { deviceId: string; registrationId: string; instanceId: string } };
      const mac = { device, headers: { "x-test-actor": f.owner.id, "x-zeros-device-id": deviceId,
        "x-zeros-device-registration": device.registrationId, "x-zeros-device-instance": device.instanceId } };
      expect((await f.call(`/v1/cloud-v2/workspaces/${f.workspaceId}/macs/${mac.device.deviceId}/connect`, "POST", {}, mac.headers)).status).toBe(200);
      const { streamId } = await f.devices.openStream(f.owner, mac.device);
      const expire = () => pool.query("UPDATE local_command_devices SET reachable_until=clock_timestamp()-interval '1 second' WHERE device_id=$1", [mac.device.deviceId]);
      const measured: Record<string, { transactions: number; statements: number }> = {};
      const minute = async (name: string, run: () => Promise<unknown>) => {
        await expire(); counts.set(name, 0); statements.set(name, 0);
        await scope.run(name, run);
        measured[name] = { transactions: counts.get(name)!, statements: statements.get(name)! };
      };
      // One heartbeat minute of a stream whose presence is required: the full read before, the keyed renewal with it.
      await minute("device.presence-minute(snapshot)", () => f.devices.snapshot(f.owner, mac.device, streamId!));
      await minute("device.presence-minute(renew)", async () => expect(await f.devices.renewPresence(f.owner, mac.device, streamId!)).not.toBeNull());
      // With a process lease, a held stream has no presence minute at all (events.test.ts): its ten-minute safety read
      // writes nothing, and the process renews one row every 15 s however many streams it holds.
      const lease = new ProcessLease(pool, [DEVICE_PRESENCE_HOLDER]);
      try {
        const id = await lease.acquire(), held = await f.devices.openStream(f.owner, mac.device, id);
        expect(held.leased).toBe(true);
        await minute("device.safety-read(lease)", () => f.devices.snapshot(f.owner, mac.device, held.streamId!));
        await minute("process.lease-renewal", () => lease.tick());
        expect(lease.current).toBe(id);
        // A token rollover (every few minutes): the ending stream's close, then the Mac's reopen. With the handoff
        // (CLOUD_V2_DEVICE_TOKEN_HANDOFF) a held stream skips its close and the reopen rewrites the row.
        let current = held.streamId!;
        await minute("device.token-rollover", async () => {
          await f.devices.closeStream(f.owner, mac.device, current);
          current = (await f.devices.openStream(f.owner, mac.device, id)).streamId!;
        });
        await minute("device.token-rollover(handoff)", async () => {
          expect((await f.devices.openStream(f.owner, mac.device, id)).leased).toBe(true);
        });
        // On the account stream's device topic (CLOUD_V2_DEVICE_TOPIC), the rollover is the socket's reauthentication
        // (reauth-v1, whose own verification the account stream's budget pins): the topic's stream, opened in this scope
        // so all its reads count here, keeps its row and reads nothing.
        await f.signals.start();
        await vi.waitFor(() => expect(f.signals.delivering()).toBe(true), { timeout: 5_000 });
        const name = "device.token-rollover(topic)";
        const topic = createDeviceTopic({ devices: f.devices, signals: f.signals, push: true, presenceLease: lease, tokenHandoff: true });
        const verified = async (authorization: string) => ({ user: { ...f.owner, authentication: { ...f.owner.authentication,
          tokenExpiresAt: Number(authorization.replace(/^Bearer /, "")) } } });
        const socketStream = new AccountStream({ authenticate: async request => verified(String(request.headers.authorization ?? "")), reauth: verified,
          authority: { sessions: async (users: unknown[]) => users.map(() => true) } as never,
          topics: { device: { open: (request, sink) => scope.run(name, () => topic.open(request, sink)) } } });
        socketStream.notifications(true);
        const server = createServer();
        server.on("upgrade", (request, socket, head) => { if (!socketStream.handleUpgrade(request, socket, head)) socket.destroy(); });
        await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
        const ends = Math.floor(Date.now()/1000) + 600, frames: Array<{ type: string }> = [];
        const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}${ACCOUNT_STREAM_PATH}`, ACCOUNT_STREAM_PROTOCOL,
          { headers: { authorization: `Bearer ${ends}` } });
        ws.on("message", data => frames.push(JSON.parse(data.toString()) as { type: string }));
        try {
          await vi.waitFor(() => expect(frames.map(frame => frame.type)).toContain("ready"));
          ws.send(JSON.stringify({ type: "topic.subscribe", id: "t1", topics: [{ topic: "device", device: { deviceId: device.deviceId,
            registrationId: device.registrationId, instanceId: device.instanceId } }] }));
          await vi.waitFor(() => expect(frames.map(frame => frame.type)).toContain("topic.subscribed"), { timeout: 5_000 });
          await new Promise(resolve => setTimeout(resolve, 300));
          counts.set(name, 0); statements.set(name, 0);
          ws.send(JSON.stringify({ type: "reauthenticate", id: "a1", token: String(ends + 3_600) }));
          await vi.waitFor(() => expect(frames.map(frame => frame.type)).toContain("reauthenticated"));
          await new Promise(resolve => setTimeout(resolve, 1_000));
          measured[name] = { transactions: counts.get(name)!, statements: statements.get(name)! };
          expect(frames.map(frame => frame.type)).not.toContain("topic.ended");
        } finally {
          ws.close(); socketStream.close();
          await new Promise(resolve => server.close(resolve));
        }
        // With CLOUD_V2_DEVICE_TOPIC_HEARTBEAT, an idle held topic stream's whole cost is this read every 30 minutes
        // (device-topic.test.ts pins the cadence; its Mac sends no heartbeat POST): ~0.03 tx a minute. A hint read is
        // the same read, so a hint stands in for the 30-minute clock here.
        const safety = "device.topic-safety-read(heartbeat)";
        await new Promise(resolve => setTimeout(resolve, 300));
        const beating = await scope.run(safety, () => createDeviceTopic({ devices: f.devices, signals: f.signals, push: true, presenceLease: lease,
          tokenHandoff: true }, { heartbeat: true }).open({ topic: "device", device: { deviceId: device.deviceId, registrationId: device.registrationId,
          instanceId: device.instanceId } }, { user: () => f.owner, message: () => undefined, end: () => undefined }));
        if (!("stop" in beating)) throw new Error(`device topic ended: ${beating.ended}`);
        try {
          await new Promise(resolve => setTimeout(resolve, 300));
          counts.set(safety, 0); statements.set(safety, 0);
          await pool.query("SELECT pg_notify('zeros_local_commands',json_build_object('userId',$1::uuid,'deviceId',$2::uuid)::text)", [f.owner.id, device.deviceId]);
          await new Promise(resolve => setTimeout(resolve, 1_000));
          measured[safety] = { transactions: counts.get(safety)!, statements: statements.get(safety)! };
        } finally { beating.stop(); }
      } finally { lease.close(); }
      // A relay app client's 30 s renewal, by time and then held by a lease (CLOUD_V2_RELAY_CLIENT_LEASE).
      const relayLease = new ProcessLease(pool, PROCESS_LEASE_HOLDERS), relay = new RuntimeHandoffStore(pool), held = new RuntimeHandoffStore(pool, { lease: relayLease });
      try {
        const timed = randomUUID(), leased = randomUUID();
        expect(await relay.admitClient(f.workspaceId, timed)).toBe(true);
        expect(await held.admitClient(f.workspaceId, leased)).toBe(true);
        await relayLease.tick();
        await minute("relay.client-renewal", async () => expect(await relay.renewClient(f.workspaceId, timed)).toBe(true));
        await minute("relay.client-renewal(lease)", async () => expect(await held.renewClient(f.workspaceId, leased)).toBe(true));
      } finally { relayLease.close(); }
      const report = JSON.stringify(measured);
      expect(Object.keys(measured).sort(), report).toEqual(Object.keys(budget.idle).sort());
      for (const [name, ceiling] of Object.entries(budget.idle)) {
        expect(measured[name], `${name}: ${report}`).toEqual(ceiling);
      }
    } finally { await f.signals.close(); }
  }, 60_000);

  it("keeps an idle auth events stream's heartbeat within its ceiling", async () => {
    const suffix = randomUUID(), now = Math.floor(Date.now()/1000);
    const user = await ensureUser(pool, { provider: "workos", providerSubject: `user_budget_${suffix}`, email: `budget-${suffix}@example.test`,
      displayName: "Budget", session: { id: `session_${suffix}`, clientKind: "desktop", authTime: now, tokenExpiresAt: now+3_600 } });
    await pool.query(`INSERT INTO auth_sessions(provider_session_id,provider_sub,user_id,client_kind,last_token_expires_at,provider_session_expires_at)
      VALUES($1,$2,$3,'desktop',now()+interval '1 hour',now()+interval '1 day')`, [user.authentication.sessionId, user.identity.subject, user.id]);
    const measured: Record<string, { transactions: number; statements: number }> = {};
    // A heartbeat every 400 ms stands in for the minute; each sample is taken halfway between two heartbeats, after the
    // reread that follows a heartbeat has finished.
    const heartbeat = async (name: string, proof: boolean) => {
      const listener = createPool(process.env.TEST_DATABASE_URL!, { maxConnections: 1, applicationName: "zeros-budget-listener" });
      const proofPool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 1 });
      const broker = new PostgresSecurityEventBroker(listener, proof ? { deliveryProof: { pool: proofPool, intervalMs: 300 } } : {});
      const controller = new AbortController();
      try {
        await broker.start();
        if (proof) await vi.waitFor(() => expect(broker.delivering()).toBe(true), { timeout: 3_000 });
        const app = new Hono();
        app.use("*", async (c, next) => { c.set("user", user); await next(); });
        app.route("/", createSecurityEventRoutes(pool, broker, { streamTiming: { heartbeatMs: 400, safetyMs: 600_000 } }));
        counts.set(name, 0); statements.set(name, 0);
        const response = await scope.run(name, () => app.request("/v1/auth/events", { signal: controller.signal }));
        const reader = response.body!.getReader(), decoder = new TextDecoder();
        let text = "";
        const beats = async (n: number) => {
          while (text.split("event: heartbeat").length - 1 < n) { const chunk = await reader.read(); if (chunk.done) throw new Error("ended"); text += decoder.decode(chunk.value); }
        };
        const sample = () => ({ transactions: counts.get(name)!, statements: statements.get(name)! });
        await beats(1); await new Promise(resolve => setTimeout(resolve, 200));
        const first = sample();
        await beats(2); await new Promise(resolve => setTimeout(resolve, 200));
        const second = sample();
        measured[name] = { transactions: second.transactions - first.transactions, statements: second.statements - first.statements };
        await reader.cancel().catch(() => {});
      } finally { controller.abort(); await broker.stop(); await listener.end(); await proofPool.end(); }
    };
    await heartbeat("auth.events-minute", false);
    await heartbeat("auth.events-minute(push)", true);
    // A desktop's planned token renewal (every few minutes): a snapshot, then a stream that replays from its cursor up to
    // its first heartbeat. With security-resume-v1 (AUTH_EVENTS_RESUME) the desktop skips the snapshot.
    const renewal = async (name: string, snapshot: boolean) => {
      const listener = createPool(process.env.TEST_DATABASE_URL!, { maxConnections: 1, applicationName: "zeros-budget-listener" });
      const proofPool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 1 });
      const broker = new PostgresSecurityEventBroker(listener, { deliveryProof: { pool: proofPool, intervalMs: 300 } });
      const controller = new AbortController();
      try {
        await broker.start();
        await vi.waitFor(() => expect(broker.delivering()).toBe(true), { timeout: 3_000 });
        const app = new Hono();
        app.use("*", async (c, next) => { c.set("user", user); await next(); });
        app.route("/", createSecurityEventRoutes(pool, broker, { resume: !snapshot, streamTiming: { heartbeatMs: 400, safetyMs: 600_000 } }));
        counts.set(name, 0); statements.set(name, 0);
        let cursor = 0;
        if (snapshot) cursor = (await (await scope.run(name, () => app.request("/v1/auth/snapshot"))).json() as { cursor: number }).cursor;
        const response = await scope.run(name, () => app.request(`/v1/auth/events?after=${cursor}`, { signal: controller.signal }));
        const reader = response.body!.getReader(), decoder = new TextDecoder();
        let text = "";
        while (!text.includes("event: heartbeat")) { const chunk = await reader.read(); if (chunk.done) throw new Error("ended"); text += decoder.decode(chunk.value); }
        measured[name] = { transactions: counts.get(name)!, statements: statements.get(name)! };
        await reader.cancel().catch(() => {});
      } finally { controller.abort(); await broker.stop(); await listener.end(); await proofPool.end(); }
    };
    await renewal("auth.renewal", true);
    await renewal("auth.renewal(resume)", false);
    const report = JSON.stringify(measured);
    expect(Object.keys(measured).sort(), report).toEqual(Object.keys(budget.authEvents).sort());
    for (const [name, ceiling] of Object.entries(budget.authEvents)) expect(measured[name], `${name}: ${report}`).toEqual(ceiling);
  }, 60_000);

  it("keeps a long chat's messages.since within its ceiling, already current and one message behind", async () => {
    const f = await teamSharingFixture(pool), measured: Record<string, { transactions: number; statements: number }> = {};
    await f.store.writeHistory(f.workspace.id, { chats: [{ id: "chat" }] });
    await withSystemTx(pool, tx => tx.query(`INSERT INTO cloud_v2_messages(workspace_id,chat_id,msg_id,kind,payload,created_at_ms)
      SELECT $1,'chat','m'||lpad(n::text,6,'0'),'text',json_build_object('role','assistant','text',n)::text,n FROM generate_series(1,10000) n`, [f.workspace.id]));
    const since = async (name: string, revision: number) => {
      counts.set(name, 0); statements.set(name, 0);
      const response = await scope.run(name, () => f.call(`/v1/cloud-v2/workspaces/${f.workspace.id}/history`, "POST",
        { op: "messages.since", params: { chatId: "chat", revision } }));
      expect(response.status, `${name} ${await response.clone().text()}`).toBe(200);
      measured[name] = { transactions: counts.get(name)!, statements: statements.get(name)! };
      return (await response.json() as { result: { revision: number; rows: Array<{ index: number }> } }).result;
    };
    const current = (await f.store.messageRange(f.workspace.id, "chat", 0, 0)).revision;
    expect((await since("mac.history-since(current)", current)).rows).toEqual([]);
    await f.store.writeHistory(f.workspace.id, { messages: { chatId: "chat", rows: [{ msgId: "next", kind: "text", payload: "{}", createdAt: 1 }] } });
    expect((await since("mac.history-since(one new)", current)).rows).toMatchObject([{ index: 10_000 }]);
    const report = JSON.stringify(measured);
    expect(Object.keys(measured).sort(), report).toEqual(Object.keys(budget.history).sort());
    for (const [name, ceiling] of Object.entries(budget.history)) expect(measured[name], `${name}: ${report}`).toEqual(ceiling);
  }, 60_000);
});
