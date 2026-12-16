// Sign out of a Zeros MCP server (Cust-MCP-Accounts #2): the caller forgets
// only their own sign-in. The server, its accounts and everyone else's
// sign-ins stay, and the caller's account needs sign-in again.
import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { resetMigratedTestDatabase } from "../test-database.js";
import { HttpError } from "../authz.js";
import { McpStore } from "./store.js";
import { McpOAuth } from "./oauth.js";
import { createMcpRoutes } from "./routes.js";

const d = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const service = { name: "service", transport: "http" as const, url: "https://mcp.example.test/mcp", auth: "oauth" as const };

d("signing out of a Zeros MCP server", () => {
  let pool: pg.Pool, store: McpStore, oauth: McpOAuth, org: string, admin: string, member: string;
  let tokenGate: Promise<void> = Promise.resolve();
  const keys = { currentKeyVersion: 1, keys: { 1: randomBytes(32).toString("base64url") } };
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
    if (url.href === "https://auth.example.test/token") {
      await tokenGate;
      return Response.json({ access_token: "fixture-access", refresh_token: "fixture-refresh", token_type: "Bearer", expires_in: 3600 });
    }
    throw new Error("Unexpected fixture OAuth endpoint");
  };
  const save = async (user: string, owner: "organization" | "user") => {
    const id = randomUUID();
    await store.put(org, user, id, { kind: "mcp", owner, repository: null, expectedRevision: null, config: service });
    return id;
  };
  async function signedIn(user: string, id: string, accountId?: string) {
    const attempt = await oauth.start(org, user, { config: service, extensionId: id, expectedRevision: 1, ...(accountId ? { accountId } : {}) });
    await oauth.callback(new URL(attempt.authorizationUrl).searchParams.get("state")!, "fixture-code");
  }
  const status = async (user: string, id: string) => {
    const row = (await store.list(org, user)).find(entry => entry.id === id)!;
    return [row.oauth.status, row.accounts.map(account => account.status)];
  };
  function signOut(user: string, id: string) {
    const app = new Hono();
    app.onError((error, c) => error instanceof HttpError ? c.json({ error: { code: error.code } }, error.status as 400) : c.json({ error: "internal" }, 500));
    app.use("*", async (c, next) => { c.set("user", { id: user } as never); await next(); });
    app.route("/", createMcpRoutes(store, oauth));
    return app.request(`/v1/organizations/${org}/extensions/${id}/mcp/authorization`, { method: "DELETE" });
  }

  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 4 }); });
  afterAll(async () => pool.end());
  beforeEach(async () => {
    await resetMigratedTestDatabase(pool);
    [org, admin, member] = Array.from({ length: 3 }, () => randomUUID());
    for (const id of [admin, member]) await pool.query("INSERT INTO users(id,email,display_name) VALUES($1,$2,'Fixture')", [id, `${id}@example.test`]);
    await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal) VALUES($1,$2,'Fixture',$3,false)", [org, `org-${org}`, admin]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'member')", [org, admin, member]);
    store = new McpStore(pool, keys, async () => []);
    oauth = new McpOAuth(store, "https://api.example.test", fetcher);
  });

  it("forgets a member's own sign-in to a shared server and keeps everyone else's", async () => {
    const id = await save(admin, "organization");
    await signedIn(admin, id);
    await signedIn(member, id);
    expect(await status(member, id)).toEqual(["connected", ["connected"]]);

    const response = await signOut(member, id);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    // Its account stays, needing sign-in; the server stays listed.
    expect(await status(member, id)).toEqual(["needs-auth", ["needs-auth"]]);
    expect(await status(admin, id)).toEqual(["connected", ["connected"]]);
    await expect(oauth.authorization(org, member, id)).rejects.toMatchObject({ status: 409 });
    // Signing out again changes nothing.
    expect((await signOut(member, id)).status).toBe(200);
  });

  it("signs out of every one of the caller's accounts for the server", async () => {
    const id = await save(admin, "organization");
    await signedIn(member, id);
    const second = await store.addAccount(org, member, id, { label: "Personal" });
    await signedIn(member, id, second.id);
    expect(await status(member, id)).toEqual(["connected", ["connected", "connected"]]);
    expect((await signOut(member, id)).status).toBe(200);
    expect(await status(member, id)).toEqual(["needs-auth", ["needs-auth", "needs-auth"]]);
  });

  it("fences a sign-in still finishing, so it can't bring the sign-in back", async () => {
    const id = await save(admin, "organization");
    await signedIn(member, id);
    const attempt = await oauth.start(org, member, { config: service, extensionId: id, expectedRevision: 1 });
    let release = () => {};
    tokenGate = new Promise((done) => { release = done; });
    const finishing = oauth.callback(new URL(attempt.authorizationUrl).searchParams.get("state")!, "fixture-code");
    await expect.poll(async () => (await pool.query("SELECT status FROM organization_mcp_oauth_attempts WHERE id=$1", [attempt.attemptId])).rows[0]?.status).toBe("exchanging");
    expect((await signOut(member, id)).status).toBe(200);
    release();
    await expect(finishing).rejects.toThrow();
    expect(await status(member, id)).toEqual(["needs-auth", ["needs-auth"]]);
    // No finished attempt keeps the old sign-in's tokens either.
    expect((await pool.query("SELECT 1 FROM organization_mcp_oauth_attempts WHERE extension_id=$1 AND owner_user_id=$2", [id, member])).rowCount).toBe(0);
    tokenGate = Promise.resolve();
  });

  it("signs an admin out of their own server, and finds no one else's", async () => {
    const id = await save(admin, "user");
    await signedIn(admin, id);
    expect((await signOut(admin, id)).status).toBe(200);
    expect(await status(admin, id)).toEqual(["needs-auth", ["needs-auth"]]);
    // Another member can't see an admin's own server.
    expect((await signOut(member, id)).status).toBe(404);
    expect((await signOut(member, randomUUID())).status).toBe(404);
  });
});
