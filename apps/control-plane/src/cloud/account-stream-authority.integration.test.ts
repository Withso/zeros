import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthedUser } from "../auth.js";
import { configureCloudPersonal } from "../db-context.js";
import { AccountStreamStore } from "./account-stream-authority.js";
import { CloudV2PromptOutbox } from "./prompt-outbox.js";
import { teamSharingFixture, type TeamSharingFixture } from "./team-sharing/test-fixture.js";

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;

suite("account stream authority: one transaction answering as the history and receipt reads would", () => {
  let pool: pg.Pool, f: TeamSharingFixture, store: AccountStreamStore;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 }); });
  afterAll(async () => pool.end());
  beforeEach(async () => {
    f = await teamSharingFixture(pool);
    store = new AccountStreamStore(pool, f.sharing.authority, { receipts: true });
  });
  const system = async (sql: string, values: unknown[]) => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.system','on',true),set_config('app.cloud_execution_protocol','1',true)");
      await client.query(sql, values);
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
  };
  /** What the API answers today: either history route, and the creator receipt route. */
  const routes = async (user: AuthedUser, id: string) => {
    const history = async (team: boolean) => (await f.call(`/v1/cloud-v2/workspaces/${id}/history`, "POST", { op: "chats.list", params: {} }, user, team)).status;
    const receipts = (await f.call(`/v1/cloud-v2/workspaces/${id}/prompts?chatId=a`, "GET", undefined, user, false)).status;
    return { history: await history(false) === 200 || await history(true) === 200, receipts: receipts === 200 };
  };
  const grant = async (user: AuthedUser, id: string) => {
    const answer = await store.read(user, [id]);
    const value = answer.workspaces.get(id);
    return { history: value?.history ?? false, receipts: value?.receipts ?? false };
  };

  it("matches the routes for the creator, a member, an admin and an outsider", async () => {
    for (const user of [f.creator, f.viewer, f.admin, f.outsider]) {
      for (const id of [f.workspace.id, f.own.id]) expect(await grant(user, id), `${user.id} ${id}`).toEqual(await routes(user, id));
    }
    expect(await grant(f.creator, f.workspace.id)).toEqual({ history: true, receipts: true });
    expect(await grant(f.viewer, f.workspace.id)).toEqual({ history: true, receipts: false });
    expect(await grant(f.outsider, f.workspace.id)).toEqual({ history: false, receipts: false });
  });

  it("stops receipts at deleting, where the receipt read stops, while history still answers", async () => {
    await system("UPDATE cloud_v2_workspaces SET state='deleting' WHERE id=$1", [f.workspace.id]);
    expect(await routes(f.creator, f.workspace.id)).toEqual({ history: true, receipts: false });
    expect(await grant(f.creator, f.workspace.id)).toEqual({ history: true, receipts: false });
  });

  it("grants a member receipts where the receipt read answers them: active execution, not a private owner's", async () => {
    // The fixture's routes have no execution context, so a member never passes the route's active check here; with it
    // (composition.ts), an active workspace goes straight to the outbox read, which is compared directly.
    const outbox = new CloudV2PromptOutbox(pool);
    const reads = async (user: AuthedUser) => outbox.list(f.workspace.id, user.id, "a").then(() => true, () => false);
    await system("UPDATE cloud_v2_workspaces SET execution_mode='active' WHERE id=$1", [f.workspace.id]);
    for (const user of [f.viewer, f.admin, f.outsider]) expect((await grant(user, f.workspace.id)).receipts, user.id).toBe(await reads(user));
    expect(await grant(f.viewer, f.workspace.id)).toEqual({ history: true, receipts: true });
    await system("UPDATE cloud_v2_workspaces SET private_owner_user_id=$2 WHERE id=$1", [f.workspace.id, f.creator.id]);
    for (const user of [f.creator, f.viewer, f.admin]) expect((await grant(user, f.workspace.id)).receipts, user.id).toBe(await reads(user));
    expect(await grant(f.viewer, f.workspace.id)).toMatchObject({ receipts: false });
  });

  it("refuses a member who left, and an admin outside a private repository's workspace", async () => {
    await pool.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [f.organizationId, f.viewer.id]);
    await system("UPDATE cloud_v2_workspaces SET private_owner_user_id=$2 WHERE id=$1", [f.workspace.id, f.creator.id]);
    for (const user of [f.viewer, f.admin]) {
      expect(await grant(user, f.workspace.id)).toEqual(await routes(user, f.workspace.id));
      expect(await grant(user, f.workspace.id)).toEqual({ history: false, receipts: false });
    }
  });

  it("answers a Personal workspace by the creator route in the same batch as a team one", async () => {
    configureCloudPersonal(pool, true);
    const personal = randomUUID();
    await pool.query(`INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed) VALUES($1,$2,'Personal',$3,true,false)`,
      [personal, `personal-${personal}`, f.creator.id]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner')", [personal, f.creator.id]);
    const mine = await f.store.createWorkspace({ id: randomUUID(), organizationId: personal, creatorUserId: f.creator.id, name: "Mine",
      repository: "example/project", sourceRepositoryId: "42", branch: "solo", baseBranch: "main", computerBuildId: null });
    await f.store.transition(mine.id, ["creating"], "stopped");
    const answer = await store.read(f.creator, [f.workspace.id, mine.id]);
    // Senders where the team route answers, as its history read names them; the creator route does not.
    expect(answer.workspaces.get(mine.id)).toMatchObject({ organizationId: personal, history: true, senders: false });
    expect(answer.workspaces.get(f.workspace.id)).toMatchObject({ organizationId: f.organizationId, history: true, senders: true });
    expect(await routes(f.creator, mine.id)).toMatchObject({ history: true });
  });

  it("checks this socket's own session, including its stored client kind", async () => {
    expect((await store.read(f.viewer, [f.workspace.id])).session).toBe(true);
    const web = { ...f.viewer, authentication: { ...f.viewer.authentication, clientKind: "web" as const } };
    expect(await store.read(web, [f.workspace.id])).toEqual({ session: false, workspaces: new Map() });
    const phone = { ...f.viewer, authentication: { ...f.viewer.authentication, clientKind: "ios" as const } };
    expect((await store.read(phone, [])).session).toBe(false);
    await pool.query("UPDATE auth_sessions SET client_kind='ios' WHERE provider_session_id=$1", [f.viewer.authentication.sessionId]);
    expect((await store.read(phone, [f.workspace.id])).session).toBe(true);
    expect((await store.read(f.viewer, [])).session).toBe(false);
    const other = await f.actor();
    await pool.query("UPDATE auth_sessions SET status='revoked',revoked_at=now() WHERE provider_session_id=$1", [other.authentication.sessionId]);
    expect((await store.read(other, [])).session).toBe(false);
  });

  it("names each chat's history and queue revision, the queue only where receipts answer", async () => {
    await system(`INSERT INTO cloud_v2_messages(workspace_id,chat_id,msg_id,kind,payload,created_at_ms) VALUES($1,'a','m1','text','{}',1),($1,'b','m2','text','{}',1)`,
      [f.workspace.id]);
    const creator = await store.read(f.creator, [f.workspace.id], { chats: 10 });
    expect(creator.chats?.get(f.workspace.id)).toEqual([{ chatId: "a", revision: 1, queueRevision: 0 }, { chatId: "b", revision: 1, queueRevision: 0 }]);
    const viewer = await store.read(f.viewer, [f.workspace.id], { chats: 1 });
    expect(viewer.chats?.get(f.workspace.id)).toBeNull();
    expect((await store.read(f.viewer, [f.workspace.id], { chats: 10 })).chats?.get(f.workspace.id))
      .toEqual([{ chatId: "a", revision: 1, queueRevision: null }, { chatId: "b", revision: 1, queueRevision: null }]);
  });

  it("grants no receipts and names no queue revision while the prompt outbox is off", async () => {
    await system(`INSERT INTO cloud_v2_messages(workspace_id,chat_id,msg_id,kind,payload,created_at_ms) VALUES($1,'a','m1','text','{}',1)`, [f.workspace.id]);
    const off = new AccountStreamStore(pool, f.sharing.authority, { receipts: false });
    const answer = await off.read(f.creator, [f.workspace.id], { chats: 10 });
    expect(answer.workspaces.get(f.workspace.id)).toEqual({ organizationId: f.organizationId, history: true, receipts: false, senders: true });
    expect(answer.chats?.get(f.workspace.id)).toEqual([{ chatId: "a", revision: 1, queueRevision: null }]);
  });

  it("live-v1: names each chat's live state in the same statement, when the socket asked, where receipts answer, the sender only with senders", async () => {
    await system(`INSERT INTO cloud_v2_messages(workspace_id,chat_id,msg_id,kind,payload,created_at_ms) VALUES($1,'b','m1','text','{}',1)`, [f.workspace.id]);
    await new CloudV2PromptOutbox(pool).enqueue(f.workspace.id, f.creator.id, { chatId: "a", userMessageId: "m", agentId: "claude", model: "opus",
      prompt: [{ type: "text", text: "Secret" }], startedAt: 1 });
    const on = new AccountStreamStore(pool, f.sharing.authority, { receipts: true, live: true });
    const statements = async (store: AccountStreamStore) => {
      const query = vi.spyOn(pg.Client.prototype, "query");
      try { await store.read(f.creator, [f.workspace.id], { chats: 10, live: true }); return query.mock.calls.length; } finally { query.mockRestore(); }
    };
    expect(await statements(on)).toBe(await statements(store));
    const queued = { revision: 1, state: "queued", turn: { agentId: "claude", model: "opus", userId: f.creator.id } };
    expect((await on.read(f.creator, [f.workspace.id], { chats: 10, live: true })).chats?.get(f.workspace.id)).toEqual([
      { chatId: "a", revision: 1, queueRevision: 1, live: queued }, { chatId: "b", revision: 1, queueRevision: 0 }]);
    // Without the flag, or for a socket that did not ask, the answer is unchanged; without receipts there is no live state.
    expect((await store.read(f.creator, [f.workspace.id], { chats: 10, live: true })).chats?.get(f.workspace.id)?.[0]).toEqual({ chatId: "a", revision: 1, queueRevision: 1 });
    expect((await on.read(f.creator, [f.workspace.id], { chats: 10 })).chats?.get(f.workspace.id)?.[0]).toEqual({ chatId: "a", revision: 1, queueRevision: 1 });
    expect((await on.read(f.viewer, [f.workspace.id], { chats: 10, live: true })).chats?.get(f.workspace.id)?.[0]).toEqual({ chatId: "a", revision: 1, queueRevision: null });
    // An idle chat is not named: absent is idle.
    await system("UPDATE cloud_v2_prompt_outbox SET state='completed',terminal_at=clock_timestamp() WHERE workspace_id=$1", [f.workspace.id]);
    expect((await on.read(f.creator, [f.workspace.id], { chats: 10, live: true })).chats?.get(f.workspace.id)?.[0]).toEqual({ chatId: "a", revision: 1, queueRevision: 2 });
    await system("UPDATE cloud_v2_prompt_outbox SET state='queued',terminal_at=NULL WHERE workspace_id=$1", [f.workspace.id]);
    // A workspace whose read names no senders gets the state without the sender.
    const senders = vi.spyOn(f.sharing.authority, "snapshots").mockResolvedValue(new Map());
    try {
      expect((await on.read(f.creator, [f.workspace.id], { chats: 10, live: true })).chats?.get(f.workspace.id)?.[0])
        .toEqual({ chatId: "a", revision: 1, queueRevision: 3, live: { ...queued, revision: 3, turn: { agentId: "claude", model: "opus" } } });
    } finally { senders.mockRestore(); }
  });

  it("costs one transaction per read, with or without the baseline", async () => {
    const connect = vi.spyOn(pool, "connect");
    await store.read(f.creator, [f.workspace.id, f.own.id]);
    await store.read(f.creator, [f.workspace.id, f.own.id], { chats: 100 });
    expect(connect).toHaveBeenCalledTimes(2);
    connect.mockRestore();
  });
});
