// Sign-in to the MCP servers of a workspace of several repositories: a server
// is authorized for the repository that delivered it, as resolveWorkspaceMcpServers
// delivers them, not only for the workspace's first repository.
import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { withSystemTx } from "../db.js";
import { McpOAuth } from "../mcp/oauth.js";
import { McpStore } from "../mcp/store.js";
import { resetMigratedTestDatabase } from "../test-database.js";
import { grantTestPro } from "../test-pro.js";
import { CloudV2Store, type CloudV2Workspace } from "./store.js";
import { authorizeWorkspaceMcpServer, keptForSignIn, resolveWorkspaceMcpConfiguration, resolveWorkspaceMcpServers } from "./workspace-repository-mcp.js";

const d = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const config = { name: "service", transport: "http" as const, url: "https://mcp.example.test/mcp", auth: "oauth" as const };
// fixture/other is the organization's but none of the workspace's.
const catalog = [{ repository: "fixture/api", repositoryId: "42" }, { repository: "fixture/web", repositoryId: "43" },
  { repository: "fixture/other", repositoryId: "44" }];

d("MCP sign-in for a workspace of several repositories", () => {
  let pool: pg.Pool, mcp: { store: McpStore; oauth: McpOAuth }, org: string, owner: string;
  const fetcher: FetchLike = async (input, init) => {
    const request = new Request(input, init), url = new URL(request.url);
    if (url.hostname === "mcp.example.test" && url.pathname === "/mcp") return new Response(null, { status: 401 });
    if (url.hostname === "mcp.example.test" && url.pathname.includes("oauth-protected-resource"))
      return Response.json({ resource: config.url, authorization_servers: ["https://auth.example.test"] });
    if (url.hostname === "auth.example.test" && url.pathname.includes(".well-known/")) return Response.json({
      issuer: "https://auth.example.test", authorization_endpoint: "https://auth.example.test/authorize",
      token_endpoint: "https://auth.example.test/token", response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"], client_id_metadata_document_supported: true, token_endpoint_auth_methods_supported: ["none"],
    });
    if (url.href === "https://auth.example.test/token")
      return Response.json({ access_token: "fixture-access", refresh_token: "fixture-refresh", token_type: "Bearer", expires_in: 3600 });
    throw new Error("Unexpected fixture OAuth endpoint");
  };
  /** An OAuth server for `repository` (null: organization-wide), signed in by the owner. */
  async function signedIn(repository: string | null, name = config.name) {
    const id = randomUUID(), serverConfig = { ...config, name };
    await mcp.store.put(org, owner, id, { kind: "mcp", owner: "organization", repository, expectedRevision: null, config: serverConfig });
    const attempt = await mcp.oauth.start(org, owner, { config: serverConfig, extensionId: id, expectedRevision: 1 });
    await mcp.oauth.callback(new URL(attempt.authorizationUrl).searchParams.get("state")!, "fixture-code");
    return id;
  }
  async function workspace(repositories: "one" | "two"): Promise<CloudV2Workspace> {
    const store = new CloudV2Store(pool), created = await store.createWorkspace({ id: randomUUID(), organizationId: org, creatorUserId: owner,
      name: "workspace", repository: "fixture/api", sourceRepositoryId: "42", branch: "workspace/one", baseBranch: "main", computerBuildId: null });
    if (repositories === "two") {
      await pool.query("UPDATE cloud_v2_workspaces SET checkout_path='zeros-app/api', folder='zeros-app' WHERE id=$1", [created.id]);
      await pool.query(`INSERT INTO cloud_v2_workspace_repositories (workspace_id, position, repository, folder, branch, base_branch)
        VALUES ($1, 1, 'fixture/web', 'web', 'workspace/one', 'main')`, [created.id]);
      await pool.query("INSERT INTO cloud_v2_github_sources (workspace_id, source_repository, repository_id) VALUES ($1, 'fixture/web', 43)", [created.id]);
    }
    return store.get(created.id, owner);
  }
  const delivered = (target: CloudV2Workspace) =>
    withSystemTx(pool, async tx => (await resolveWorkspaceMcpServers(mcp.store, tx, target, owner, { repositoryId: "42" })).map(server => server.id));
  const authorize = (target: CloudV2Workspace, id: string) => authorizeWorkspaceMcpServer(mcp, target, owner, { repositoryId: "42" }, id);

  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 4 }); });
  afterAll(async () => pool.end());
  beforeEach(async () => {
    await resetMigratedTestDatabase(pool);
    [org, owner] = [randomUUID(), randomUUID()];
    await pool.query("INSERT INTO users(id,email,display_name) VALUES($1,$2,'Fixture')", [owner, `${owner}@example.test`]);
    await grantTestPro(pool, owner);
    await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed) VALUES($1,$2,'Fixture',$3,false,true)",
      [org, `org-${org}`, owner]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner')", [org, owner]);
    const keys = { currentKeyVersion: 1, keys: { 1: randomBytes(32).toString("base64url") } };
    const store = new McpStore(pool, keys, async () => catalog);
    mcp = { store, oauth: new McpOAuth(store, "https://api.example.test", fetcher) };
  });

  it("signs in to a server scoped to the second repository, which the workspace delivers", async () => {
    const id = await signedIn("fixture/web"), target = await workspace("two");
    expect(await delivered(target)).toEqual([id]);
    expect((await authorize(target, id)).headers.Authorization).toBe("Bearer fixture-access");
  });

  it("signs in to a server both repositories deliver for the first repository, as delivery keeps it", async () => {
    const id = await signedIn(null), target = await workspace("two");
    const forRepository = vi.spyOn(mcp.oauth, "authorizationForRepository");
    expect(await delivered(target)).toEqual([id]);
    expect((await authorize(target, id)).headers.Authorization).toBe("Bearer fixture-access");
    expect(forRepository.mock.calls.map(call => [call[2], call[5]])).toEqual([["fixture/api", { repositoryId: "42" }]]);
  });

  it("refuses a server neither repository delivers", async () => {
    const elsewhere = await signedIn("fixture/other"), target = await workspace("two");
    expect(await delivered(target)).toEqual([]);
    await expect(authorize(target, elsewhere)).rejects.toMatchObject({ code: "not_found" });
    await expect(authorize(target, randomUUID())).rejects.toMatchObject({ code: "not_found" });
  });

  it("keeps a server excluded from the first repository through the second, and signs in through the second", async () => {
    const id = await signedIn(null);
    await mcp.store.setUsedIn(org, owner, id, { repository: "fixture/api", used: false });
    const forRepository = vi.spyOn(mcp.oauth, "authorizationForRepository");
    expect(await delivered(await workspace("one"))).toEqual([]);
    await expect(authorize(await workspace("one"), id)).rejects.toMatchObject({ code: "not_found" });
    const target = await workspace("two");
    expect(await delivered(target)).toEqual([id]);
    expect((await authorize(target, id)).headers.Authorization).toBe("Bearer fixture-access");
    expect(forRepository.mock.calls.at(-1)?.slice(2, 6)).toEqual(["fixture/web", id, undefined, { repositoryId: "43" }]);
  });

  it("issues no token for a server its member turned off", async () => {
    const id = await signedIn(null), target = await workspace("two");
    await mcp.store.setUse(org, owner, id, { use: false });
    expect(await delivered(target)).toEqual([]);
    await expect(authorize(target, id)).rejects.toMatchObject({ code: "not_found" });
  });

  it("signs in for a running turn that started with a server its member has turned off or excluded since (D71)", async () => {
    const off = await signedIn(null), excluded = await signedIn(null, "excluded"), elsewhere = await signedIn("fixture/other", "elsewhere");
    const target = await workspace("two"), startedWith = new Set([off, excluded, elsewhere]);
    await mcp.store.setUse(org, owner, off, { use: false });
    for (const repository of ["fixture/api", "fixture/web"]) await mcp.store.setUsedIn(org, owner, excluded, { repository, used: false });
    const forRepository = vi.spyOn(mcp.oauth, "authorizationForRepository");
    for (const id of [off, excluded])
      expect((await authorizeWorkspaceMcpServer(mcp, target, owner, { repositoryId: "42" }, id, false, startedWith)).headers.Authorization).toBe("Bearer fixture-access");
    // Through the repository that delivered it when the turn started.
    expect(forRepository.mock.calls.map(call => call[2])).toEqual(["fixture/api", "fixture/api"]);
    // Only choices are set aside: a server the workspace never delivers stays refused.
    await expect(authorizeWorkspaceMcpServer(mcp, target, owner, { repositoryId: "42" }, elsewhere, false, startedWith)).rejects.toMatchObject({ code: "not_found" });
    // Without the turn's servers (a new turn, or the creator path) the choices apply.
    await expect(authorize(target, off)).rejects.toMatchObject({ code: "not_found" });
    await expect(authorize(target, excluded)).rejects.toMatchObject({ code: "not_found" });
  });

  it("signs in to the kept server asked for when an earlier kept server has the same name (D87)", async () => {
    const earlier = await signedIn("fixture/api"), later = await signedIn("fixture/web"), target = await workspace("two");
    for (const id of [earlier, later]) await mcp.store.setUse(org, owner, id, { use: false });
    const kept = new Set([earlier, later]);
    // With the whole kept set both repositories deliver a "service", and the merge keeps the first repository's.
    await expect(authorizeWorkspaceMcpServer(mcp, target, owner, { repositoryId: "42" }, later, false, kept)).rejects.toMatchObject({ code: "not_found" });
    for (const id of [later, earlier])
      expect((await authorizeWorkspaceMcpServer(mcp, target, owner, { repositoryId: "42" }, id, false, keptForSignIn(kept, id))).headers.Authorization).toBe("Bearer fixture-access");
    expect(keptForSignIn(kept, randomUUID())).toBeUndefined();
  });

  it("delivers a required server over its person's own same-name server to a cloud workspace without both run", async () => {
    const id = await signedIn(null), copy = randomUUID(), target = await workspace("two");
    await mcp.store.put(org, owner, copy, { kind: "mcp", owner: "user", repository: null, expectedRevision: null, config: { ...config, enabled: false } });
    // A switched-off copy holds the name until the server is required.
    expect(await delivered(target)).toEqual([]);
    await expect(authorize(target, id)).rejects.toMatchObject({ code: "not_found" });
    await mcp.store.setRequired(org, owner, id, { required: true });
    expect(await delivered(target)).toEqual([id]);
    expect((await authorize(target, id)).headers.Authorization).toBe("Bearer fixture-access");
    // A switched-on copy gives way too, and takes the name back once the server is no longer required.
    await mcp.store.put(org, owner, copy, { kind: "mcp", owner: "user", repository: null, expectedRevision: 1, config });
    expect(await delivered(target)).toEqual([id]);
    await mcp.store.setRequired(org, owner, id, { required: false });
    expect(await delivered(target)).toEqual([copy]);
  });

  it("signs in with the account the delivering repository uses", async () => {
    const id = await signedIn("fixture/web"), target = await workspace("two"), second = randomUUID();
    await pool.query("INSERT INTO organization_mcp_accounts(id,extension_id,org_id,owner_user_id,is_default) VALUES($1,$2,$3,$4,false)", [second, id, org, owner]);
    // One sign-in per member and server until the grant key moves: it is the second account's now.
    await pool.query("UPDATE organization_mcp_oauth SET account_id=$2 WHERE extension_id=$1", [id, second]);
    await expect(authorize(target, id)).rejects.toMatchObject({ code: "mcp_auth_required" });
    await mcp.store.setAccountRepository(org, owner, id, { repository: "fixture/web", accountId: second });
    expect((await authorize(target, id)).headers.Authorization).toBe("Bearer fixture-access");
  });

  it("names, in an older workspace's configuration, the account each server signs in with through its delivering repository (mcp-tool-account-v1)", async () => {
    const api = await signedIn("fixture/api", "api-service"), web = await signedIn("fixture/web", "web-service"), target = await workspace("two");
    const second = randomUUID();
    await pool.query("UPDATE organization_mcp_accounts SET identity='ada@acme.example' WHERE extension_id=$1 AND owner_user_id=$2 AND is_default", [api, owner]);
    await pool.query("INSERT INTO organization_mcp_accounts(id,extension_id,org_id,owner_user_id,is_default,label,identity) VALUES($1,$2,$3,$4,false,'Work',$5)",
      [second, web, org, owner, `ada\u0007 ${"x".repeat(200)}`]);
    await mcp.store.setAccountRepository(org, owner, web, { repository: "fixture/web", accountId: second });
    const configured = await withSystemTx(pool, tx => resolveWorkspaceMcpConfiguration(mcp.store, tx, target, owner, { repositoryId: "42" }));
    const accounts = Object.fromEntries(configured.servers.map(server => [server.id, server.account]));
    // The provider's address first, else the label, without control characters and at most 128 long.
    expect(accounts[api]).toBe("ada@acme.example");
    expect(accounts[web]).toBe(`ada ${"x".repeat(124)}`);
  });

  describe("both run (D2, D57)", () => {
    const own = { name: config.name, transport: "http" as const, url: "https://own.example.test/mcp" };
    const ownCopy = async (enabled = true) => {
      const id = randomUUID();
      await mcp.store.put(org, owner, id, { kind: "mcp", owner: "user", repository: null, expectedRevision: null, config: { ...own, ...(enabled ? {} : { enabled: false }) } });
      return id;
    };
    const named = (target: CloudV2Workspace) => withSystemTx(pool, async tx =>
      (await resolveWorkspaceMcpServers(mcp.store, tx, target, owner, { repositoryId: "42" })).map(server => [server.id, server.name]));

    it("delivers the owner's own server alone while MCP_BOTH_RUN is off, as before", async () => {
      const shared = await signedIn(null), mine = await ownCopy(), target = await workspace("two");
      expect(await named(target)).toEqual([[mine, "service"]]);
      await expect(authorize(target, shared)).rejects.toMatchObject({ code: "not_found" });
    });

    it("delivers both with MCP_BOTH_RUN on, the organization's named by its owner, and signs in to it", async () => {
      mcp.store.bothRun = true;
      const shared = await signedIn(null), mine = await ownCopy();
      for (const target of [await workspace("one"), await workspace("two")]) {
        expect(await named(target)).toEqual([[mine, "service"], [shared, "service-fixture"]]);
        expect((await authorize(target, shared)).headers.Authorization).toBe("Bearer fixture-access");
      }
    });

    it("keeps a name another repository configures and gives the organization's server its next free name", async () => {
      mcp.store.bothRun = true;
      const shared = await signedIn(null), mine = await ownCopy(), web = await signedIn("fixture/web", "service-fixture");
      const target = await workspace("two"), alias = `service-fixture-${shared.replaceAll("-", "").slice(0, 8)}`;
      expect(await named(target)).toEqual([[mine, "service"], [shared, alias], [web, "service-fixture"]]);
      expect((await authorize(target, web)).headers.Authorization).toBe("Bearer fixture-access");
      expect((await authorize(target, shared)).headers.Authorization).toBe("Bearer fixture-access");
    });

    it("never lets an alias from one repository shadow a name configured in another, a personal server scoped to the first", async () => {
      // The review case on #1964: personal "service" in api only, the
      // organization's "service" everywhere, and the organization's own
      // "service-fixture" in web. Every one of them is delivered.
      mcp.store.bothRun = true;
      const shared = await signedIn(null), web = await signedIn("fixture/web", "service-fixture"), mine = randomUUID();
      await mcp.store.put(org, owner, mine, { kind: "mcp", owner: "user", repository: "fixture/api", expectedRevision: null, config: own });
      const target = await workspace("two"), alias = `service-fixture-${shared.replaceAll("-", "").slice(0, 8)}`;
      expect(await named(target)).toEqual([[mine, "service"], [shared, alias], [web, "service-fixture"]]);
      expect((await authorize(target, web)).headers.Authorization).toBe("Bearer fixture-access");
      expect((await authorize(target, shared)).headers.Authorization).toBe("Bearer fixture-access");
      // With the flag off, exactly as before: the personal server hides the organization's in api, web keeps its own.
      mcp.store.bothRun = false;
      expect(await named(target)).toEqual([[mine, "service"], [web, "service-fixture"]]);
    });

    it("keeps the organization's server off while the owner's own copy is off (D57)", async () => {
      mcp.store.bothRun = true;
      const shared = await signedIn(null);
      await ownCopy(false);
      const target = await workspace("two");
      expect(await named(target)).toEqual([]);
      await expect(authorize(target, shared)).rejects.toMatchObject({ code: "not_found" });
    });
  });

  it("leaves a workspace of one repository as before: its own servers only", async () => {
    const own = await signedIn("fixture/api"), later = await signedIn("fixture/web", "web"), target = await workspace("one");
    expect(await delivered(target)).toEqual([own]);
    expect((await authorize(target, own)).headers.Authorization).toBe("Bearer fixture-access");
    await expect(authorize(target, later)).rejects.toMatchObject({ code: "not_found" });
  });
});
