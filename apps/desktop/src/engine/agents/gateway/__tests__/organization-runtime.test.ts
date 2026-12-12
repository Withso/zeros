import { describe, expect, it, vi } from "vitest";
import { OrganizationMcpRuntime, organizationRepositoryOfOrigin, type McpWorkspaceIdentity } from "../organization-runtime";
import { githubRepositoryOfRemote } from "../../../../renderer/features/agent-extensions/customize/customize-view-model";
import type { RuntimeMcpServer } from "@zeros/protocol/cloud-v2-relay";
import type { GatewayBackend } from "../../mcp-registry";
import { aggregateTools } from "../aggregate";

const one = "0fab8b12-b6da-4cc8-b7b5-316af03225a0", two = "bdf387ea-d119-40f4-bcf3-34ef29879038";
function setup(servers: RuntimeMcpServer[]) {
  let workspace: McpWorkspaceIdentity = { organizationId: one, placement: "local", repoRoot: "/repo", path: "/worktree" };
  let generation = 0;
  let backends: GatewayBackend[] = [];
  const host = {
    get generation() { return generation; },
    isCurrent: (epoch: number, account: string) => epoch === generation && account === "account",
    resolve: vi.fn(async () => ({ accountId: "account", servers })),
    authorize: vi.fn(async () => ({ accountId: "account", headers: { Authorization: "only-this-user" } })),
  };
  const removeGateway = vi.fn(async () => {});
  const runtime = new OrganizationMcpRuntime({ host, workspace: () => workspace,
    repository: async () => "example/repo", removeGateway,
    gateway: async (_key, values) => { backends = values; return { url: "http://127.0.0.1:1234/mcp", authorization: `Bearer ${"a".repeat(43)}` }; },
  });
  return { runtime, host, removeGateway, backends: () => backends,
    switchAccount: () => generation++, setWorkspace: (value: McpWorkspaceIdentity) => { workspace = value; } };
}
describe("organisation MCP admission on Local", () => {
  it("delivers only organisation definitions and opaque per-server env aliases", async () => {
    const { runtime, host } = setup([
      { id: one, name: "one", transport: "stdio", command: "node", env: { TOKEN: "first" } },
      { id: two, name: "two", transport: "stdio", command: "node", env: { TOKEN: "second" } },
    ]);
    const env: Record<string, string> = {};
    const servers = await runtime.resolve("workspace", env);
    expect(host.resolve).toHaveBeenCalledWith(expect.objectContaining({ organizationId: one, repository: "example/repo" }), expect.any(AbortSignal));
    expect(servers).toHaveLength(2);
    expect(JSON.stringify(servers)).not.toContain("first");
    expect(JSON.stringify(servers)).not.toContain("second");
    expect(Object.values(env).sort()).toEqual(["first", "second"]);
    expect(Object.keys(env)).toHaveLength(2);
    await runtime.reset();
  });
  it("delivers both servers of a both-run pair, even at one endpoint, each signing in as itself", async () => {
    const { runtime, host, backends } = setup([
      { id: one, name: "linear", transport: "http", url: "https://example.test/mcp", auth: "oauth" },
      { id: two, name: "linear-org", transport: "http", url: "https://example.test/mcp", auth: "oauth", disabled_tools: ["delete"] },
    ]);
    await runtime.resolve("workspace", {});
    expect(backends().map(backend => [backend.name, backend.disabledTools])).toEqual([["linear", undefined], ["linear-org", ["delete"]]]);
    for (const backend of backends()) await backend.authorization!(false);
    expect(host.authorize.mock.calls.map(call => (call as unknown[])[1])).toEqual([one, two]);
    const tools = aggregateTools(backends().map(backend => ({ server: backend.name, tools: [{ name: "search" }] })));
    expect(tools.tools.map(tool => tool.name)).toEqual(["linear__search", "linear-org__search"]);
    await runtime.reset();
  });
  it("never resolves cloud or Personal workspaces through Local org delivery", async () => {
    const fixture = setup([]);
    fixture.setWorkspace({ repoRoot: "/repo", path: "/repo", placement: "local" });
    await expect(fixture.runtime.resolve("workspace", {})).rejects.toThrow(/Local organisation/);
    fixture.setWorkspace({ organizationId: one, repoRoot: "/repo", path: "/repo", placement: "cloud" });
    await expect(fixture.runtime.resolve("workspace", {})).rejects.toThrow(/Local organisation/);
    expect(fixture.host.resolve).not.toHaveBeenCalled();
  });
  it("fetches authorization only on request and fences account changes", async () => {
    const fixture = setup([{ id: one, name: "remote", transport: "http", url: "https://example.test/mcp", auth: "oauth" }]);
    const servers = await fixture.runtime.resolve("workspace", {});
    expect(servers).toEqual([{ name: "zeros-gateway", transport: "http", url: "http://127.0.0.1:1234/mcp", headersFromEnv: { Authorization: "ZEROS_MCP_GATEWAY_CAPABILITY" } }]);
    expect(fixture.host.authorize).not.toHaveBeenCalled();
    await expect(fixture.backends()[0]!.authorization!(false)).resolves.toEqual({ Authorization: "only-this-user" });
    fixture.switchAccount();
    await expect(fixture.backends()[0]!.authorization!(false)).rejects.toThrow(/account or workspace/);
    expect(fixture.host.authorize).toHaveBeenCalledTimes(1);
    await fixture.runtime.reset();
  });
  it("rejects a late credential after workspace reassignment", async () => {
    const fixture = setup([{ id: one, name: "remote", transport: "http", url: "https://example.test/mcp", auth: "header" }]);
    await fixture.runtime.resolve("workspace", {});
    let resolve!: (value: { accountId: string; headers: { Authorization: string } }) => void;
    fixture.host.authorize.mockImplementation(() => new Promise(yes => { resolve = yes; }));
    const pending = fixture.backends()[0]!.authorization!(false);
    fixture.setWorkspace({ organizationId: two, repoRoot: "/repo", path: "/worktree", placement: "local" });
    resolve({ accountId: "account", headers: { Authorization: "late" } });
    await expect(pending).rejects.toThrow(/account or workspace/);
    await fixture.runtime.reset();
    expect(fixture.removeGateway).toHaveBeenCalledWith("organization:workspace");
  });
  it("resolves a checkout by the repository Customize matches it to, a github.com-<account> SSH alias included (D93)", () => {
    for (const origin of ["https://github.com/Acme/Web.git", "git@github.com:Acme/Web.git", "ssh://git@github.com/Acme/Web.git",
      "git@github.com-work:Acme/Web.git", "ssh://git@github.com-work/Acme/Web.git"]) {
      expect(organizationRepositoryOfOrigin(origin), origin).toBe("Acme/Web");
      expect(githubRepositoryOfRemote(origin), origin).toBe(organizationRepositoryOfOrigin(origin).toLowerCase());
    }
    for (const origin of ["git@github.company.com:acme/web.git", "https://github.com-work/acme/web.git", "/srv/git/web.git"]) {
      expect(() => organizationRepositoryOfOrigin(origin), origin).toThrow(/not a GitHub repository/);
      expect(githubRepositoryOfRemote(origin), origin).toBeNull();
    }
  });
});
