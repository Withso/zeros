import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withSystemTx } from "../db.js";
import { teamSharingFixture, type TeamSharingFixture } from "./team-sharing/test-fixture.js";

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
suite("cache replies name the workspace their request was authorized for", () => {
  let pool: pg.Pool;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 5 }); });
  afterAll(async () => pool.end());

  async function seeded(personal: boolean) {
    const f = await teamSharingFixture(pool, { personal });
    await f.store.writeHistory(f.workspace.id, { chats: [{ id: "chat" }], messages: { chatId: "chat", rows: [] } });
    await withSystemTx(pool, async tx => {
      await tx.query("INSERT INTO cloud_v2_prompt_chats(workspace_id,chat_id,next_sequence) VALUES($1,'chat',1)", [f.workspace.id]);
      const payload = { chatId: "chat", userMessageId: "one", agentId: "claude", startedAt: 1, prompt: [{ type: "text", text: "Fixture" }] };
      const receipt = { workspaceId: f.workspace.id, chatId: "chat", userMessageId: "one", sequence: "1", epoch: "0",
        acceptedAt: "2026-01-01T00:00:00.000Z", workspaceState: "stopped" };
      await tx.query(`INSERT INTO cloud_v2_prompt_outbox(workspace_id,chat_id,user_message_id,creator_user_id,sequence,epoch,access_epoch,
        payload_hash,payload,payload_bytes,receipt,state) VALUES($1,'chat','one',$2,1,0,0,$3,$4,$5,$6,'queued')`,
      [f.workspace.id, f.creator.id, "0".repeat(64), payload, Buffer.byteLength(JSON.stringify(payload)), receipt]);
    });
    return f;
  }
  // Content-Length as the desktop's fetch sends it: without one, the sharing route's body limit consumes the stream
  // before a Personal organization's read falls through to the creator route.
  const history = (f: TeamSharingFixture, actor: { id: string }, op = "messages.since", params: object = { chatId: "chat", revision: 0 }) => {
    const body = JSON.stringify({ op, params });
    return f.app.request(`/v1/cloud-v2/workspaces/${f.workspace.id}/history`, { method: "POST", body,
      headers: { "x-test-actor": actor.id, "X-Zeros-Team-Sharing": "1", "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) } });
  };
  const receipts = (f: TeamSharingFixture, actor: { id: string }, cache = true) =>
    f.app.request(`/v1/cloud-v2/workspaces/${f.workspace.id}/prompts?chatId=chat&includePayload=true`, {
      headers: { "x-test-actor": actor.id, "X-Zeros-Team-Sharing": "1", ...(cache ? { "X-Zeros-Chat-Cache": "1" } : {}) } });

  it.each([false, true])("names it on history and cache-mode receipts (Personal organization: %s)", async personal => {
    const f = await seeded(personal), named = { id: f.workspace.id, organizationId: f.workspace.organizationId };
    for (const [op, params] of [["messages.since", { chatId: "chat", revision: 0 }], ["messages.range", { chatId: "chat", fromIndex: 0, toIndex: 0 }]] as const) {
      const reply = await history(f, f.creator, op, params);
      expect(reply.status).toBe(200);
      expect((await reply.json()).workspace).toEqual(named);
    }
    const cached = await receipts(f, f.creator);
    expect(cached.status).toBe(200);
    expect(await cached.json()).toMatchObject({ workspace: named, items: [{ receipt: { userMessageId: "one" } }] });
    expect(await (await receipts(f, f.creator, false)).json()).not.toHaveProperty("workspace");
  });

  it("names nothing for a Team workspace with no Creator, where the detail read refuses this same client", async () => {
    const f = await seeded(false);
    await pool.query("UPDATE cloud_v2_workspaces SET execution_mode='active',creator_user_id=NULL,creator_absent_reason='left',creator_absent_at=clock_timestamp() WHERE id=$1", [f.workspace.id]);
    const detail = await f.app.request(`/v1/cloud-v2/workspaces/${f.workspace.id}`, { headers: { "x-test-actor": f.admin.id, "X-Zeros-Team-Sharing": "1" } });
    expect(detail.status).toBe(409);
    expect((await detail.json()).error.code).toBe("team_ownership_required");
    const read = await history(f, f.admin);
    expect(read.status).toBe(200);
    expect(await read.json()).not.toHaveProperty("workspace");
    const cached = await receipts(f, f.admin);
    expect(cached.status).toBe(200);
    expect(await cached.json()).not.toHaveProperty("workspace");
    // With the ownership opt-in the detail read answers, so the reply may name the workspace.
    const owned = await f.app.request(`/v1/cloud-v2/workspaces/${f.workspace.id}/history`, { method: "POST", body: JSON.stringify({ op: "messages.since", params: { chatId: "chat", revision: 0 } }),
      headers: { "x-test-actor": f.admin.id, "X-Zeros-Team-Sharing": "1", "X-Zeros-Team-Ownership": "1", "content-type": "application/json", "content-length": String(Buffer.byteLength(JSON.stringify({ op: "messages.since", params: { chatId: "chat", revision: 0 } }))) } });
    expect((await owned.json()).workspace).toEqual({ id: f.workspace.id, organizationId: f.workspace.organizationId });
  });

  it("names it for a teammate's read, and keeps refusing an outsider exactly as before", async () => {
    const f = await seeded(false), named = { id: f.workspace.id, organizationId: f.workspace.organizationId };
    expect((await (await history(f, f.viewer)).json()).workspace).toEqual(named);
    expect((await (await receipts(f, f.viewer)).json()).workspace).toEqual(named);
    const [detail, read, pending] = await Promise.all([
      f.app.request(`/v1/cloud-v2/workspaces/${f.workspace.id}`, { headers: { "x-test-actor": f.outsider.id, "X-Zeros-Team-Sharing": "1" } }),
      history(f, f.outsider), receipts(f, f.outsider)]);
    expect([read.status, pending.status]).toEqual([detail.status, detail.status]);
    expect(detail.status).toBe(404);
  });
});
