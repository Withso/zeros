import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CloudV2MessageRow } from "./contract.js";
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
      return { status: response.status, body: await response.json() };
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
      expect(tail.body).toEqual(page.body);
      expect(tail.body.result).toMatchObject({ revision: probe.body.result.revision, messageCount: 30, fromIndex: from, toIndex: 30,
        historyState: { revision: 3 } });
      expect(tail.body.result.rows.map((each: { msgId: string }) => each.msgId)).toEqual(rows(30).slice(from).map(each => each.msgId));
      expect(tail.body.historyTail).toBe(1);
      expect(tail.body.workspace).toEqual({ id: f.workspace.id, organizationId: f.organizationId });
    }
    expect((await c.call({ tail: 1 })).body.result.turnOpening).toMatchObject({ msgId: "m28" });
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
