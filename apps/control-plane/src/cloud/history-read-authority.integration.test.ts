import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AuthedUser } from "../auth.js";
import { teamSharingFixture, type TeamSharingFixture } from "./team-sharing/test-fixture.js";

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
suite("a history read answers only while its reader still holds the workspace", () => {
  let pool: pg.Pool;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 6 }); });
  afterAll(() => pool.end());
  afterEach(() => { vi.restoreAllMocks(); });

  async function seeded(personal: boolean) {
    const f = await teamSharingFixture(pool, { personal });
    await f.store.writeHistory(f.workspace.id, { chats: [{ id: "chat" }], messages: { chatId: "chat", rows: [] } });
    return f;
  }
  // Content-Length as the desktop sends it, so a Personal read falls through to the creator route with its body.
  const history = (f: TeamSharingFixture, user: AuthedUser) => {
    const body = JSON.stringify({ op: "messages.since", params: { chatId: "chat", revision: 0 } });
    return f.app.request(`/v1/cloud-v2/workspaces/${f.workspace.id}/history`, { method: "POST", body, headers: {
      "x-test-actor": user.id, "X-Zeros-Team-Sharing": "1", "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) } });
  };
  /** Applies `change` after the route admitted the read, while the mirror read is in flight. */
  async function during(f: TeamSharingFixture, user: AuthedUser, change: () => Promise<unknown>) {
    let entered!: () => void, release!: () => void;
    const reached = new Promise<void>(resolve => { entered = resolve; }), held = new Promise<void>(resolve => { release = resolve; });
    const read = f.store.messageSince.bind(f.store);
    vi.spyOn(f.store, "messageSince").mockImplementationOnce(async (...args) => { entered(); await held; return read(...args); });
    const response = history(f, user); await reached;
    try { await change(); } finally { release(); }
    const reply = await response;
    return { status: reply.status, body: await reply.json() as Record<string, unknown> };
  }
  const lapsePro = (f: TeamSharingFixture) => pool.query(
    "UPDATE account_entitlements SET valid_from=now()-interval '1 hour', valid_until=now()-interval '1 second' WHERE user_id=$1", [f.creator.id]);
  const revokeSession = (user: AuthedUser) => pool.query(
    "UPDATE auth_sessions SET status='revoked',revoked_at=now() WHERE provider_session_id=$1", [user.authentication.sessionId]);

  it("answers a Personal workspace's creator with the result and the workspace it was authorized for", async () => {
    const f = await seeded(true);
    const reply = await history(f, f.creator);
    expect(reply.status).toBe(200);
    expect(await reply.json()).toEqual({ result: expect.any(Object), workspace: { id: f.workspace.id, organizationId: f.organizationId } });
  });

  it("refuses a Personal read whose owner's Pro lapses during it, as a read after the lapse is refused", async () => {
    const f = await seeded(true);
    const reply = await during(f, f.creator, () => lapsePro(f));
    expect(reply).toEqual({ status: 403, body: { error: { code: "pro_required" } } });
    const after = await history(f, f.creator);
    expect({ status: after.status, body: await after.json() }).toEqual(reply);
  });

  it("refuses a Personal read whose session ends during it", async () => {
    const f = await seeded(true);
    const reply = await during(f, f.creator, () => revokeSession(f.creator));
    expect(reply).toEqual({ status: 401, body: { error: { code: "session_revoked" } } });
  });

  it("refuses a Personal read whose account stops being active during it", async () => {
    const f = await seeded(true);
    const reply = await during(f, f.creator, () => pool.query("UPDATE users SET auth_status='suspended' WHERE id=$1", [f.creator.id]));
    expect(reply).toEqual({ status: 401, body: { error: { code: "session_revoked" } } });
  });

  it("refuses a Personal read whose workspace moves to another organization during it, rather than naming the old one", async () => {
    const f = await seeded(true), moved = randomUUID();
    await pool.query(`INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed)
      VALUES($1,$2,'Moved',$3,false,true)`, [moved, `org-${moved}`, f.creator.id]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner')", [moved, f.creator.id]);
    const reply = await during(f, f.creator, () => pool.query("UPDATE cloud_v2_workspaces SET org_id=$2 WHERE id=$1", [f.workspace.id, moved]));
    expect(reply).toEqual({ status: 404, body: { error: { code: "not_found" } } });
  });

  it("checks session and workspace in one database snapshot after reading Personal history", async () => {
    const f = await seeded(true);
    const query = vi.spyOn(pg.Client.prototype, "query");
    const read = f.store.messageSince.bind(f.store);
    vi.spyOn(f.store, "messageSince").mockImplementationOnce(async (...args) => {
      const result = await read(...args);
      query.mockClear();
      return result;
    });
    const reply = await history(f, f.creator);
    expect(reply.status).toBe(200);
    const checks = query.mock.calls.map(([text]) => String(text)).filter(text => /auth_sessions|cloud_v2_workspaces/.test(text));
    expect(checks).toHaveLength(1);
    expect(checks[0]).toContain("auth_sessions");
    expect(checks[0]).toContain("cloud_v2_workspaces");
  });

  it("answers a team viewer, and refuses one whose membership or session ends during the read", async () => {
    const f = await seeded(false);
    const ok = await history(f, f.viewer);
    expect(ok.status).toBe(200);
    expect((await ok.json()).workspace).toEqual({ id: f.workspace.id, organizationId: f.organizationId });
    const removed = await during(f, f.viewer, () =>
      pool.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [f.organizationId, f.viewer.id]));
    expect(removed).toEqual({ status: 404, body: { error: { code: "not_found", message: "Cloud workspace not found" } } });
    const g = await seeded(false);
    const revoked = await during(g, g.viewer, () => revokeSession(g.viewer));
    expect(revoked.status).toBe(401);
    expect(revoked.body.result).toBeUndefined();
  });
});
