import { beforeEach, describe, expect, it, vi } from "vitest";

import type { RuntimeClient } from "../../../platform/bridge/ws-client";
import type { CloudMcpExtension } from "../mcp-cloud-api";

const fixture = vi.hoisted(() => ({
  ops: [] as Array<{ op: string; params: Record<string, unknown> }>,
  replies: new Map<string, (params: Record<string, unknown>) => unknown>(),
  primed: [] as Array<{ layer: string; repoRoot?: string; result: unknown }>,
  removeCloud: vi.fn(async () => {}),
  invalidated: [] as string[],
}));
vi.mock("../../../platform/bridge/workspace-bridge", async (importOriginal) => ({
  ...await importOriginal<object>(),
  workspaceOp: async (_bridge: unknown, op: string, params: Record<string, unknown>) => {
    fixture.ops.push({ op, params });
    const reply = fixture.replies.get(op);
    return reply ? reply(params) : { path: "/settings.toml", doc: {} };
  },
  bridgeSettingsRead: async (_bridge: unknown, layer: string, repoRoot?: string) => {
    fixture.ops.push({ op: "settings.read", params: { layer, ...(repoRoot ? { repoRoot } : {}) } });
    return { layer, path: "/settings.toml", doc: { mcp: { servers: [{ name: "files" }] } }, exists: true, mcpServersInLocalStore: true };
  },
}));
vi.mock("../../settings/use-settings", async (importOriginal) => ({
  ...await importOriginal<object>(),
  primeSettingsLayer: (layer: string, repoRoot: string | undefined, result: unknown) => { fixture.primed.push({ layer, repoRoot, result }); },
}));
vi.mock("../mcp-cloud-api", async () => {
  const { KeyedAsyncCache } = await import("../../../shared/lib/keyed-async-cache");
  const cache = new KeyedAsyncCache(8);
  return {
    cloudMcpCache: Object.assign(cache, { invalidate: (key: string) => { fixture.invalidated.push(key); } }),
    cloudMcpKey: (organizationId: string) => `key:${organizationId}`,
    readCloudMcp: async () => [],
    readCloudMcpRepositories: async () => [],
    saveCloudMcp: vi.fn(),
    removeCloudMcp: fixture.removeCloud,
  };
});

const { cloudRows, localServerFromCloud, moveCloudServerToLocal, moveLocalServerToCloud, restoreLocalServer, writeLocalServer } =
  await import("../customize/mcp-view-sources");

const bridge = { executionIdentity: { kind: "local" } } as unknown as RuntimeClient;
const EXECUTION = "local:sidecar";
const ORG = "c7cfd908-52ac-49c1-b559-484388f8ff22";
const mine = (config: Record<string, unknown>, extra: Partial<CloudMcpExtension> = {}) => cloudRows([{
  id: "2cbe0ff4-037d-4bb8-8989-68c0a8333ac0", kind: "mcp", owner: "user", repository: null, revision: 4, config,
  secrets: { env: [], headers: [], oauthClientSecret: false }, canEdit: true, updatedAt: "2026-01-01T00:00:00.000Z", ...extra,
}], { editable: true })[0]!;

beforeEach(() => {
  fixture.ops.length = 0;
  fixture.replies.clear();
  fixture.primed.length = 0;
  fixture.invalidated.length = 0;
  fixture.removeCloud.mockReset();
  fixture.removeCloud.mockResolvedValue(undefined);
});

describe("removing with Undo", () => {
  it("reports the removed id only when the local store kept it for Undo", async () => {
    fixture.replies.set("mcp.deleteServer", () => ({ path: "/p", doc: {}, removedId: "files-id" }));
    expect(await writeLocalServer(bridge, EXECUTION, { previous: { name: "files" }, server: null })).toEqual({ servers: [], removedId: "files-id" });
    fixture.replies.set("mcp.deleteServer", () => ({ path: "/p", doc: {} }));
    expect(await writeLocalServer(bridge, EXECUTION, { previous: { name: "files" }, server: null })).toEqual({ servers: [] });
  });

  it("restores by id and reads the exact layer again, for This computer and a repository", async () => {
    await restoreLocalServer(bridge, { id: "files-id" });
    await restoreLocalServer(bridge, { id: "repo-id", repoRoot: "/Users/me/app" });
    expect(fixture.ops).toEqual([
      { op: "mcp.restoreServer", params: { id: "files-id" } },
      { op: "settings.read", params: { layer: "user" } },
      { op: "mcp.restoreServer", params: { id: "repo-id" } },
      { op: "settings.read", params: { layer: "repo-local", repoRoot: "/Users/me/app" } },
    ]);
    expect(fixture.primed.map(({ layer, repoRoot }) => [layer, repoRoot])).toEqual([["user", undefined], ["repo-local", "/Users/me/app"]]);
  });

  it("reads nothing again when the restore is refused", async () => {
    fixture.replies.set("mcp.restoreServer", () => { throw new Error("Another MCP server already uses this name."); });
    await expect(restoreLocalServer(bridge, { id: "files-id" })).rejects.toThrow("already uses this name");
    expect(fixture.ops.map((entry) => entry.op)).toEqual(["mcp.restoreServer"]);
    expect(fixture.primed).toEqual([]);
  });
});

