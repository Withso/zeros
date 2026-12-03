import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { executionFixture, type ExecutionFixture } from "./execution/test-fixture.js";
import { hashCloudV2Token } from "./tokens.js";

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
suite("worker activity report", () => {
  let pool: pg.Pool, f: ExecutionFixture;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 }); });
  afterAll(async () => pool.end());
  beforeEach(async () => {
    f = await executionFixture(pool, { teamOwnership: true });
    await f.login(f.creator, "claude"); await f.activate();
    expect((await f.hello()).status).toBe(200);
    await pool.query("UPDATE cloud_v2_workspaces SET state='running' WHERE id=$1", [f.workspace.id]);
  });
  afterEach(async () => { vi.restoreAllMocks(); await f?.close(); });
  const logins = async () => (await pool.query("SELECT creator_agent_logins FROM cloud_v2_workspaces WHERE id=$1", [f.workspace.id])).rows[0].creator_agent_logins;

  it("never writes back an older login map than a refresh that committed meanwhile", async () => {
    const service = f.cp.execution.deps.logins as unknown as { presentationSnapshot(...args: unknown[]): Promise<unknown> };
    const snapshot = service.presentationSnapshot.bind(service);
    let raced = false;
    vi.spyOn(service, "presentationSnapshot").mockImplementation(async (...args: unknown[]) => {
      const value = await snapshot(...args);
      if (!raced) {
        raced = true;
        // A connection change commits and a standalone refresh writes the newer map after this read.
        await f.login(f.creator, "codex");
        await f.cp.execution.deps.logins.refreshAvailability(f.workspace.id);
      }
      return value;
    });
    expect((await f.worker("activity", { idle: true })).status).toBe(200);
    expect(JSON.stringify(await logins())).toContain("codex");
  });

  it("keeps the active mark when the login refresh fails", async () => {
    await pool.query("UPDATE cloud_v2_workspaces SET active_at=now()-interval '1 hour' WHERE id=$1", [f.workspace.id]);
    vi.spyOn(f.cp.execution.deps.logins, "refreshAvailability").mockRejectedValue(new Error("provider outage"));
    expect((await f.worker("activity", { idle: false })).status).toBe(500);
    const { recent } = (await pool.query("SELECT active_at>now()-interval '1 minute' AS recent FROM cloud_v2_workspaces WHERE id=$1", [f.workspace.id])).rows[0];
    expect(recent).toBe(true);
  });

  describe("live-v1: the turns waiting for a person", () => {
    const LIVE = "prompt-outbox-v1,acting-user-v1,live-waiting-v1";
    const waiting = async () => (await pool.query(`SELECT user_message_id,awaiting_input FROM cloud_v2_prompt_outbox WHERE workspace_id=$1
      ORDER BY user_message_id`, [f.workspace.id])).rows.map(row => [row.user_message_id, row.awaiting_input]);
    /** Statements the activity report sends that touch the outbox. */
    const outboxStatements = async (run: () => Promise<unknown>) => {
      const query = vi.spyOn(pg.Client.prototype, "query");
      try { await run(); return query.mock.calls.filter(call => String(call[0]).includes("cloud_v2_prompt_outbox")).length; }
      finally { query.mockRestore(); }
    };
    const live = async () => {
      await f.close();
      f = await executionFixture(pool, { teamOwnership: true, live: true });
      await f.login(f.creator, "claude"); await f.activate();
      const hello = await f.hello(LIVE);
      expect(hello.status).toBe(200);
      return hello;
    };

    it("is offered in the configuration only to a worker that advertises it, with the flag on", async () => {
      const offered = await live();
      expect((await offered.json() as { config?: { liveWaiting?: number } }).config?.liveWaiting).toBe(1);
      await f.close();
      f = await executionFixture(pool, { teamOwnership: true, live: true });
      await f.login(f.creator, "claude"); await f.activate();
      expect((await (await f.hello()).json() as { config?: { liveWaiting?: number } }).config?.liveWaiting).toBeUndefined();
    });

    it("marks only this boot's running turns in the chats named, with one statement per report that carries the set and none without it", async () => {
      await live();
      await pool.query("UPDATE cloud_v2_workspaces SET state='running' WHERE id=$1", [f.workspace.id]);
      const one = await f.dispatch(f.prompt("one", { chatId: "a" }));
      await f.dispatch(f.prompt("two", { chatId: "b" }));
      await pool.query("UPDATE cloud_v2_prompt_outbox SET worker_boot_id=gen_random_uuid() WHERE workspace_id=$1 AND user_message_id='two'", [f.workspace.id]);
      expect(await outboxStatements(async () => expect((await f.worker("activity", { idle: true, waiting: ["a", "b", "z"] }, { features: LIVE })).status).toBe(200))).toBe(1);
      expect(await waiting()).toEqual([["one", true], ["two", false]]);
      expect(await outboxStatements(async () => expect((await f.worker("activity", { idle: false }, { features: LIVE })).status).toBe(200))).toBe(0);
      expect(await waiting()).toEqual([["one", true], ["two", false]]);
      expect((await f.worker("activity", { idle: false, waiting: [] }, { features: LIVE })).status).toBe(200);
      expect(await waiting()).toEqual([["one", false], ["two", false]]);
      // A worker that did not advertise the feature cannot write the set.
      expect((await f.worker("activity", { idle: true, waiting: ["a"] })).status).toBe(400);
      expect(await waiting()).toEqual([["one", false], ["two", false]]);
      expect(one.input.userMessageId).toBe("one");
    });

    it("folds the set into the relay's idle report, still one statement, and checks the same boot proof", async () => {
      await live();
      await pool.query("UPDATE cloud_v2_workspaces SET state='running' WHERE id=$1", [f.workspace.id]);
      await f.dispatch(f.prompt("one", { chatId: "a" }));
      const epoch = (await pool.query("SELECT access_epoch::text FROM cloud_v2_workspaces WHERE id=$1", [f.workspace.id])).rows[0].access_epoch;
      const binding = { workspaceId: f.workspace.id, bootId: f.boot, accessEpoch: epoch, workerTokenHash: hashCloudV2Token(f.token).toString("hex") };
      const query = vi.spyOn(pg.Client.prototype, "query");
      let statements = 0;
      try { expect(await f.cp.store.relayActivity(binding, true, ["a"])).not.toBeNull(); statements = query.mock.calls.length; }
      finally { query.mockRestore(); }
      expect(statements).toBe(1);
      expect(await waiting()).toEqual([["one", true]]);
      expect(await f.cp.store.relayActivity({ ...binding, bootId: crypto.randomUUID() }, true, [])).toBeNull();
      expect(await waiting()).toEqual([["one", true]]);
      expect(await f.cp.store.relayActivity(binding, false, [])).not.toBeNull();
      expect(await waiting()).toEqual([["one", false]]);
    });
  });
});
