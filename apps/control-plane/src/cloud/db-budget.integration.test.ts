import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resetMigratedTestDatabase } from "../test-database.js";
import { executionFixture } from "./execution/test-fixture.js";

/** Transactions each recurring cloud call may cost, through the real HTTP path. The live census
 * (`[database] timing`) measures how often each call happens; this file pins what one call costs.
 * Ratchet: a call over its ceiling fails, and a call under it fails until the ceiling is lowered. */
/** `workerSessionCache`: environment-reload with CLOUD_V2_WORKER_SESSION_CACHE=on (worker-session-cache.ts); the turn
 * above runs with it off. */
type Budget = { actions: Record<string, number>; turn: number; workerSessionCache: Record<string, number> };
const budget = JSON.parse(readFileSync(new URL("./db-budget.json", import.meta.url), "utf8")) as Budget;

const scope = new AsyncLocalStorage<string>();
const counts = new Map<string, number>();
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
      else if (!open.has(this)) counts.set(name, (counts.get(name) ?? 0) + 1);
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

  it("answers a repeated environment reload from memory with the worker session cache on", async () => {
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
    } finally { await f.close(); }
    const report = JSON.stringify(measured);
    expect(Object.keys(measured).sort(), report).toEqual(Object.keys(budget.workerSessionCache).sort());
    for (const [name, ceiling] of Object.entries(budget.workerSessionCache)) {
      expect(measured[name], `${name} costs more than its ceiling: ${report}`).toBeLessThanOrEqual(ceiling);
      expect(measured[name], `${name} got cheaper: lower its ceiling in db-budget.json. ${report}`).toBe(ceiling);
    }
  }, 120_000);
});
