// The list's status for a Zeros server without sign-in: the last connection
// check of its saved definition, instead of "Needs connection".
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import pg from "pg";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { resetMigratedTestDatabase } from "../test-database.js";
import { McpStore } from "./store.js";
import { McpOAuth } from "./oauth.js";
import { probeMcp } from "./probe.js";

const d = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const keyed = { name: "keyed", transport: "http" as const, url: "https://mcp.example.test/mcp", auth: "header" as const, header_name: "X-Key", headers: { "X-Key": "${zeros.secret}" } };
const signIn = { name: "signin", transport: "http" as const, url: "https://mcp.example.test/mcp", auth: "oauth" as const };

d("last connection checks of Zeros MCP servers", () => {
  let pool: pg.Pool, store: McpStore, oauth: McpOAuth, org: string, admin: string, member: string;
  const keys = { currentKeyVersion: 1, keys: { 1: randomBytes(32).toString("base64url") } };
  const cleanups: Array<() => Promise<void>> = [];
  let tools = ["list_issues", "get_issue"];
  async function remote(): Promise<FetchLike> {
    const sessions = new Set<StreamableHTTPServerTransport>();
    const http = createServer(async (req, res) => {
      const existing = [...sessions].find(session => session.sessionId === req.headers["mcp-session-id"]);
      if (existing) { await existing.handleRequest(req, res); return; }
      const server = new Server({ name: "fixture", version: "1" }, { capabilities: { tools: {} } });
      server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: tools.map(name => ({ name, inputSchema: { type: "object" as const } })) }));
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID });
      sessions.add(transport); await server.connect(transport); await transport.handleRequest(req, res);
    });
    await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => { for (const session of sessions) await session.close(); http.closeAllConnections(); await new Promise<void>(resolve => http.close(() => resolve())); });
    return async (input, init) => {
      const incoming = new Request(input, init);
      return fetch(`http://127.0.0.1:${(http.address() as { port: number }).port}/mcp`, {
        method: incoming.method, headers: incoming.headers, signal: incoming.signal,
        ...(["GET", "HEAD"].includes(incoming.method) ? {} : { body: await incoming.text() }),
      });
    };
  }
  const unreachable: FetchLike = async () => { throw new Error("connect ECONNREFUSED"); };
  const save = async (user: string, owner: "organization" | "user", config: object, secrets?: object) => {
    const id = randomUUID();
    await store.put(org, user, id, { kind: "mcp", owner, repository: null, expectedRevision: null, config, ...(secrets ? { secrets } : {}) });
    return id;
  };
  const check = (user: string, id: string, fetcher: FetchLike, extra: object = {}) => store.list(org, user).then(rows => {
    const row = rows.find(value => value.id === id)!;
    return probeMcp(store, oauth, org, user, { config: row.config, extensionId: id, expectedRevision: row.revision, ...extra }, undefined, fetcher);
  });
  const lastCheck = async (user: string, id: string) => (await store.list(org, user)).find(row => row.id === id)!.lastCheck;

  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 4 }); });
  afterAll(async () => pool.end());
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
  beforeEach(async () => {
    await resetMigratedTestDatabase(pool);
    tools = ["list_issues", "get_issue"];
    [org, admin, member] = Array.from({ length: 3 }, () => randomUUID());
    for (const id of [admin, member]) await pool.query("INSERT INTO users(id,email) VALUES($1,$2)", [id, `${id}@example.test`]);
    await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal) VALUES($1,$2,'Acme',$3,false)", [org, `org-${org}`, admin]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'member')", [org, admin, member]);
    store = new McpStore(pool, keys, async () => []);
    oauth = new McpOAuth(store, "https://api.example.test");
  });

  it("lists the tool count of a saved server's last check, and a failure as failed", async () => {
    const id = await save(member, "user", keyed, { headers: { "X-Key": "fixture-key" } });
    expect(await lastCheck(member, id)).toBeNull();
    expect(await check(member, id, await remote())).toMatchObject({ status: "connected", toolCount: 2 });
    const connected = await lastCheck(member, id);
    expect(connected).toEqual({ status: "connected", toolCount: 2, checkedAt: expect.any(String) });
    expect(Math.abs(Date.parse(connected!.checkedAt) - Date.now())).toBeLessThan(60_000);
    // Tool names are never kept.
    expect(JSON.stringify((await pool.query("SELECT * FROM organization_mcp_checks")).rows)).not.toContain("list_issues");
    expect(await check(member, id, unreachable)).toMatchObject({ status: "failed" });
    expect(await lastCheck(member, id)).toEqual({ status: "failed", failedStage: "transport", checkedAt: expect.any(String) });
  });

  it("shares a check of a shared server without sign-in with every member, and keeps sign-in checks personal", async () => {
    const shared = await save(admin, "organization", keyed, { headers: { "X-Key": "fixture-key" } });
    await check(admin, shared, await remote());
    expect(await lastCheck(member, shared)).toMatchObject({ status: "connected", toolCount: 2 });
    // The member's own check is theirs from then on.
    await check(member, shared, unreachable);
    expect(await lastCheck(member, shared)).toMatchObject({ status: "failed" });
    expect(await lastCheck(admin, shared)).toMatchObject({ status: "connected" });
    const personal = await save(admin, "organization", signIn);
    await pool.query("INSERT INTO organization_mcp_checks(extension_id,org_id,user_id,revision,status,tool_count) VALUES($1,$2,$3,1,'connected',4)", [personal, org, admin]);
    expect(await lastCheck(admin, personal)).toMatchObject({ toolCount: 4 });
    expect(await lastCheck(member, personal)).toBeNull();
  });

  it("records only a check of the saved definition, and forgets it once the server changes", async () => {
    const id = await save(member, "user", keyed, { headers: { "X-Key": "fixture-key" } });
    const fetcher = await remote();
    // An unsaved edit, new key values or another revision are drafts, not the saved server.
    await check(member, id, fetcher, { config: { ...keyed, url: "https://mcp.example.test/other" } });
    await check(member, id, fetcher, { secrets: { headers: { "X-Key": "another-key" } } });
    await expect(check(member, id, fetcher, { expectedRevision: 7 })).rejects.toMatchObject({ status: 409 });
    expect(await lastCheck(member, id)).toBeNull();
    // A check without the server's id never records.
    await probeMcp(store, oauth, org, member, { config: keyed, secrets: { headers: { "X-Key": "k" } } }, undefined, fetcher);
    expect((await pool.query("SELECT count(*)::int AS n FROM organization_mcp_checks")).rows[0].n).toBe(0);
    await check(member, id, fetcher);
    expect(await lastCheck(member, id)).toMatchObject({ status: "connected" });
    // Saving it again (revision 2) makes that check stale; writing a check never touches the server row.
    const before = (await pool.query("SELECT xmin::text AS v FROM organization_extensions WHERE id=$1", [id])).rows[0].v;
    await check(member, id, fetcher);
    expect((await pool.query("SELECT xmin::text AS v FROM organization_extensions WHERE id=$1", [id])).rows[0].v).toBe(before);
    await store.put(org, member, id, { kind: "mcp", owner: "user", repository: null, expectedRevision: 1, config: { ...keyed, name: "renamed" } });
    expect(await lastCheck(member, id)).toBeNull();
    // Removing the server forgets its checks.
    await check(member, id, fetcher);
    await store.remove(org, member, id, 2);
    expect((await pool.query("SELECT count(*)::int AS n FROM organization_mcp_checks")).rows[0].n).toBe(0);
  });
});
