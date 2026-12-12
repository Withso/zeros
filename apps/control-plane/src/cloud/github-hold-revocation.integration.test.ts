import { createHash, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SYSTEM_DATABASE_CONTEXT } from "../db-context.js";
import { withSystemTx } from "../db.js";
import { ingestWorkOSManagementEvent } from "../workos-sync-events.js";
import { CLOUD_V2_GITHUB_TOKEN_LONG_HOLD_MS } from "./worker-routes.js";
import { executionFixture, type ExecutionFixture } from "./execution/test-fixture.js";

// A github-token-hold-v2 worker keeps a creator's GitHub credential for up to two hours. It drops it on a login revision
// change (pushed, else read by its next activity report), a refused session, or a stop. Every way the person can lose
// that credential must produce one of those signals at once, and the broker must re-decide the next request.
const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
suite("a held GitHub credential after its person loses it", () => {
  let pool: pg.Pool, f: ExecutionFixture, listener: pg.PoolClient, pushed: { channel: string; payload: string }[];
  const features = () => `${f.features.split(",").filter(value => value !== "acting-user-v1").join(",")},github-token-hold-v1,github-token-hold-v2`;
  const token = (body: Record<string, unknown> = {}) => f.worker("github-token", { purpose: "git", ...body }, { features: features() });
  const activity = () => f.worker("activity", { idle: true }, { features: features() });
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 }); });
  afterAll(async () => pool.end());
  let held: { token: string; expiresAt: number }, revision: string;
  beforeEach(async () => {
    f = await executionFixture(pool, { teamOwnership: true });
    expect((await f.hello(features())).status).toBe(200);
    const granted = await token();
    expect(granted.status).toBe(200);
    held = await granted.json() as typeof held;
    expect(held.expiresAt).toBeGreaterThan(Date.now() + CLOUD_V2_GITHUB_TOKEN_LONG_HOLD_MS - 60_000);
    const reply = await activity();
    expect(reply.status).toBe(200);
    revision = (await reply.json() as { loginRevision: string }).loginRevision;
    listener = await pool.connect();
    pushed = [];
    listener.on("notification", notice => { pushed.push({ channel: notice.channel, payload: notice.payload ?? "" }); });
    await listener.query("LISTEN zeros_cloud_v2_logins; LISTEN zeros_cloud_github_access");
  });
  afterEach(async () => {
    await listener?.query("UNLISTEN *").catch(() => {});
    listener?.removeAllListeners("notification");
    listener?.release();
    await f?.close();
  });

  /** What the worker sees at its next activity report, and whether that makes it drop the held credential. */
  async function workerSignal(): Promise<"refused" | "stopped" | "revision" | "none"> {
    const reply = await activity();
    if (reply.status === 401) return "refused";
    expect(reply.status).toBe(200);
    const body = await reply.json() as { loginRevision: string; state: string };
    if (["stopped", "failed", "deleting", "deleted"].includes(body.state)) return "stopped";
    return BigInt(body.loginRevision) > BigInt(revision) ? "revision" : "none";
  }
  /** The creator's change in this organization was announced on `channel` to this instance's relay, which re-reads its
   * connected worker's configuration. */
  const announcedOn = (channel: string) => pushed.some(notice => notice.channel === channel &&
    JSON.parse(notice.payload).ownerUserId === f.creator.id && JSON.parse(notice.payload).organizationId === f.organizationId);
  async function announced(channel: "zeros_cloud_v2_logins" | "zeros_cloud_github_access") {
    await expect.poll(() => announcedOn(channel), { timeout: 3_000 }).toBe(true);
  }
  async function refusedNext(body: Record<string, unknown> = {}) {
    const response = await token(body);
    expect([401, 409], await response.clone().text()).toContain(response.status);
    expect(await response.text()).not.toContain("synthetic-");
  }

  const workosLink = async () => {
    const workosOrganization = `org_${randomUUID().replaceAll("-", "")}`;
    await pool.query(`INSERT INTO workos_organization_links(organization_id,workos_organization_id,external_id,state)
      VALUES($1::uuid,$2,$1::text,'active')`, [f.organizationId, workosOrganization]);
    return workosOrganization;
  };
  const event = (name: string, data: Record<string, unknown>) =>
    ({ id: `event_${randomUUID().replaceAll("-", "")}`, event: name, createdAt: new Date().toISOString(), data });

  // (a) Sign-out and session revocation. The workspace stays the person's (the worker is not bound to a device session),
  // so the broker grants again after re-checking that access; the held credential must still go at once.
  it("drops the hold when the creator's session is revoked through WorkOS", async () => {
    const result = await ingestWorkOSManagementEvent(pool, event("session.revoked",
      { id: f.creator.authentication.sessionId, userId: f.creator.identity.subject, updatedAt: new Date().toISOString() }), "webhook");
    expect(result).toEqual({ status: "applied" });
    expect(await workerSignal()).toBe("revision");
    await announced("zeros_cloud_v2_logins");
    expect((await token()).status).toBe(200);
  });

  /** A sign-out as account-sessions.ts writes it: the session's tombstone and its event, in one statement. */
  const SIGN_OUT = `WITH ended AS (UPDATE auth_sessions SET status='revoked',revoked_at=now(),revocation_reason='user_requested_signout'
      WHERE provider_session_id=$1 RETURNING user_id,provider_session_id)
    INSERT INTO security_events(kind,user_id,provider_session_id,payload)
      SELECT 'session.revoked',user_id,provider_session_id,'{"reason":"user_requested_signout"}'::jsonb FROM ended`;

  it("drops the hold when the creator signs a session out", async () => {
    await pool.query(SIGN_OUT, [f.creator.authentication.sessionId]);
    expect(await workerSignal()).toBe("revision");
    await announced("zeros_cloud_v2_logins");
    expect((await token()).status).toBe(200);
  });

  it("leaves the login revision alone when a session expires, or an ended session is revoked", async () => {
    const revision = async () => (await pool.query("SELECT login_revision::text FROM cloud_v2_workspaces WHERE id=$1", [f.workspace.id])).rows[0].login_revision as string;
    const before = await revision();
    // An expired session carries revoked_at too (0013_auth_lifecycle.sql), but it is not a revocation.
    await pool.query("UPDATE auth_sessions SET status='expired',revoked_at=now() WHERE provider_session_id=$1", [f.creator.authentication.sessionId]);
    expect(await revision()).toBe(before);
    await listener.query("SELECT 1");
    expect(announcedOn("zeros_cloud_v2_logins")).toBe(false);
    // Revoking a session that has already ended changes nothing either.
    await pool.query("UPDATE auth_sessions SET status='revoked',revocation_reason='user_requested_signout' WHERE provider_session_id=$1",
      [f.creator.authentication.sessionId]);
    expect(await revision()).toBe(before);
  });

  it("advances the login revision once when a revoked session is revoked again", async () => {
    const revision = async () => (await pool.query("SELECT login_revision::text FROM cloud_v2_workspaces WHERE id=$1", [f.workspace.id])).rows[0].login_revision as string;
    await pool.query(SIGN_OUT, [f.creator.authentication.sessionId]);
    const after = await revision();
    await pool.query("UPDATE auth_sessions SET status='revoked',revoked_at=now() WHERE provider_session_id=$1", [f.creator.authentication.sessionId]);
    expect(await revision()).toBe(after);
  });

  it("leaves an activated workspace's login revision alone when its creator signs out", async () => {
    // An activated workspace's credentials follow each turn's lease, not this hold.
    await pool.query("UPDATE cloud_v2_workspaces SET execution_mode='active',execution_initiator_user_id=$2,execution_intent_id=$3 WHERE id=$1",
      [f.workspace.id, f.creator.id, randomUUID()]);
    const before = (await pool.query("SELECT login_revision::text FROM cloud_v2_workspaces WHERE id=$1", [f.workspace.id])).rows[0].login_revision;
    await pool.query(SIGN_OUT, [f.creator.authentication.sessionId]);
    expect((await pool.query("SELECT login_revision::text FROM cloud_v2_workspaces WHERE id=$1", [f.workspace.id])).rows[0].login_revision).toBe(before);
    // A notification committed before this round trip is delivered ahead of its answer on the same session.
    await listener.query("SELECT 1");
    expect(announcedOn("zeros_cloud_v2_logins")).toBe(false);
  });

  // A shutdown that revokes the worker locks the workspace, then deletes its tickets (CloudV2Store.transition with
  // revoke); a sign-out must take the same locks in the same order, or one of the two is chosen as a deadlock victim.
  it("commits a sign-out that waits behind a shutdown revoking the same workspace", async () => {
    await pool.query(`INSERT INTO cloud_v2_tokens(token_hash,workspace_id,kind,user_id,expires_at,provider_session_id)
      VALUES(sha256(gen_random_uuid()::text::bytea),$1,'connect',$2,clock_timestamp()+interval '1 minute',$3)`,
    [f.workspace.id, f.creator.id, f.creator.authentication.sessionId]);
    const stop = await pool.connect(), signOut = await pool.connect();
    try {
      await stop.query(`BEGIN; ${SYSTEM_DATABASE_CONTEXT}`);
      await stop.query("UPDATE cloud_v2_workspaces SET state='stopped',worker_token_hash=NULL,worker_boot_id=NULL WHERE id=$1", [f.workspace.id]);
      await signOut.query(`BEGIN; ${SYSTEM_DATABASE_CONTEXT}`);
      const pid = (await signOut.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      const revoking = signOut.query(SIGN_OUT, [f.creator.authentication.sessionId])
        .then(() => "committed", (error: Error) => error.message);
      await vi.waitFor(async () => expect((await pool.query("SELECT cardinality(pg_blocking_pids($1)) > 0 AS waiting", [pid])).rows[0].waiting).toBe(true));
      const deleting = stop.query("DELETE FROM cloud_v2_tokens WHERE workspace_id=$1", [f.workspace.id])
        .then(() => "committed", (error: Error) => error.message);
      expect(await deleting).toBe("committed");
      await stop.query("COMMIT");
      expect(await revoking).toBe("committed");
      await signOut.query("COMMIT");
    } finally {
      await stop.query("ROLLBACK").catch(() => {}); await signOut.query("ROLLBACK").catch(() => {});
      stop.release(); signOut.release();
    }
    expect((await pool.query("SELECT count(*)::int AS n FROM security_events WHERE kind='session.revoked' AND user_id=$1", [f.creator.id])).rows[0].n).toBe(1);
  });

  // A Local Command request locks its workspace, then the target Mac (CloudLocalCommands.create); a WorkOS revocation
  // fences that Mac from its auth_sessions write, before it records the security event.
  it("commits a WorkOS session revocation that waits behind a Local Command request for the creator's Mac", async () => {
    const device = randomUUID();
    await withSystemTx(pool, tx => tx.query(`INSERT INTO local_command_devices(user_id,device_id,provider_session_id,registration_id,instance_id,
        registration_request_id,registration_hash,name) VALUES($1,$2,$3,gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),sha256('fixture'::bytea),'Mac')`,
    [f.creator.id, device, f.creator.authentication.sessionId]));
    const request = await pool.connect();
    let revoking: Promise<string> | undefined;
    try {
      await request.query(`BEGIN; ${SYSTEM_DATABASE_CONTEXT}`);
      await request.query("SELECT id FROM cloud_v2_workspaces WHERE id=$1 FOR UPDATE", [f.workspace.id]);
      const waiting = new Set((await pool.query<{ pid: number }>("SELECT pid FROM pg_stat_activity WHERE cardinality(pg_blocking_pids(pid)) > 0")).rows.map(row => row.pid));
      revoking = ingestWorkOSManagementEvent(pool, event("session.revoked",
        { id: f.creator.authentication.sessionId, userId: f.creator.identity.subject, updatedAt: new Date().toISOString() }), "webhook")
        .then(result => result.status, (error: Error) => error.message);
      await vi.waitFor(async () => expect((await pool.query<{ pid: number }>("SELECT pid FROM pg_stat_activity WHERE cardinality(pg_blocking_pids(pid)) > 0"))
        .rows.some(row => !waiting.has(row.pid))).toBe(true));
      const locked = await request.query("SELECT device_id FROM local_command_devices WHERE user_id=$1 AND device_id=$2 FOR UPDATE", [f.creator.id, device])
        .then(() => "locked", (error: Error) => error.message);
      expect(locked).toBe("locked");
      await request.query("COMMIT");
      expect(await revoking).toBe("applied");
    } finally {
      await request.query("ROLLBACK").catch(() => {});
      request.release();
      await revoking;
    }
    expect(await workerSignal()).toBe("revision");
    expect((await withSystemTx(pool, tx => tx.query("SELECT revoked_at IS NOT NULL AS revoked FROM local_command_devices WHERE device_id=$1", [device]))).rows)
      .toEqual([{ revoked: true }]);
  });

  it("leaves another person's workspace alone when they sign out", async () => {
    await pool.query(SIGN_OUT, [f.viewer.authentication.sessionId]);
    expect(await workerSignal()).toBe("none");
    expect((await token()).status).toBe(200);
  });

  // (b) The organization membership removed through WorkOS.
  it("refuses the worker when WorkOS removes the creator from the organization", async () => {
    const workosOrganization = await workosLink();
    const result = await ingestWorkOSManagementEvent(pool, event("organization_membership.deleted", {
      id: `om_${randomUUID().replaceAll("-", "")}`, organizationId: workosOrganization, userId: f.creator.identity.subject,
      status: "inactive", directoryManaged: false, role: { slug: "owner" }, updatedAt: new Date().toISOString() }), "webhook");
    expect(result).toEqual({ status: "applied" });
    await refusedNext();
    expect(await workerSignal()).toBe("refused");
  });

  // (c) The legacy creator rules: an active account in an organization with cloud workspaces on.
  it.each([
    ["the creator is removed in Zeros", async () => pool.query(`WITH gone AS (DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2 RETURNING org_id)
      INSERT INTO security_events(kind,user_id,org_id,payload) SELECT 'organization.access_revoked',$2,org_id,'{"reason":"zeros_member_removed"}'::jsonb FROM gone`,
    [f.organizationId, f.creator.id])],
    ["the creator's account is revoked", async () => pool.query(`WITH revoked AS (UPDATE users SET auth_status='suspended' WHERE id=$1 RETURNING id)
      INSERT INTO security_events(kind,user_id,payload) SELECT 'account.revoked',id,'{}'::jsonb FROM revoked`, [f.creator.id])],
    ["the organization turns cloud workspaces off", async () => pool.query("UPDATE organizations SET cloud_workspaces_allowed=false WHERE id=$1", [f.organizationId])],
  ])("refuses the worker when %s", async (_name, change) => {
    await change();
    await refusedNext();
    expect(await workerSignal()).toBe("refused");
  });

  // (d) Member and payer changes: a seat Hold from the organization's membership, and the payer's entitlement change.
  it.each([
    ["a seat Hold", async () => pool.query(`INSERT INTO organization_member_seat_periods(org_id,user_id,pro_periods,hold_periods)
      VALUES($1,$2,'{}',tstzmultirange(tstzrange(now()-interval '1 minute',NULL)))
      ON CONFLICT (org_id,user_id) DO UPDATE SET pro_periods='{}',hold_periods=EXCLUDED.hold_periods`, [f.organizationId, f.creator.id])],
    ["a payer entitlement change", async () => pool.query(`INSERT INTO security_events(kind,user_id,payload)
      VALUES('account.authorization_changed',$1,'{"reason":"pro_entitlement_changed"}'::jsonb)`, [f.creator.id])],
  ])("refuses the worker after %s", async (_name, change) => {
    await change();
    await refusedNext();
    expect(await workerSignal()).toBe("refused");
  });

  // (e) GitHub: the connection disconnected, or the repository no longer reachable through it.
  it("drops the hold and grants nothing once the creator disconnects GitHub", async () => {
    const scope = { organizationId: f.organizationId, userId: f.creator.id }, store = f.github.connections.store;
    await store.disconnect(scope, await store.fingerprint(scope), "pat");
    await announced("zeros_cloud_v2_logins");
    expect(await workerSignal()).toBe("revision");
    await refusedNext();
  });

  it("drops the hold and grants nothing once the repository is no longer reachable through the connection", async () => {
    f.denied.add(`${f.creator.id}:42`);
    await pool.query("UPDATE cloud_github_source_verifications SET verified_at=verified_at-interval '11 minutes' WHERE owner_user_id=$1", [f.creator.id]);
    await refusedNext();
    await announced("zeros_cloud_github_access");
    expect(await workerSignal()).toBe("revision");
    await refusedNext();
  });

  // The worker's own GitHub refusal: it drops the credential itself and reports it, which ends the credential for all.
  it("grants nothing after the worker reports the held credential refused", async () => {
    await refusedNext({ failedTokenSha256: createHash("sha256").update(held.token).digest("hex") });
    await refusedNext();
  });
});
