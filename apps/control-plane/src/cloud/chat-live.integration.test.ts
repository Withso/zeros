import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resetMigratedTestDatabase } from "../test-database.js";
import { grantTestPro } from "../test-pro.js";
import { CLOUD_V2_LIVE_CHANNEL } from "./chat-live.js";
import { CloudV2PromptOutbox } from "./prompt-outbox.js";
import { CLOUD_V2_PROMPT_RECEIPTS_CHANNEL } from "./prompt-receipts.js";
import { CloudV2Store, type CloudV2Workspace } from "./store.js";

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
type Live = { workspaceId: string; chatId: string; revision: number; state: string; turn?: Record<string, unknown>; transition?: { from: string; to: string } };

suite("chat live state: one derivation from the prompt outbox, stored and announced once per change", () => {
  let pool: pg.Pool, listener: pg.Client, store: CloudV2Store, outbox: CloudV2PromptOutbox, workspace: CloudV2Workspace, creator: string;
  let live: Live[] = [], receipts = 0;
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
    live = []; receipts = 0;
    listener.on("notification", notice => {
      if (notice.channel === CLOUD_V2_LIVE_CHANNEL) live.push(JSON.parse(notice.payload!));
      if (notice.channel === CLOUD_V2_PROMPT_RECEIPTS_CHANNEL) receipts++;
    });
    await listener.query(`LISTEN ${CLOUD_V2_LIVE_CHANNEL}`);
    await listener.query(`LISTEN ${CLOUD_V2_PROMPT_RECEIPTS_CHANNEL}`);
  });
  afterEach(async () => { await listener?.end(); });

  const send = (userMessageId: string, chatId = "chat", extra: Record<string, unknown> = {}) => outbox.enqueue(workspace.id, creator, {
    chatId, userMessageId, agentId: "claude", model: "opus", prompt: [{ type: "text", text: "Secret prompt text" }], startedAt: 1, ...extra });
  const row = (id: string, set: string) => pool.query(`UPDATE cloud_v2_prompt_outbox SET ${set} WHERE workspace_id=$1 AND user_message_id=$2`, [workspace.id, id]);
  /** A round trip on the listener: every notice committed before it has arrived. */
  const settle = async () => { await listener.query("SELECT 1"); await new Promise(resolve => setTimeout(resolve, 20)); };
  const take = async () => { await settle(); const taken = live; live = []; return taken; };
  const stored = async (chatId = "chat") => (await pool.query("SELECT revision::int,state,turn FROM cloud_v2_chat_live WHERE workspace_id=$1 AND chat_id=$2",
    [workspace.id, chatId])).rows[0];
  const derived = async (chatId = "chat") => (await pool.query(`SELECT set_config('app.system','on',false)`).then(() =>
    pool.query("SELECT state,turn FROM cloud_v2_chat_live_state($1,$2)", [workspace.id, chatId]))).rows[0];
  const queueRevision = async () => Number((await pool.query("SELECT revision FROM cloud_v2_prompt_cache WHERE workspace_id=$1 AND chat_id='chat'",
    [workspace.id])).rows[0]?.revision ?? 0);

  it("walks a turn through queued, working, waiting, stopping and idle, one notice per change, with its transition", async () => {
    await send("one");
    expect(await take()).toEqual([{ workspaceId: workspace.id, chatId: "chat", revision: 1, state: "queued",
      turn: { agentId: "claude", model: "opus", userId: creator }, transition: { from: "idle", to: "queued" } }]);
    await row("one", "state='inboxed'");
    expect(await take()).toEqual([]);
    await row("one", "state='dispatching',dispatch_id=gen_random_uuid(),begun_at='2026-01-01T00:00:00Z'");
    const begun = Date.parse("2026-01-01T00:00:00Z");
    expect(await take()).toEqual([{ workspaceId: workspace.id, chatId: "chat", revision: 2, state: "working",
      turn: { startedAt: begun, agentId: "claude", model: "opus", userId: creator }, transition: { from: "queued", to: "working" } }]);
    await row("one", "state='accepted'");
    expect(await take()).toEqual([]);
    const queue = await queueRevision(); receipts = 0;
    await row("one", "awaiting_input=true");
    expect(await take()).toEqual([expect.objectContaining({ revision: 3, state: "waiting", transition: { from: "working", to: "waiting" } })]);
    // The queue revision and the receipt channel are untouched: a receipts client reads nothing for it.
    expect([await queueRevision(), receipts]).toEqual([queue, 0]);
    await row("one", "awaiting_input=false");
    expect(await take()).toEqual([expect.objectContaining({ revision: 4, state: "working" })]);
    await row("one", "cancel_requested=true");
    expect(await take()).toEqual([expect.objectContaining({ revision: 5, state: "stopping", transition: { from: "working", to: "stopping" } })]);
    await row("one", "state='cancelled',terminal_at=clock_timestamp()");
    expect(await take()).toEqual([{ workspaceId: workspace.id, chatId: "chat", revision: 6, state: "idle", transition: { from: "stopping", to: "idle" } }]);
    expect(await stored()).toEqual({ revision: 6, state: "idle", turn: null });
    expect(await derived()).toEqual({ state: "idle", turn: null });
  });

  it("names a failed turn, an interrupted one and a failed start as failed, each with its reason", async () => {
    await send("one");
    await row("one", "state='accepted',dispatch_id=gen_random_uuid(),begun_at=clock_timestamp()");
    await take();
    await row("one", "state='failed',terminal_at=clock_timestamp()");
    expect((await take()).map(value => [value.state, value.turn?.reason, value.turn?.agentId])).toEqual([["failed", "failed", "claude"]]);
    await send("two");
    await row("two", "state='accepted',dispatch_id=gen_random_uuid(),begun_at=clock_timestamp()");
    await row("two", "state='interrupted',terminal_at=clock_timestamp()");
    expect((await take()).map(value => [value.state, value.turn?.reason])).toEqual([["queued", undefined], ["working", undefined], ["failed", "interrupted"]]);
    await send("three");
    await take();
    // A start that fails moves the workspace to failed with a new access epoch; the fence cancels what was queued.
    await pool.query("UPDATE cloud_v2_workspaces SET state='failed',access_epoch=access_epoch+1 WHERE id=$1", [workspace.id]);
    expect((await take()).map(value => [value.state, value.turn?.reason])).toEqual([["failed", "start_failed"]]);
    expect(await derived()).toEqual(expect.objectContaining({ state: "failed" }));
  });

  it("follows the oldest pending message: a steer behind a running turn and a Stop of both are one change each", async () => {
    await send("one");
    await row("one", "state='accepted',dispatch_id=gen_random_uuid(),begun_at=clock_timestamp()");
    await take();
    await send("two", "chat", { mode: "steer" });
    expect(await take()).toEqual([]);
    expect(await outbox.stop(workspace.id, creator, "chat", "0")).toEqual({ chatId: "chat", epoch: "1" });
    expect((await take()).map(value => value.state)).toEqual(["stopping"]);
  });

  it("announces once per statement for each chat it changes, in order, and nothing for payload compaction", async () => {
    await send("one"); await send("two"); await send("three", "other");
    await take();
    // One statement over three rows of two chats: one notice per chat.
    await pool.query(`UPDATE cloud_v2_prompt_outbox SET state='dispatching',dispatch_id=gen_random_uuid(),begun_at=clock_timestamp(),cancel_requested=true
      WHERE workspace_id=$1`, [workspace.id]);
    expect((await take()).map(value => [value.chatId, value.state]).sort()).toEqual([["chat", "stopping"], ["other", "stopping"]]);
    await pool.query(`BEGIN; UPDATE cloud_v2_prompt_outbox SET state='cancelled',terminal_at=clock_timestamp() WHERE workspace_id='${workspace.id}' AND chat_id='chat';
      UPDATE cloud_v2_prompt_outbox SET state='cancelled',terminal_at=clock_timestamp() WHERE workspace_id='${workspace.id}' AND chat_id='other'; COMMIT`);
    expect((await take()).map(value => [value.chatId, value.revision, value.transition])).toEqual([["chat", 3, { from: "stopping", to: "idle" }],
      ["other", 3, { from: "stopping", to: "idle" }]]);
    await row("one", "payload=NULL,payload_bytes=0");
    expect(await take()).toEqual([]);
  });

  it("gives concurrent writers of a chat with no stored state distinct revisions, the later deriving after the earlier commits", async () => {
    // State writers of one workspace are serialized by the prompt cache's workspace lock (0252); waiting reports are not.
    await send("one"); await send("two");
    await row("one", "state='accepted',dispatch_id=gen_random_uuid(),begun_at=clock_timestamp()");
    await row("two", "state='accepted',dispatch_id=gen_random_uuid(),begun_at=clock_timestamp()");
    // As at deploy: in-flight rows whose chat has no stored state.
    await pool.query(`SELECT set_config('app.system','on',false)`).then(() => pool.query("DELETE FROM cloud_v2_chat_live WHERE workspace_id=$1", [workspace.id]));
    await take();
    const first = await pool.connect(), second = await pool.connect();
    try {
      await first.query("BEGIN"); await second.query("BEGIN");
      await first.query("UPDATE cloud_v2_prompt_outbox SET awaiting_input=true WHERE workspace_id=$1 AND user_message_id='one'", [workspace.id]);
      const waiting = second.query("UPDATE cloud_v2_prompt_outbox SET awaiting_input=true WHERE workspace_id=$1 AND user_message_id='two'", [workspace.id]);
      await new Promise(resolve => setTimeout(resolve, 100));
      await first.query("COMMIT");
      await waiting; await second.query("COMMIT");
    } finally { first.release(); second.release(); }
    expect((await take()).map(value => [value.revision, value.state])).toEqual([[1, "waiting"]]);
    expect(await stored()).toEqual(expect.objectContaining({ revision: 1, state: "waiting" }));
    expect((await derived()).state).toBe("waiting");
  });

  it("stores the state of every chat in flight when the migration runs", async () => {
    const sql = readFileSync(new URL("../../migrations/0288_cloud_v2_chat_live.sql", import.meta.url), "utf8");
    const backfill = sql.match(/^-- Backfill[\s\S]*?^INSERT INTO cloud_v2_chat_live[\s\S]*?;$/m)?.[0];
    expect(backfill).toBeDefined();
    await send("one"); await send("two", "other");
    await row("two", "state='completed',terminal_at=clock_timestamp()");
    await pool.query(`SELECT set_config('app.system','on',false)`).then(() => pool.query("DELETE FROM cloud_v2_chat_live WHERE workspace_id=$1", [workspace.id]));
    await pool.query(backfill!);
    expect(await stored()).toEqual({ revision: 1, state: "queued", turn: { agentId: "claude", model: "opus", userId: creator } });
    expect(await stored("other")).toBeUndefined();
  });

  it("carries identifiers, agent and model only, never content, far below the notice limit", async () => {
    await send("one", "chat", { model: "m".repeat(256) });
    const [notice] = await take();
    expect(JSON.stringify(notice)).not.toContain("Secret");
    expect(Buffer.byteLength(JSON.stringify(notice))).toBeLessThan(1_024);
  });

  it("goes with its conversation: deleting the chat's prompts removes the state without failing the delete", async () => {
    await send("one");
    await take();
    await pool.query("DELETE FROM cloud_v2_prompt_chats WHERE workspace_id=$1 AND chat_id='chat'", [workspace.id]);
    expect(await stored()).toBeUndefined();
    await pool.query("DELETE FROM cloud_v2_workspaces WHERE id=$1", [workspace.id]);
  });
});
