import { crossBoundary, schedulePlan } from "../test-organization-plan.js";
import http from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import type { AuthedUser } from "../auth.js";
import { configureCloudPersonal } from "../db-context.js";
import { postgresNotificationSubscription, type PostgresNotificationSubscription } from "../postgres-notifications.js";
import { ACCOUNT_STREAM_PATH, ACCOUNT_STREAM_PROTOCOL, type AccountStreamServerFrame } from "./account-stream-contract.js";
import { AccountStreamStore } from "./account-stream-authority.js";
import { ACCOUNT_STREAM_CHANNELS, ACCOUNT_STREAM_WAKE_CHANNELS, AccountStream } from "./account-stream.js";
import { CLOUD_V2_HISTORY_CHANNEL } from "./history-notices.js";
import { teamSharingFixture, type TeamSharingFixture } from "./team-sharing/test-fixture.js";

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
type Client = { frames: AccountStreamServerFrame[]; closed: Promise<number>; code?: number };
type Change = (f: TeamSharingFixture) => Array<[string, unknown[]]>;

/**
 * With wakes on, a notice under a proof no wake has named is released with no read for up to 60 s. Every committed
 * change that ends someone's access must therefore wake the stream before the next notice: each case commits the
 * change alone, with no security event, then a message, and the message must wait for a read that refuses it.
 */
