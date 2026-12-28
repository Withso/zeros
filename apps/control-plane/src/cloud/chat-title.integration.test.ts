import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { teamSharingFixture, type TeamSharingFixture } from "./team-sharing/test-fixture.js";

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;

suite("conditional chat titles", () => {
  let pool: pg.Pool, f: TeamSharingFixture;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 4 }); });
  afterAll(() => pool.end());
  beforeEach(async () => {
    f = await teamSharingFixture(pool);
    await f.store.writeHistory(f.workspace.id, { chats: [{ id: "chat", title: "Untitled" }] });
  });

  async function edit(patch: object, shared: boolean, status = 200) {
    const response = await f.app.request(`/v1/cloud-v2/workspaces/${f.workspace.id}/chats/chat/edit`, {
      method: "POST", body: JSON.stringify(patch),
      headers: { "content-type": "application/json", "x-test-actor": (shared ? f.admin : f.creator).id,
        ...(shared ? { "X-Zeros-Team-Sharing": "1" } : {}) },
    });
    expect(response.status).toBe(status);
    return response.json();
  }

  const saved = async () => (await pool.query(`
    SELECT c.row, e.title, e.version::text FROM cloud_v2_chats c LEFT JOIN cloud_v2_chat_edits e USING (workspace_id, chat_id)
    WHERE c.workspace_id=$1 AND c.chat_id='chat'`, [f.workspace.id])).rows[0];

  it("protects an existing title even before the first queued edit", async () => {
    await f.store.writeHistory(f.workspace.id, { chats: [{ id: "chat", title: "Already named" }] });
    const before = await saved();
    const patch = { title: "First words", onlyIfUntitled: true } as const;
    const result = await f.store.chatEdits.apply({ organizationId: f.organizationId, userId: f.creator.id },
      f.workspace.id, "chat", patch, async () => {});
    expect(await saved()).toEqual(before);
    expect(result).toMatchObject({ title: "Already named", applied: false });
  });

  it.each([false, true])("keeps the name a teammate just chose and queues no second edit (shared=%s)", async shared => {
    const chat = { id: "chat", title: "Chosen", archived: false };
    expect(await edit({ title: "Chosen" }, !shared)).toEqual({ chat });
    const before = await saved();
    expect(await edit({ title: "First words", onlyIfUntitled: true }, shared)).toEqual({ chat, applied: false });
    expect(await saved()).toEqual(before);
    expect(await edit({ title: "Deliberate" }, shared)).toEqual({ chat: { ...chat, title: "Deliberate" } });
  });

  it.each([undefined, "", "Untitled", "New chat"])("lets just one concurrent suggestion name a chat with title %s", async title => {
    await f.store.writeHistory(f.workspace.id, { chats: [{ id: "chat", ...(title === undefined ? {} : { title }) }] });
    const results = await Promise.all(["First", "Second"].map((name, i) => edit({ title: name, onlyIfUntitled: true }, i === 1)));
    expect(results.map(result => result.applied).sort()).toEqual([false, true]);
    const winner = results[0].applied ? "First" : "Second";
    for (const result of results) expect(result.chat.title).toBe(winner);
    expect(await saved()).toEqual({ row: { id: "chat", title: winner }, title: winner, version: "1" });
  });

  it("rejects an archive condition or a malformed guard", async () => {
    const before = await saved();
    await edit({ archived: true, onlyIfUntitled: true }, true, 400);
    await edit({ title: "First", archived: true, onlyIfUntitled: true }, false, 400);
    await edit({ title: "First", onlyIfUntitled: "yes" }, true, 400);
    expect(await saved()).toEqual(before);
  });
});
