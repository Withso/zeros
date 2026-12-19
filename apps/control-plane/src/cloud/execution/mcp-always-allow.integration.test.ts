// Always allow from a cloud chat's Ask card (mcp-always-allow-v1): a turn's
// lease names the servers whose rules its person may change, and the worker
// saves Always allow through its own route as that turn's person. The control
// plane checks again exactly as the organization route does (McpStore.allowTool),
// and the save ends no running turn (0331).
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { McpStore } from "../../mcp/store.js";
import { MCP_ALWAYS_ALLOW_WORKER_FEATURE } from "../contract.js";
import { executionFixture, type ExecutionFixture } from "./test-fixture.js";

const service = (name: string) => ({ name, transport: "http" as const, url: `https://${name}.example.test/mcp`,
  tool_permissions: { v: 1 as const, tools: { write: "ask" as const, drop: "off" as const } } });

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("Always allow from a cloud turn's Ask card", () => {
  let pool: pg.Pool, f: ExecutionFixture, mcp: McpStore;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 10, statement_timeout: 5000 }); });
  beforeEach(async () => {
    f = await executionFixture(pool, { teamOwnership: true }); await f.login(); await f.login(f.viewer);
    mcp = new McpStore(pool, f.keys, async () => [{ repository: "example/project", repositoryId: "42" }]);
  });
  afterEach(async () => { await f?.close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  afterAll(() => pool.end());

  const save = async (owner: "organization" | "user", user: { id: string }, name: string) =>
    (await mcp.put(f.organizationId, user.id, randomUUID(), { kind: "mcp", owner, repository: null, expectedRevision: null, config: service(name) })).id;
  const servers = async () => {
    const shared = await save("organization", f.creator, "shared"), viewers = await save("user", f.viewer, "viewers"), creators = await save("user", f.creator, "creators");
    await f.activate(); expect((await f.hello()).status).toBe(200);
    return { shared, viewers, creators };
  };
  const started = async (user: typeof f.viewer, chatId = "chat", features = `${f.features},mcp-tool-permissions-v1,mcp-member-tool-rules-v1,${MCP_ALWAYS_ALLOW_WORKER_FEATURE}`) => {
    const active = await f.dispatch(f.prompt(randomUUID(), { chatId }), user), response = await f.worker("turn-lease", active.lease, { features });
    expect(response.status).toBe(200);
    const lease = await response.json() as { mcpServers?: { id: string }[]; mcpEditable?: string[] };
    return { contextId: active.begun.contextId as string, lease };
  };
  const allow = (contextId: string | undefined, id: string, tool = "write") =>
    f.worker(`mcp/${id}/always-allow`, { ...(contextId ? { contextId } : {}), tool, readOnly: false });
  const state = async (id: string) => (await pool.query("SELECT state FROM cloud_v2_execution_contexts WHERE id=$1", [id])).rows[0].state;
  /** Its revision, and its tool rules as a runtime reads them: with no Ask left, only disabled_tools lists the Off tools. */
  const rules = async (id: string) => (await pool.query(`SELECT revision,coalesce(config->'tool_permissions'->'tools',
    (SELECT jsonb_object_agg(tool,'off') FROM jsonb_array_elements_text(config->'disabled_tools') AS listed(tool))) AS tools
    FROM organization_extensions WHERE id=$1`, [id])).rows[0];

  it("names on the lease, for a worker that reads it, the servers the turn's person may change", async () => {
    const { shared, viewers } = await servers();
    const member = await started(f.viewer);
    expect(member.lease.mcpServers?.map(server => server.id).sort()).toEqual([shared, viewers].sort());
    expect(member.lease.mcpEditable).toEqual([viewers]);
    const owner = await started(f.creator, "owner");
    // The creator's own Myself server, and the organization's while they are its owner.
    expect(owner.lease.mcpEditable?.sort()).toEqual(owner.lease.mcpServers!.map(server => server.id).sort());
    expect(owner.lease.mcpEditable).toContain(shared);
    // A worker without mcp-always-allow-v1 parses leases strictly and never gets it.
    const older = await started(f.viewer, "older", `${f.features},mcp-tool-permissions-v1,mcp-member-tool-rules-v1`);
    expect(older.lease).not.toHaveProperty("mcpEditable");
  });

  it("saves Always allow as the turn's person, keeps the running turns, and refuses what that person may not change", async () => {
    const { shared, viewers, creators } = await servers();
    const member = await started(f.viewer), owner = await started(f.creator, "owner");
    const saved = await allow(member.contextId, viewers);
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ revision: 2 });
    expect(await rules(viewers)).toEqual({ revision: 2, tools: { drop: "off" } });
    // A member may not change the organization's server, whatever the worker asks.
    const refused = await allow(member.contextId, shared);
    expect(refused.status).toBe(403);
    expect(await rules(shared)).toMatchObject({ revision: 1, tools: { write: "ask" } });
    // Another person's Myself server is not one of this turn's servers.
    expect((await allow(member.contextId, creators)).status).toBe(409);
    expect(await rules(creators)).toMatchObject({ revision: 1 });
    // An Off tool stays Off.
    expect(await (await allow(member.contextId, viewers, "drop")).json()).toMatchObject({ error: { code: "mcp_tool_off" } });
    // The organization's owner may, and every running turn in the organization keeps going.
    expect((await allow(owner.contextId, shared)).status).toBe(200);
    expect(await rules(shared)).toEqual({ revision: 2, tools: { drop: "off" } });
    expect(await state(member.contextId)).toBe("active");
    expect(await state(owner.contextId)).toBe("active");
  });

  it("refuses a request that names no turn, another turn's server, or a malformed tool", async () => {
    const { viewers } = await servers();
    const member = await started(f.viewer);
    expect((await allow(undefined, viewers)).status).toBe(400);
    expect((await allow(randomUUID(), viewers)).status).toBe(409);
    expect((await f.worker(`mcp/${viewers}/always-allow`, { contextId: member.contextId, tool: "" })).status).toBe(400);
    expect((await f.worker(`mcp/${viewers}/always-allow`, { contextId: member.contextId, tool: "write", extra: true })).status).toBe(400);
    expect((await f.worker("mcp/not-an-id/always-allow", { contextId: member.contextId, tool: "write" })).status).toBe(400);
    expect(await rules(viewers)).toMatchObject({ revision: 1 });
  });

  it("refuses it in a workspace whose turns act for no person", async () => {
    const viewers = await save("user", f.viewer, "viewers");
    expect((await f.hello()).status).toBe(200);
    const response = await allow(randomUUID(), viewers);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "mcp_always_allow_unavailable" } });
    expect(await rules(viewers)).toMatchObject({ revision: 1 });
  });
});
