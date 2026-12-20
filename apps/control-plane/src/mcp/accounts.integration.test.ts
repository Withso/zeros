// Several accounts per MCP server (task 17/18, the 0311 contract step): each
// account's sign-in is its own grant, a member adds, renames, makes Default,
// signs out and removes accounts, and none of it rewrites a server. Signing
// out the account that holds the grant released replicas read deletes that
// grant, and that can end the member's running cloud turns.
import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { resetMigratedTestDatabase } from "../test-database.js";
import { withUserTx } from "../db.js";
import { HttpError } from "../authz.js";
import { McpStore } from "./store.js";
import { McpOAuth } from "./oauth.js";
import { createMcpRoutes, MCP_RESOLVE_FEATURES_HEADER } from "./routes.js";
import { openMcpMaterial, sealMcpMaterial } from "./envelope.js";
import { mcpAccountIdentity, mcpAccountName } from "./accounts.js";

const d = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const service = { name: "service", transport: "http" as const, url: "https://mcp.example.test/mcp", auth: "oauth" as const };
const idToken = (claims: object) => `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;

describe("mcpAccountIdentity", () => {
  it("reads an address, user name or name from an id_token for display only", () => {
    expect(mcpAccountIdentity({ id_token: idToken({ email: "ada@acme.example", name: "Ada" }) })).toBe("ada@acme.example");
    expect(mcpAccountIdentity({ id_token: idToken({ preferred_username: "ada" }) })).toBe("ada");
    expect(mcpAccountIdentity({ id_token: idToken({ name: " Ada\u0007 Lovelace " }) })).toBe("Ada Lovelace");
    expect(mcpAccountIdentity({ id_token: idToken({ sub: "1" }) })).toBeNull();
    expect(mcpAccountIdentity({ id_token: "not-a-jwt" })).toBeNull();
    expect(mcpAccountIdentity({})).toBeNull();
    expect(mcpAccountIdentity(undefined)).toBeNull();
  });
});

describe("mcpAccountName", () => {
  it("names an account for the Ask card by its address, else its label, at most 128 long and without control characters", () => {
    expect(mcpAccountName({ identity: "ada@acme.example", label: "Work" })).toBe("ada@acme.example");
    expect(mcpAccountName({ identity: null, label: "Work" })).toBe("Work");
    expect(mcpAccountName({ identity: " \u0007 ", label: " Work\n " })).toBe("Work");
    expect(mcpAccountName({ identity: null, label: null })).toBeUndefined();
    expect(mcpAccountName({ identity: "x".repeat(512), label: null })).toBe("x".repeat(128));
    // Cut at a whole character: a pair never splits.
    expect(mcpAccountName({ identity: `${"x".repeat(127)}\u{1F600}`, label: null })).toBe("x".repeat(127));
  });
});

d("organization MCP accounts", () => {
  let pool: pg.Pool, store: McpStore, oauth: McpOAuth, org: string, admin: string, member: string;
  const keys = { currentKeyVersion: 1, keys: { 1: randomBytes(32).toString("base64url") } };
  let onToken: (body: URLSearchParams) => Response | Promise<Response>;
  const fetcher: FetchLike = async (input, init) => {
    const request = new Request(input, init), url = new URL(request.url);
    if (url.hostname === "mcp.example.test" && url.pathname === "/mcp") return new Response(null, { status: 401 });
    if (url.hostname === "mcp.example.test" && url.pathname.includes("oauth-protected-resource"))
      return Response.json({ resource: service.url, authorization_servers: ["https://auth.example.test"] });
    if (url.hostname === "auth.example.test" && url.pathname.includes(".well-known/")) return Response.json({
      issuer: "https://auth.example.test", authorization_endpoint: "https://auth.example.test/authorize",
      token_endpoint: "https://auth.example.test/token", response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"], client_id_metadata_document_supported: true, token_endpoint_auth_methods_supported: ["none"],
    });
    if (url.href === "https://auth.example.test/token") return onToken(new URLSearchParams(await request.text()));
    throw new Error("Unexpected fixture OAuth endpoint");
  };
  const tokens = (access: string, extra: object = {}) => () =>
    Response.json({ access_token: access, refresh_token: `${access}-refresh`, token_type: "Bearer", expires_in: 3600, ...extra });
  const shared = async (name = service.name) => {
    const id = randomUUID();
    await store.put(org, admin, id, { kind: "mcp", owner: "organization", repository: null, expectedRevision: null, config: { ...service, name } });
    return id;
  };
  async function signIn(user: string, id: string, accountId?: string) {
    const attempt = await oauth.start(org, user, { config: service, extensionId: id, expectedRevision: 1, ...(accountId ? { accountId } : {}) });
    await oauth.callback(new URL(attempt.authorizationUrl).searchParams.get("state")!, "fixture-code");
  }
  const accounts = async (user: string, id: string) => (await store.list(org, user)).find(row => row.id === id)!;
  const legacy = async (id: string, user = admin) =>
    (await pool.query("SELECT * FROM organization_mcp_oauth WHERE extension_id=$1 AND owner_user_id=$2", [id, user])).rows[0];
  const own = async (account: string) => (await pool.query("SELECT * FROM organization_mcp_account_grants WHERE account_id=$1", [account])).rows[0];
  /** Row versions: any UPDATE or DELETE of a server or a released grant changes them. */
  const untouched = async () => (await pool.query(`SELECT 'e' AS t,id::text AS id,xmin::text AS v FROM organization_extensions
    UNION ALL SELECT 'g',extension_id::text||owner_user_id::text,xmin::text FROM organization_mcp_oauth ORDER BY 1,2`)).rows;
  const authorize = (repository: string, id: string, delivery: { account?: string | null } = {}) =>
    oauth.authorizationForRepository(org, admin, repository, id, false, undefined, delivery).then(result => result.headers.Authorization);
  /** The admin signed in to the Default ("first") and to a second account ("second"). */
  async function twoSignedIn() {
    const id = await shared();
    onToken = tokens("first", { id_token: idToken({ email: "ada@acme.example" }) });
    await signIn(admin, id);
    const first = (await legacy(id)).account_id as string;
    const second = (await store.addAccount(org, admin, id, { label: "Personal" })).id;
    onToken = tokens("second", { id_token: idToken({ email: "ada@example.test" }) });
    await signIn(admin, id, second);
    return { id, first, second };
  }
  function routes(user: string) {
    const app = new Hono();
    app.onError((error, c) => error instanceof HttpError ? c.json({ error: { code: error.code } }, error.status as 400) : c.json({ error: "internal" }, 500));
    app.use("*", async (c, next) => { c.set("user", { id: user } as never); await next(); });
    app.route("/", createMcpRoutes(store, oauth));
    return (method: string, path: string, body?: unknown) => app.request(`/v1/organizations/${org}/extensions${path}`,
      { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 4 }); });
  afterAll(async () => pool.end());
  beforeEach(async () => {
    await resetMigratedTestDatabase(pool);
    [org, admin, member] = [randomUUID(), randomUUID(), randomUUID()];
    for (const id of [admin, member]) await pool.query("INSERT INTO users(id,email,display_name) VALUES($1,$2,'Fixture')", [id, `${id}@example.test`]);
    await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal) VALUES($1,$2,'Fixture',$3,false)", [org, `org-${org}`, admin]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'member')", [org, admin, member]);
    store = new McpStore(pool, keys, async () => [{ repository: "org/a", repositoryId: "41" }, { repository: "org/b", repositoryId: "42" }]);
    oauth = new McpOAuth(store, "https://api.example.test", fetcher);
    onToken = tokens("first");
  });

  it("adds a second account and signs it in to its own grant, sealed to the account, without touching the Default's", async () => {
    const id = await shared();
    onToken = tokens("first", { id_token: idToken({ email: "ada@acme.example" }) });
    await signIn(admin, id);
    const first = await legacy(id), before = await untouched();
    const second = await store.addAccount(org, admin, id, { label: "Personal" });
    expect(second).toEqual({ id: expect.any(String), label: "Personal", identity: null, isDefault: false, status: "needs-auth" });
    onToken = tokens("second", { id_token: idToken({ email: "ada@example.test" }) });
    await signIn(admin, id, second.id);
    // The released grant and the server are as they were: no turn ends, no computer reloads.
    expect(await untouched()).toEqual(before);
    const grant = await own(second.id);
    expect(grant).toMatchObject({ extension_id: id, owner_user_id: admin, revision: 1, sign_in_revision: 1 });
    const sealed = { organizationId: org, ownerUserId: admin, id: second.id, revision: 1, purpose: "oauth-account" as const };
    expect(openMcpMaterial(grant.envelope, sealed, keys)).toMatchObject({ tokens: { access_token: "second" } });
    expect(() => openMcpMaterial(grant.envelope, { ...sealed, id, purpose: "oauth" }, keys)).toThrow();
    expect((await accounts(admin, id)).accounts).toEqual([
      { id: first.account_id, label: null, identity: "ada@acme.example", isDefault: true, status: "connected" },
      { id: second.id, label: "Personal", identity: "ada@example.test", isDefault: false, status: "connected" },
    ]);
    // Each member sees only their own accounts.
    expect((await accounts(member, id)).accounts).toEqual([]);
    expect(await withUserTx(pool, admin, tx => tx.query("SELECT * FROM organization_mcp_account_grants"))).toMatchObject({ rowCount: 0 });
  });

  it("signs in with the account a repository uses, the Default elsewhere, and keeps a running turn's account (D86)", async () => {
    const { id, first, second } = await twoSignedIn();
    expect(await authorize("org/a", id)).toBe("Bearer first");
    await store.setAccountRepository(org, admin, id, { repository: "org/a", accountId: second });
    expect(await authorize("org/a", id)).toBe("Bearer second");
    expect(await authorize("org/b", id)).toBe("Bearer first");
    // A turn records the Default it resolved, so a new Default waits for the next turn.
    expect((await store.resolution(org, admin, "org/b")).accounts.get(id)).toBe(first);
    const before = await untouched();
    expect(await store.updateAccount(org, admin, id, second, { isDefault: true })).toMatchObject([{ id: second, isDefault: true }, { id: first, isDefault: false }]);
    expect(await untouched()).toEqual(before);
    expect(await authorize("org/b", id)).toBe("Bearer second");
    expect(await authorize("org/b", id, { account: first })).toBe("Bearer first");
    expect((await accounts(admin, id)).oauth).toEqual({ status: "connected" });
  });

  it("renews an account's own grant in place, sealed to the account, leaving the released grant alone", async () => {
    const { id, second } = await twoSignedIn();
    await store.setAccountRepository(org, admin, id, { repository: "org/a", accountId: second });
    const expired = { tokens: { access_token: "stale", refresh_token: "second-refresh", token_type: "Bearer" }, expiresAt: Date.now() - 1000 };
    await pool.query("UPDATE organization_mcp_account_grants SET envelope=$2 WHERE account_id=$1",
      [second, sealMcpMaterial(expired, { organizationId: org, ownerUserId: admin, id: second, revision: 1, purpose: "oauth-account" }, keys)]);
    const before = await untouched();
    onToken = body => {
      expect(body.get("refresh_token")).toBe("second-refresh");
      return Response.json({ access_token: "second-renewed", token_type: "Bearer", expires_in: 3600 });
    };
    expect(await authorize("org/a", id)).toBe("Bearer second-renewed");
    expect(await untouched()).toEqual(before);
    const grant = await own(second);
    expect(grant).toMatchObject({ revision: 2, refresh_claim: null, sign_in_revision: 1 });
    expect(openMcpMaterial(grant.envelope, { organizationId: org, ownerUserId: admin, id: second, revision: 2, purpose: "oauth-account" }, keys))
      .toMatchObject({ tokens: { access_token: "second-renewed" } });
    expect(await authorize("org/b", id)).toBe("Bearer first");
  });

  it("renames, removes and refuses removing the only account, moving the Default and the repositories that used it", async () => {
    const { id, first, second } = await twoSignedIn();
    expect(await store.updateAccount(org, admin, id, second, { label: "Home" })).toMatchObject([{ id: first, label: null }, { id: second, label: "Home" }]);
    expect(await store.updateAccount(org, admin, id, second, { label: null })).toMatchObject([{ id: first }, { id: second, label: null }]);
    await expect(store.updateAccount(org, admin, id, second, {})).rejects.toMatchObject({ status: 422 });
    await expect(store.updateAccount(org, admin, id, second, { isDefault: false })).rejects.toMatchObject({ status: 422 });
    await expect(store.updateAccount(org, member, id, second, { label: "Mine" })).rejects.toMatchObject({ status: 404, code: "mcp_account_not_found" });
    await expect(store.removeAccount(org, member, id, second)).rejects.toMatchObject({ status: 404, code: "mcp_account_not_found" });
    await store.setAccountRepository(org, admin, id, { repository: "org/a", accountId: second });
    const before = await untouched();
    expect(await store.removeAccount(org, admin, id, second)).toMatchObject([{ id: first, isDefault: true }]);
    expect(await untouched()).toEqual(before);
    expect(await own(second)).toBeUndefined();
    expect((await accounts(admin, id)).accountRepositories).toEqual([]);
    expect(await authorize("org/a", id)).toBe("Bearer first");
    await expect(store.removeAccount(org, admin, id, first)).rejects.toMatchObject({ status: 409, code: "mcp_account_only" });
    // Removing the Default makes the next account the Default.
    const third = (await store.addAccount(org, admin, id, {})).id;
    expect(await store.removeAccount(org, admin, id, first)).toEqual([{ id: third, label: null, identity: null, isDefault: true, status: "needs-auth" }]);
    expect(await legacy(id)).toBeUndefined();
  });

  it("signs the only account out and keeps it to sign in again", async () => {
    const id = await shared();
    await signIn(admin, id);
    const only = (await legacy(id)).account_id as string;
    expect(await store.signOutAccount(org, admin, id, only)).toEqual([{ id: only, label: null, identity: null, isDefault: true, status: "needs-auth" }]);
    expect(await legacy(id)).toBeUndefined();
    await expect(authorize("org/a", id)).rejects.toMatchObject({ code: "mcp_auth_required" });
    onToken = tokens("again");
    await signIn(admin, id, only);
    expect(await authorize("org/a", id)).toBe("Bearer again");
    expect((await legacy(id)).account_id).toBe(only);
  });

  it("fences an account's sign-in still finishing when that account signs out, the Default's too", async () => {
    const { id, first, second } = await twoSignedIn();
    const attemptStatus = async (attempt: string) =>
      (await pool.query("SELECT status FROM organization_mcp_oauth_attempts WHERE id=$1", [attempt])).rows[0]?.status;
    for (const [account, accountId] of [[second, second], [first, undefined]] as const) {
      let release = () => {};
      const gate = new Promise<void>((done) => { release = done; });
      onToken = async () => { await gate; return tokens("late")(); };
      const attempt = await oauth.start(org, admin, { config: service, extensionId: id, expectedRevision: 1, ...(accountId ? { accountId } : {}) });
      const finishing = oauth.callback(new URL(attempt.authorizationUrl).searchParams.get("state")!, "fixture-code");
      await expect.poll(() => attemptStatus(attempt.attemptId)).toBe("exchanging");
      await store.signOutAccount(org, admin, id, account);
      release();
      await expect(finishing).rejects.toThrow();
      expect((await accounts(admin, id)).accounts.find(value => value.id === account)?.status).toBe("needs-auth");
    }
    // A sign-in started after the sign-out still works.
    onToken = tokens("again");
    await signIn(admin, id, second);
    expect((await accounts(admin, id)).accounts.find(value => value.id === second)?.status).toBe("connected");
  });

  it("keeps one grant per account when an older replica signs the Default in beside its own grant", async () => {
    const { id, first, second } = await twoSignedIn();
    const binding = (await legacy(id)).binding as number;
    await store.updateAccount(org, admin, id, second, { isDefault: true });
    await store.signOutAccount(org, admin, id, first);
    // An older replica saves a sign-in without an account: the Default's, now the second account, in the released table.
    const material = { tokens: { access_token: "older", token_type: "Bearer" }, expiresAt: Date.now() + 3_600_000 };
    await pool.query(`INSERT INTO organization_mcp_oauth(extension_id,owner_user_id,org_id,binding,revision,envelope,access_expires_at,refreshable,account_id,envelope_binding)
      VALUES($1,$2,$3,$4,1,$5,$6,false,$7,1)`, [id, admin, org, binding,
      sealMcpMaterial(material, { organizationId: org, ownerUserId: admin, id, revision: 1, purpose: "oauth" }, keys), new Date(material.expiresAt), second]);
    // The newest sign-in wins, whichever table holds it.
    expect(await authorize("org/a", id)).toBe("Bearer older");
    expect(await authorize("org/a", id, { account: second })).toBe("Bearer older");
    onToken = tokens("newest");
    await signIn(admin, id, second);
    expect(await authorize("org/a", id)).toBe("Bearer newest");
    expect((await legacy(id)).account_id).toBe(second);
    expect(await own(second)).toBeUndefined();
  });

  it("clears an account's shown identity when a new sign-in has none", async () => {
    const { id, second } = await twoSignedIn();
    onToken = tokens("second-again");
    await signIn(admin, id, second);
    expect((await accounts(admin, id)).accounts.find(value => value.id === second)?.identity).toBeNull();
  });

  it("refuses an account that is not the caller's on that server when signing in, and limits accounts per server", async () => {
    const id = await shared(), other = await shared("other");
    const theirs = (await store.addAccount(org, member, id, {})).id;
    await expect(oauth.start(org, admin, { config: service, extensionId: id, expectedRevision: 1, accountId: theirs })).rejects.toMatchObject({ code: "mcp_account_not_found" });
    await expect(oauth.start(org, admin, { config: service, accountId: theirs })).rejects.toMatchObject({ code: "mcp_account_not_found" });
    const mine = (await store.addAccount(org, admin, other, {})).id;
    await expect(oauth.start(org, admin, { config: service, extensionId: id, expectedRevision: 1, accountId: mine })).rejects.toMatchObject({ code: "mcp_account_not_found" });
    for (let index = 1; index < 16; index++) await store.addAccount(org, member, id, {});
    await expect(store.addAccount(org, member, id, {})).rejects.toMatchObject({ status: 409, code: "mcp_account_limit" });
  });

  it("brings every account's grant back with a removed server", async () => {
    const { id, second } = await twoSignedIn();
    await store.setAccountRepository(org, admin, id, { repository: "org/a", accountId: second });
    await store.remove(org, admin, id, 1);
    expect(await own(second)).toBeUndefined();
    await store.restore(org, admin, id);
    expect(await authorize("org/a", id)).toBe("Bearer second");
    expect(await authorize("org/b", id)).toBe("Bearer first");
  });

  /** Remove and Undo as a replica released before 0324 runs them: it knows
   * organization_mcp_oauth and accounts, never organization_mcp_account_grants. */
  async function olderRemove(id: string) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`INSERT INTO organization_mcp_removed(id,org_id,owner_user_id,server,exclusions,required,removed_by)
        SELECT e.id,e.org_id,e.owner_user_id,to_jsonb(e),'[]'::jsonb,false,$2::uuid FROM organization_extensions e WHERE e.id=$1`, [id, admin]);
      await client.query(`INSERT INTO organization_mcp_removed_members(server_id,org_id,user_id,accounts,oauth,account_repositories,member_off)
        SELECT $1,$2,u.user_id,
          coalesce((SELECT jsonb_agg(to_jsonb(a)) FROM organization_mcp_accounts a WHERE a.extension_id=$1 AND a.owner_user_id=u.user_id),'[]'::jsonb),
          coalesce((SELECT jsonb_agg(to_jsonb(g)) FROM organization_mcp_oauth g WHERE g.extension_id=$1 AND g.owner_user_id=u.user_id),'[]'::jsonb),
          coalesce((SELECT jsonb_agg(to_jsonb(m)) FROM organization_mcp_account_repositories m WHERE m.extension_id=$1 AND m.owner_user_id=u.user_id),'[]'::jsonb),
          coalesce((SELECT jsonb_agg(to_jsonb(o)) FROM organization_mcp_member_off o WHERE o.extension_id=$1 AND o.user_id=u.user_id),'[]'::jsonb)
        FROM (SELECT owner_user_id AS user_id FROM organization_mcp_accounts WHERE extension_id=$1
          UNION SELECT owner_user_id FROM organization_mcp_oauth WHERE extension_id=$1
          UNION SELECT owner_user_id FROM organization_mcp_account_repositories WHERE extension_id=$1
          UNION SELECT user_id FROM organization_mcp_member_off WHERE extension_id=$1) u`, [id, org]);
      await client.query("DELETE FROM organization_extensions WHERE id=$1", [id]);
      await client.query("COMMIT");
    } finally { client.release(); }
  }
  async function olderRestore(id: string) {
    const client = await pool.connect();
    const restore = async (table: string, rows: string) => {
      const columns = (await client.query<{ name: string }>(`SELECT attname AS name FROM pg_attribute
        WHERE attrelid=$1::regclass AND attnum>0 AND NOT attisdropped ORDER BY attnum`, [table])).rows.map(row => `"${row.name}"`).join(",");
      await client.query(`INSERT INTO ${table}(${columns}) SELECT ${columns} FROM jsonb_populate_recordset(NULL::${table}, (${rows}))`, [id]);
    };
    try {
      await client.query("BEGIN");
      await restore("organization_extensions", "SELECT jsonb_agg(server) FROM organization_mcp_removed WHERE id=$1");
      for (const [column, table] of [["accounts", "organization_mcp_accounts"], ["oauth", "organization_mcp_oauth"],
        ["account_repositories", "organization_mcp_account_repositories"]] as const)
        await restore(table, `SELECT coalesce(jsonb_agg(value),'[]') FROM organization_mcp_removed_members m,jsonb_array_elements(m.${column}) WHERE m.server_id=$1`);
      await client.query("DELETE FROM organization_mcp_removed WHERE id=$1", [id]);
      await client.query("COMMIT");
    } finally { client.release(); }
  }

  it("keeps every account's grant when an older replica removes the server and this one restores it", async () => {
    const { id, second } = await twoSignedIn();
    await store.setAccountRepository(org, admin, id, { repository: "org/a", accountId: second });
    await olderRemove(id);
    expect(await own(second)).toBeUndefined();
    await store.restore(org, admin, id);
    expect(await authorize("org/a", id)).toBe("Bearer second");
    expect(await authorize("org/b", id)).toBe("Bearer first");
  });

  it("keeps every account's grant when this replica removes the server and an older one restores it", async () => {
    const { id, second } = await twoSignedIn();
    await store.setAccountRepository(org, admin, id, { repository: "org/a", accountId: second });
    await store.remove(org, admin, id, 1);
    await olderRestore(id);
    expect(await own(second)).toMatchObject({ refresh_claim: null });
    expect(await authorize("org/a", id)).toBe("Bearer second");
    expect(await authorize("org/b", id)).toBe("Bearer first");
    // The snapshot is gone, so purging or removing again brings nothing back.
    await store.signOutAccount(org, admin, id, second);
    expect(await own(second)).toBeUndefined();
  });

  it("brings no grant back into a server added again under a removed one's id", async () => {
    const { id, second } = await twoSignedIn();
    await store.remove(org, admin, id, 1);
    await store.put(org, admin, id, { kind: "mcp", owner: "organization", repository: null, expectedRevision: null, config: service });
    await store.remove(org, admin, id, 1);
    expect(await own(second)).toBeUndefined();
    expect((await pool.query("SELECT count(*)::int AS count FROM organization_mcp_account_grants")).rows[0].count).toBe(0);
  });

  it("refuses a token read before its account signed out and signed in again", async () => {
    const { id, first, second } = await twoSignedIn();
    const read = store.read.bind(store);
    for (const [account, token] of [[second, "second"], [first, "first"]] as const) {
      let reads = 0;
      // The second read is the check before the token is released: by then the
      // account signed out and in again, and its new grant is at revision 1 too.
      store.read = async (...args) => {
        if (++reads === 2) {
          await store.signOutAccount(org, admin, id, account);
          onToken = tokens(`${token}-again`);
          await signIn(admin, id, account);
        }
        return read(...args);
      };
      await expect(oauth.authorization(org, admin, id, false, account)).rejects.toMatchObject({ code: "mcp_auth_required" });
      store.read = read;
      expect((await oauth.authorization(org, admin, id, false, account)).headers.Authorization).toBe(`Bearer ${token}-again`);
    }
  });

  it("keeps a running turn's account when the Default moves while it signs in (D86)", async () => {
    const { id, first, second } = await twoSignedIn();
    const get = store.get.bind(store);
    let moved = false;
    store.get = async (...args) => {
      if (!moved) { moved = true; await store.updateAccount(org, admin, id, second, { isDefault: true }); }
      return get(...args);
    };
    expect(await authorize("org/b", id, { account: first })).toBe("Bearer first");
    store.get = get;
    expect(await authorize("org/b", id)).toBe("Bearer second");
    expect(await authorize("org/b", id, { account: first })).toBe("Bearer first");
  });

  it("refuses a keyed server's headers when the member turns it off while they are read", async () => {
    const id = randomUUID();
    await store.put(org, admin, id, { kind: "mcp", owner: "organization", repository: null, expectedRevision: null,
      config: { name: "keyed", transport: "http", url: "https://mcp.example.test/mcp", auth: "header", header_name: "X-Key", headers: { "X-Key": "${zeros.secret}" } },
      secrets: { headers: { "X-Key": "fixture-key" } } });
    const headers = () => oauth.authorizationForRepository(org, admin, "org/b", id).then(result => result.headers);
    expect(await headers()).toEqual({ "X-Key": "fixture-key" });
    // No account: the check after the headers are read still asks whether the repository uses the server.
    const get = store.get.bind(store);
    store.get = async (...args) => { await store.setUse(org, admin, id, { use: false }); return get(...args); };
    await expect(headers()).rejects.toMatchObject({ code: "not_found" });
    store.get = get;
  });

  it("drops every account's grant when the server's sign-in identity changes", async () => {
    const { id, second } = await twoSignedIn();
    await store.put(org, admin, id, { kind: "mcp", owner: "organization", repository: null, expectedRevision: 1, config: { ...service, url: "https://other.example.test/mcp" } });
    expect(await own(second)).toBeUndefined();
    expect((await accounts(admin, id)).accounts.map(account => account.status)).toEqual(["needs-auth", "needs-auth"]);
  });

  it("names each server's account in a Local resolve, only for a desktop that asks (B10)", async () => {
    const { id, second } = await twoSignedIn();
    const app = new Hono();
    app.use("*", async (c, next) => { c.set("user", { id: admin } as never); await next(); });
    app.route("/", createMcpRoutes(store, oauth));
    const resolved = async (repository: string, features: string) => (await (await app.request(`/v1/organizations/${org}/extensions/mcp/resolve`, {
      method: "POST", headers: { "content-type": "application/json", [MCP_RESOLVE_FEATURES_HEADER]: features },
      body: JSON.stringify({ repository, runtime: { kind: "local", id: randomUUID(), admitted: true } }),
    })).json()).servers.find((server: { id: string }) => server.id === id);
    expect((await resolved("org/a", "tool-permissions-v1,mcp-tool-account-v1")).account).toBe("ada@acme.example");
    await store.setAccountRepository(org, admin, id, { repository: "org/a", accountId: second });
    expect((await resolved("org/a", "tool-permissions-v1,mcp-tool-account-v1")).account).toBe("ada@example.test");
    expect((await resolved("org/b", "tool-permissions-v1,mcp-tool-account-v1")).account).toBe("ada@acme.example");
    expect(await resolved("org/a", "tool-permissions-v1")).not.toHaveProperty("account");
    // Never in what a cloud turn seals.
    expect((await store.resolution(org, admin, "org/a")).servers.find(server => server.id === id)).not.toHaveProperty("account");
  });

  it("serves the account routes", async () => {
    const { id, first, second } = await twoSignedIn(), call = routes(admin);
    let response = await call("PATCH", `/${id}/mcp/accounts/${second}`, { label: "Home", isDefault: true });
    expect(response.status).toBe(200);
    expect((await response.json()).accounts).toMatchObject([{ id: second, label: "Home", isDefault: true }, { id: first }]);
    response = await call("DELETE", `/${id}/mcp/accounts/${first}/sign-in`);
    expect((await response.json()).accounts).toMatchObject([{ id: second, status: "connected" }, { id: first, status: "needs-auth" }]);
    response = await call("DELETE", `/${id}/mcp/accounts/${first}`);
    expect((await response.json()).accounts).toMatchObject([{ id: second }]);
    response = await call("DELETE", `/${id}/mcp/accounts/${second}`);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: { code: "mcp_account_only" } });
    expect((await call("DELETE", `/${id}/mcp/accounts/not-a-uuid`)).status).toBe(404);
    expect((await routes(member)("PATCH", `/${id}/mcp/accounts/${second}`, { label: "x" })).status).toBe(404);
  });
});