describe("moving to Myself", () => {
  it("asks the engine to move it, sending the definition it read and no secret values", async () => {
    const previous = { credential_id: "files-id", name: "files", transport: "stdio", command: "files", env: { TOKEN: "${zeros.secret}" } };
    fixture.replies.set("mcp.moveToCloud", () => ({ path: "/p", doc: {}, removedId: "files-id", mcpServersInLocalStore: true }));
    await moveLocalServerToCloud(bridge, EXECUTION, { previous, organizationId: ORG, key: "key:org" });
    const [call] = fixture.ops;
    expect(call).toMatchObject({ op: "mcp.moveToCloud", params: { previous, organizationId: ORG } });
    expect(call!.params.serverId).toMatch(/^[0-9a-f-]{36}$/);
    expect(Object.keys(call!.params).sort()).toEqual(["organizationId", "previous", "serverId"]);
    expect(fixture.primed).toEqual([{ layer: "user", repoRoot: undefined, result: expect.objectContaining({ removedId: "files-id" }) }]);
    expect(fixture.invalidated).toEqual(["key:org"]);
  });

  it("answers the Myself row the server became, by the id Zeros kept (D80)", async () => {
    fixture.replies.set("mcp.moveToCloud", () => ({ path: "/p", doc: {}, removedId: "files-id", extension: { id: "9a0f5d2e-5d2b-4c1e-9a54-3f1c2f6b7e01", revision: 1 } }));
    expect(await moveLocalServerToCloud(bridge, EXECUTION, { previous: { name: "files" }, organizationId: ORG, key: "key:org" }))
      .toEqual({ key: "cloud:9a0f5d2e-5d2b-4c1e-9a54-3f1c2f6b7e01" });
    fixture.replies.set("mcp.moveToCloud", () => ({ path: "/p", doc: {} }));
    const { key } = await moveLocalServerToCloud(bridge, EXECUTION, { previous: { name: "files" }, organizationId: ORG, key: "key:org" });
    expect(key).toBe(`cloud:${fixture.ops.at(-1)!.params.serverId as string}`);
  });

  it("refuses a connection that changed before sending anything", async () => {
    const other = { executionIdentity: { kind: "cloud", organizationId: ORG, workspaceId: "w", epoch: 1 } } as unknown as RuntimeClient;
    await expect(moveLocalServerToCloud(other, EXECUTION, { previous: { name: "files" }, organizationId: ORG, key: "key:org" })).rejects.toThrow("connection changed");
    expect(fixture.ops).toEqual([]);
  });
});

