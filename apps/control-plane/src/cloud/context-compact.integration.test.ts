import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { teamSharingFixture, type TeamSharingFixture } from "./team-sharing/test-fixture.js";

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const feature = "prompt-begun-v1, context-compact-v1";
const chat = { id: "chat", title: "Earlier", archived: false, updatedAt: 123 };

suite("a full context", () => {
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
  it.each([false, true])("marks the full prompt returned separately as turnOpening (shared=%s)", async shared => {
    const prompt = { msgId: "full", kind: "text", createdAt: 1,
      payload: JSON.stringify({ id: "full", role: "user", turnSummary: { stopReason: "prompt_too_long", status: "completed" } }) };
    const tool = { msgId: "tool", kind: "tool", createdAt: 2, payload: "{}" };
    await f.store.writeHistory(f.workspace.id, { messages: { chatId: "chat", rows: [prompt, tool] } });
    const range = async (features: string) => (await post("history", {
      op: "messages.range", params: { chatId: "chat", fromIndex: 1, toIndex: 2 },
    }, shared, features)).result;
    expect((await range("")).turnOpening).toEqual(prompt);
    expect((await range(feature)).turnOpening).toEqual({ ...prompt, contextFull: true });
    // Beyond the 1,000-row window the opening is returned separately here too.
    for (const page of [1, 2]) await f.store.writeHistory(f.workspace.id, { messages: { chatId: "chat",
      rows: Array.from({ length: 500 }, (_, i) => ({ ...tool, msgId: `tool-${page}-${i}` })) } });
    const window = async (features: string) =>
      (await post("history", { op: "messages.window", params: { chatId: "chat" } }, shared, features)).result;
    expect((await window(feature)).turnOpening).toEqual({ ...prompt, contextFull: true });
    expect((await window("")).turnOpening).toEqual(prompt);
  });

  it.each([false, true])("signals only native context endings in the matching turn (shared=%s)", async shared => {
    const prompt = (msgId: string, stopReason: string) => ({ msgId, kind: "text", createdAt: 1,
      payload: JSON.stringify({ id: msgId, role: "user", turnSummary: { stopReason, status: "completed" } }) });
    const notice = (msgId: string, code: string, extra: object = {}) => ({ msgId, kind: "error_notice", createdAt: 2,
      payload: JSON.stringify({ id: msgId, severity: "error", recoverable: false, message: "Context window exceeded",
        code, turnFailure: { turnId: "failed" }, ...extra }) });
    const rows = [prompt("full", "prompt_too_long"), prompt("tokens", "max_tokens"), prompt("failed", "max_turn_requests"),
      notice("codex", "contextWindowExceeded"), notice("other", "api_error"), notice("again", "contextWindowExceeded", { recoverable: true }),
      notice("child", "contextWindowExceeded", { parentToolId: "sub" }), notice("floating", "contextWindowExceeded", { turnFailure: null }),
      notice("native", "context_length_exceeded")];
    await f.store.writeHistory(f.workspace.id, { messages: { chatId: "chat", rows } });
    const read = async (op: string, params = {}, features = feature) =>
      (await post("history", { op, params: { chatId: "chat", ...params } }, shared, features)).result;
    const expected = rows.map(row => ["full", "codex", "native"].includes(row.msgId) ? { ...row, contextFull: true } : row);
    expect((await read("messages.window")).messages).toEqual(expected);
    expect((await read("messages.window", {}, "context-compact-v10")).messages).toEqual(rows);
    const page = await read("messages.range", { fromIndex: 0, toIndex: rows.length });
    expect(page.rows).toEqual(expected.map((row, index) => ({ ...row, index })));
    await f.store.writeHistory(f.workspace.id, { messages: { chatId: "chat", rows: [notice("later", "contextWindowExceeded")] } });
    expect((await read("messages.since", { revision: page.revision })).rows).toMatchObject([{ msgId: "later", contextFull: true }]);
    expect((await read("messages.since", { revision: page.revision }, "")).rows[0]).not.toHaveProperty("contextFull");
  });
});