suite("account stream with wakes on: every authority change is read before the next notice", () => {
  let pool: pg.Pool, f: TeamSharingFixture, stream: AccountStream, server: http.Server, listener: PostgresNotificationSubscription;
  let clock = 0, reads = 0, port = 0;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 }); });
  afterAll(async () => pool.end());
  afterEach(async () => {
    stream?.close();
    await listener?.stop();
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
    configureCloudPersonal(pool, false);
  });

  const start = async (personal = false) => {
    f = await teamSharingFixture(pool, { personal });
    clock = 1_000_000; reads = 0;
    const store = new AccountStreamStore(pool, f.sharing.authority, { receipts: true });
    stream = new AccountStream({
      authenticate: async request => {
        const user = f.actors.get(String(request.headers.authorization ?? "").replace(/^Bearer /, ""));
        return user ? { user } : { status: 401 };
      },
      authority: { read: (...args) => { reads++; return store.read(...args); } },
      monotonic: () => clock,
      wakes: "on",
    });
    listener = postgresNotificationSubscription(pool, { channels: [...ACCOUNT_STREAM_CHANNELS, ...ACCOUNT_STREAM_WAKE_CHANNELS],
      onReady: () => stream.notifications(true), onDisconnect: () => stream.notifications(false),
      onNotification: notice => stream.notice(notice.channel, notice.payload) });
    await listener.start();
    await vi.waitFor(() => expect(listener.healthy()).toBe(true));
    server = http.createServer();
    server.on("upgrade", (request, socket, head) => { if (!stream.handleUpgrade(request, socket, head)) socket.destroy(); });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  };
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
  const commit = () => system([[`INSERT INTO cloud_v2_messages(workspace_id,chat_id,msg_id,kind,payload,created_at_ms)
    VALUES($1,'a',$2,'text','{}',1)`, [f.workspace.id, `m${++message}`]]]);
  const follow = async (user: AuthedUser) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${ACCOUNT_STREAM_PATH}`, ACCOUNT_STREAM_PROTOCOL, { headers: { authorization: `Bearer ${user.id}` } });
    const client: Client = { frames: [], closed: new Promise(resolve => ws.on("close", code => { client.code = code; resolve(code); })) };
    ws.on("message", data => client.frames.push(JSON.parse(data.toString())));
    await new Promise((resolve, reject) => { ws.on("open", resolve); ws.on("error", reject); });
    ws.send(JSON.stringify({ type: "subscribe", id: "s", workspaces: [f.workspace.id] }));
    await vi.waitFor(() => expect(client.frames.some(frame => frame.type === "subscribed" && !frame.more)).toBe(true));
    return client;
  };
  const messages = (client: Client) => client.frames.filter(frame => frame.type === "messages");

  /** Follows as `who`, proves a notice 30 s after the read is released with no read, then commits `change` alone. */
  const afterChange = async (who: (f: TeamSharingFixture) => AuthedUser, change: Change, next = commit) => {
    const client = await follow(who(f));
    clock += 30_000;
    await commit();
    await vi.waitFor(() => expect(messages(client)).toHaveLength(1));
    expect(reads, "the proof released the first notice").toBe(1);
    await system(change(f));
    await next();
    return client;
  };
  const viewer = (f: TeamSharingFixture) => f.viewer;
  const session = (user: AuthedUser) => user.authentication.sessionId;

  // The person's own session, account and identity: the read refuses the socket, which closes 4001.
  const closes: Array<[string, Change]> = [
    ["a revoked session", f => [["UPDATE auth_sessions SET status='revoked',revoked_at=now() WHERE provider_session_id=$1", [session(f.viewer)]]]],
    ["a deleted session", f => [["DELETE FROM auth_sessions WHERE provider_session_id=$1", [session(f.viewer)]]]],
    ["a session moved to another person", f => [["UPDATE auth_sessions SET user_id=$2 WHERE provider_session_id=$1", [session(f.viewer), f.outsider.id]]]],
    ["a shortened session", f => [["UPDATE auth_sessions SET provider_session_expires_at=now()-interval '1 second' WHERE provider_session_id=$1", [session(f.viewer)]]]],
    ["a suspended account", f => [["UPDATE users SET auth_status='suspended' WHERE id=$1", [f.viewer.id]]]],
    ["an account revision", f => [["UPDATE users SET auth_revision=auth_revision+1 WHERE id=$1", [f.viewer.id]]]],
    ["a revoked identity", f => [["UPDATE user_identities SET status='revoked' WHERE user_id=$1", [f.viewer.id]]]],
    ["a deleted identity", f => [["DELETE FROM user_identities WHERE user_id=$1", [f.viewer.id]]]],
  ];
  it.each(closes)("closes the socket at %s before the next notice", async (_name, change) => {
    await start();
    const client = await afterChange(viewer, change);
    expect(await client.closed).toBe(4001);
    expect(messages(client)).toHaveLength(1);
    expect(reads).toBe(2);
  });

  // The person keeps their session but loses the workspace: the read removes it.
  const removes: Array<[string, Change]> = [
    ["the member's removal", f => [["DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [f.organizationId, f.viewer.id]]]],
    ["a seat hold", f => [[`INSERT INTO organization_member_seat_periods(org_id,user_id,pro_periods,hold_periods)
      VALUES($1,$2,'{}',tstzmultirange(tstzrange(now()-interval '1 hour',NULL)))
      ON CONFLICT (org_id,user_id) DO UPDATE SET pro_periods='{}',hold_periods=EXCLUDED.hold_periods`, [f.organizationId, f.viewer.id]]]],
    ["the organization's cloud switched off", f => [["UPDATE organizations SET cloud_workspaces_allowed=false WHERE id=$1", [f.organizationId]]]],
    ["the organization's deletion", f => [["UPDATE organizations SET deleted_at=now() WHERE id=$1", [f.organizationId]]]],
    ["the workspace's deletion", f => [["UPDATE cloud_v2_workspaces SET state='deleted' WHERE id=$1", [f.workspace.id]]]],
    ["a private owner", f => [["UPDATE cloud_v2_workspaces SET private_owner_user_id=$2 WHERE id=$1", [f.workspace.id, f.creator.id]]]],
    ["the Creator leaving", f => [["DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [f.organizationId, f.creator.id]]]],
    ["the Creator's account suspended", f => [["UPDATE users SET auth_status='suspended' WHERE id=$1", [f.creator.id]]]],
    ["a Creator outside the organization", f => [["UPDATE cloud_v2_workspaces SET creator_user_id=$2 WHERE id=$1", [f.workspace.id, f.outsider.id]]]],
    ["the workspace's repository source removed", f => [["DELETE FROM cloud_v2_github_sources WHERE workspace_id=$1", [f.workspace.id]]]],
  ];
  it.each(removes)("removes the workspace at %s before the next notice", async (_name, change) => {
    await start();
    const client = await afterChange(viewer, change);
    await vi.waitFor(() => expect(client.frames).toContainEqual({ type: "removed", workspaceId: f.workspace.id }));
    expect(messages(client)).toHaveLength(1);
    expect(reads).toBe(2);
  });

  it.each([0, 30_000])("rechecks a stream on a plan write, start and end with a %i ms old proof", async age => {
    await start();
    const client = await follow(f.viewer);
    let sent = 0;
    const deliver = async (expected: number) => {
      await commit();
      sent++;
      await vi.waitFor(() => expect(messages(client)).toHaveLength(sent));
      expect(reads).toBe(expected);
    };
    clock += age;
    await deliver(1);
    const edges = await schedulePlan(pool, f);
    let expected = 2;
    for (const edge of edges) {
      await deliver(expected);
      clock += age;
      await deliver(expected++);
      await crossBoundary(edge);
    }
    await deliver(expected);
  }, 30_000);

  it("removes the workspace at the organization's hard deletion, through the members it cascades to", async () => {
    await start();
    // The workspace row goes with the organization, so the next notice is notified directly, as a commit would be.
    const client = await afterChange(viewer, f => [["DELETE FROM organizations WHERE id=$1", [f.organizationId]]],
      () => system([["SELECT pg_notify($1,$2)", [CLOUD_V2_HISTORY_CHANNEL, JSON.stringify({ workspaceId: f.workspace.id, chatId: "a", revision: 99 })]]]));
    await vi.waitFor(() => expect(client.frames).toContainEqual({ type: "removed", workspaceId: f.workspace.id }));
    expect(messages(client)).toHaveLength(1);
  });

  it("removes a Personal workspace when its Creator's Pro ends", async () => {
    await start(true);
    const client = await afterChange(f => f.creator, f => [[`UPDATE account_entitlements SET status='expired',cloud_workspaces_allowed=false,
      valid_from=now()-interval '2 hours',valid_until=now()-interval '1 second' WHERE user_id=$1`, [f.creator.id]]]);
    await vi.waitFor(() => expect(client.frames).toContainEqual({ type: "removed", workspaceId: f.workspace.id }));
    expect(messages(client)).toHaveLength(1);
  });

  it("keeps releasing an archived workspace, which the read still answers", async () => {
    await start();
    const client = await afterChange(viewer, f => [["UPDATE cloud_v2_workspaces SET archived_at=clock_timestamp(),archive_reason='inactive' WHERE id=$1", [f.workspace.id]]]);
    await vi.waitFor(() => expect(messages(client)).toHaveLength(2));
    expect(client.frames).not.toContainEqual({ type: "removed", workspaceId: f.workspace.id });
  });

  it("reads again past 60 s with no change, and releases", async () => {
    await start();
    const client = await follow(f.viewer);
    clock += 60_001;
    await commit();
    await vi.waitFor(() => expect(messages(client)).toHaveLength(1));
    expect(reads).toBe(2);
  });

  it("names no other person's change: a stranger's revoked session reads nothing", async () => {
    await start();
    const client = await afterChange(viewer, f => [["UPDATE auth_sessions SET status='revoked',revoked_at=now() WHERE provider_session_id=$1", [session(f.outsider)]]]);
    await vi.waitFor(() => expect(messages(client)).toHaveLength(2));
    expect(reads).toBe(1);
  });
});
