import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { teamSharingFixture, type TeamSharingFixture } from "./team-sharing/test-fixture.js";

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const feature = "prompt-begun-v1, interaction-result-v1";
const chat = { id: "chat", title: "Earlier", archived: false, updatedAt: 123 };

suite("a saved interaction result", () => {
  let pool: pg.Pool, f: TeamSharingFixture;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 4 }); });
  afterAll(() => pool.end());
  beforeEach(async () => {
    f = await teamSharingFixture(pool);
    await f.store.writeHistory(f.workspace.id, { chats: [chat] });
  });

  async function post(path: string, body: object, shared: boolean, features: string, workspaceId = f.workspace.id) {
    const user = shared ? path === "history" ? f.viewer : f.admin : f.creator;
    const response = await f.app.request(`/v1/cloud-v2/workspaces/${workspaceId}/${path}`, {
      method: "POST", body: JSON.stringify(body),
      headers: { "content-type": "application/json", "x-test-actor": user.id,
        ...(shared ? { "X-Zeros-Team-Sharing": "1" } : {}), ...(features ? { "X-Zeros-Client-Features": features } : {}) },
    });
    expect(response.status).toBe(200);
    return response.json();
  }
  it.each([false, true])("keeps a result with its row across window, range, and delta reads (shared=%s)", async shared => {
    const row = { msgId: "q", kind: "tool", createdAt: 1, payload: JSON.stringify({ kind: "tool", toolCallId: "q" }) };
    const result = { reason: "answered" as const, replyId: "winning" };
    const write = (rows: (typeof row & { result?: typeof result })[]) =>
      f.store.writeHistory(f.workspace.id, { messages: { chatId: "chat", rows, replace: true } });
    const read = async (op: string, params = {}, features = feature) =>
      (await post("history", { op, params: { chatId: "chat", ...params } }, shared, features)).result;
    const range = { fromIndex: 0, toIndex: 1 };
    await write([row]);
    const old = await read("messages.range", range);
    expect(old.rows).toEqual([{ ...row, index: 0 }]);
    await write([{ ...row, result }]);
    const saved = { ...row, result };
    expect((await read("messages.window")).messages).toEqual([saved]);
    expect((await read("messages.range", range)).rows).toEqual([{ ...saved, index: 0 }]);
    expect((await read("messages.window", {}, "")).messages).toEqual([row]);
    expect((await read("messages.range", range, "interaction-result-v10")).rows).toEqual(old.rows);
    const revision = (await read("messages.range", range)).revision;
    await f.store.writeHistory(f.workspace.id, { messages: { chatId: "chat", rows: [{ ...saved, payload: "{}" }] } });
    expect((await read("messages.since", { revision })).rows).toEqual([{ ...saved, index: 0, payload: "{}" }]);
    expect((await read("messages.since", { revision }, "")).rows).toEqual([{ ...row, index: 0, payload: "{}" }]);
    const waiting = { ...row, permission: { state: "waiting" as const } };
    const tool = { ...row, msgId: "tool" };
    await write([waiting, tool]);
    expect((await read("messages.window")).messages).toEqual([waiting, tool]);
    expect((await read("messages.window", {}, "")).messages).toEqual([row, tool]);
    const allowed = { ...saved, permission: { state: "allowed" as const, scope: "session" as const } };
    await write([allowed, tool]);
    expect((await read("messages.window")).messages).toEqual([allowed, tool]);
    expect((await read("messages.window", {}, "")).messages).toEqual([row, tool]);
    await write([]);
    expect((await read("messages.window")).messages).toEqual([]);
  });
});
