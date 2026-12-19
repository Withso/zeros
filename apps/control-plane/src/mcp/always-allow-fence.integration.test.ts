// Always allow keeps running cloud turns (0331): an UPDATE of a Zeros server
// that only moves tool rules from Ask to Allow, written by McpStore.allowTool,
// does not end the turns that use the server. Every other change still does,
// exactly as execution_mcp_definition_fence always has.
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { withSystemTx } from "../db.js";
import { executionFixture, type ExecutionFixture } from "../cloud/execution/test-fixture.js";
import { McpStore } from "./store.js";

type Config = Record<string, unknown> & { tool_permissions?: { tools?: Record<string, string>; defaults?: Record<string, string> }; disabled_tools?: string[] };
const service = { name: "service", transport: "http" as const, url: "https://mcp.example.test/mcp", headers: { "X-Key": "fixture-secret" },
  tool_permissions: { v: 1 as const, defaults: { changes: "ask" as const }, tools: { search: "allow" as const, create: "ask" as const, drop: "off" as const } } };

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("an MCP rule loosened by Always allow keeps running cloud turns", () => {
  let pool: pg.Pool, f: ExecutionFixture, mcp: McpStore;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 10, statement_timeout: 5000 }); });
  beforeEach(async () => {
    f = await executionFixture(pool, { teamOwnership: true }); await f.login(); await f.login(f.viewer);
    mcp = new McpStore(pool, f.keys, async () => [{ repository: "example/project", repositoryId: "42" }]);
  });
  afterEach(async () => { await f?.close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  afterAll(() => pool.end());

  const save = async (owner: "organization" | "user", user = owner === "organization" ? f.creator : f.viewer, config: object = service) =>
    (await mcp.put(f.organizationId, user.id, randomUUID(), { kind: "mcp", owner, repository: null, expectedRevision: null, config,
      secrets: { headers: { "X-Key": "fixture-secret" } } } as never)).id;
  const started = async () => {
    await f.activate(); expect((await f.hello()).status).toBe(200);
    const active = await f.dispatch(f.prompt(randomUUID(), { chatId: "chat" }), f.viewer);
    expect((await f.worker("turn-lease", active.lease)).status).toBe(200);
    return active.begun.contextId as string;
  };
  const state = async (id: string) => (await pool.query("SELECT state FROM cloud_v2_execution_contexts WHERE id=$1", [id])).rows[0].state;
  const row = async (id: string) => (await pool.query<{ revision: number; config: Config }>("SELECT revision,config FROM organization_extensions WHERE id=$1", [id])).rows[0]!;
  /** An UPDATE shaped as allowTool writes it (next revision, vouched), with `change` applied. */
  const rewrite = async (id: string, change: (config: Config) => Config, options: { vouch?: "same" | "stale" | "none"; set?: string } = {}) => {
    const { revision, config } = await row(id), next = revision + 1;
    await withSystemTx(pool, async tx => {
      const vouch = options.vouch ?? "same";
      if (vouch !== "none") await tx.query("SELECT set_config('app.mcp_tool_rules_loosened',$1,true)", [`${id}:${vouch === "same" ? next : revision}`]);
      await tx.query(`UPDATE organization_extensions SET revision=$2,config=$3,
          repository_identity_revision=CASE WHEN repository_identity_revision=revision THEN $2 ELSE repository_identity_revision END,
          updated_at=clock_timestamp()${options.set ? `,${options.set}` : ""} WHERE id=$1`, [id, next, change(structuredClone(config))]);
    });
  };
  const loosen = (config: Config) => {
    config.tool_permissions!.tools!.create = "allow";
    config.disabled_tools = config.disabled_tools?.filter(tool => tool !== "create");
    return config;
  };

  it("keeps every running turn in the organization while an admin allows one of its server's tools", async () => {
    const id = await save("organization");
    expect((await row(id)).config.disabled_tools?.sort()).toEqual(["create", "drop"]);
    const turn = await started();
    expect(await mcp.allowTool(f.organizationId, f.admin.id, id, { tool: "create" })).toMatchObject({ revision: 2 });
    expect(await state(turn)).toBe("active");
    // A tool with no rule of its own, under the Ask default for changes, takes Allow too.
    expect((await mcp.allowTool(f.organizationId, f.creator.id, id, { tool: "write", readOnly: false })).toolPermissions.tools).toMatchObject({ write: "allow" });
    expect(await state(turn)).toBe("active");
    expect((await row(id)).config).toMatchObject({ tool_permissions: { tools: { create: "allow", write: "allow", drop: "off" } }, disabled_tools: ["drop"] });
  });

  it("keeps the turn when its person allows a tool of their own server, and when the last Ask rule goes", async () => {
    const id = await save("user", f.viewer, { ...service, tool_permissions: { v: 1, tools: { create: "ask", drop: "off" } } });
    const turn = await started();
    await mcp.allowTool(f.organizationId, f.viewer.id, id, { tool: "create" });
    expect(await state(turn)).toBe("active");
    // With no Ask left and Allow defaults, the stored form keeps only disabled_tools.
    expect((await row(id)).config).toMatchObject({ disabled_tools: ["drop"] });
    expect((await row(id)).config).not.toHaveProperty("tool_permissions");
  });

  it("keeps the turn for a loosening written as allowTool writes it", async () => {
    const id = await save("organization"), turn = await started();
    await rewrite(id, loosen);
    expect(await state(turn)).toBe("active");
  });

  const fenced: [string, (config: Config) => Config, Parameters<typeof rewrite>[2]?][] = [
    ["tightening a tool to Ask", config => { config.tool_permissions!.tools!.search = "ask"; config.disabled_tools!.push("search"); return config; }],
    ["turning a tool Off", config => { config.tool_permissions!.tools!.search = "off"; config.disabled_tools!.push("search"); return config; }],
    ["turning an Off tool on", config => { config.tool_permissions!.tools!.drop = "allow"; config.disabled_tools = ["create"]; return config; }],
    ["changing a default, even to Allow", config => { delete config.tool_permissions!.defaults; return config; }],
    ["a new Allow under an Off default", config => { config.tool_permissions!.defaults!.read_only = "off"; config.tool_permissions!.tools!.write = "allow"; return config; }],
    ["changing the URL", config => ({ ...config, url: "https://other.example.test/mcp" })],
    ["changing the headers", config => ({ ...config, headers: { "X-Other": "" } })],
    ["loosening and changing the URL", config => ({ ...loosen(config), url: "https://other.example.test/mcp" })],
    ["loosening and listing a tool in disabled_tools", config => { loosen(config).disabled_tools!.push("search"); return config; }],
    ["loosening and changing another column", loosen, { set: `secret_names='{"env":[],"headers":[],"oauthClientSecret":false}'::jsonb` }],
    ["loosening that nobody vouched for", loosen, { vouch: "none" }],
    ["loosening vouched for at another revision", loosen, { vouch: "stale" }],
  ];
  it.each(fenced)("ends the running turn for %s", async (_name, change, options) => {
    const id = await save("organization"), turn = await started();
    await rewrite(id, change, options);
    expect(await state(turn)).toBe("revoked");
  });

  it("ends the running turn when the drawer saves the same loosening, and when the server is removed", async () => {
    const id = await save("organization");
    let turn = await started();
    const saved = await mcp.put(f.organizationId, f.creator.id, id, { kind: "mcp", owner: "organization", repository: null, expectedRevision: 1,
      config: { ...service, tool_permissions: { ...service.tool_permissions, tools: { ...service.tool_permissions.tools, create: "allow" } } } } as never);
    expect(saved.revision).toBe(2);
    expect(await state(turn)).toBe("revoked");
    const other = await save("organization", f.creator, { ...service, name: "other" });
    turn = (await f.dispatch(f.prompt(randomUUID(), { chatId: "next" }), f.viewer)).begun.contextId;
    expect(await state(turn)).toBe("active");
    await withSystemTx(pool, tx => tx.query("DELETE FROM organization_extensions WHERE id=$1", [other]));
    expect(await state(turn)).toBe("revoked");
  });
});
