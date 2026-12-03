import http from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import type { AuthedUser } from "../auth.js";
import { postgresNotificationSubscription, type PostgresNotificationSubscription } from "../postgres-notifications.js";
import { ACCOUNT_STREAM_PATH, ACCOUNT_STREAM_PROTOCOL, type AccountStreamServerFrame } from "./account-stream-contract.js";
import { AccountStreamStore } from "./account-stream-authority.js";
import { ACCOUNT_STREAM_CHANNELS, AccountStream } from "./account-stream.js";
import { teamSharingFixture, type TeamSharingFixture } from "./team-sharing/test-fixture.js";

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
type Client = { frames: AccountStreamServerFrame[]; closed: Promise<number> };

suite("account stream through PostgreSQL: committed notices, released under the relay's authority rule", () => {
  let pool: pg.Pool, f: TeamSharingFixture, stream: AccountStream, server: http.Server, listener: PostgresNotificationSubscription;
  let clock = 0, reads = 0, port = 0;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 }); });
  afterAll(async () => pool.end());
  beforeEach(async () => {
    f = await teamSharingFixture(pool);
    clock = Date.now(); reads = 0;
    const store = new AccountStreamStore(pool, f.sharing.authority, { receipts: true });
    stream = new AccountStream({
      authenticate: async request => {
        const user = f.actors.get(String(request.headers.authorization ?? "").replace(/^Bearer /, ""));
        return user ? { user } : { status: 401 };
      },
      authority: { read: (...args) => { reads++; return store.read(...args); } },
      monotonic: () => clock,
    });
    listener = postgresNotificationSubscription(pool, { channels: ACCOUNT_STREAM_CHANNELS,
      onReady: () => stream.notifications(true), onDisconnect: () => stream.notifications(false),
      onNotification: notice => stream.notice(notice.channel, notice.payload) });
    await listener.start();
    await vi.waitFor(() => expect(listener.healthy()).toBe(true));
    server = http.createServer();
    server.on("upgrade", (request, socket, head) => { if (!stream.handleUpgrade(request, socket, head)) socket.destroy(); });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterEach(async () => {
    stream.close();
    await listener.stop();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  const system = async (statements: Array<[string, unknown[]]>) => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.system','on',true),set_config('app.cloud_execution_protocol','1',true)");
      for (const [sql, values] of statements) await client.query(sql, values);
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
  };
  let message = 0;
  const commit = (chatId = "a") => system([[`INSERT INTO cloud_v2_messages(workspace_id,chat_id,msg_id,kind,payload,created_at_ms)
    VALUES($1,$2,$3,'text','{"text":"Secret"}',1)`, [f.workspace.id, chatId, `m${++message}`]]]);
  const follow = async (user: AuthedUser) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${ACCOUNT_STREAM_PATH}`, ACCOUNT_STREAM_PROTOCOL, { headers: { authorization: `Bearer ${user.id}` } });
    const client: Client = { frames: [], closed: new Promise(resolve => ws.on("close", code => resolve(code))) };
    ws.on("message", data => client.frames.push(JSON.parse(data.toString())));
    await new Promise((resolve, reject) => { ws.on("open", resolve); ws.on("error", reject); });
    ws.send(JSON.stringify({ type: "subscribe", id: "s", workspaces: [f.workspace.id] }));
    await vi.waitFor(() => expect(client.frames.some(frame => frame.type === "subscribed" && !frame.more)).toBe(true));
    return client;
  };
  const messages = (client: Client) => client.frames.filter(frame => frame.type === "messages");

  it("delivers a committed revision with identifiers only, and reads nothing for it or while idle", async () => {
    const client = await follow(f.creator);
    await commit();
    await vi.waitFor(() => expect(messages(client)).toEqual([{ type: "messages", workspaceId: f.workspace.id, chatId: "a", revision: 1 }]));
    expect(JSON.stringify(client.frames)).not.toContain("Secret");
    clock += 600_000;
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(reads).toBe(1);
  });

  it("re-reads once when the proof is older than 5 s, then releases", async () => {
    const client = await follow(f.creator);
    clock += 5_001;
    await commit("a"); await commit("b");
    await vi.waitFor(() => expect(messages(client)).toHaveLength(2));
    expect(reads).toBe(2);
  });

  it("stops at a member's removal, notified as a security event, without waiting out the window", async () => {
    const client = await follow(f.viewer);
    await system([
      ["DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [f.organizationId, f.viewer.id]],
      ["INSERT INTO security_events(kind,user_id,org_id,payload) VALUES('organization.access_revoked',$1,$2,'{}')", [f.viewer.id, f.organizationId]],
    ]);
    await commit();
    await vi.waitFor(() => expect(client.frames).toContainEqual({ type: "removed", workspaceId: f.workspace.id }));
    expect(messages(client)).toEqual([]);
  });

  it("closes at a shortened session, notified as an authorization hint, without waiting out the window", async () => {
    const client = await follow(f.creator);
    await system([["UPDATE auth_sessions SET provider_session_expires_at=now()-interval '1 second' WHERE provider_session_id=$1", [f.creator.authentication.sessionId]]]);
    await commit();
    expect(await client.closed).toBe(4001);
    expect(messages(client)).toEqual([]);
  });

  it("waits out the 5 s window for a change no notification names: a private-owner-only update", async () => {
    const client = await follow(f.admin);
    await system([["UPDATE cloud_v2_workspaces SET private_owner_user_id=$2 WHERE id=$1", [f.workspace.id, f.creator.id]]]);
    await commit();
    await vi.waitFor(() => expect(messages(client)).toHaveLength(1));
    clock += 5_001;
    await commit();
    await vi.waitFor(() => expect(client.frames).toContainEqual({ type: "removed", workspaceId: f.workspace.id }));
    expect(messages(client)).toHaveLength(1);
  });
});
