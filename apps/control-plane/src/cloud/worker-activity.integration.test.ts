import { AsyncLocalStorage } from "node:async_hooks";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { executionFixture, type ExecutionFixture } from "./execution/test-fixture.js";
import { withSystemTx, type Tx } from "../db.js";
import { CLOUD_V2_IDLE_STOP_MS } from "./lifecycle.js";
import { hashCloudV2Token } from "./tokens.js";

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
suite("worker activity report", () => {
  let pool: pg.Pool, f: ExecutionFixture;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 }); });
  afterAll(async () => pool.end());
  const setup = async (options: Parameters<typeof executionFixture>[1] = {}) => {
    f = await executionFixture(pool, { teamOwnership: true, ...options });
    await f.login(f.creator, "claude"); await f.activate();
    expect((await f.hello()).status).toBe(200);
    await pool.query("UPDATE cloud_v2_workspaces SET state='running' WHERE id=$1", [f.workspace.id]);
  };
  beforeEach(() => setup());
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

  it.each([["without the worker session cache", "off"], ["with the worker session cache on", "on"]] as const)("keeps the active mark when the login refresh fails %s", async (_name, cache) => {
    // With the cache the report confirms availability instead of refreshing it: that read fails here.
    if (cache === "on") { await f.close(); await setup({ workerSessionCache: "on" }); }
    vi.spyOn(f.cp.execution.deps.logins, "confirmAvailability").mockRejectedValue(new Error("provider outage"));
    await pool.query("UPDATE cloud_v2_workspaces SET active_at=now()-interval '1 hour' WHERE id=$1", [f.workspace.id]);
    vi.spyOn(f.cp.execution.deps.logins, "refreshAvailability").mockRejectedValue(new Error("provider outage"));
    expect((await f.worker("activity", { idle: false })).status).toBe(500);
    const { recent } = (await pool.query("SELECT active_at>now()-interval '1 minute' AS recent FROM cloud_v2_workspaces WHERE id=$1", [f.workspace.id])).rows[0];
    expect(recent).toBe(true);
  });

  // A direct terminal's keys reach the control plane only as this report (idle-activity.test.ts in the worker).
  it.each([["a person's", true, "https"], ["a person's", true, "relay"], ["an organization's", false, "https"], ["an organization's", false, "relay"]] as const)("keeps %s workspace awake 15 more minutes for a busy report, none for an idle one (personal=%s, %s)", async (_name, personal, way) => {
    await f.close();
    f = await executionFixture(pool, { teamOwnership: true, personal });
    expect((await f.hello()).status).toBe(200);
    const id = f.workspace.id, last = (seconds: number) => pool.query("UPDATE cloud_v2_workspaces SET state='running',active_at=clock_timestamp()-make_interval(secs => $2) WHERE id=$1", [id, seconds]);
    const sleeps = async () => (await f.cp.store.idleSince(new Date(Date.now() - CLOUD_V2_IDLE_STOP_MS))).some(row => row.id === id);
    const report = async (idle: boolean) => {
      if (way === "https") return expect((await f.worker("activity", { idle })).status).toBe(200);
      const epoch = (await pool.query("SELECT access_epoch::text FROM cloud_v2_workspaces WHERE id=$1", [id])).rows[0].access_epoch;
      expect(await f.cp.store.relayActivity({ workspaceId: id, bootId: f.boot, accessEpoch: epoch, workerTokenHash: hashCloudV2Token(f.token).toString("hex") }, idle)).not.toBeNull();
    };
    await last(15 * 60 + 1);
    await report(true);
    expect(await sleeps()).toBe(true);
    await report(false);
    expect(await sleeps()).toBe(false);
    await last(14 * 60 + 58);
    expect(await sleeps()).toBe(false);
    await last(15 * 60 + 1);
    expect(await sleeps()).toBe(true);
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
    const relayBinding = async () => {
      const epoch = (await pool.query("SELECT access_epoch::text FROM cloud_v2_workspaces WHERE id=$1", [f.workspace.id])).rows[0].access_epoch;
      return { workspaceId: f.workspace.id, bootId: f.boot, accessEpoch: epoch, workerTokenHash: hashCloudV2Token(f.token).toString("hex") };
    };
    // The execution listener can read the same workspace during the report. Count every
    // query in the report's async context, including reads of other tables.
    const relayStatements = async (run: () => Promise<unknown>) => {
      const scope = new AsyncLocalStorage<boolean>();
      const query = pg.Client.prototype.query;
      let count = 0;
      const spy = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (this: pg.Client, ...args: unknown[]) {
        if (scope.getStore()) count++;
        return Reflect.apply(query, this, args);
      } as typeof query);
      try {
        expect(await scope.run(true, run)).not.toBeNull();
        return count;
      } finally {
        spy.mockRestore();
        scope.disable();
      }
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
      const report = async (body: Record<string, unknown>, features?: string) => {
        const response = await f.worker("activity", body, features ? { features } : undefined);
        expect(response.status).toBe(200);
        return (await response.json() as { waiting?: number }).waiting;
      };
      expect(await outboxStatements(async () => expect(await report({ idle: true, waiting: { seq: 1, chats: ["a", "b", "z"] } }, LIVE)).toBe(1))).toBe(1);
      expect(await waiting()).toEqual([["one", true], ["two", false]]);
      expect(await outboxStatements(async () => expect(await report({ idle: false }, LIVE)).toBeUndefined())).toBe(0);
      expect(await waiting()).toEqual([["one", true], ["two", false]]);
      expect(await report({ idle: false, waiting: { seq: 2, chats: [] } }, LIVE)).toBe(2);
      expect(await waiting()).toEqual([["one", false], ["two", false]]);
      // A worker that did not advertise the feature: the key is ignored, not refused, and the reply does not confirm it.
      expect(await outboxStatements(async () => expect(await report({ idle: true, waiting: { seq: 3, chats: ["a"] } })).toBeUndefined())).toBe(0);
      expect(await waiting()).toEqual([["one", false], ["two", false]]);
      expect(one.input.userMessageId).toBe("one");
    });

    it("applies a set only when its sequence is newer than this boot's last, so a late relay report changes nothing", async () => {
      await live();
      await pool.query("UPDATE cloud_v2_workspaces SET state='running' WHERE id=$1", [f.workspace.id]);
      await f.dispatch(f.prompt("one", { chatId: "a" }));
      const stored = async () => (await pool.query("SELECT state,revision::int FROM cloud_v2_chat_live WHERE workspace_id=$1 AND chat_id='a'", [f.workspace.id])).rows[0];
      const http = async (seq: number, chats: string[]) => {
        const response = await f.worker("activity", { idle: false, waiting: { seq, chats } }, { features: LIVE });
        expect(response.status).toBe(200);
        expect((await response.json() as { waiting?: number }).waiting).toBe(seq);
      };
      await http(1, ["a"]);
      expect((await stored()).state).toBe("waiting");
      await http(3, []);
      const confirmed = await stored();
      expect(confirmed.state).toBe("working");
      const binding = await relayBinding();
      expect(await relayStatements(() => f.cp.store.relayActivity(binding, true, { seq: 2, chats: ["a"] }))).toBe(1);
      expect(await stored()).toEqual(confirmed);
      expect(await waiting()).toEqual([["one", false]]);
      // The same set again is acknowledged without a write.
      await http(3, []);
      expect(await stored()).toEqual(confirmed);
    });

    it("takes the workspace before any turn, so a report and a batch completing two turns both commit", async () => {
      await live();
      await pool.query("UPDATE cloud_v2_workspaces SET state='running' WHERE id=$1", [f.workspace.id]);
      for (const reversed of [false, true]) {
        const a = await f.dispatch(f.prompt(undefined, { chatId: `a${reversed}` })), b = await f.dispatch(f.prompt(undefined, { chatId: `b${reversed}` }));
        await pool.query("UPDATE cloud_v2_prompt_outbox SET awaiting_input=true WHERE workspace_id=$1 AND user_message_id=$2", [f.workspace.id, b.input.userMessageId]);
        const [first, second] = reversed ? [b, a] : [a, b];
        let held!: () => void, release!: () => void;
        const holding = new Promise<void>(resolve => { held = resolve; }), released = new Promise<void>(resolve => { release = resolve; });
        const complete = (turn: typeof a, tx: Tx) => f.cp.store.prompts!.outcomeIn(tx, f.token, f.boot,
          { userMessageId: turn.input.userMessageId, dispatchId: turn.begin.dispatchId, state: "completed" });
        const batch = withSystemTx(pool, async tx => { await complete(first, tx); held(); await released; await complete(second, tx); });
        await holding;
        const report = f.worker("activity", { idle: true, waiting: { seq: reversed ? 2 : 1, chats: [`a${reversed}`] } }, { features: LIVE });
        await vi.waitFor(async () => expect((await pool.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type='Lock' AND datname=current_database()")).rows[0].n).toBeGreaterThan(0));
        release();
        await expect(batch).resolves.toBeUndefined();
        expect((await report).status).toBe(200);
        const { rows } = await pool.query("SELECT state FROM cloud_v2_prompt_outbox WHERE workspace_id=$1 AND user_message_id=ANY($2)", [f.workspace.id, [a.input.userMessageId, b.input.userMessageId]]);
        expect(rows.map(row => row.state)).toEqual(["completed", "completed"]);
      }
    });

    it("keeps an older workspace's kept servers while a turn waits for a person, even on reports without the set (D94)", async () => {
      await live();
      await pool.query("UPDATE cloud_v2_workspaces SET state='running' WHERE id=$1", [f.workspace.id]);
      await f.dispatch(f.prompt("one", { chatId: "a" }));
      // As in an older one-per-person workspace whose configuration left out a server a running turn keeps (D87).
      await pool.query("UPDATE cloud_v2_workspaces SET execution_mode='legacy' WHERE id=$1", [f.workspace.id]);
      const server = crypto.randomUUID();
      const keep = () => pool.query(`INSERT INTO cloud_v2_workspace_mcp_servers(workspace_id,delivered,kept) VALUES($1,'{}',ARRAY[$2::uuid])
        ON CONFLICT (workspace_id) DO UPDATE SET kept=EXCLUDED.kept`, [f.workspace.id, server]);
      const kept = async () => (await pool.query("SELECT kept::text[] AS kept FROM cloud_v2_workspace_mcp_servers WHERE workspace_id=$1", [f.workspace.id])).rows[0].kept;
      const report = async (body: Record<string, unknown>) => expect((await f.worker("activity", body, { features: LIVE })).status).toBe(200);
      await keep();
      await report({ idle: true, waiting: { seq: 1, chats: ["a"] } });
      expect(await kept()).toEqual([server]);
      // The pulse and repeats carry no set: the one recorded on this boot's turns still says it waits.
      await report({ idle: true });
      expect(await kept()).toEqual([server]);
      // Answered and finished: an empty set ends the exemption at once.
      await report({ idle: true, waiting: { seq: 2, chats: [] } });
      expect(await kept()).toEqual([]);
      await keep();
      await report({ idle: true });
      expect(await kept()).toEqual([]);
    });

    it("counts a relay report's extra read but not a concurrent read of the same workspace", async () => {
      const binding = await relayBinding();
      const report = () => f.cp.store.relayActivity(binding, true);
      const client = await pool.connect();
      const read = () => client.query("SELECT 1 FROM cloud_v2_workspaces WHERE id=$1", [f.workspace.id]);
      try {
        const [count] = await Promise.all([relayStatements(report), read()]);
        expect(count).toBe(1);
        expect(await relayStatements(async () => { await read(); return report(); })).toBe(2);
      } finally { client.release(); }
    });

    it("clears an older workspace's kept servers on the relay's idle report too, with the same waiting guard (D87, D94)", async () => {
      await live();
      await pool.query("UPDATE cloud_v2_workspaces SET state='running' WHERE id=$1", [f.workspace.id]);
      await f.dispatch(f.prompt(undefined, { chatId: "a" }));
      await pool.query("UPDATE cloud_v2_workspaces SET execution_mode='legacy' WHERE id=$1", [f.workspace.id]);
      const server = crypto.randomUUID();
      const keep = () => pool.query(`INSERT INTO cloud_v2_workspace_mcp_servers(workspace_id,delivered,kept) VALUES($1,'{}',ARRAY[$2::uuid])
        ON CONFLICT (workspace_id) DO UPDATE SET kept=EXCLUDED.kept`, [f.workspace.id, server]);
      const kept = async () => (await pool.query("SELECT kept::text[] AS kept FROM cloud_v2_workspace_mcp_servers WHERE workspace_id=$1", [f.workspace.id])).rows[0].kept;
      const binding = await relayBinding();
      await keep();
      // A turn waits for a person: neither the report naming it nor a later pulse without the set drops the server.
      expect(await relayStatements(() => f.cp.store.relayActivity(binding, true, { seq: 1, chats: ["a"] }))).toBe(1);
      expect(await kept()).toEqual([server]);
      expect(await relayStatements(() => f.cp.store.relayActivity(binding, true))).toBe(1);
      expect(await kept()).toEqual([server]);
      // A busy report never clears, and another boot's report changes nothing.
      expect(await f.cp.store.relayActivity(binding, false)).not.toBeNull();
      expect(await f.cp.store.relayActivity({ ...binding, bootId: crypto.randomUUID() }, true, { seq: 2, chats: [] })).toBeNull();
      expect(await kept()).toEqual([server]);
      // Answered and finished: an empty set clears at once, in the same one statement.
      expect(await relayStatements(() => f.cp.store.relayActivity(binding, true, { seq: 2, chats: [] }))).toBe(1);
      expect(await kept()).toEqual([]);
      // Nothing waits any more: the pulse clears a server kept since.
      await keep();
      expect(await relayStatements(() => f.cp.store.relayActivity(binding, true))).toBe(1);
      expect(await kept()).toEqual([]);
    });

    it("leaves a shared workspace's servers to its per-turn resolve on the relay's idle report", async () => {
      await live();
      await pool.query("UPDATE cloud_v2_workspaces SET state='running' WHERE id=$1", [f.workspace.id]);
      const { execution_mode: mode } = (await pool.query("SELECT execution_mode FROM cloud_v2_workspaces WHERE id=$1", [f.workspace.id])).rows[0];
      expect(mode).toBe("active");
      const server = crypto.randomUUID();
      await pool.query("INSERT INTO cloud_v2_workspace_mcp_servers(workspace_id,delivered,kept) VALUES($1,'{}',ARRAY[$2::uuid])", [f.workspace.id, server]);
      const binding = await relayBinding();
      expect(await f.cp.store.relayActivity(binding, true)).not.toBeNull();
      expect((await pool.query("SELECT kept::text[] AS kept FROM cloud_v2_workspace_mcp_servers WHERE workspace_id=$1", [f.workspace.id])).rows[0].kept).toEqual([server]);
    });

    it("folds the set into the relay's idle report, still one statement, and checks the same boot proof", async () => {
      await live();
      await pool.query("UPDATE cloud_v2_workspaces SET state='running' WHERE id=$1", [f.workspace.id]);
      await f.dispatch(f.prompt("one", { chatId: "a" }));
      const binding = await relayBinding();
      expect(await relayStatements(() => f.cp.store.relayActivity(binding, true, { seq: 1, chats: ["a"] }))).toBe(1);
      expect(await waiting()).toEqual([["one", true]]);
      expect(await f.cp.store.relayActivity({ ...binding, bootId: crypto.randomUUID() }, true, { seq: 2, chats: [] })).toBeNull();
      expect(await waiting()).toEqual([["one", true]]);
      expect(await f.cp.store.relayActivity(binding, false, { seq: 2, chats: [] })).not.toBeNull();
      expect(await waiting()).toEqual([["one", false]]);
    });
  });
});
