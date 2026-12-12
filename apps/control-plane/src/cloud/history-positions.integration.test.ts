import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { withSystemTx } from "../db.js";
import type { CloudV2MessageRow } from "./contract.js";
import { mirrorMessageDelta, mirrorMessageRange, mirrorMessageTail, type IndexedMessage } from "./history-cache.js";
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

  it("refuses positions the snapshot's count cannot hold rather than return them shifted", async () => {
    await bulk(1, 20);
    const current = await head();
    await mirror([row("next")]);
    await pool.query("UPDATE cloud_v2_history_cache SET message_count=0 WHERE workspace_id=$1 AND chat_id='chat'", [f.workspace.id]);
    await expect(since(current)).rejects.toMatchObject({ status: 503, code: "history_unavailable" });
  });
});