describe("moving to This computer", () => {
  it("builds the entry with a new credential id, keeping tools set to Off", () => {
    const row = mine({ name: "docs", transport: "http", url: "https://docs.example/mcp", credential_id: "old", disabled_tools: ["drop"], tool_permissions: { v: 1, tools: { drop: "off" } } });
    const { server, secrets } = localServerFromCloud(row);
    expect(secrets).toBeUndefined();
    expect(server).toMatchObject({ name: "docs", transport: "http", url: "https://docs.example/mcp", disabled_tools: ["drop"] });
    expect(server).not.toHaveProperty("tool_permissions");
    expect(server.credential_id).not.toBe("old");
  });

  it("drops Zeros' published client id so this Mac signs in with its own", () => {
    const row = mine({ name: "docs", transport: "http", url: "https://docs.example/mcp", auth: "oauth", oauth_client_mode: "metadata",
      oauth_client_id: "https://control.example/.well-known/mcp-client.json" });
    const { server } = localServerFromCloud(row);
    expect(server).toMatchObject({ auth: "oauth", oauth_client_mode: "metadata" });
    expect(server).not.toHaveProperty("oauth_client_id");
    expect(row.server.oauth_client_id).toBe("https://control.example/.well-known/mcp-client.json");
    const { server: custom } = localServerFromCloud(mine({ name: "c", transport: "http", url: "https://c.example/mcp", auth: "oauth", oauth_client_mode: "custom", oauth_client_id: "client-1" }));
    expect(custom.oauth_client_id).toBe("client-1");
  });

  it("refuses servers whose secrets weren't typed again or whose tool choices can't move", () => {
    const keyed = mine({ name: "a", transport: "http", url: "https://a.example", auth: "header", header_name: "X-Key", headers: { "X-Key": "${zeros.secret}" } },
      { secrets: { env: [], headers: ["X-Key"], oauthClientSecret: false } });
    expect(() => localServerFromCloud(keyed)).toThrow("Enter a value for X-Key before moving this server.");
    expect(() => localServerFromCloud(keyed, { headers: { "X-Key": "  " } })).toThrow("Enter a value for X-Key");
    expect(() => localServerFromCloud(mine({ name: "a", transport: "http", url: "https://a.example", tool_permissions: { v: 1, tools: { write: "ask" } } })))
      .toThrow("tool permissions");
  });

  it("writes the copy here first, then removes it from Zeros", async () => {
    fixture.replies.set("mcp.saveServer", (params) => ({ path: "/p", doc: { mcp: { servers: [params.server] } }, savedId: (params.server as { credential_id: string }).credential_id }));
    const row = mine({ name: "docs", transport: "http", url: "https://docs.example/mcp" });
    await moveCloudServerToLocal(bridge, EXECUTION, { key: "key:org", row });
    expect(fixture.ops.map((entry) => entry.op)).toEqual(["mcp.saveServer"]);
    expect(fixture.ops[0]!.params).toMatchObject({ layer: "user", previous: null, server: { name: "docs" } });
    expect(fixture.removeCloud).toHaveBeenCalledWith("key:org", row.cloud);
  });

  it("stores the keys typed again in this Mac's vault, fetching nothing secret from Zeros (D76)", async () => {
    fixture.replies.set("mcp.saveServer", (params) => ({ path: "/p", doc: { mcp: { servers: [{ name: "other" }, params.server] } }, savedId: (params.server as { credential_id: string }).credential_id }));
    const row = mine({ name: "crm", transport: "http", url: "https://crm.example/mcp", auth: "oauth", oauth_client_mode: "custom", oauth_client_id: "client-1",
      env: { TENANT: "${zeros.secret}" }, headers: { "X-Key": "${zeros.secret}" } }, { secrets: { env: ["TENANT"], headers: ["X-Key"], oauthClientSecret: true } });
    const typed = { env: { TENANT: "acme" }, headers: { "X-Key": "key-1" }, oauthClientSecret: "client-secret" };
    expect(await moveCloudServerToLocal(bridge, EXECUTION, { key: "key:org", row, secrets: typed })).toEqual({ key: "local:crm" });
    expect(fixture.ops.map((entry) => entry.op)).toEqual(["mcp.saveServer"]);
    expect(fixture.ops[0]!.params).toMatchObject({
      layer: "user", previous: null,
      server: { name: "crm", oauth_client_id: "client-1", env: { TENANT: "${zeros.secret}" }, headers: { "X-Key": "${zeros.secret}" } },
      secrets: typed,
    });
    expect(fixture.removeCloud).toHaveBeenCalledWith("key:org", row.cloud);
  });

  it("marks each typed secret in the entry, so the vault keeps its value", () => {
    const row = mine({ name: "files", transport: "stdio", command: "npx", env: { LOG: "info" } }, { secrets: { env: ["TOKEN"], headers: [], oauthClientSecret: false } });
    expect(localServerFromCloud(row, { env: { TOKEN: "t" } })).toMatchObject({
      server: { env: { LOG: "info", TOKEN: "${zeros.secret}" } }, secrets: { env: { TOKEN: "t" } },
    });
  });

  it("takes the copy here back out when Zeros keeps the server, and says so when that fails too", async () => {
    fixture.replies.set("mcp.saveServer", (params) => ({ path: "/p", doc: { mcp: { servers: [params.server] } }, savedId: (params.server as { credential_id: string }).credential_id }));
    fixture.removeCloud.mockRejectedValue(new Error("This server changed."));
    const row = mine({ name: "docs", transport: "http", url: "https://docs.example/mcp" });
    await expect(moveCloudServerToLocal(bridge, EXECUTION, { key: "key:org", row })).rejects.toThrow("This server changed.");
    expect(fixture.ops.map((entry) => entry.op)).toEqual(["mcp.saveServer", "mcp.deleteServer"]);
    expect(fixture.ops[1]!.params.previous).toEqual(fixture.ops[0]!.params.server);

    fixture.ops.length = 0;
    fixture.replies.set("mcp.deleteServer", () => { throw new Error("engine gone"); });
    await expect(moveCloudServerToLocal(bridge, EXECUTION, { key: "key:org", row })).rejects.toThrow("now on this computer and still in Zeros");
  });
});
