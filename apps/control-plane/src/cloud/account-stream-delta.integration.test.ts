import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { withSystemTx } from "../db.js";
import { readAccountStreamDelta } from "./account-stream-delta.js";
import { mirrorMessageDelta } from "./history-cache.js";
import { teamSharingFixture, type TeamSharingFixture } from "./team-sharing/test-fixture.js";

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
type Protocol = { parseAccountStreamServerFrame(text: string): { ok: boolean; frame?: { delta: unknown } } };

suite("account stream delta read: one statement answering as messages.since does", () => {
  let pool: pg.Pool, f: TeamSharingFixture, protocol: Protocol;
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 });
    const root = new URL(process.env.CLOUD_API_TEST_PROTOCOL_ROOT ?? "../../../../packages/protocol/src/", import.meta.url);
    protocol = await import(new URL("cloud-v2-account-stream.ts", root).href);
  });
  afterAll(async () => pool.end());
  beforeEach(async () => { f = await teamSharingFixture(pool); });
  const system = async (sql: string, values: unknown[]) => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.system','on',true),set_config('app.cloud_execution_protocol','1',true)");
      await client.query(sql, values);
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
  };
  const since = (chatId: string, from: number, senders: boolean) =>
    withSystemTx(pool, tx => mirrorMessageDelta(tx, f.workspace.id, chatId, from, senders), { consistentRead: true });
  const chat = `chat 'quoted' \\ ${"é"}`;

  it("returns the messages.since reply for every revision of a chat, with and without senders, as the client's parser reads it", async () => {
    await system("INSERT INTO cloud_v2_chats(workspace_id,chat_id,row) VALUES($1,$2,'{}')", [f.workspace.id, chat]);
    await system(`INSERT INTO cloud_v2_messages(workspace_id,chat_id,msg_id,kind,payload,created_at_ms) VALUES
      ($1,$2,'u1','text','{"role":"user"}',1),($1,$2,'a1','text','{"role":"assistant"}',2)`, [f.workspace.id, chat]);
    await system("INSERT INTO cloud_v2_prompt_chats(workspace_id,chat_id) VALUES($1,$2)", [f.workspace.id, chat]);
    await system(`INSERT INTO cloud_v2_prompt_outbox(workspace_id,chat_id,user_message_id,creator_user_id,sequence,epoch,access_epoch,payload_hash,payload_bytes,receipt)
      VALUES($1,$2,'u1',$3,1,1,1,repeat('0',64),1,'{}'::jsonb)`, [f.workspace.id, chat, f.creator.id]);
    await system(`INSERT INTO cloud_v2_messages(workspace_id,chat_id,msg_id,kind,payload,created_at_ms) VALUES ($1,$2,'u2','text','{"role":"user"}',3)`, [f.workspace.id, chat]);
    // A row with an empty kind, and a user row whose ID is an object's prototype key, both named by a receipt.
    await system(`INSERT INTO cloud_v2_messages(workspace_id,chat_id,msg_id,kind,payload,created_at_ms) VALUES
      ($1,$2,'__proto__','text','{"role":"user"}',4),($1,$2,'e1','','',5)`, [f.workspace.id, chat]);
    await system(`INSERT INTO cloud_v2_prompt_outbox(workspace_id,chat_id,user_message_id,creator_user_id,sequence,epoch,access_epoch,payload_hash,payload_bytes,receipt)
      VALUES($1,$2,'__proto__',$3,2,1,1,repeat('0',64),1,'{}'::jsonb)`, [f.workspace.id, chat, f.creator.id]);
    await system(`UPDATE cloud_v2_messages SET payload='{"role":"assistant","text":"edited"}' WHERE workspace_id=$1 AND chat_id=$2 AND msg_id='a1'`, [f.workspace.id, chat]);
    const head = (await since(chat, 0, false)).revision;
    expect(head).toBeGreaterThanOrEqual(3);
    let answered = 0, named = 0;
    for (const senders of [false, true]) for (let from = 0; from < head; from++) {
      const expected = await since(chat, from, senders);
      const actual = await readAccountStreamDelta(pool, f.workspace.id, chat, from, senders);
      expect(actual, `from ${from} senders ${senders}`).toEqual(expected.resync ? null : expected);
      if (actual && typeof actual === "object") {
        // The HTTP body's JSON, read by the client's parser, is the delta frame's JSON read the same way.
        const parse = (delta: unknown) => protocol.parseAccountStreamServerFrame(JSON.stringify({ type: "delta", workspaceId: f.workspace.id, chatId: chat,
          organizationId: f.organizationId, delta }));
        const http = parse(expected), sent = parse(actual);
        expect(sent.ok, `parse from ${from} senders ${senders}`).toBe(true);
        expect(sent).toEqual(http);
        expect(JSON.stringify(sent.frame?.delta)).toBe(JSON.stringify(http.frame?.delta));
        if (senders && (expected as { senders?: object }).senders && Object.hasOwn((expected as { senders: object }).senders, "__proto__"))
          expect(Object.keys((sent.frame!.delta as { senders: object }).senders)).toContain("__proto__");
      }
      if (actual) answered++;
      if (actual?.senders && "u1" in actual.senders) { expect(actual.senders.u1).toEqual({ userId: f.creator.id }); named++; }
    }
    expect(answered).toBeGreaterThanOrEqual(6);
    expect(named).toBeGreaterThan(0);
  });

  it("answers null where messages.since resyncs or finds no chat", async () => {
    await system("INSERT INTO cloud_v2_chats(workspace_id,chat_id,row) VALUES($1,'a','{}')", [f.workspace.id]);
    await system(`INSERT INTO cloud_v2_messages(workspace_id,chat_id,msg_id,kind,payload,created_at_ms) VALUES($1,'a','m1','text','{}',1)`, [f.workspace.id]);
    const head = (await since("a", 0, false)).revision;
    expect(await readAccountStreamDelta(pool, f.workspace.id, "a", head + 1, false)).toBeNull();
    expect(await readAccountStreamDelta(pool, f.workspace.id, "missing", 0, false)).toBeNull();
    const values = Array.from({ length: 501 }, (_, index) => `($1,'a','b${index}','text','{}',1)`).join(",");
    await system(`INSERT INTO cloud_v2_messages(workspace_id,chat_id,msg_id,kind,payload,created_at_ms) VALUES ${values}`, [f.workspace.id]);
    expect((await since("a", head, false)).resync).toBe(true);
    expect(await readAccountStreamDelta(pool, f.workspace.id, "a", head, false)).toBeNull();
  });

  it("M6: answers too large from the changed rows' payload bytes, before aggregating any payload", async () => {
    await system("INSERT INTO cloud_v2_chats(workspace_id,chat_id,row) VALUES($1,'a','{}')", [f.workspace.id]);
    await system(`INSERT INTO cloud_v2_messages(workspace_id,chat_id,msg_id,kind,payload,created_at_ms) VALUES($1,'a','m1','text','{}',1)`, [f.workspace.id]);
    const from = (await since("a", 0, false)).revision;
    await system(`INSERT INTO cloud_v2_messages(workspace_id,chat_id,msg_id,kind,payload,created_at_ms) VALUES($1,'a','big','text',repeat('x',192*1024),2)`, [f.workspace.id]);
    expect((await since("a", from, false)).resync).toBe(false);
    const query = vi.spyOn(pg.Client.prototype, "query");
    let answer: unknown, bytes = 0;
    try {
      answer = await readAccountStreamDelta(pool, f.workspace.id, "a", from, true);
      bytes = JSON.stringify(await query.mock.results[0]!.value).length;
    } finally { query.mockRestore(); }
    expect(answer).toBe("too_large");
    // Column descriptions of every transaction setting count too, so this bound sits just above them and far below the 192 KiB.
    expect(bytes).toBeLessThan(9 * 1024);
  });

  it("is one statement on one connection, with no authentication or access read", async () => {
    await system("INSERT INTO cloud_v2_chats(workspace_id,chat_id,row) VALUES($1,'a','{}')", [f.workspace.id]);
    await system(`INSERT INTO cloud_v2_messages(workspace_id,chat_id,msg_id,kind,payload,created_at_ms) VALUES($1,'a','m1','text','{}',1)`, [f.workspace.id]);
    const from = (await since("a", 0, false)).revision - 1;
    const connect = vi.spyOn(pool, "connect"), query = vi.spyOn(pg.Client.prototype, "query");
    let counts: number[] = [], text = "";
    try {
      expect(await readAccountStreamDelta(pool, f.workspace.id, "a", from, true)).toMatchObject({ fromRevision: from, rows: [{ msgId: "m1" }] });
      counts = [connect.mock.calls.length, query.mock.calls.length]; text = String(query.mock.calls[0]?.[0] ?? "");
    } finally { query.mockRestore(); connect.mockRestore(); }
    // One connection and one simple-protocol batch: BEGIN, role, context, the statement, COMMIT.
    expect(counts).toEqual([1, 1]);
    expect(text).toMatch(/^BEGIN; SET LOCAL statement_timeout = 1500; .*cloud_v2_history_changes.*\n; COMMIT$/s);
    expect(text).not.toMatch(/auth_sessions|organization_members|user_identities/);
  });

  it("keys every chat-scoped scan on (workspace_id, chat_id), so a long chat costs only its own rows", async () => {
    await system("INSERT INTO cloud_v2_chats(workspace_id,chat_id,row) VALUES($1,'a','{}')", [f.workspace.id]);
    await system(`INSERT INTO cloud_v2_messages(workspace_id,chat_id,msg_id,kind,payload,created_at_ms) VALUES($1,'a','m1','text','{}',1)`, [f.workspace.id]);
    const from = (await since("a", 0, false)).revision - 1;
    const query = vi.spyOn(pg.Client.prototype, "query");
    let text = "";
    try { await readAccountStreamDelta(pool, f.workspace.id, "a", from, true); text = String(query.mock.calls[0]?.[0] ?? ""); }
    finally { query.mockRestore(); }
    const statement = text.slice(text.indexOf("WITH s AS"), text.lastIndexOf("\n; COMMIT"));
    const client = await pool.connect();
    const conditions: string[] = [];
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.system','on',true)");
      await client.query("SET LOCAL enable_seqscan=off");
      const plan = (await client.query(`EXPLAIN (FORMAT JSON) ${statement}`)).rows[0]["QUERY PLAN"];
      const walk = (node: Record<string, unknown>) => {
        if (typeof node["Relation Name"] === "string" && /^cloud_v2_(messages|history_changes|chats|history_cache|prompt_outbox)$/.test(node["Relation Name"]))
          conditions.push(`${node["Relation Name"]}: ${String(node["Index Cond"] ?? node["Recheck Cond"] ?? "")} | ${String(node["Filter"] ?? "")}`);
        for (const child of (node["Plans"] as Array<Record<string, unknown>> | undefined) ?? []) walk(child);
      };
      walk(plan[0].Plan);
    } finally { await client.query("ROLLBACK"); client.release(); }
    expect(conditions.length).toBeGreaterThanOrEqual(5);
    // The outbox is keyed (workspace_id, user_message_id) and joined per row; every other scan names the chat in its key.
    for (const condition of conditions.filter(value => !value.startsWith("cloud_v2_prompt_outbox"))) {
      expect(condition.split(" | ")[0], condition).toMatch(/chat_id = /);
    }
  });
});
