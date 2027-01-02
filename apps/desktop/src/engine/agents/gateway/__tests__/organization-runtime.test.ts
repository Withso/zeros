import { describe, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { checkoutOriginRepository, McpCheckoutNotOnGitHubError, OrganizationMcpRuntime, organizationLocalServers, organizationRepositoryOfOrigin,
  type McpWorkspaceIdentity, type OrganizationMcpDelivery } from "../organization-runtime";
import { githubRepositoryOfRemote } from "../../../../renderer/features/agent-extensions/customize/customize-view-model";
import type { RuntimeMcpServer } from "@zeros/protocol/cloud-v2-relay";
import type { GatewayBackend } from "../../mcp-registry";
import { aggregateTools } from "../aggregate";
import type { GatewayBackendStatus } from "../server";

const one = "0fab8b12-b6da-4cc8-b7b5-316af03225a0", two = "bdf387ea-d119-40f4-bcf3-34ef29879038";
function setup(servers: RuntimeMcpServer[], bothRun = false, labels?: Record<string, string>, omitted?: { id: string; name: string; reason: string }[], editable?: string[]) {
  let workspace: McpWorkspaceIdentity = { organizationId: one, placement: "local", repoRoot: "/repo", path: "/worktree" };
  let generation = 0;
  let backends: GatewayBackend[] = [];
  const forced: (boolean | undefined)[] = [];
  const host = {
    get generation() { return generation; },
    isCurrent: (epoch: number, account: string) => epoch === generation && account === "account",
    resolve: vi.fn(async () => ({ accountId: "account", servers, ...(bothRun ? { bothRun: true as const } : {}), ...(labels ? { labels } : {}), ...(omitted ? { omitted } : {}),
      ...(editable ? { editable } : {}) })),
    authorize: vi.fn(async () => ({ accountId: "account", headers: { Authorization: "only-this-user" } })),
    allowTool: vi.fn(async (_input: { organizationId: string; serverId: string; tool: string; readOnly?: boolean }, _accountId: string, _signal?: AbortSignal) => {}),
  };
  const removeGateway = vi.fn(async () => {});
  const withdraw = vi.fn((_key: string, _names: readonly string[]) => {});
  let statuses: GatewayBackendStatus[] = [];
  const runtime = new OrganizationMcpRuntime({ host, workspace: () => workspace,
    repository: async () => "example/repo", removeGateway, withdraw,
    statuses: key => key === "organization:workspace" ? statuses : undefined,
    gateway: async (_key, values, force) => { backends = values; forced.push(force); return { url: "http://127.0.0.1:1234/mcp", authorization: `Bearer ${"a".repeat(43)}` }; },
  });
  return { runtime, host, removeGateway, withdraw, backends: () => backends, forced, setStatuses: (value: GatewayBackendStatus[]) => { statuses = value; },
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
  it("gives the gateway each sign-in server's Ask and group rules, and leaves out a command server whose rules it can't apply", async () => {
    const { runtime, backends } = setup([
      { id: one, name: "linear", transport: "http", url: "https://example.test/mcp", auth: "oauth",
        tool_permissions: { v: 1, defaults: { changes: "ask" }, tools: { delete_issue: "off" } }, disabled_tools: ["delete_issue"] },
      { id: two, name: "files", transport: "stdio", command: "node", tool_permissions: { v: 1, tools: { write_file: "ask" } } },
    ]);
    const servers = await runtime.resolve("workspace", {});
    expect(backends()[0]!.toolPermissions).toEqual({ defaults: { write: "ask" }, tools: { delete_issue: "off" } });
    expect(servers.map(server => server.name)).toEqual(["zeros-gateway"]);
    await runtime.reset();
  });
  it("names the account each sign-in server signs in as, for the chat's Ask card (B10)", async () => {
    const { runtime, backends } = setup([
      { id: one, name: "linear", transport: "http", url: "https://example.test/mcp", auth: "oauth", account: "ada@acme.example" },
      { id: two, name: "sentry", transport: "http", url: "https://example.test/sentry", auth: "header" },
    ]);
    await runtime.resolve("workspace", {});
    expect(backends().map(backend => [backend.name, backend.account])).toEqual([["linear", "ada@acme.example"], ["sentry", undefined]]);
    await runtime.reset();
  });
  it("gives the gateway the member's own rules beside the admin's, and leaves out a command server with rules of theirs it can't apply (U9)", async () => {
    const { runtime, backends } = setup([
      { id: one, name: "linear", transport: "http", url: "https://example.test/mcp", auth: "oauth",
        tool_permissions: { v: 1, defaults: { changes: "ask" } }, member_tool_permissions: { v: 1, defaults: { read_only: "ask" }, tools: { delete_issue: "off" } } },
      { id: two, name: "files", transport: "stdio", command: "node", member_tool_permissions: { v: 1, tools: { write_file: "off" } } },
    ]);
    const servers = await runtime.resolve("workspace", {});
    expect(backends()[0]!.toolPermissions).toEqual({ defaults: { write: "ask" } });
    expect(backends()[0]!.memberToolPermissions).toEqual({ defaults: { read: "ask" }, tools: { delete_issue: "off" } });
    expect(servers.map(server => server.name)).toEqual(["zeros-gateway"]);
    await runtime.reset();
  });
  it("offers Always allow only for the servers the control plane says the person may change, saving it there as the resolving account", async () => {
    const { runtime, host, backends, switchAccount } = setup([
      { id: one, name: "mine", transport: "http", url: "https://example.test/mcp", auth: "oauth", tool_permissions: { v: 1, tools: { create: "ask" } } },
      { id: two, name: "shared", transport: "http", url: "https://example.test/shared", auth: "oauth", tool_permissions: { v: 1, tools: { create: "ask" } } },
    ], false, undefined, undefined, [one]);
    await runtime.resolve("workspace", {});
    const [mine, shared] = backends();
    expect(shared).not.toHaveProperty("alwaysAllow");
    await mine!.alwaysAllow!("create", false);
    expect(host.allowTool).toHaveBeenCalledWith({ organizationId: one, serverId: one, tool: "create", readOnly: false }, "account", expect.any(AbortSignal));
    // Another account signed in since: nothing is saved as the new one.
    switchAccount();
    await expect(mine!.alwaysAllow!("create", false)).rejects.toThrow("changed");
    expect(host.allowTool).toHaveBeenCalledTimes(1);
    await runtime.reset();
  });
  it("offers no Always allow when an older control plane names no servers the person may change", async () => {
    const { runtime, backends } = setup([{ id: one, name: "mine", transport: "http", url: "https://example.test/mcp", auth: "oauth" }]);
    await runtime.resolve("workspace", {});
    expect(backends()[0]).not.toHaveProperty("alwaysAllow");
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
    expect(servers).toEqual([{ name: "zeros-gateway", transport: "http", url: "http://127.0.0.1:1234/mcp", headersFromEnv: { Authorization: "ZEROS_MCP_GATEWAY_CAPABILITY" }, defaultToolsApproval: "approve", toolTimeoutSec: 2_147_483_647 }]);
    expect(fixture.host.authorize).not.toHaveBeenCalled();
    expect(fixture.backends()[0]!.serverId).toBe(one);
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
  it("reads a checkout's origin as Customize does, before a mirror's insteadOf rewrite (B4)", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-mcp-origin-"));
    const repo = path.join(root, "repo");
    const config = path.join(root, "gitconfig");
    fs.writeFileSync(config, "");
    // A developer's own insteadOf rules (global or system) would outrank the mirror rule this test sets.
    const env = { ...process.env, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: "1" };
    const git = (args: string[]) => promisify(execFile)("git", args, { encoding: "utf8", env });
    try {
      await git(["init", "-q", repo]);
      // No origin: no repository to resolve for.
      await expect(checkoutOriginRepository(repo, git)).rejects.toBeInstanceOf(McpCheckoutNotOnGitHubError);
      await git(["-C", repo, "remote", "add", "origin", "https://github.com/Acme/Widgets.git"]);
      await git(["-C", repo, "config", "url.https://git-proxy.example.test/proxy/github.com/.insteadOf", "https://github.com/"]);
      // What `git remote get-url` gives is the mirror, not GitHub.
      expect((await git(["-C", repo, "remote", "get-url", "origin"])).stdout.trim()).toBe("https://git-proxy.example.test/proxy/github.com/Acme/Widgets.git");
      await expect(checkoutOriginRepository(repo, git)).resolves.toBe("Acme/Widgets");
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  it("re-reads This computer's servers into an open gateway, a turned-off name still shadowing the organization's (D91)", async () => {
    const fixture = setup([
      { id: one, name: "linear", transport: "http", url: "https://example.test/org-linear", auth: "oauth" },
      { id: two, name: "docs", transport: "http", url: "https://example.test/docs", auth: "header" },
    ]);
    const own = (name: string, url: string): GatewayBackend => ({ name, url, auth: "oauth", source: "user" });
    const registry = (gatewayBackends: GatewayBackend[], disabled: string[] = []) =>
      organizationLocalServers({ servers: [], gatewayBackends, unavailable: [], disabled });
    await fixture.runtime.resolve("workspace", {}, undefined, registry([own("linear", "https://linear.test/mine")]));
    const names = () => fixture.backends().map(backend => [backend.name, backend.url]);
    expect(names()).toEqual([["linear", "https://linear.test/mine"], ["docs", "https://example.test/docs"]]);

    // Removed on This computer: the organization's server of that name returns.
    const read = vi.fn(async () => registry([]));
    await fixture.runtime.refreshLocal(read, true);
    expect(read).toHaveBeenCalledWith("/repo");
    expect(names()).toEqual([["linear", "https://example.test/org-linear"], ["docs", "https://example.test/docs"]]);
    expect(fixture.forced.at(-1)).toBe(true);

    // Re-keyed and a turned-off "docs": the new URL runs and the organization's "docs" stays out.
    await fixture.runtime.refreshLocal(async () => registry([own("linear", "https://linear.test/work")], ["docs"]));
    expect(names()).toEqual([["linear", "https://linear.test/work"]]);
    expect(fixture.forced.at(-1)).toBe(false);

    // A removed workspace's gateway is not reopened.
    await fixture.runtime.remove("workspace");
    const calls = fixture.forced.length;
    await fixture.runtime.refreshLocal(read, true);
    expect(fixture.forced).toHaveLength(calls);
  });
  describe("a Personal workspace's chats across an organization switch or sign-out (D91)", () => {
    const own = (name: string, url: string): GatewayBackend => ({ name, url, auth: "oauth", source: "user" });
    const registry = (gatewayBackends: GatewayBackend[]) => organizationLocalServers({ servers: [], gatewayBackends, unavailable: [], disabled: [] });
    const personal = (organizationId: string): McpWorkspaceIdentity => ({ organizationId, deviceOwned: true, placement: "local", repoRoot: "/repo", path: "/worktree" });
    const fixtureFor = (bothRun = false) => {
      const fixture = setup([{ id: two, name: "linear", transport: "http", url: "https://example.test/org-linear", auth: "oauth", }], bothRun);
      fixture.setWorkspace(personal(one));
      return { ...fixture, names: () => fixture.backends().map(backend => [backend.name, backend.url]) };
    };

    it("keeps This computer's sign-in servers in the workspace's gateway when the organization changes, and the next chat brings the new one's", async () => {
      const fixture = fixtureFor();
      await fixture.runtime.resolve("workspace", {}, undefined, registry([own("notes", "https://notes.test/mine")]));
      expect(fixture.names()).toEqual([["notes", "https://notes.test/mine"], ["linear", "https://example.test/org-linear"]]);
      const before = fixture.backends().find(backend => backend.name === "linear")!;

      fixture.setWorkspace(personal(two));
      await fixture.runtime.resolve("workspace", {}, undefined, registry([own("notes", "https://notes.test/mine")]));
      // The gateway the running chats use was never stopped.
      expect(fixture.removeGateway).not.toHaveBeenCalled();
      expect(fixture.names()).toEqual([["notes", "https://notes.test/mine"], ["linear", "https://example.test/org-linear"]]);
      // The first organization's copy can no longer sign in.
      await expect(before.authorization!(false)).rejects.toThrow(/account or workspace/);
      await fixture.runtime.reset();
    });

    it("keeps only This computer's sign-in servers, under the names the chats know, after the person signs out", async () => {
      const fixture = fixtureFor(true);
      await fixture.runtime.resolve("workspace", {}, undefined, registry([own("linear", "https://linear.test/mine")]));
      expect(fixture.names()).toEqual([["linear-this-computer", "https://linear.test/mine"], ["linear", "https://example.test/org-linear"]]);
      const organization = fixture.backends().find(backend => backend.name === "linear")!;

      fixture.switchAccount();
      await fixture.runtime.accountChanged();
      expect(fixture.removeGateway).not.toHaveBeenCalled();
      expect(fixture.names()).toEqual([["linear-this-computer", "https://linear.test/mine"]]);
      // A chat that still calls the organization's server is told why.
      expect(fixture.withdraw).toHaveBeenCalledWith("organization:workspace", ["linear"]);
      await expect(organization.authorization!(false)).rejects.toThrow(/account or workspace/);

      // This computer's changes still reach it, and removing the workspace stops it.
      await fixture.runtime.refreshLocal(async () => registry([own("linear", "https://linear.test/work")]));
      expect(fixture.names()).toEqual([["linear-this-computer", "https://linear.test/work"]]);
      await fixture.runtime.remove("workspace");
      expect(fixture.removeGateway).toHaveBeenCalledWith("organization:workspace");
      const calls = fixture.forced.length;
      await fixture.runtime.refreshLocal(async () => registry([own("linear", "https://linear.test/work")]));
      expect(fixture.forced).toHaveLength(calls);
    });

    it("keeps a gateway with no servers, so a running chat's call to the organization's server says why", async () => {
      const fixture = fixtureFor();
      await fixture.runtime.resolve("workspace", {}, undefined, registry([]));
      await fixture.runtime.accountChanged();
      expect(fixture.removeGateway).not.toHaveBeenCalled();
      expect(fixture.withdraw).toHaveBeenCalledWith("organization:workspace", ["linear"]);
      expect(fixture.names()).toEqual([]);
      // This computer's refresh keeps it, and removing the workspace stops it.
      await fixture.runtime.refreshLocal(async () => registry([]));
      expect(fixture.removeGateway).not.toHaveBeenCalled();
      await fixture.runtime.remove("workspace");
      expect(fixture.removeGateway).toHaveBeenCalledWith("organization:workspace");
    });

    it("stops the gateway when neither the organization nor This computer ran a server in it", async () => {
      const fixture = setup([]);
      fixture.setWorkspace(personal(one));
      await fixture.runtime.resolve("workspace", {}, undefined, registry([]));
      await fixture.runtime.accountChanged();
      expect(fixture.withdraw).not.toHaveBeenCalled();
      expect(fixture.removeGateway).toHaveBeenCalledWith("organization:workspace");
    });

    it("stops an organization workspace's gateway when the account changes, as its chats end", async () => {
      const fixture = fixtureFor();
      fixture.setWorkspace({ organizationId: one, placement: "local", repoRoot: "/repo", path: "/worktree" });
      await fixture.runtime.resolve("workspace", {}, undefined, registry([own("notes", "https://notes.test/mine")]));
      await fixture.runtime.accountChanged();
      expect(fixture.removeGateway).toHaveBeenCalledWith("organization:workspace");
    });
  });
  it("turns a disabled This computer name into a shadowing name", () => {
    const local = organizationLocalServers({
      servers: [{ name: "notes", transport: "stdio", command: "notes" }],
      gatewayBackends: [{ name: "linear", url: "https://linear.test", auth: "oauth", source: "user" }],
      unavailable: [{ name: "broken", detail: "x" }], disabled: ["github"],
    });
    expect([...local.names].sort()).toEqual(["broken", "github", "linear", "notes"]);
    expect([...local.off]).toEqual(["github"]);
  });
  it("names This computer's server · This computer beside a delivered one when both run, by tool namespace, and says so (D49)", async () => {
    const fixture = setup([
      { id: one, name: "Linear", transport: "http", url: "https://example.test/org-linear", auth: "oauth" },
      { id: two, name: "notes", transport: "stdio", command: "org-notes" },
    ], true);
    const local = organizationLocalServers({ servers: [{ name: "notes", transport: "stdio", command: "notes" }, { name: "notes-this-computer", transport: "stdio", command: "x" }],
      gatewayBackends: [{ name: "linear", url: "https://linear.test/mine", auth: "oauth", source: "user" }], unavailable: [], disabled: [] });
    const delivery: OrganizationMcpDelivery = {};
    const servers = await fixture.runtime.resolve("workspace", {}, undefined, local, delivery);
    expect(servers.map(server => server.name)).toEqual(["zeros-gateway", "notes"]);
    expect(fixture.backends().map(backend => backend.name)).toEqual(["linear-this-computer", "Linear"]);
    expect(delivery).toEqual({ bothRun: true, renamed: new Map([["linear", "linear-this-computer"], ["notes", "notes-this-computer-2"]]),
      labels: new Map([["linear-this-computer", "linear · This computer"], ["notes-this-computer-2", "notes · This computer"]]),
      ids: new Map([["Linear", one], ["notes", two]]) });
    await fixture.runtime.reset();
  });
  it("labels the organization's copy as the control plane names it, by the name it runs under (D21)", async () => {
    const fixture = setup([
      { id: one, name: "Linear", transport: "http", url: "https://example.test/mine", auth: "oauth" },
      { id: two, name: "Linear-acme", transport: "stdio", command: "org-linear" },
    ], true, { [two]: "Linear · Acme", [one.replace("0", "1")]: "Not delivered" });
    const delivery: OrganizationMcpDelivery = {};
    await fixture.runtime.resolve("workspace", {}, undefined, organizationLocalServers({ servers: [], gatewayBackends: [], unavailable: [], disabled: [] }), delivery);
    expect(delivery.labels).toEqual(new Map([["Linear-acme", "Linear · Acme"]]));
    // Each server's id by the name it runs under, for the chat's notices (B9).
    expect(delivery.ids).toEqual(new Map([["Linear", one], ["Linear-acme", two]]));
    await fixture.runtime.reset();
  });
  it("names the servers Used in leaves out of the repository, not those turned off or delivered (U6)", async () => {
    const three = "c3a1b9e2-5f0d-4c6e-9a7b-1d2e3f4a5b6c";
    const fixture = setup([{ id: one, name: "Linear", transport: "http", url: "https://example.test/org-linear", auth: "oauth" }], false, undefined, [
      { id: two, name: "Notion", reason: "excluded" }, { id: three, name: "Sentry", reason: "turned_off" }, { id: one.replace("0", "1"), name: "linear", reason: "excluded" },
    ]);
    const delivery: OrganizationMcpDelivery = {};
    await fixture.runtime.resolve("workspace", {}, undefined, organizationLocalServers({ servers: [], gatewayBackends: [], unavailable: [], disabled: [] }), delivery);
    expect(delivery.offHere).toEqual(["Notion"]);
    await fixture.runtime.reset();
  });
  it("says nothing was renamed without both run", async () => {
    const fixture = setup([{ id: one, name: "linear", transport: "http", url: "https://example.test/org-linear", auth: "oauth" }]);
    const delivery: OrganizationMcpDelivery = {};
    await fixture.runtime.resolve("workspace", {}, undefined, organizationLocalServers({ servers: [],
      gatewayBackends: [{ name: "linear", url: "https://linear.test/mine", auth: "oauth", source: "user" }], unavailable: [], disabled: [] }), delivery);
    expect(fixture.backends().map(backend => backend.name)).toEqual(["linear"]);
    expect(delivery).toEqual({ bothRun: false, renamed: new Map(), labels: new Map(), ids: new Map([["linear", one]]) });
    await fixture.runtime.reset();
  });
  it("reports how each organization and Myself server runs on this computer, by its id, and only while its gateway runs it (U1)", async () => {
    const three = "5d0c3f9e-3c55-4a2e-9a55-1f6f8a0e7a11";
    const fixture = setup([
      { id: one, name: "notion", transport: "http", url: "https://example.test/notion", auth: "header" },
      { id: two, name: "linear", transport: "http", url: "https://example.test/linear", auth: "oauth" },
      { id: three, name: "files", transport: "stdio", command: "node" },
    ]);
    expect(fixture.runtime.statuses()).toEqual([]);
    // This computer's own "linear" shadows the organization's, so only "notion" runs from the organization here.
    await fixture.runtime.resolve("workspace", {}, undefined, organizationLocalServers({ servers: [],
      gatewayBackends: [{ name: "linear", url: "https://linear.test/mine", auth: "oauth", source: "user" }], unavailable: [], disabled: [] }));
    fixture.setStatuses([
      { name: "linear", url: "https://linear.test/mine", state: "error", toolCount: 0, detail: "mine" },
      { name: "notion", url: "https://example.test/notion", state: "connected", toolCount: 12, tools: ["search"] },
    ]);
    expect(fixture.runtime.statuses()).toEqual([{ organizationId: one, id: one, state: "connected", toolCount: 12 }]);

    // This computer's "linear" is removed: the organization's joins the gateway and reports its own state.
    await fixture.runtime.refreshLocal(async () => organizationLocalServers({ servers: [], gatewayBackends: [], unavailable: [], disabled: [] }));
    fixture.setStatuses([
      { name: "notion", url: "https://example.test/notion", state: "needs-auth", toolCount: 0, detail: "401 Unauthorized" },
      { name: "linear", url: "https://example.test/linear", state: "needs-auth", toolCount: 0, reason: "expired" },
    ]);
    expect(fixture.runtime.statuses()).toEqual([
      { organizationId: one, id: one, state: "needs-auth", toolCount: 0, detail: "401 Unauthorized" },
      { organizationId: one, id: two, state: "needs-auth", toolCount: 0, reason: "expired" },
    ]);

    // A removed workspace's servers no longer run here.
    await fixture.runtime.remove("workspace");
    expect(fixture.runtime.statuses()).toEqual([]);
  });
  it("reports the worst state of a server two workspaces run (U1)", async () => {
    const fixture = setup([{ id: one, name: "notion", transport: "http", url: "https://example.test/notion", auth: "header" }]);
    let statuses: Record<string, GatewayBackendStatus[]> = {};
    const runtime = new OrganizationMcpRuntime({ host: fixture.host, workspace: () => ({ organizationId: one, placement: "local", repoRoot: "/repo", path: "/worktree" }),
      repository: async () => "example/repo", removeGateway: async () => {}, statuses: key => statuses[key],
      gateway: async () => ({ url: "http://127.0.0.1:1234/mcp", authorization: `Bearer ${"a".repeat(43)}` }) });
    await runtime.resolve("first", {});
    await runtime.resolve("second", {});
    statuses = {
      "organization:first": [{ name: "notion", url: "https://example.test/notion", state: "connected", toolCount: 3 }],
      "organization:second": [{ name: "notion", url: "https://example.test/notion", state: "error", toolCount: 0, detail: "fetch failed" }],
    };
    expect(runtime.statuses()).toEqual([{ organizationId: one, id: one, state: "error", toolCount: 0, detail: "fetch failed" }]);
    await runtime.reset();
  });
});
