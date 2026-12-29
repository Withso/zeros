import { schedulePlan, withPlanOperator } from "../test-organization-plan.js";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { exportJWK, generateKeyPair, SignJWT, type KeyLike } from "jose";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createRequestAuthenticator } from "../auth.js";
import { AUTH_CLAIM_NAMESPACE } from "../auth-token-contract.js";
import type { Config } from "../config.js";
import { withSystemTx } from "../db.js";
import { configureCloudPersonal } from "../db-context.js";
import { resetMigratedTestDatabase } from "../test-database.js";
import { ACCOUNT_STREAM_INPUTS, AccountStreamStore } from "./account-stream-authority.js";
import { ACCOUNT_STREAM_WAKE_CHANNELS } from "./account-stream.js";
import { teamSharingFixture } from "./team-sharing/test-fixture.js";

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const AUTHORIZATION = "zeros_cloud_v2_authorization";
const CHANNELS = [...ACCOUNT_STREAM_WAKE_CHANNELS, AUTHORIZATION];
/** The trigger functions behind each way a change reaches the stream (ACCOUNT_STREAM_INPUTS). */
const WAYS: Record<string, string[]> = {
  sign_in: ["notify_sign_in_verdict"],
  scope: ["notify_security_stream_scope"],
  authorization: ["notify_cloud_v2_authorization", "notify_cloud_v2_account_organizations"],
};

