import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withSystemTx, type Tx } from "../db.js";
import type { CloudV2MessageRow } from "./contract.js";
import { mirrorMessageTail } from "./history-cache.js";
import { teamSharingFixture, type TeamSharingFixture } from "./team-sharing/test-fixture.js";

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
suite("a cold chat cache's latest page in one read (CLOUD_V2_HISTORY_TAIL_RANGE)", () => {
  let pool: pg.Pool;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 5 }); });
  afterAll(async () => pool.end());
  const row = (msgId: string, role = "assistant"): CloudV2MessageRow => ({ msgId, kind: "text", createdAt: 1,
    payload: JSON.stringify({ id: msgId, kind: "text", role, text: msgId, createdAt: 1 }) });
  const rows = (count: number) => Array.from({ length: count }, (_, i) => row(`m${i}`, i % 4 === 0 ? "user" : "assistant"));
  function client(f: TeamSharingFixture) {
    const path = `/v1/cloud-v2/workspaces/${f.workspace.id}/history`;
    /** The team route (a viewer, opted in) and the creator's own route (not opted in). */
    const call = async (params: object, team = true) => {
      const response = await f.call(path, "POST", { op: "messages.range", params: { chatId: "chat", ...params } }, team ? f.viewer : f.creator, team);
      const text = await response.text();
      return { status: response.status, text, body: JSON.parse(text) };
    };
    const mirror = (messages: CloudV2MessageRow[]) => f.store.writeHistory(f.workspace.id,
      { chats: [{ id: "chat" }], messages: { chatId: "chat", rows: messages, historyState: { revision: 3 }, replace: true } });
    return { call, mirror };
  }

  it("answers the same page a probe and a page read do, on the team route and the creator's own route, and says so", async () => {
    const f = await teamSharingFixture(pool, { historyTailRange: true }), c = client(f);
    await c.mirror(rows(30));
    for (const team of [true, false]) for (const limit of [1, 5, 29, 30, 500]) {
      const tail = await c.call({ tail: limit }, team);
      expect(tail.status).toBe(200);
      const probe = await c.call({ fromIndex: 0, toIndex: 0 }, team);
      const count = probe.body.result.messageCount, from = Math.max(0, count - limit);
      const page = await c.call({ fromIndex: from, toIndex: count }, team);
      expect(tail.text).toBe(page.text);
      expect(tail.body.result).toMatchObject({ revision: probe.body.result.revision, messageCount: 30, fromIndex: from, toIndex: 30,
        historyState: { revision: 3 } });
      expect(tail.body.result.rows.map((each: { msgId: string }) => each.msgId)).toEqual(rows(30).slice(from).map(each => each.msgId));
      expect(tail.body.historyTail).toBe(1);
      expect(tail.body.workspace).toEqual({ id: f.workspace.id, organizationId: f.organizationId });
    }
    expect((await c.call({ tail: 1 })).body.result.turnOpening).toMatchObject({ msgId: "m28" });
  });

  it.each([true, false])("returns the original request when the page starts with a follow-up (team %s)", async team => {
    const c = client(await teamSharingFixture(pool, { historyTailRange: true }));
    const opening = row("opening", "user");
    const steer = (id: string) => ({ ...row(id, "user"), payload: JSON.stringify({ role: "user", text: id, steeredTurnId: opening.msgId }) });
    await c.mirror([row("previous", "user"), opening, steer("first"), steer("second"), row("answer")]);
    for (const params of [{ tail: 2 }, { fromIndex: 3, toIndex: 5 }]) {
      const page = await c.call(params, team);
      expect(page.status).toBe(200);
      expect(page.body.result.turnOpening).toEqual(opening);
      expect(page.body.result.rows).toEqual([{ index: 3, ...steer("second") }, { index: 4, ...row("answer") }]);
      if (team) expect(page.body.result.senders).toEqual({ opening: null, second: null });
      else expect(page.body.result).not.toHaveProperty("senders");
    }
    expect((await c.call({ tail: 4 }, team)).body.result).not.toHaveProperty("turnOpening");
  });

  it("orders rows that share an ord exactly as the ascending page does, across the tail's first row", async () => {
    const f = await teamSharingFixture(pool, { historyTailRange: true }), c = client(f);
    await c.mirror(rows(6));
    await withSystemTx(pool, tx => tx.query(`INSERT INTO cloud_v2_messages(workspace_id,chat_id,msg_id,kind,payload,created_at_ms,ord)
      OVERRIDING SYSTEM VALUE SELECT workspace_id,chat_id,'m3-'||n,kind,payload,1,ord FROM cloud_v2_messages, generate_series(1,3) n
      WHERE workspace_id=$1 AND chat_id='chat' AND msg_id='m3'`, [f.workspace.id]));
    for (const limit of [1, 3, 4, 5, 6, 7, 9, 200]) {
      const tail = await c.call({ tail: limit });
      const count = (await c.call({ fromIndex: 0, toIndex: 0 })).body.result.messageCount;
      expect(count).toBe(9);
      expect(tail.text).toBe((await c.call({ fromIndex: Math.max(0, count - limit), toIndex: count })).text);
    }
  });

  it("answers an empty chat and a missing one as a range does", async () => {
    const f = await teamSharingFixture(pool, { historyTailRange: true }), c = client(f);
    await c.mirror([]);
    expect((await c.call({ tail: 200 })).body.result).toMatchObject({ messageCount: 0, fromIndex: 0, toIndex: 0, rows: [] });
    for (const params of [{ tail: 200 }, { fromIndex: 0, toIndex: 0 }]) {
      const missing = await f.call(`/v1/cloud-v2/workspaces/${f.workspace.id}/history`, "POST",
        { op: "messages.range", params: { chatId: "missing", ...params } });
      expect(missing.status).toBe(404);
      expect(await missing.json()).toMatchObject({ error: { code: "chat_not_found" } });
    }
  });

  it("reads count and rows from one snapshot while the chat grows", async () => {
    const f = await teamSharingFixture(pool, { historyTailRange: true }), c = client(f);
    const all = rows(60);
    await f.store.writeHistory(f.workspace.id, { chats: [{ id: "chat" }], messages: { chatId: "chat", rows: all.slice(0, 10) } });
    const writes = (async () => {
      for (let i = 10; i < 60; i += 5) await f.store.writeHistory(f.workspace.id, { chats: [{ id: "chat" }], messages: { chatId: "chat", rows: all.slice(i, i + 5) } });
    })();
    const reads = Array.from({ length: 20 }, () => c.call({ tail: 7 }));
    await writes;
    for (const { status, body: { result } } of await Promise.all(reads)) {
      expect(status).toBe(200);
      expect(result.toIndex).toBe(result.messageCount);
      expect(result.rows.map((each: { msgId: string }) => each.msgId)).toEqual(all.slice(result.messageCount - 7, result.messageCount).map(each => each.msgId));
    }
  });

  it("reads only the tail's rows of a long chat, through an index on ord", async () => {
    const f = await teamSharingFixture(pool, { historyTailRange: true }), c = client(f);
    await c.mirror(rows(1));
    const bulk = (workspaceId: string, chatId: string, count: number) => (tx: Tx) => tx.query(`INSERT INTO cloud_v2_messages(workspace_id,chat_id,msg_id,kind,payload,created_at_ms)
      SELECT $1,$2,'bulk-'||lpad(n::text,6,'0'),'text',json_build_object('role','assistant','text',n)::text,1 FROM generate_series(1,$3) n`, [workspaceId, chatId, count]);
    await withSystemTx(pool, bulk(f.workspace.id, "chat", 5000));
    // Other chats' rows, as a shared table holds: written without triggers (their counts are never read here).
    const owner = await pool.connect();
    try {
      await owner.query("BEGIN"); await owner.query("SET LOCAL session_replication_role=replica");
      await bulk(f.own.id, "other", 100_000)(owner as unknown as Tx); await owner.query("COMMIT");
    } catch (error) { await owner.query("ROLLBACK"); throw error; }
    finally { owner.release(); }
    await pool.query("ANALYZE cloud_v2_messages");
    type Plan = { "Node Type": string; "Relation Name"?: string; "Index Name"?: string; "Actual Rows": number; Plans?: Plan[] };
    // The page read comes first; a turn-opening read may follow it. It is planned in the read's own transaction.
    const plans: Plan[] = [];
    const reply = await withSystemTx(pool, async tx => {
      const query = tx.query.bind(tx);
      tx.query = (async (sql: string, values: unknown[]) => {
        if (sql.includes("WITH k AS (SELECT ord,msg_id FROM cloud_v2_messages") && !plans.length)
          plans.push((await query<{ "QUERY PLAN": [{ Plan: Plan }] }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, values)).rows[0]!["QUERY PLAN"][0].Plan);
        return query(sql, values);
      }) as typeof tx.query;
      try { return await mirrorMessageTail(tx, f.workspace.id, "chat", 200); }
      finally { tx.query = query; }
    }, { consistentRead: true });
    expect(reply).toMatchObject({ messageCount: 5001, fromIndex: 4801, toIndex: 5001 });
    expect(reply.rows.map(each => each.msgId)).toEqual(Array.from({ length: 200 }, (_, i) => `bulk-${String(4801 + i).padStart(6, "0")}`));
    const scans: Plan[] = [];
    const walk = (node: Plan) => { if (node["Relation Name"] === "cloud_v2_messages") scans.push(node); node.Plans?.forEach(walk); };
    expect(plans).toHaveLength(1);
    walk(plans[0]!);
    expect(scans.length).toBeGreaterThan(0);
    for (const scan of scans) {
      expect(scan["Node Type"]).toMatch(/^Index (Only )?Scan$/);
      expect(["cloud_v2_messages_order", "cloud_v2_messages_position"]).toContain(scan["Index Name"]);
      expect(scan["Actual Rows"]).toBeLessThanOrEqual(201); // An incremental sort on the ord index may look one row ahead.
    }
  }, 60_000);

  it("refuses the option as an invalid range while it is off, and never advertises it", async () => {
    const f = await teamSharingFixture(pool), c = client(f);
    await c.mirror(rows(3));
    for (const team of [true, false]) {
      const refused = await c.call({ tail: 2 }, team);
      expect(refused.status).toBe(400);
      expect(refused.body).toMatchObject({ error: { code: "invalid_request" } });
      const page = await c.call({ fromIndex: 1, toIndex: 3 }, team);
      expect(page.status).toBe(200);
      expect(page.body).not.toHaveProperty("historyTail");
    }
  });
});
