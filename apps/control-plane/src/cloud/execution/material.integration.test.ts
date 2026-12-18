import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { withSystemTx } from "../../db.js";
import { McpOAuth } from "../../mcp/oauth.js";
import { McpStore } from "../../mcp/store.js";
import { pinCloudEnvironment } from "../environment-store.js";
import { CloudExecutionLogins } from "./logins.js";
import { CloudV2TurnLeaseSchema } from "../contract.js";
import { openExecution } from "./envelope.js";
import { executionFixture, type ExecutionFixture } from "./test-fixture.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("execution material ownership and pins", () => {
  let pool: pg.Pool, f: ExecutionFixture;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 10, statement_timeout: 5000 }); });
  beforeEach(async () => { f = await executionFixture(pool, { teamOwnership: true }); await f.login(); await f.login(f.viewer); });
  afterEach(async () => { await f?.close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  afterAll(() => pool.end());
  const environments = () => f.cp.routes.environments!;
  const patch = (user = f.viewer, expectedRevision = 0, value = "member-value") => environments().patch(f.organizationId, user.id, "42", f.workspace.repository,
    { expectedRevision, variables: { APP_KEY: value }, files: [{ path: ".env.local", content: `FILE_KEY=${value}` }] });
  const ready = async () => { await f.activate(); expect((await f.hello()).status).toBe(200); };
  const turn = () => f.dispatch(f.prompt(), f.viewer);

  it.each(["legacy", "prepared"])("keeps the old global environment guard in %s mode", async mode => {
    await patch(f.creator);
    await withSystemTx(pool, tx => pinCloudEnvironment(tx, f.workspace, "42"));
    await pool.query("UPDATE cloud_v2_workspaces SET execution_mode=$2 WHERE id=$1", [f.workspace.id, mode]);
    const response = await f.hello(); expect(response.status).toBe(200);
    expect((await response.json()).config).toHaveProperty("environment");
    expect((await f.cp.store.get(f.workspace.id, f.creator.id)).state).toBe("starting");
    await expect(pool.query("UPDATE cloud_v2_workspaces SET state='running' WHERE id=$1", [f.workspace.id]))
      .rejects.toMatchObject({ code: "23514", constraint: "cloud_environment_ready", message: "cloud_environment_not_ready" });
  });

  it("keeps a legacy Creator environment pin without blocking an activated boot or sharing it with a member", async () => {
    await patch(f.creator, 0, "creator-value");
    await withSystemTx(pool, tx => pinCloudEnvironment(tx, f.workspace, "42", { variables: { APP_KEY: "creator-override" }, keys: f.keys }));
    await patch();
    await ready();
    expect((await (await f.worker("config", undefined, { method: "GET" })).json()).config).not.toHaveProperty("environment");
    expect((await f.cp.store.get(f.workspace.id, f.creator.id)).state).toBe("running");
    const member = await turn();
    const memberLease = await f.worker("turn-lease", member.lease);
    expect(memberLease.status).toBe(200);
    expect((await memberLease.json()).environment).toMatchObject({ variables: { APP_KEY: "member-value" } });
    const creator = await f.dispatch(f.prompt(randomUUID(), { chatId: "creator-chat" }));
    const creatorLease = await f.worker("turn-lease", creator.lease);
    expect(creatorLease.status).toBe(200);
    expect((await creatorLease.json()).environment).toMatchObject({ variables: { APP_KEY: "creator-override" } });
    await patch(f.creator, 1, "creator-saved");
    const next = await f.dispatch(f.prompt(randomUUID(), { chatId: "creator-next" }));
    expect((await (await f.worker("turn-lease", next.lease)).json()).environment).toMatchObject({ variables: { APP_KEY: "creator-override" } });
    expect((await (await f.worker("turn-lease", creator.lease)).json()).environment).toMatchObject({ variables: { APP_KEY: "creator-override" } });
    expect((await (await f.worker("turn-lease", member.lease)).json()).environment).toMatchObject({ variables: { APP_KEY: "member-value" } });
  });

  it("pins the sender's variables and files through edits, then erases them on retirement", async () => {
    const saved = await patch(); await ready();
    const active = await turn(), first = await f.worker("turn-lease", active.lease);
    expect(first.status).toBe(200);
    const material = await first.json();
    expect(material.environment).toMatchObject({ versionId: saved.versionId, variables: { APP_KEY: "member-value" },
      files: [{ path: ".env.local", content: "FILE_KEY=member-value" }] });
    await patch(f.viewer, 1, "later-value");
    expect(await (await f.worker("turn-lease", active.lease)).json()).toEqual(material);
    expect(JSON.stringify((await pool.query("SELECT material FROM cloud_v2_execution_contexts WHERE id=$1", [active.begun.contextId])).rows)).not.toContain("member-value");
    expect((await pool.query("SELECT 1 FROM cloud_environment_versions WHERE id=$1", [saved.versionId])).rowCount).toBe(1);
    expect((await f.worker("execution-leases/" + active.begun.contextId + "/retired", { retirementId: randomUUID(), reason: "outcome", processes: 0 })).status).toBe(200);
    await environments().prune();
    expect((await pool.query("SELECT material,environment_version_id FROM cloud_v2_execution_contexts WHERE id=$1", [active.begun.contextId])).rows[0])
      .toEqual({ material: null, environment_version_id: null });
    expect((await pool.query("SELECT 1 FROM cloud_environment_versions WHERE id=$1", [saved.versionId])).rowCount).toBe(0);
  });

  it("keeps each person's environment after Reassign, including the original Creator's private pin", async () => {
    await patch(f.creator, 0, "creator-head");
    await withSystemTx(pool, tx => pinCloudEnvironment(tx, f.workspace, "42", { variables: { APP_KEY: "creator-override" }, keys: f.keys }));
    await patch(); await ready();
    const before = await turn(), first = await f.worker("turn-lease", before.lease);
    expect(first.status).toBe(200);
    const original = await first.json();
    const reassigned = await f.call(`/v1/cloud-v2/workspaces/${f.workspace.id}/reassign`, "POST", {
      requestId: randomUUID(), toUserId: f.viewer.id, expectedCreatorUserId: f.creator.id, expectedCreatorRevision: "1",
    }, f.creator, { "X-Zeros-Team-Sharing": "1", "X-Zeros-Team-Ownership": "1" });
    expect(reassigned.status).toBe(200);
    const next = await f.dispatch(f.prompt(randomUUID(), { chatId: "new-creator" }), f.viewer);
    const nextLease = await f.worker("turn-lease", next.lease);
    expect(nextLease.status).toBe(200);
    expect((await nextLease.json()).environment).toMatchObject({ variables: { APP_KEY: "member-value" } });
    const former = await f.dispatch(f.prompt(randomUUID(), { chatId: "former-creator" }));
    const formerLease = await f.worker("turn-lease", former.lease);
    expect(formerLease.status).toBe(200);
    expect((await formerLease.json()).environment).toMatchObject({ variables: { APP_KEY: "creator-override" } });
    expect(await (await f.worker("turn-lease", before.lease)).json()).toEqual(original);
  });

  it("freezes an empty environment as well as a selected version", async () => {
    await ready(); const active = await turn();
    const resolve = () => withSystemTx(pool, tx => environments().resolveExecution(f.workspace, f.viewer.id, active.begun.contextId, tx));
    expect(await resolve()).toBeUndefined();
    await patch();
    expect(await resolve()).toBeUndefined();
  });

  it("selects and pins a complete version before a concurrent edit can prune it", async () => {
    const first = await patch(); await ready(); const active = await turn();
    let entered!: () => void, release!: () => void;
    const observed = new Promise<void>(resolve => { entered = resolve; }), held = new Promise<void>(resolve => { release = resolve; });
    const original = environments().resolveExecution.bind(environments());
    let intercepted = false;
    vi.spyOn(environments(), "resolveExecution").mockImplementationOnce(async (workspace, userId, contextId, tx) => {
      const query = tx.query.bind(tx);
      const spy = vi.spyOn(tx, "query").mockImplementation((async (sql: unknown, ...args: unknown[]) => {
        const result = await (query as any)(sql, ...args);
        if (!intercepted && typeof sql === "string" && sql.includes("coalesce(c.environment_version_id,p.version_id,h.version_id) AS version_id")) {
          intercepted = true; entered(); await held;
        }
        return result;
      }) as typeof tx.query);
      try { return await original(workspace, userId, contextId, tx); } finally { spy.mockRestore(); }
    });
    const leasing = f.worker("turn-lease", active.lease);
    await observed;
    let editing: Promise<unknown> | undefined;
    try {
      editing = patch(f.viewer, 1, "next-value");
      // Observe either a committed edit (the bug) or its actual lock wait;
      // do not assume elapsed time means that a competing writer arrived.
      await expect.poll(async () => {
        const changed = (await pool.query("SELECT revision FROM cloud_environment_heads WHERE org_id=$1 AND owner_user_id=$2", [f.organizationId, f.viewer.id])).rows[0];
        const blocked = (await pool.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'")).rowCount;
        return Number(changed.revision) === 2 || Boolean(blocked);
      }).toBe(true);
    } finally { release(); }
    const result = await leasing; await editing;
    expect(result.status).toBe(200);
    const lease = await result.json();
    expect(lease.environment.versionId).toBe(first.versionId);
    expect((await pool.query("SELECT environment_version_id FROM cloud_v2_execution_contexts WHERE id=$1", [active.begun.contextId])).rows[0].environment_version_id)
      .toBe(lease.environment.versionId);
  });

  it("leases tool rules only to a worker that enforces them, leaving out what an older one cannot (B16)", async () => {
    const mcp = new McpStore(pool, f.keys, async () => []);
    const put = (config: Record<string, unknown>) => mcp.put(f.organizationId, f.viewer.id, randomUUID(), {
      kind: "mcp", owner: "user", repository: null, expectedRevision: null, config: config as never });
    const process = await put({ name: "process", transport: "stdio", command: "fixture-server", tool_permissions: { v: 1, tools: { drop: "off" } } });
    const remote = await put({ name: "remote", transport: "http", url: "https://tools.example.test/mcp", tool_permissions: { v: 1, tools: { write: "ask" } } });
    await ready(); const active = await turn();
    const leased = async (features?: string) => ((await (await f.worker("turn-lease", active.lease, features ? { features } : {})).json()).mcpServers as { id: string }[])
      .sort((a, b) => a.id.localeCompare(b.id));
    expect(await leased()).toEqual([{ id: remote.id, name: "remote", transport: "http", url: "https://tools.example.test/mcp", auth: "none", disabled_tools: ["write"] }]);
    expect(await leased(`${f.features},mcp-tool-permissions-v1`)).toEqual([
      { id: process.id, name: "process", transport: "stdio", command: "fixture-server", tool_permissions: { v: 1, tools: { drop: "off" } } },
      { id: remote.id, name: "remote", transport: "http", url: "https://tools.example.test/mcp", auth: "none", disabled_tools: ["write"], tool_permissions: { v: 1, tools: { write: "ask" } } },
    ].sort((a, b) => a.id.localeCompare(b.id)));
  });

  it("selects only this sender's MCP servers and revokes on their definition change", async () => {
    const mcp = new McpStore(pool, f.keys, async () => []);
    const put = (user = f.creator, owner: "organization" | "user" = "user") => mcp.put(f.organizationId, user.id, randomUUID(), {
      kind: "mcp", owner, repository: null, expectedRevision: null,
      config: { name: "private-tools", transport: "stdio", command: "fixture-server", env: { APP_KEY: `mcp-${user.id}` } },
    });
    await put(); const own = await put(f.viewer); await put(f.creator, "organization");
    await ready(); const active = await turn(), response = await f.worker("turn-lease", active.lease);
    expect(response.status).toBe(200);
    expect((await response.json()).mcpServers).toMatchObject([{ id: own.id, env: { APP_KEY: `mcp-${f.viewer.id}` } }]);
    await mcp.remove(f.organizationId, f.viewer.id, own.id, own.revision);
    expect((await f.worker("turn-lease", active.lease)).status).toBe(409);
    expect((await pool.query("SELECT state,material FROM cloud_v2_execution_contexts WHERE id=$1", [active.begun.contextId])).rows[0])
      .toEqual({ state: "revoked", material: null });
  });

  it("leaves a server out of the cloud turns of the member who turned it off, and of a repository it is not used in", async () => {
    const mcp = new McpStore(pool, f.keys, async () => [{ repository: "example/project", repositoryId: "42" }, { repository: "example/other", repositoryId: "77" }]);
    const shared = async (name: string) => (await mcp.put(f.organizationId, f.creator.id, randomUUID(), { kind: "mcp", owner: "organization", repository: null,
      expectedRevision: null, config: { name, transport: "stdio", command: "fixture-server" } })).id;
    const off = await shared("off"), excluded = await shared("excluded"), elsewhere = await shared("elsewhere");
    await shared("kept");
    await mcp.setUse(f.organizationId, f.viewer.id, off, { use: false });
    await mcp.setUsedIn(f.organizationId, f.creator.id, excluded, { repository: "example/project", used: false });
    await mcp.setUsedIn(f.organizationId, f.creator.id, elsewhere, { repository: "example/other", used: false });
    await ready();
    const delivered = async (user: typeof f.viewer) => {
      const active = await f.dispatch(f.prompt(randomUUID(), { chatId: `chat-${user.id}` }), user), response = await f.worker("turn-lease", active.lease);
      expect(response.status).toBe(200);
      return ((await response.json()).mcpServers as { name: string }[]).map(server => server.name).sort();
    };
    expect(await delivered(f.viewer)).toEqual(["elsewhere", "kept"]);
    // The viewer's turn-off is theirs alone.
    expect(await delivered(f.creator)).toEqual(["elsewhere", "kept", "off"]);
  });

  describe("a choice made during a turn applies from the next turn (D71)", () => {
    const service = (name: string) => ({ name, transport: "http" as const, url: `https://${name}.example.test/mcp`, auth: "oauth" as const });
    const setup = async () => {
      const mcp = new McpStore(pool, f.keys, async () => [{ repository: "example/project", repositoryId: "42" }]);
      const shared = async (name: string) => (await mcp.put(f.organizationId, f.creator.id, randomUUID(), { kind: "mcp", owner: "organization", repository: null,
        expectedRevision: null, config: service(name) })).id;
      const off = await shared("off"), excluded = await shared("excluded");
      // Sign-in itself is the OAuth suites' concern; this checks which servers a turn may sign in to.
      vi.spyOn(McpOAuth.prototype, "authorization").mockResolvedValue({ headers: { Authorization: "Bearer fixture-access" } });
      await ready();
      return { mcp, off, excluded };
    };
    const started = async (chatId: string) => {
      const active = await f.dispatch(f.prompt(randomUUID(), { chatId }), f.viewer), response = await f.worker("turn-lease", active.lease);
      expect(response.status).toBe(200);
      return { contextId: active.begun.contextId, servers: ((await response.json()).mcpServers as { name: string }[]).map(server => server.name).sort() };
    };
    const authorize = (contextId: string, id: string) => f.worker(`mcp/${id}/authorization`, { contextId, force: true });
    const state = async (id: string) => (await pool.query("SELECT state FROM cloud_v2_execution_contexts WHERE id=$1", [id])).rows[0].state;

    it("keeps a running turn's server through its member's turn-off and the admin's Used in, and leaves it out of the next turn", async () => {
      const { mcp, off, excluded } = await setup();
      const running = await started("running");
      expect(running.servers).toEqual(["excluded", "off"]);
      for (const id of [off, excluded]) expect((await authorize(running.contextId, id)).status).toBe(200);
      await mcp.setUse(f.organizationId, f.viewer.id, off, { use: false });
      await mcp.setUsedIn(f.organizationId, f.creator.id, excluded, { repository: "example/project", used: false });
      for (const id of [off, excluded]) {
        const response = await authorize(running.contextId, id);
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ headers: { Authorization: "Bearer fixture-access" } });
      }
      expect(await state(running.contextId)).toBe("active");
      const next = await started("next");
      expect(next.servers).toEqual([]);
      for (const id of [off, excluded]) expect((await authorize(next.contextId, id)).status).toBe(409);
    });

    it("still ends a running turn at once when an admin turns the server off for everyone or deletes it", async () => {
      const { mcp, off, excluded } = await setup();
      const running = await started("running");
      const row = await mcp.get(f.organizationId, f.creator.id, off);
      await mcp.put(f.organizationId, f.creator.id, off, { kind: "mcp", owner: "organization", repository: null, expectedRevision: row.revision,
        config: { ...service("off"), enabled: false } });
      expect(await state(running.contextId)).toBe("revoked");
      expect((await authorize(running.contextId, off)).status).not.toBe(200);
      const again = await started("again");
      expect(again.servers).toEqual(["excluded"]);
      await mcp.remove(f.organizationId, f.creator.id, excluded, 1);
      expect(await state(again.contextId)).toBe("revoked");
      expect((await authorize(again.contextId, excluded)).status).not.toBe(200);
    });
  });

  describe("an account or required change during a turn applies from the next turn (D86, D81)", () => {
    const service = { name: "service", transport: "http" as const, url: "https://service.example.test/mcp", auth: "oauth" as const };
    const setup = async () => {
      const mcp = new McpStore(pool, f.keys, async () => [{ repository: "example/project", repositoryId: "42" }]);
      const id = (await mcp.put(f.organizationId, f.creator.id, randomUUID(), { kind: "mcp", owner: "organization", repository: null,
        expectedRevision: null, config: service })).id;
      const authorization = vi.spyOn(McpOAuth.prototype, "authorization").mockResolvedValue({ headers: { Authorization: "Bearer fixture-access" } });
      await ready();
      return { mcp, id, authorization };
    };
    const started = async (chatId: string) => {
      const active = await f.dispatch(f.prompt(randomUUID(), { chatId }), f.viewer), response = await f.worker("turn-lease", active.lease);
      expect(response.status).toBe(200);
      const lease = await response.json();
      // The pinned accounts stay sealed with the turn; the worker's lease never carries them.
      expect(lease).not.toHaveProperty("mcpAccounts");
      return { contextId: active.begun.contextId as string, servers: ((lease.mcpServers ?? []) as { id: string }[]).map(server => server.id) };
    };
    const authorize = (contextId: string, id: string) => f.worker(`mcp/${id}/authorization`, { contextId, force: true });

    it("keeps the account a running turn started with and uses the newly chosen one from the next turn", async () => {
      const { mcp, id, authorization } = await setup();
      const fallback = randomUUID(), work = randomUUID();
      await pool.query(`INSERT INTO organization_mcp_accounts(id,extension_id,org_id,owner_user_id,is_default,label)
        VALUES($1,$3,$4,$5,true,NULL),($2,$3,$4,$5,false,'Work')`, [fallback, work, id, f.organizationId, f.viewer.id]);
      const running = await started("running");
      expect((await authorize(running.contextId, id)).status).toBe(200);
      // The turn records the Default it started with (0324), so it keeps it too.
      expect(authorization.mock.lastCall?.[4]).toBe(fallback);
      await mcp.setAccountRepository(f.organizationId, f.viewer.id, id, { repository: "example/project", accountId: work });
      expect((await authorize(running.contextId, id)).status).toBe(200);
      expect(authorization.mock.lastCall?.[4]).toBe(fallback);
      const next = await started("next");
      expect((await authorize(next.contextId, id)).status).toBe(200);
      expect(authorization.mock.lastCall?.[4]).toBe(work);
      // And back: the next turn keeps the Work account through a return to the Default.
      await mcp.setAccountRepository(f.organizationId, f.viewer.id, id, { repository: "example/project", accountId: null });
      expect((await authorize(next.contextId, id)).status).toBe(200);
      expect(authorization.mock.lastCall?.[4]).toBe(work);
    });

    it("keeps a running turn's Default when another account becomes the Default, and uses the new one from the next turn", async () => {
      const { mcp, id, authorization } = await setup();
      const fallback = randomUUID(), work = randomUUID();
      await pool.query(`INSERT INTO organization_mcp_accounts(id,extension_id,org_id,owner_user_id,is_default,label)
        VALUES($1,$3,$4,$5,true,NULL),($2,$3,$4,$5,false,'Work')`, [fallback, work, id, f.organizationId, f.viewer.id]);
      const running = await started("running");
      await mcp.updateAccount(f.organizationId, f.viewer.id, id, work, { isDefault: true });
      expect((await authorize(running.contextId, id)).status).toBe(200);
      expect(authorization.mock.lastCall?.[4]).toBe(fallback);
      const next = await started("next");
      expect((await authorize(next.contextId, id)).status).toBe(200);
      expect(authorization.mock.lastCall?.[4]).toBe(work);
    });

    it("keeps the accounts beside the sealed material, so a replica that parses the lease strictly re-issues it", async () => {
      const { mcp, id } = await setup();
      const work = randomUUID();
      await pool.query(`INSERT INTO organization_mcp_accounts(id,extension_id,org_id,owner_user_id,is_default,label)
        VALUES($1,$2,$3,$4,false,'Work')`, [work, id, f.organizationId, f.viewer.id]);
      const row = async (contextId: string) => (await pool.query("SELECT * FROM cloud_v2_execution_contexts WHERE id=$1", [contextId])).rows[0];
      // No account chosen: recorded as none (each server uses the Default), never as a key of the material.
      expect((await row((await started("plain")).contextId)).mcp_accounts).toEqual({});
      await mcp.setAccountRepository(f.organizationId, f.viewer.id, id, { repository: "example/project", accountId: work });
      const context = await row((await started("chosen")).contextId);
      expect(context.mcp_accounts).toEqual({ [id]: work });
      // What an older replica does on a repeated turn-lease: open the material and parse it strictly as the lease.
      const material = openExecution(context.material, { id: context.id, workspaceId: context.workspace_id, organizationId: context.org_id,
        userId: context.user_id, kind: "material" }, f.keys) as Record<string, unknown>;
      expect(material).not.toHaveProperty("mcpAccounts");
      expect(() => CloudV2TurnLeaseSchema.parse({ ...material, expiresAt: Date.now() + 60_000 })).not.toThrow();
    });

    it("names each server's account on the lease of a worker that reads it, never in the sealed material (mcp-tool-account-v1)", async () => {
      const { mcp, id } = await setup();
      const fallback = randomUUID(), work = randomUUID();
      await pool.query(`INSERT INTO organization_mcp_accounts(id,extension_id,org_id,owner_user_id,is_default,label,identity)
        VALUES($1,$3,$4,$5,true,'Personal','ada@acme.example'),($2,$3,$4,$5,false,'Work',NULL)`, [fallback, work, id, f.organizationId, f.viewer.id]);
      const leased = async (chatId: string) => {
        const active = await f.dispatch(f.prompt(randomUUID(), { chatId }), f.viewer);
        const servers = async (features?: string) => (await (await f.worker("turn-lease", active.lease, features ? { features } : {})).json())
          .mcpServers as { id: string; account?: string }[];
        return { active, servers };
      };
      const first = await leased("named");
      // The address the provider gave, else the label; an older worker gets neither.
      expect((await first.servers(`${f.features},mcp-tool-permissions-v1,mcp-tool-account-v1`)).map(server => server.account)).toEqual(["ada@acme.example"]);
      expect(await first.servers(`${f.features},mcp-tool-permissions-v1`)).toEqual([expect.not.objectContaining({ account: expect.anything() })]);
      const context = (await pool.query("SELECT * FROM cloud_v2_execution_contexts WHERE id=$1", [first.active.begun.contextId])).rows[0];
      const material = openExecution(context.material, { id: context.id, workspaceId: context.workspace_id, organizationId: context.org_id,
        userId: context.user_id, kind: "material" }, f.keys) as { mcpServers: Record<string, unknown>[] };
      expect(material.mcpServers[0]).not.toHaveProperty("account");
      await mcp.setAccountRepository(f.organizationId, f.viewer.id, id, { repository: "example/project", accountId: work });
      expect((await (await leased("chosen")).servers(`${f.features},mcp-tool-permissions-v1,mcp-tool-account-v1`)).map(server => server.account)).toEqual(["Work"]);
      // Another person's account is never named, even if a turn's record pointed at it.
      await pool.query("UPDATE cloud_v2_execution_contexts SET mcp_accounts=$2 WHERE id=$1", [first.active.begun.contextId, JSON.stringify({ [id]: randomUUID() })]);
      expect((await first.servers(`${f.features},mcp-tool-permissions-v1,mcp-tool-account-v1`))[0]).not.toHaveProperty("account");
    });

    it("signs a turn sealed before accounts were recorded in with the current account", async () => {
      const { mcp, id, authorization } = await setup();
      const work = randomUUID();
      await pool.query(`INSERT INTO organization_mcp_accounts(id,extension_id,org_id,owner_user_id,is_default,label)
        VALUES($1,$2,$3,$4,false,'Work')`, [work, id, f.organizationId, f.viewer.id]);
      const running = await started("running");
      await pool.query("UPDATE cloud_v2_execution_contexts SET mcp_accounts=NULL WHERE id=$1", [running.contextId]);
      await mcp.setAccountRepository(f.organizationId, f.viewer.id, id, { repository: "example/project", accountId: work });
      expect((await authorize(running.contextId, id)).status).toBe(200);
      expect(authorization.mock.lastCall?.[4]).toBe(work);
    });

    it("keeps a running turn's server when an admin stops requiring it, and ends no turn either way", async () => {
      const { mcp, id } = await setup();
      await mcp.setUse(f.organizationId, f.viewer.id, id, { use: false });
      expect((await started("before")).servers).toEqual([]);
      await mcp.setRequired(f.organizationId, f.creator.id, id, { required: true });
      const running = await started("running");
      expect(running.servers).toEqual([id]);
      await mcp.setRequired(f.organizationId, f.creator.id, id, { required: false });
      expect((await pool.query("SELECT state FROM cloud_v2_execution_contexts WHERE id=$1", [running.contextId])).rows[0].state).toBe("active");
      expect((await authorize(running.contextId, id)).status).toBe(200);
      expect((await started("next")).servers).toEqual([]);
    });
  });

  it("applies the creator's turn-off and the repository's exclusions to a creator workspace's servers", async () => {
    const mcp = new McpStore(pool, f.keys, async () => [{ repository: "example/project", repositoryId: "42" }]);
    const shared = async (name: string) => (await mcp.put(f.organizationId, f.creator.id, randomUUID(), { kind: "mcp", owner: "organization", repository: null,
      expectedRevision: null, config: { name, transport: "stdio", command: "fixture-server" } })).id;
    const off = await shared("off"), excluded = await shared("excluded");
    await shared("kept");
    await mcp.setUse(f.organizationId, f.creator.id, off, { use: false });
    await mcp.setUsedIn(f.organizationId, f.creator.id, excluded, { repository: "example/project", used: false });
    const features = f.features.split(",").filter(feature => feature !== "acting-user-v1").join(",");
    const response = await f.hello(features);
    expect(response.status).toBe(200);
    expect(((await response.json()).config.mcpServers as { name: string }[]).map(server => server.name)).toEqual(["kept"]);
  });

  describe("an older one-per-person workspace's servers left out by its creator's choices (D87)", () => {
    const config = { name: "service", transport: "http" as const, url: "https://service.example.test/mcp", auth: "oauth" as const };
    const features = () => f.features.split(",").filter(feature => feature !== "acting-user-v1").join(",");
    const setup = async () => {
      const mcp = new McpStore(pool, f.keys, async () => [{ repository: "example/project", repositoryId: "42" }]);
      const shared = async (name: string) => (await mcp.put(f.organizationId, f.creator.id, randomUUID(), { kind: "mcp", owner: "organization", repository: null,
        expectedRevision: null, config: { ...config, name } })).id;
      vi.spyOn(McpOAuth.prototype, "authorization").mockResolvedValue({ headers: { Authorization: "Bearer fixture-access" } });
      expect((await f.hello(features())).status).toBe(200);
      return { mcp, shared };
    };
    const configuration = async (keep = true) => {
      const response = await f.worker("config", undefined, { method: "GET", features: keep ? `${features()},mcp-keep-running-v1` : features() });
      expect(response.status).toBe(200);
      return (await response.json()).config as { mcpServers?: { id: string }[]; mcpKeepRunning?: string[] };
    };
    const authorize = (id: string) => f.worker(`mcp/${id}/authorization`, { force: true }, { features: features() });
    const revision = async () => Number((await pool.query("SELECT login_revision FROM cloud_v2_workspaces WHERE id=$1", [f.workspace.id])).rows[0].login_revision);

    it("lets its worker keep, and sign in to, only a server it had, until the worker reports idle; an admin's removal goes at once", async () => {
      const { mcp, shared } = await setup();
      const had = await shared("had"), excluded = await shared("excluded"), removed = await shared("removed");
      // Left out of this workspace before its worker ever had it.
      await mcp.setUsedIn(f.organizationId, f.creator.id, excluded, { repository: "example/project", used: false });
      expect((await configuration()).mcpServers!.map(server => server.id).sort()).toEqual([had, removed].sort());
      const before = await revision();
      await mcp.setUse(f.organizationId, f.creator.id, had, { use: false });
      await mcp.setUse(f.organizationId, f.creator.id, excluded, { use: false });
      // The worker is told to read its configuration again.
      expect(await revision()).toBe(before + 2);
      const next = await configuration();
      expect(next.mcpServers!.map(server => server.id)).toEqual([removed]);
      expect(next.mcpKeepRunning).toEqual([had]);
      // An older worker drops every left-out server at once, as before: it is never told to keep one.
      expect(await configuration(false)).not.toHaveProperty("mcpKeepRunning");
      expect((await authorize(had)).status).toBe(200);
      expect((await authorize(excluded)).status).toBe(404);
      // An admin turns `removed` off: never kept, refused at once.
      await mcp.put(f.organizationId, f.creator.id, removed, { kind: "mcp", owner: "organization", repository: null, expectedRevision: 1,
        config: { ...config, name: "removed", enabled: false } });
      expect((await configuration()).mcpKeepRunning).toEqual([had]);
      expect((await authorize(removed)).status).toBe(404);
      // An idle worker runs no turn that keeps it.
      expect((await f.worker("activity", { idle: true }, { features: features() })).status).toBe(200);
      expect((await authorize(had)).status).toBe(404);
      expect(await configuration()).not.toHaveProperty("mcpKeepRunning");
    });

    it("names a server its creator's Used in leaves out of the repository, by name, to a worker that lists it (U6)", async () => {
      const { mcp, shared } = await setup();
      const kept = await shared("kept"), excluded = await shared("Notion"), off = await shared("off");
      await mcp.setUsedIn(f.organizationId, f.creator.id, excluded, { repository: "example/project", used: false });
      // Turned off for yourself is not off for this repository.
      await mcp.setUse(f.organizationId, f.creator.id, off, { use: false });
      const response = await f.worker("config", undefined, { method: "GET", features: `${features()},mcp-off-here-v1` });
      const config = (await response.json()).config as { mcpServers?: { id: string }[]; mcpOffHere?: string[] };
      expect(config.mcpServers!.map(server => server.id)).toEqual([kept]);
      expect(config.mcpOffHere).toEqual(["Notion"]);
      expect(await configuration()).not.toHaveProperty("mcpOffHere");
    });

    it("refuses a kept server once an admin turns it off", async () => {
      const { mcp, shared } = await setup();
      const id = await shared("service");
      await configuration();
      await mcp.setUse(f.organizationId, f.creator.id, id, { use: false });
      expect((await configuration()).mcpKeepRunning).toEqual([id]);
      expect((await authorize(id)).status).toBe(200);
      await mcp.put(f.organizationId, f.creator.id, id, { kind: "mcp", owner: "organization", repository: null, expectedRevision: 1, config: { ...config, enabled: false } });
      expect((await authorize(id)).status).toBe(404);
    });
  });

  it("selects a configured shared key first and never falls back when that configured key is unreadable", async () => {
    const selected = { selection: { source: "shared" as const, credentialId: randomUUID(), credentialRevision: "1", connectionRevision: "1" },
      material: { kind: "claude-api-key" as const, apiKey: "synthetic-shared" } };
    const shared = vi.fn(async () => selected as typeof selected | null);
    const logins = new CloudExecutionLogins(pool, f.keys, shared);
    expect(await logins.select(f.organizationId, f.viewer.id, "claude")).toEqual(selected);
    shared.mockResolvedValueOnce(null);
    expect((await logins.select(f.organizationId, f.viewer.id, "claude")).selection.source).toBe("personal");
    shared.mockRejectedValueOnce(new Error("unreadable"));
    await expect(logins.select(f.organizationId, f.viewer.id, "claude")).rejects.toMatchObject({ status: 503, code: "agent_credentials_unavailable" });
    shared.mockResolvedValueOnce({ ...selected, material: { kind: "codex-api-key", apiKey: "synthetic-wrong-provider" } } as never);
    await expect(logins.select(f.organizationId, f.viewer.id, "claude")).rejects.toMatchObject({ status: 503 });
  });
});