suite("account stream wakes (A2): every input of the read announces the changes that can end access", () => {
  let pool: pg.Pool;
  const listeners: pg.Client[] = [];
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 }); });
  afterEach(async () => { vi.restoreAllMocks(); configureCloudPersonal(pool, false); for (const client of listeners.splice(0)) await client.end(); });
  afterAll(async () => pool.end());

  /** Hears the wake channels; `after` runs a write and returns what it notified, by channel, once a barrier arrives. */
  const listen = async (channels = CHANNELS) => {
    const client = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
    await client.connect();
    listeners.push(client);
    const heard: string[] = [];
    client.on("notification", notice => heard.push(`${notice.channel} ${notice.payload ?? ""}`));
    for (const channel of channels) await client.query(`LISTEN ${channel}`);
    const after = async (write: () => Promise<unknown>) => {
      heard.length = 0;
      await write();
      // A barrier notified after the write arrives after anything the write notified (commit order).
      await pool.query(`SELECT pg_notify('${AUTHORIZATION}', 'barrier')`);
      await expect.poll(() => heard.includes(`${AUTHORIZATION} barrier`), { timeout: 5_000 }).toBe(true);
      return [...new Set(heard)].filter(entry => entry !== `${AUTHORIZATION} barrier`).sort();
    };
    return after;
  };
  const system = (sql: string, values: unknown[]) => withSystemTx(pool, tx => tx.query(sql, values));

  it("names every table the read touches, team and Personal, with a trigger behind each way", async () => {
    // Collects what each transaction read, just before it commits. Only a fresh connection running nothing else gives
    // the read's own scans: the view lists what a backend read since its last statistics flush.
    const read = new Set<string>(), query = pg.Client.prototype.query;
    vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (this: pg.Client, ...args: unknown[]) {
      if (args[0] === "COMMIT") {
        return (query as (...values: unknown[]) => Promise<pg.QueryResult<{ relname: string }>>).call(this,
          "SELECT relname FROM pg_stat_xact_user_tables WHERE coalesce(seq_scan,0)+coalesce(idx_scan,0)>0")
          .then(result => { for (const row of result.rows) read.add(row.relname); return (query as (...values: unknown[]) => unknown).apply(this, args); });
      }
      return (query as (...values: unknown[]) => unknown).apply(this, args);
    } as never);
    const measure = async (personal: boolean) => {
      const f = await teamSharingFixture(pool, { personal });
      const fresh = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 1 });
      configureCloudPersonal(fresh, personal);
      try {
        const store = new AccountStreamStore(fresh, f.sharing.authority, { receipts: true, live: true });
        const tables = new Set<string>();
        for (const user of personal ? [f.creator] : [f.creator, f.viewer]) {
          read.clear();
          const answer = await store.read(user, [f.workspace.id, f.own.id], { chats: 10, live: true });
          expect(answer.session, user.id).toBe(true);
          expect(answer.workspaces.get(f.workspace.id)?.history, user.id).toBe(true);
          for (const table of read) tables.add(table);
        }
        return tables;
      } finally { await fresh.end(); }
    };
    const team = await measure(false), personal = await measure(true);
    const listed = Object.keys(ACCOUNT_STREAM_INPUTS);
    expect([...team].filter(table => !listed.includes(table)).sort(), "team").toEqual([]);
    expect([...personal].filter(table => !listed.includes(table)).sort(), "Personal").toEqual([]);
    // Nothing listed is stale: every table is read in one configuration or the other.
    expect([...new Set([...team, ...personal])].sort()).toEqual([...listed].sort());
    expect([...personal].filter(table => !team.has(table)).sort()).toEqual(["account_entitlements", "staff_pro_benefits"]);
    vi.restoreAllMocks();

    const triggers = (await pool.query<{ relname: string; proname: string }>(`SELECT DISTINCT c.relname, p.proname FROM pg_trigger t
      JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_proc p ON p.oid=t.tgfoid WHERE NOT t.tgisinternal`)).rows;
    for (const [table, ways] of Object.entries(ACCOUNT_STREAM_INPUTS)) {
      for (const way of ways) {
        if (!WAYS[way]) continue;
        expect(triggers.some(row => row.relname === table && WAYS[way]!.includes(row.proname)), `${table} ${way}`).toBe(true);
      }
    }
  });

  it("sends one notice per channel for a plan or seat ordering change and none for routine writes", async () => {
    const worker = "zeros_cloud_v2_worker_session";
    const f = await teamSharingFixture(pool), after = await listen([AUTHORIZATION, worker]);
    const pair = [AUTHORIZATION, worker].map(channel => `${channel} o:${f.organizationId}`);
    const membership = [f.organizationId, f.viewer.id];
    expect(await after(() => schedulePlan(pool, f))).toEqual(pair);
    const change = (sql: string) => withPlanOperator(pool, f.creator.id, client => client.query(sql, [f.organizationId]));
    expect(await after(() => change("UPDATE organization_plans SET plan='max' WHERE org_id=$1"))).toEqual(pair);
    expect(await after(() => change("DELETE FROM organization_plans WHERE org_id=$1"))).toEqual(pair);
    expect(await after(() => system("UPDATE organization_members SET role='admin' WHERE org_id=$1 AND user_id=$2", membership))).toEqual(pair);
    expect(await after(() => system("UPDATE organization_members SET created_at=created_at-interval '1 day' WHERE org_id=$1 AND user_id=$2", membership))).toEqual(pair);
    expect(await after(() => system("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'member')", [f.organizationId, f.outsider.id]))).toEqual(pair);
    expect(await after(() => system("UPDATE organization_members SET role=role WHERE org_id=$1 AND user_id=$2", membership))).toEqual([]);
    expect(await after(() => system("UPDATE organizations SET name='Renamed' WHERE id=$1", [f.organizationId]))).toEqual([]);
  });

  it("notifies each change that can end access, and not a wake, a stop, a rename or a no-op", async () => {
    const f = await teamSharingFixture(pool), after = await listen();
    const workspace = `${AUTHORIZATION} w:${f.workspace.id}`, organization = `${AUTHORIZATION} o:${f.organizationId}`;
    expect(await after(() => system("UPDATE cloud_v2_workspaces SET state='starting' WHERE id=$1", [f.workspace.id]))).toEqual([]);
    expect(await after(() => system("UPDATE cloud_v2_workspaces SET state='stopped' WHERE id=$1", [f.workspace.id]))).toEqual([]);
    expect(await after(() => system("UPDATE cloud_v2_workspaces SET execution_mode=execution_mode WHERE id=$1", [f.workspace.id]))).toEqual([]);
    expect(await after(() => system("UPDATE cloud_v2_workspaces SET execution_mode='active' WHERE id=$1", [f.workspace.id]))).toEqual([workspace]);
    expect(await after(() => system("UPDATE cloud_v2_workspaces SET state='deleting' WHERE id=$1", [f.workspace.id]))).toContain(workspace);

    expect(await after(() => system("UPDATE organizations SET name='Renamed' WHERE id=$1", [f.organizationId]))).toEqual([]);
    expect(await after(() => system("UPDATE organizations SET cloud_workspaces_allowed=false WHERE id=$1", [f.organizationId]))).toContain(organization);

    // A revocation: auth_sessions_check ties revoked_at to status, whose change the sign-in trigger announces; the
    // app-access trigger (0306) names the person on the scope channel too.
    expect((await after(() => system("UPDATE auth_sessions SET status='revoked',revoked_at=now() WHERE provider_session_id=$1", [f.viewer.authentication.sessionId]))).sort())
      .toEqual([`zeros_security_stream_scope ${f.viewer.id}`, `zeros_sign_in u:${f.viewer.id}`]);

    // A member removed: the scope channel names the person, the authorization channel the organization.
    expect(await after(() => system("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [f.organizationId, f.viewer.id])))
      .toEqual(expect.arrayContaining([organization, `zeros_security_stream_scope ${f.viewer.id}`]));

    // An account suspended: every organization it belongs to, since others read its workspaces through it.
    expect(await after(() => system("UPDATE users SET auth_status='suspended' WHERE id=$1", [f.admin.id])))
      .toEqual(expect.arrayContaining([organization, `zeros_sign_in u:${f.admin.id}`]));

    // Personal Pro: any entitlement or staff benefit write (operator and billing paths, not the app role).
    expect(await after(() => pool.query("UPDATE account_entitlements SET valid_until=now()+interval '1 day' WHERE user_id=$1", [f.creator.id])))
      .toEqual([`${AUTHORIZATION} u:${f.creator.id}`]);
    expect(await after(() => pool.query("INSERT INTO staff_pro_benefits(user_id) VALUES($1)", [f.outsider.id])))
      .toEqual([`${AUTHORIZATION} u:${f.outsider.id}`]);

    expect(await after(() => system("UPDATE organizations SET deleted_at=now() WHERE id=$1", [f.organizationId]))).toContain(organization);
  });

  describe("routine sign-in activity", () => {
    let server: Server, privateKey: KeyLike, config: Config;
    const ISSUER = "https://identity.example.test/user_management/client_desktop", AUDIENCE = "https://api.example.test";
    beforeAll(async () => {
      const keys = await generateKeyPair("RS256");
      privateKey = keys.privateKey;
      const jwk = { ...await exportJWK(keys.publicKey), kid: "test", alg: "RS256", use: "sig" };
      server = createServer((_, response) => { response.setHeader("content-type", "application/json"); response.end(JSON.stringify({ keys: [jwk] })); });
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      config = { auth: { provider: "workos", issuer: ISSUER, jwksUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/jwks`,
        audience: AUDIENCE, webClientId: "client_web", desktopClientId: "client_desktop" } } as unknown as Config;
    });
    afterAll(async () => { await new Promise(resolve => server.close(resolve)); });
    const token = (who: { sub: string; sid: string }, lifetime: number) => {
      const now = Math.floor(Date.now() / 1000);
      return new SignJWT({ sid: who.sid, client_id: "client_desktop", [`${AUTH_CLAIM_NAMESPACE}email`]: `${who.sub}@example.test`,
        [`${AUTH_CLAIM_NAMESPACE}email_verified`]: true })
        .setProtectedHeader({ alg: "RS256", kid: "test" }).setIssuer(ISSUER).setAudience(AUDIENCE).setSubject(who.sub)
        .setJti(randomUUID()).setIssuedAt(now).setExpirationTime(now + lifetime).sign(privateKey);
    };

    it("notifies on a person's first sign-in only: a session touch and a token refresh notify no wake channel", async () => {
      await resetMigratedTestDatabase(pool);
      const after = await listen(), authenticate = createRequestAuthenticator(config, pool);
      const who = { sub: `user_${randomUUID()}`, sid: `session_${randomUUID()}` };
      const request = async (bearer: string) => {
        const result = await authenticate({ authorization: `Bearer ${bearer}`, method: "GET", path: "/v1/me" });
        if ("status" in result) throw new Error(`refused ${result.status}`);
        return result.user;
      };
      let first!: Awaited<ReturnType<typeof request>>;
      const signIn = await after(async () => { first = await request(await token(who, 300)); });
      // Once per account: the identity is linked and its Personal organization and membership are created.
      const personal = (await pool.query<{ org_id: string }>("SELECT org_id::text FROM organization_members WHERE user_id=$1", [first.id])).rows;
      expect(signIn.filter(entry => !(entry === "zeros_sign_in " || entry === `zeros_sign_in u:${first.id}` ||
        entry === `zeros_security_stream_scope ${first.id}` || personal.some(row => entry === `${AUTHORIZATION} o:${row.org_id}`)))).toEqual([]);
      const bearer = await token(who, 300);
      expect(await after(() => request(bearer))).toEqual([]);
      expect(await after(() => request(bearer))).toEqual([]);
      // A refresh: the same session with a later token end.
      expect(await after(async () => request(await token(who, 3_600)))).toEqual([]);
    });
  });
});
