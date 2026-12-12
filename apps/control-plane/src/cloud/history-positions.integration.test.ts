import { readdirSync, readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { withSystemTx } from "../db.js";
import type { CloudV2MessageRow } from "./contract.js";
import { readAccountStreamDelta } from "./account-stream-delta.js";
import { HISTORY_COUNT_CHECK_ROWS, mirrorMessageDelta, mirrorMessageRange, mirrorMessageTail, type IndexedMessage } from "./history-cache.js";
import { teamSharingFixture, type TeamSharingFixture } from "./team-sharing/test-fixture.js";

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
suite("history positions of a long chat, read from either end of the position index", () => {
  let pool: pg.Pool, f: TeamSharingFixture;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 5 }); });
  afterAll(async () => pool.end());
  beforeEach(async () => { f = await teamSharingFixture(pool); await mirror([]); });
  const row = (msgId: string, text = msgId, role = "assistant"): CloudV2MessageRow => ({ msgId, kind: "text", createdAt: 1,
    payload: JSON.stringify({ id: msgId, kind: "text", role, text, createdAt: 1 }) });
  const mirror = (rows: CloudV2MessageRow[]) => f.store.writeHistory(f.workspace.id, { chats: [{ id: "chat" }], messages: { chatId: "chat", rows } });
  const system = (sql: string, values: unknown[] = []) => withSystemTx(pool, async tx => {
    await tx.query("SELECT id FROM cloud_v2_workspaces WHERE id=$1 FOR UPDATE", [f.workspace.id]);
    await tx.query(sql, [f.workspace.id, ...values]);
  });
  const bulk = (from: number, to: number) => system(`INSERT INTO cloud_v2_messages(workspace_id,chat_id,msg_id,kind,payload,created_at_ms)
    SELECT $1,'chat','b'||lpad(n::text,6,'0'),'text',json_build_object('id','b'||n,'role',CASE WHEN n%7=0 THEN 'user' ELSE 'assistant' END,'text',n)::text,n
    FROM generate_series($2::int,$3::int) n`, [from, to]);
  /** Every row numbered in (ord,msg_id) order: the positions a client's dense index holds. */
  const oracle = async () => (await withSystemTx(pool, tx => tx.query<{ msg_id: string; kind: string; payload: string; created_at_ms: string }>(
    "SELECT msg_id,kind,payload,created_at_ms FROM cloud_v2_messages WHERE workspace_id=$1 AND chat_id='chat' ORDER BY ord,msg_id", [f.workspace.id])))
    .rows.map((each, index): IndexedMessage => ({ index, msgId: each.msg_id, kind: each.kind, payload: each.payload, createdAt: Number(each.created_at_ms) }));
  const range = (from: number, to: number) => withSystemTx(pool, tx => mirrorMessageRange(tx, f.workspace.id, "chat", from, to), { consistentRead: true });
  const tail = (count: number) => withSystemTx(pool, tx => mirrorMessageTail(tx, f.workspace.id, "chat", count), { consistentRead: true });
  const since = (revision: number, senders = false) => withSystemTx(pool, tx => mirrorMessageDelta(tx, f.workspace.id, "chat", revision, senders), { consistentRead: true });
  const head = async () => (await range(0, 0)).revision;
  /** What messages.since must return from `revision`: every row changed after it, at its current position. */
  async function expectedSince(revision: number) {
    const changed = new Set((await withSystemTx(pool, tx => tx.query<{ msg_id: string }>(
      "SELECT msg_id FROM cloud_v2_history_changes WHERE workspace_id=$1 AND chat_id='chat' AND revision>$2", [f.workspace.id, revision]))).rows.map(each => each.msg_id));
    return (await oracle()).filter(each => changed.has(each.msgId));
  }

  it("pages every boundary from the nearer end exactly as numbering every row does, with rows sharing an ord", async () => {
    await mirror([row("u0", "u0", "user")]);
    await bulk(1, 1200);
    // Rows that share an ord order by msg_id, at both ends of the chat and across a page boundary.
    for (const anchor of ["b000003", "b000600", "b001199"]) await system(`INSERT INTO cloud_v2_messages(workspace_id,chat_id,msg_id,kind,payload,created_at_ms,ord)
      OVERRIDING SYSTEM VALUE SELECT workspace_id,chat_id,msg_id||'-'||n,kind,payload,1,ord FROM cloud_v2_messages, generate_series(1,2) n
      WHERE workspace_id=$1 AND chat_id='chat' AND msg_id=$2`, [anchor]);
    const all = await oracle(), count = all.length;
    expect(count).toBe(1207);
    const middle = Math.floor(count / 2);
    const bounds: Array<[number, number]> = [[0, 0], [0, 1], [0, 500], [1, 6], [3, 5], [4, 7], [count - 1, count], [count - 500, count],
      [count - 7, count - 2], [count, count], [count + 3, count + 9], [count - 2, count + 40],
      // Equally far from both ends, and one row either side of that.
      [middle - 100, count - middle + 100], [middle - 101, count - middle + 100], [middle - 99, count - middle + 100], [598, 607]];
    for (const [from, to] of bounds) {
      const page = await range(from, to);
      const fromIndex = Math.min(from, count), toIndex = Math.min(to, count);
      expect(page, `range ${from}..${to}`).toMatchObject({ messageCount: count, fromIndex, toIndex });
      expect(page.rows, `range ${from}..${to}`).toEqual(all.slice(fromIndex, toIndex));
    }
    for (const limit of [1, 2, 3, 200, 500]) expect((await tail(limit)).rows, `tail ${limit}`).toEqual(all.slice(count - limit));
    // Through the Mac's HTTP route too.
    const response = await f.call(`/v1/cloud-v2/workspaces/${f.workspace.id}/history`, "POST",
      { op: "messages.range", params: { chatId: "chat", fromIndex: count - 300, toIndex: count - 100 } });
    expect(response.status).toBe(200);
    expect((await response.json()).result.rows).toEqual(all.slice(count - 300, count - 100));
  }, 60_000);

  it("answers messages.since with each changed row's current position, wherever in the chat it is", async () => {
    await mirror([row("u0", "u0", "user")]);
    await bulk(1, 2000);
    const revisions = [await head()];
    await mirror([row("tail-1"), row("tail-2", "tail-2", "user")]);
    revisions.push(await head());
    // A streaming update of the newest row, then edits of the oldest rows and one in the middle.
    await mirror([row("tail-2", "streamed", "user")]);
    revisions.push(await head());
    await mirror([row("u0", "edited", "user"), row("b000001", "edited"), row("b001000", "edited"), row("tail-3")]);
    revisions.push(await head());
    expect((await since(revisions[0]!)).resync).toBe(false);
    for (const from of revisions) for (const senders of [false, true]) {
      const delta = await since(from, senders);
      expect(delta, `since ${from}`).toMatchObject({ resync: false, fromRevision: from, revision: revisions.at(-1), messageCount: 2004 });
      if (delta.resync) continue;
      expect(delta.rows, `since ${from}`).toEqual(await expectedSince(from));
    }
    expect((await since(revisions[0]!)).rows.map(each => [each.index, each.msgId]))
      .toEqual([[0, "u0"], [1, "b000001"], [1000, "b001000"], [2001, "tail-1"], [2002, "tail-2"], [2003, "tail-3"]]);
  }, 60_000);

  it("answers a reader already at the latest revision with nothing, and one changed row with its position", async () => {
    await bulk(1, 300);
    const current = await head();
    expect(await since(current)).toEqual({ resync: false, fromRevision: current, revision: current, messageCount: 300, rows: [] });
    expect(await since(current, true)).toEqual({ resync: false, fromRevision: current, revision: current, messageCount: 300, rows: [], senders: {} });
    await mirror([row("next")]);
    expect(await since(current)).toEqual({ resync: false, fromRevision: current, revision: current + 1, messageCount: 301,
      rows: [{ index: 300, ...row("next") }] });
    expect(await since(current + 2)).toEqual({ resync: true, revision: current + 1, messageCount: 301 });
  });

  it("resyncs after a deletion, a row inserted before the newest, or more than 500 changes, then reads positions after the gap", async () => {
    await bulk(1, 1000);
    const start = await head();
    await system("DELETE FROM cloud_v2_messages WHERE workspace_id=$1 AND chat_id='chat' AND msg_id='b000500'");
    expect(await since(start)).toMatchObject({ resync: true, messageCount: 999 });
    const afterDelete = await head();
    await mirror([row("appended")]);
    const delta = await since(afterDelete);
    expect(delta).toMatchObject({ resync: false, messageCount: 1000, rows: [{ index: 999, msgId: "appended" }] });
    expect(delta.resync ? [] : delta.rows).toEqual(await expectedSince(afterDelete));
    // A row placed before the newest one shifts every later position.
    const beforeInsert = await head();
    await system(`INSERT INTO cloud_v2_messages(workspace_id,chat_id,msg_id,kind,payload,created_at_ms,ord) OVERRIDING SYSTEM VALUE
      SELECT workspace_id,chat_id,'early','text','{}',1,ord FROM cloud_v2_messages WHERE workspace_id=$1 AND chat_id='chat' AND msg_id='b000010'`);
    expect(await since(beforeInsert)).toMatchObject({ resync: true, messageCount: 1001 });
    const page = await range(0, 500), all = await oracle();
    expect(page.rows).toEqual(all.slice(0, 500));
    expect(all.findIndex(each => each.msgId === "early")).toBe(10);
    const beforeMany = await head();
    await bulk(2001, 2501);
    expect(await since(beforeMany)).toMatchObject({ resync: true, messageCount: 1502 });
    await bulk(3001, 3500);
    expect(await since(beforeMany + 1)).toMatchObject({ resync: false, rows: await expectedSince(beforeMany + 1) });
  }, 60_000);

  it("reads a 10,000-message chat's new row and its latest pages from the index near the end, not the whole chat", async () => {
    await bulk(1, 10_000);
    const current = await head();
    await mirror([row("next")]);
    // Other chats' rows, as a shared table holds: written without triggers (their counts are never read here).
    const owner = await pool.connect();
    try {
      await owner.query("BEGIN"); await owner.query("SET LOCAL session_replication_role=replica");
      await owner.query(`INSERT INTO cloud_v2_messages(workspace_id,chat_id,msg_id,kind,payload,created_at_ms)
        SELECT $1,'other-'||(n%50),'o'||n,'text','{}',1 FROM generate_series(1,100000) n`, [f.own.id]);
      await owner.query("COMMIT");
    } catch (error) { await owner.query("ROLLBACK"); throw error; }
    finally { owner.release(); }
    await pool.query("ANALYZE cloud_v2_messages");
    type Plan = { "Node Type": string; "Relation Name"?: string; "Actual Rows": number; "Actual Loops": number;
      "Rows Removed by Filter"?: number; "Rows Removed by Index Recheck"?: number; Plans?: Plan[] };
    /** The rows each scan of cloud_v2_messages visited in the read's statements containing `statement`, planned in the
     * read's own transaction (after its snapshot's settings). */
    async function visited(statement: string, read: (tx: Parameters<Parameters<typeof withSystemTx>[1]>[0]) => Promise<unknown>) {
      const plans: Plan[] = [];
      await withSystemTx(pool, async tx => {
        const query = tx.query.bind(tx);
        tx.query = (async (sql: string, values: unknown[]) => {
          if (sql.includes(statement)) plans.push((await query<{ "QUERY PLAN": [{ Plan: Plan }] }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, values)).rows[0]!["QUERY PLAN"][0].Plan);
          return query(sql, values);
        }) as typeof tx.query;
        try { await read(tx); } finally { tx.query = query; }
      }, { consistentRead: true });
      const found: Array<[string, number]> = [];
      const walk = (node: Plan) => {
        if (node["Relation Name"] === "cloud_v2_messages") found.push([node["Node Type"], node["Actual Loops"] *
          (node["Actual Rows"] + (node["Rows Removed by Filter"] ?? 0) + (node["Rows Removed by Index Recheck"] ?? 0))]);
        node.Plans?.forEach(walk);
      };
      plans.forEach(walk);
      expect(found.length).toBeGreaterThan(0);
      return found;
    }
    // The changed row by its key, then the index from the end back to it. (The snapshot's fallback count never runs.)
    for (const [node, rows] of await visited("row_number()", tx => mirrorMessageDelta(tx, f.workspace.id, "chat", current)))
      expect(rows, node).toBeLessThanOrEqual(1);
    // A page scrolled back from the end: 400 keys from the end, then the 200 rows between its first and last key (an
    // incremental sort on the ord index may look one row ahead), never the chat's 10,001 rows.
    for (const [node, rows] of await visited("WITH k AS", tx => mirrorMessageRange(tx, f.workspace.id, "chat", 9_601, 9_801)))
      expect(rows, node).toBeLessThanOrEqual(401);
  }, 60_000);

  const refused = { status: 503, code: "history_unavailable" };
  const miscount = (by: number) => pool.query("UPDATE cloud_v2_history_cache SET message_count=message_count+$2 WHERE workspace_id=$1 AND chat_id='chat'",
    [f.workspace.id, by]);
  const history = (op: string, params: object) => f.call(`/v1/cloud-v2/workspaces/${f.workspace.id}/history`, "POST", { op, params: { chatId: "chat", ...params } });

  it.each([-1, 1, -21])("refuses every read of a short chat whose stored count is off by %i, rather than shift its positions", async by => {
    await bulk(1, 20);
    const current = await head();
    await mirror([row("next")]);
    await miscount(by);
    for (const read of [() => range(0, 0), () => range(0, 5), () => range(16, 21), () => range(0, 500), () => tail(1), () => tail(5), () => tail(200),
      () => since(current), () => since(current, true)]) await expect(read()).rejects.toMatchObject(refused);
    for (const [op, params] of [["messages.range", { fromIndex: 16, toIndex: 21 }], ["messages.since", { revision: current }]] as const) {
      const response = await history(op, params);
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ error: { code: "history_unavailable" } });
    }
    expect(await readAccountStreamDelta(pool, f.workspace.id, "chat", current, false)).toBeNull();
    await miscount(-by);
    expect((await tail(1)).rows).toMatchObject([{ index: 20, msgId: "next" }]);
  });

  it.each([1, 101])("refuses a chat at the checked size whose stored count is %i too many, rather than count it as a long chat", async by => {
    await bulk(1, HISTORY_COUNT_CHECK_ROWS - 1);
    const current = await head();
    await mirror([row("next")]);
    // The chat's rows are checked, not its stored count: the stored count alone would put it past the check.
    await miscount(by);
    for (const read of [() => range(0, 0), () => tail(1), () => tail(200), () => since(current)]) await expect(read()).rejects.toMatchObject(refused);
    expect(await readAccountStreamDelta(pool, f.workspace.id, "chat", current, false)).toBeNull();
    await miscount(-by);
    expect((await tail(1)).rows).toMatchObject([{ index: HISTORY_COUNT_CHECK_ROWS - 1, msgId: "next" }]);
  }, 60_000);

  it("refuses a long chat's reads that reach past its stored count, from either end", async () => {
    await bulk(1, HISTORY_COUNT_CHECK_ROWS + 200);
    const count = HISTORY_COUNT_CHECK_ROWS + 200, current = await head();
    await mirror([row("b000001", "edited")]);
    // One too many: a page running to the stored end comes up short.
    await miscount(1);
    await expect(range(0, count + 1)).rejects.toMatchObject(refused);
    await expect(range(count - 499, count + 1)).resolves.toMatchObject({ rows: expect.any(Array) });
    // One too few: the edited first row would sit before the chat's start.
    await miscount(-2);
    await expect(since(current)).rejects.toMatchObject(refused);
    expect(await readAccountStreamDelta(pool, f.workspace.id, "chat", current, false)).toBeNull();
  }, 60_000);

  it("reads the same rows and positions without the position index, only slower", async () => {
    await mirror([row("u0", "u0", "user")]);
    await bulk(1, 1200);
    const current = await head();
    await mirror([row("b000600", "edited"), row("tail")]);
    await pool.query("DROP INDEX cloud_v2_messages_position");
    try {
      const all = await oracle(), count = all.length;
      for (const [from, to] of [[0, 5], [598, 607], [count - 300, count - 100], [count - 1, count]] as const)
        expect((await range(from, to)).rows).toEqual(all.slice(from, to));
      expect((await tail(200)).rows).toEqual(all.slice(count - 200));
      const delta = await since(current);
      expect(delta.resync ? [] : delta.rows.map(each => [each.index, each.msgId])).toEqual([[600, "b000600"], [1201, "tail"]]);
    } finally { await pool.query("CREATE INDEX cloud_v2_messages_position ON cloud_v2_messages (workspace_id, chat_id, ord, msg_id)"); }
  }, 60_000);

  describe("the migration that adds the position index", () => {
    const definition = "CREATE INDEX cloud_v2_messages_position ON public.cloud_v2_messages USING btree (workspace_id, chat_id, ord, msg_id)";
    const directory = new URL("../../migrations/", import.meta.url);
    const migration = readFileSync(new URL(readdirSync(directory).find(name => name.endsWith("_cloud_v2_message_positions.sql"))!, directory), "utf8");
    /** Runs `before` and then the migration in one transaction, as the runner does, and rolls both back. `started`
     * receives the applying session's PID just before the migration runs. */
    const apply = async (before: string[] = [], started?: (pid: number) => void) => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        for (const statement of before) await client.query(statement);
        started?.((await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid);
        await client.query(migration);
        return (await client.query<{ definition: string | null }>("SELECT pg_get_indexdef(to_regclass('cloud_v2_messages_position')) AS definition")).rows[0]!.definition;
      } finally { await client.query("ROLLBACK"); client.release(); }
    };
    const refusal = (message: RegExp) => expect.objectContaining({ code: "55000", message: expect.stringMatching(message),
      hint: expect.stringContaining("CREATE INDEX CONCURRENTLY IF NOT EXISTS cloud_v2_messages_position ON cloud_v2_messages (workspace_id, chat_id, ord, msg_id)") });
    // Rows the size check counts; their history triggers play no part in it.
    const rows = (count: number) => `SET LOCAL session_replication_role = replica; INSERT INTO cloud_v2_messages(workspace_id,chat_id,msg_id,kind,payload,created_at_ms)
      SELECT '${f.workspace.id}','chat','b'||n,'text','{}',n FROM generate_series(1,${count}) n; SET LOCAL session_replication_role = origin`;
    const system = "SELECT set_config('app.system','on',true)";

    it("leaves an index built beforehand in place", async () => {
      const oid = (await pool.query("SELECT 'cloud_v2_messages_position'::regclass::oid AS oid")).rows[0].oid;
      expect(await apply()).toBe(definition);
      expect((await pool.query("SELECT 'cloud_v2_messages_position'::regclass::oid AS oid")).rows[0].oid).toBe(oid);
    });

    it("builds the index on a table of up to 50,000 rows, and refuses a larger one, naming the concurrent build", async () => {
      expect(await apply(["DROP INDEX cloud_v2_messages_position", system, rows(50_000)])).toBe(definition);
      await expect(apply(["DROP INDEX cloud_v2_messages_position", system, rows(50_001)])).rejects.toEqual(refusal(/more than 50,000 rows/));
    }, 60_000);

    /** Running out of time or being cancelled says so, apart from a table too large or a wrong index. */
    const contended = expect.objectContaining({ code: "55P03", message: expect.stringMatching(/within 4 s, or was cancelled/),
      hint: expect.stringMatching(/another transaction's lock.*CREATE INDEX CONCURRENTLY IF NOT EXISTS cloud_v2_messages_position/) });

    it.each([["outlasts the size check", false], ["is cancelled while waiting", true]])(
      "refuses as contention when another session's lock %s", async (_name, cancel) => {
      await pool.query("DROP INDEX cloud_v2_messages_position");
      const blocker = await pool.connect();
      let applying: Promise<unknown> | undefined;
      try {
        await blocker.query("BEGIN; LOCK TABLE cloud_v2_messages IN ACCESS EXCLUSIVE MODE");
        const blockerPid = (await blocker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
        let pid: number | undefined, began = 0;
        applying = apply([], started => { pid = started; began = Date.now(); }).catch((error: unknown) => error);
        // The migration's own session, and nothing else, waits on this test's blocker.
        await vi.waitFor(async () => {
          expect(pid).toBeDefined();
          expect((await pool.query<{ blockers: number[] }>("SELECT pg_blocking_pids($1) AS blockers", [pid])).rows[0]!.blockers).toEqual([blockerPid]);
        }, { timeout: 3_000, interval: 20 });
        if (cancel) {
          expect((await pool.query<{ cancelled: boolean }>("SELECT pg_cancel_backend($1) AS cancelled", [pid])).rows[0]!.cancelled).toBe(true);
          expect(Date.now() - began).toBeLessThan(4_000);
        }
        expect(await applying).toEqual(contended);
        // Cancelled well before the migration's own 4 s, or failed at it.
        if (cancel) expect(Date.now() - began).toBeLessThan(3_500);
        else expect(Date.now() - began).toBeGreaterThanOrEqual(3_900);
      } finally {
        await applying;
        await blocker.query("ROLLBACK"); blocker.release();
        await pool.query("CREATE INDEX IF NOT EXISTS cloud_v2_messages_position ON cloud_v2_messages (workspace_id, chat_id, ord, msg_id)");
      }
    }, 30_000);

    it.each([
      ["another column order", "(workspace_id, chat_id, msg_id, ord)"], ["fewer columns", "(workspace_id, chat_id, ord)"],
      ["a descending column", "(workspace_id, chat_id, ord DESC, msg_id)"], ["a predicate", "(workspace_id, chat_id, ord, msg_id) WHERE ord > 0"],
      ["an included column", "(workspace_id, chat_id, ord, msg_id) INCLUDE (kind)"], ["another table", null],
    ])("refuses an index of the same name with %s", async (_name, key) => {
      const create = key ? `CREATE INDEX cloud_v2_messages_position ON cloud_v2_messages ${key}`
        : "CREATE INDEX cloud_v2_messages_position ON cloud_v2_history_changes (workspace_id, chat_id, msg_id)";
      await expect(apply(["DROP INDEX cloud_v2_messages_position", create])).rejects.toEqual(refusal(/invalid or not CREATE INDEX/));
    });

    it("refuses one a failed concurrent build left invalid", async () => {
      await expect(apply(["UPDATE pg_index SET indisvalid=false WHERE indexrelid='cloud_v2_messages_position'::regclass"]))
        .rejects.toEqual(refusal(/invalid or not CREATE INDEX/));
    });
  });
});
