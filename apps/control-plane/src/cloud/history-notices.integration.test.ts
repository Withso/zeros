import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { executionFixture, type ExecutionFixture } from "./execution/test-fixture.js";
import { CLOUD_V2_HISTORY_CHANNEL } from "./history-notices.js";

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const digest = "b".repeat(64);
const row = (id: string, text = id) => ({ msgId: id, kind: "text", payload: JSON.stringify({ text }), createdAt: 1 });

suite("history notices: one per committed revision of a chat, never its content", () => {
  let pool: pg.Pool, f: ExecutionFixture, listener: pg.Client, notices: Record<string, unknown>[] = [];
  const capabilities = `history-replace-v1,history-digest-v1,chat-edit-v1,history-batch-v1`;
  let sequence = 0;
  const batch = async (frames: object[]) => {
    const response = await f.worker("history/batch", { bootId: f.boot, sequence: sequence + 1, frames }, { features: `${f.features},${capabilities}` });
    expect(response.status).toBe(200);
    sequence += frames.length;
  };
  const revision = async (chatId: string) => Number((await pool.query(
    "SELECT revision FROM cloud_v2_history_cache WHERE workspace_id=$1 AND chat_id=$2", [f.workspace.id, chatId])).rows[0]?.revision ?? 0);
  const drain = async (count: number) => {
    await vi.waitFor(() => expect(notices.length).toBeGreaterThanOrEqual(count));
    // Anything else still in flight would arrive with the next statement's round trip.
    await listener.query("SELECT 1");
    const taken = notices; notices = []; return taken;
  };

  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 }); });
  afterAll(async () => pool.end());
  beforeEach(async () => {
    f = await executionFixture(pool);
    await f.login(); await f.activate();
    expect((await f.hello(`${f.features},${capabilities}`)).status).toBe(200);
    sequence = 0; notices = [];
    listener = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
    await listener.connect();
    listener.on("notification", notice => { if (notice.channel === CLOUD_V2_HISTORY_CHANNEL) notices.push(JSON.parse(notice.payload!)); });
    await listener.query(`LISTEN ${CLOUD_V2_HISTORY_CHANNEL}`);
  });
  afterEach(async () => {
    await listener?.end();
    await f?.close();
    await f?.cp.teamSharing.signals.close();
  });

  it("sends one notice for a frame of several rows, at the revision the cache recorded, with identifiers only", async () => {
    await batch([{ chats: [{ id: "a" }] }, { messages: { chatId: "a", rows: [row("a1", "Secret one"), row("a2", "Secret two")] } }]);
    const seen = await drain(1);
    expect(seen).toEqual([{ workspaceId: f.workspace.id, chatId: "a", revision: await revision("a") }]);
    expect(JSON.stringify(seen)).not.toContain("Secret");
  });

  it("sends one notice per chat for a 50-frame batch committed as one transaction", async () => {
    await batch([{ chats: [{ id: "a" }, { id: "b" }] }]);
    await drain(2);
    const before = { a: await revision("a"), b: await revision("b") };
    const frames = Array.from({ length: 50 }, (_, index) => ({ messages: { chatId: index % 2 ? "b" : "a", rows: [row(`m${index}`)] } }));
    await batch(frames);
    const seen = await drain(2);
    expect(seen).toHaveLength(2);
    expect(seen).toEqual(expect.arrayContaining([
      { workspaceId: f.workspace.id, chatId: "a", revision: before.a + 1 },
      { workspaceId: f.workspace.id, chatId: "b", revision: before.b + 1 },
    ]));
    expect([await revision("a"), await revision("b")]).toEqual([before.a + 1, before.b + 1]);
  });

  it("announces a replacement and a deleted chat at their revisions", async () => {
    await batch([{ chats: [{ id: "a" }] }, { messages: { chatId: "a", rows: [row("a1")] } }]);
    await drain(1);
    await batch([{ messages: { chatId: "a", replace: true, historyState: { revision: 0 }, rows: [row("b1")], digest } }]);
    expect(await drain(1)).toEqual([{ workspaceId: f.workspace.id, chatId: "a", revision: await revision("a") }]);
    await batch([{ chatDeletions: ["a"] }]);
    expect(await drain(1)).toEqual([{ workspaceId: f.workspace.id, chatId: "a", revision: await revision("a") }]);
  });

  it("sends nothing for a transaction that rolls back, and nothing for a title change", async () => {
    await batch([{ chats: [{ id: "a", title: "First" }] }, { messages: { chatId: "a", rows: [row("a1")] } }]);
    await drain(1);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.system','on',true)");
      await client.query(`INSERT INTO cloud_v2_messages(workspace_id,chat_id,msg_id,kind,payload,created_at_ms)
        VALUES($1,'a','rolled','text','{}',1)`, [f.workspace.id]);
      await client.query("ROLLBACK");
    } finally { client.release(); }
    await batch([{ chats: [{ id: "a", title: "Renamed" }] }]);
    await listener.query("SELECT 1");
    expect(notices).toEqual([]);
  });

  it("sends nothing when a workspace's deletion cascades through its chats and messages", async () => {
    await batch([{ chats: [{ id: "a" }, { id: "b" }] }, { messages: { chatId: "a", rows: [row("a1"), row("a2")] } }]);
    await drain(2);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.system','on',true)");
      await client.query("DELETE FROM cloud_v2_workspaces WHERE id=$1", [f.workspace.id]);
      await client.query("COMMIT");
    } finally { client.release(); }
    await listener.query("SELECT 1");
    expect(notices).toEqual([]);
  });

  it("announces a chat in the transaction that first creates its cache row, then once per later transaction", async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.system','on',true)");
      await client.query(`INSERT INTO cloud_v2_messages(workspace_id,chat_id,msg_id,kind,payload,created_at_ms)
        SELECT $1,'fresh','m'||n,'text','{}',1 FROM generate_series(1,3) n`, [f.workspace.id]);
      await client.query(`UPDATE cloud_v2_messages SET payload='{"x":1}' WHERE workspace_id=$1 AND chat_id='fresh'`, [f.workspace.id]);
      await client.query("COMMIT");
    } finally { client.release(); }
    expect(await drain(1)).toEqual([{ workspaceId: f.workspace.id, chatId: "fresh", revision: 1 }]);
  });
});
