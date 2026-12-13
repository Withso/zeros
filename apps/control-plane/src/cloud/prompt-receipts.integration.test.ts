import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resetMigratedTestDatabase } from "../test-database.js";
import { grantTestPro } from "../test-pro.js";
import { CloudV2Store, type CloudV2Workspace } from "./store.js";
import { CloudV2PromptOutbox } from "./prompt-outbox.js";
import { CLOUD_V2_PROMPT_RECEIPTS_CHANNEL, parsePromptReceiptNotice } from "./prompt-receipts.js";

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
suite("prompt receipt notices", () => {
  let pool: pg.Pool, listener: pg.Client, store: CloudV2Store, outbox: CloudV2PromptOutbox, workspace: CloudV2Workspace, creator: string;
  let notices: Record<string, unknown>[] = [];
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 5 }); });
  afterAll(async () => pool.end());
  beforeEach(async () => {
    await resetMigratedTestDatabase(pool);
    store = new CloudV2Store(pool); outbox = new CloudV2PromptOutbox(pool); creator = randomUUID();
    const org = randomUUID();
    await pool.query("INSERT INTO users(id,email,display_name) VALUES($1,$2,'User')", [creator, `${creator}@example.test`]);
    await grantTestPro(pool, creator);
    await pool.query(`INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed)
      VALUES($1,$2,'Org',$3,false,true)`, [org, `org-${org}`, creator]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner')", [org, creator]);
    workspace = await store.createWorkspace({ id: randomUUID(), organizationId: org, creatorUserId: creator,
      repository: "example/project", branch: "topic", baseBranch: "main", name: "Project", computerBuildId: null });
    listener = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
    await listener.connect();
    notices = [];
    listener.on("notification", notice => { if (notice.channel === CLOUD_V2_PROMPT_RECEIPTS_CHANNEL) notices.push(JSON.parse(notice.payload!)); });
    await listener.query(`LISTEN ${CLOUD_V2_PROMPT_RECEIPTS_CHANNEL}`);
  });
  afterEach(async () => { await listener?.end(); });

  const send = (userMessageId: string, chatId = "chat") => outbox.enqueue(workspace.id, creator, {
    chatId, userMessageId, agentId: "codex", prompt: [{ type: "text", text: "Secret prompt text" }], startedAt: 1 });
  const revision = async (chatId = "chat") => Number((await pool.query(
    "SELECT revision FROM cloud_v2_prompt_cache WHERE workspace_id=$1 AND chat_id=$2", [workspace.id, chatId])).rows[0]?.revision ?? 0);
  const drain = async (count: number) => { await vi.waitFor(() => expect(notices.length).toBeGreaterThanOrEqual(count)); const taken = notices; notices = []; return taken; };

  it("announces an insert with its status, and the new conversation's revision once", async () => {
    await send("one");
    const seen = await drain(2);
    const at = await revision();
    expect(seen).toEqual([
      { workspaceId: workspace.id, chatId: "chat", revision: at, epoch: "0" },
      { workspaceId: workspace.id, chatId: "chat", revision: at, epoch: "0", userMessageId: "one", sequence: "1", state: "queued", cancelRequested: false },
    ]);
  });

  it("announces a state change and a cancel flag, each at its own revision", async () => {
    await send("one"); await drain(2);
    await pool.query("UPDATE cloud_v2_prompt_outbox SET state='accepted' WHERE workspace_id=$1 AND user_message_id='one'", [workspace.id]);
    expect(await drain(1)).toEqual([{ workspaceId: workspace.id, chatId: "chat", revision: await revision(), epoch: "0",
      userMessageId: "one", sequence: "1", state: "accepted", cancelRequested: false }]);
    await pool.query("UPDATE cloud_v2_prompt_outbox SET cancel_requested=true WHERE workspace_id=$1 AND user_message_id='one'", [workspace.id]);
    expect(await drain(1)).toEqual([expect.objectContaining({ userMessageId: "one", state: "accepted", cancelRequested: true, revision: await revision() })]);
  });

  it("announces a Stop that cancels two queued messages and flags an accepted one as one revision", async () => {
    for (const id of ["a", "b", "c"]) await send(id);
    await pool.query("UPDATE cloud_v2_prompt_outbox SET state='accepted' WHERE workspace_id=$1 AND user_message_id='a'", [workspace.id]);
    await drain(5); const before = await revision();
    expect(await outbox.stop(workspace.id, creator, "chat", "0")).toEqual({ chatId: "chat", epoch: "1", applied: true });
    const seen = await drain(4), at = await revision();
    expect(at).toBe(before + 1);
    expect(seen).toHaveLength(4);
    expect(seen[0]).toEqual({ workspaceId: workspace.id, chatId: "chat", revision: at, epoch: "1" });
    expect(seen.slice(1)).toEqual(expect.arrayContaining([["a", "1", "accepted"], ["b", "2", "cancelled"], ["c", "3", "cancelled"]].map(([userMessageId, sequence, state]) =>
      ({ workspaceId: workspace.id, chatId: "chat", revision: at, epoch: "1", userMessageId, sequence, state, cancelRequested: true }))));
  });

  it("announces payload compaction and deletion as a revision without status", async () => {
    await send("one"); await drain(2);
    await pool.query("UPDATE cloud_v2_prompt_outbox SET state='completed',terminal_at=clock_timestamp() WHERE workspace_id=$1", [workspace.id]);
    await drain(1);
    await pool.query("UPDATE cloud_v2_prompt_outbox SET payload=NULL,payload_bytes=0 WHERE workspace_id=$1", [workspace.id]);
    expect(await drain(1)).toEqual([{ workspaceId: workspace.id, chatId: "chat", revision: await revision(), epoch: "0" }]);
    await pool.query("DELETE FROM cloud_v2_prompt_outbox WHERE workspace_id=$1", [workspace.id]);
    expect(await drain(1)).toEqual([{ workspaceId: workspace.id, chatId: "chat", revision: await revision(), epoch: "0" }]);
  });

  it("sends nothing for delivery bookkeeping that leaves the public receipt unchanged", async () => {
    await send("one"); await drain(2);
    const before = await revision();
    await pool.query("UPDATE cloud_v2_prompt_outbox SET updated_at=clock_timestamp(),delivery_id=$2 WHERE workspace_id=$1", [workspace.id, randomUUID()]);
    await pool.query("UPDATE cloud_v2_prompt_chats SET next_sequence=next_sequence WHERE workspace_id=$1", [workspace.id]);
    await send("two"); const seen = await drain(1);
    expect(seen).toEqual([expect.objectContaining({ userMessageId: "two", revision: before + 1 })]);
  });

  it("never carries prompt content, stays far below the notice limit, and parses as a relay frame", async () => {
    const long = "x".repeat(256);
    await send(long, long); const seen = await drain(2);
    for (const notice of seen) {
      const raw = JSON.stringify(notice);
      expect(raw).not.toContain("Secret prompt text");
      expect(Buffer.byteLength(raw)).toBeLessThan(2_000);
      expect(parsePromptReceiptNotice(raw, () => true)?.frame).toMatchObject({ type: "CLOUD_PROMPT_RECEIPT", chatId: long });
    }
    expect(parsePromptReceiptNotice(JSON.stringify(seen[1]), () => false)).toBeNull();
  });

  it("returns the queue revision its rows were read at from the default status list", async () => {
    await send("one");
    expect(await outbox.list(workspace.id, creator, "chat", "0", 100, false)).toMatchObject({ epoch: "0", queueRevision: await revision(), nextAfter: null,
      items: [expect.objectContaining({ state: "queued", payload: null })] });
    expect(await outbox.list(workspace.id, creator, "empty", "0", 100, false)).toEqual({ epoch: "0", items: [], nextAfter: null, queueRevision: 0 });
  });
});
