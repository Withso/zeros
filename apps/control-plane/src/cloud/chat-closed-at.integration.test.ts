import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CloudV2PromptPullReplySchema } from "./prompt-contract.js";
import { teamSharingFixture, type TeamSharingFixture } from "./team-sharing/test-fixture.js";

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const feature = "prompt-begun-v1, chat-closed-at-v1";
const chat = { id: "chat", title: "Earlier", archived: false, updatedAt: 123 };

suite("the day a cloud chat closed", () => {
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
  const edit = async (patch: object, shared = false, features = feature) =>
    (await post("chats/chat/edit", patch, shared, features)).chat;
  const list = async (shared = false, features = feature, workspaceId = f.workspace.id) =>
    (await post("history", { op: "chats.list", params: {} }, shared, features, workspaceId)).result.chats;

  it.each([false, true])("returns the same date across devices without changing activity or released replies (shared=%s)", async shared => {
    const legacy = { id: chat.id, title: chat.title, archived: true };
    const closed = await edit({ archived: true }, shared);
    expect(closed).toEqual({ ...legacy, closedAt: expect.any(Number) });
    expect(Number.isSafeInteger(closed.closedAt)).toBe(true);
    expect(closed.closedAt).toBeGreaterThan(1_000_000_000_000);
    expect(await edit({ archived: true }, !shared, "")).toEqual(legacy);
    const before = { ...chat, archived: true, historyCache: { revision: 1, messageCount: 0 } };
    expect(await list(shared, "")).toEqual([before]);
    expect(await list(!shared, "chat-closed-at-v10")).toEqual([before]);
    expect(await list(!shared)).toEqual([{ ...before, closedAt: closed.closedAt }]);
    expect(await edit({ title: "Later" }, shared)).toEqual({ ...closed, title: "Later" });
    expect(await edit({ archived: false }, !shared)).toEqual({ ...legacy, title: "Later", archived: false });
    expect((await list(shared))[0]).not.toHaveProperty("closedAt");
    await edit({ archived: true }, !shared, "");
    expect((await list(shared))[0].closedAt).toBeGreaterThan(closed.closedAt);
    expect((await f.store.get(f.workspace.id, f.creator.id)).state).toBe("stopped");
  });

  it.each([false, true])("invalidates the date when an older server reopens and recloses before replay (shared=%s)", async shared => {
    const id = f.workspace.id;
    const legacy = (archived: boolean) => pool.query("UPDATE cloud_v2_chats SET row=row || $3::jsonb WHERE workspace_id=$1 AND chat_id=$2 RETURNING row",
      [id, chat.id, JSON.stringify({ archived })]);
    const closed = await edit({ archived: true }, shared);
    await legacy(true);
    expect((await list(shared))[0].closedAt).toBe(closed.closedAt);
    await legacy(false);
    await legacy(true);
    expect((await list(shared))[0]).not.toHaveProperty("closedAt");
    expect(await edit({ archived: true }, shared)).not.toHaveProperty("closedAt");
    await legacy(false);
    expect((await edit({ archived: true }, shared)).closedAt).toBeGreaterThan(closed.closedAt);
    await pool.query("UPDATE cloud_v2_chats SET deleted_at=clock_timestamp() WHERE workspace_id=$1 AND chat_id=$2", [id, chat.id]);
    await pool.query("UPDATE cloud_v2_chats SET deleted_at=NULL WHERE workspace_id=$1 AND chat_id=$2", [id, chat.id]);
    expect((await list(shared))[0]).not.toHaveProperty("closedAt");
  });

  it("keeps a closure through a stale mirror and an old worker's acknowledgements, then drops it on deletion", async () => {
    const id = f.workspace.id;
    await f.store.transition(id, ["stopped"], "starting");
    const token = await f.store.rotateWorkerToken(id), boot = randomUUID();
    await f.store.acceptWorkerHello(token, boot);
    await f.store.chatEdits.advertise(token, boot, true);
    const { closedAt } = await edit({ archived: true }, true);
    expect(closedAt).toEqual(expect.any(Number));
    const delivery = await f.store.prompts.pull(token, boot, [], { chatEdits: "new" });
    expect(CloudV2PromptPullReplySchema.parse(delivery).chatEdits).toEqual([{ chatId: chat.id, archived: true, version: "1" }]);
    const archived = { ...chat, archived: true };
    await f.store.writeWorkerHistory(token, boot, 1, { chats: [chat] }, true);
    expect((await list())[0]).toMatchObject({ ...archived, closedAt });
    await f.store.writeWorkerHistory(token, boot, 2, { chats: [archived], chatEditAcks: [{ chatId: chat.id, version: "1" }] }, true);
    await f.store.writeWorkerHistory(token, boot, 3, { chats: [archived] }, true);
    expect((await list(true))[0]).toMatchObject({ ...archived, closedAt });
    await f.store.writeWorkerHistory(token, boot, 4, { chatDeletions: [chat.id] }, true);
    await f.store.writeWorkerHistory(token, boot, 5, { chats: [archived] }, true);
    expect((await list())[0]).not.toHaveProperty("closedAt");
  });

  it("leaves historical dates unknown and ignores worker-supplied dates for the same chat ID in another workspace", async () => {
    const archived = { ...chat, archived: true };
    const forged = { ...archived, closedAt: 123 };
    await f.store.writeHistory(f.own.id, { chats: [forged] });
    await f.store.writeHistory(f.workspace.id, { chatDeletions: [chat.id] });
    await f.store.writeHistory(f.workspace.id, { chats: [archived] });
    expect(await edit({ archived: true })).not.toHaveProperty("closedAt");
    expect((await list(true))[0]).not.toHaveProperty("closedAt");
    await edit({ archived: false });
    const closed = await edit({ archived: true });
    expect((await list(true, feature, f.own.id))[0]).not.toHaveProperty("closedAt");
    expect((await list(true))[0]).toMatchObject({ closedAt: closed.closedAt });
    await f.store.writeHistory(f.workspace.id, { chats: [archived], chatEditAcks: [{ chatId: chat.id, version: "3" }] });
    await f.store.writeHistory(f.workspace.id, { chats: [chat] });
    await f.store.writeHistory(f.workspace.id, { chats: [archived] });
    expect((await list(true))[0]).not.toHaveProperty("closedAt");
  });
});
