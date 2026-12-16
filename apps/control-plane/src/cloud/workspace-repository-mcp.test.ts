import { describe, expect, it, vi } from "vitest";
import type { RuntimeMcpServer } from "./contract.js";
import type { CloudV2Workspace } from "./store.js";
import { withMcpGeneratedName } from "../mcp/store.js";
import { resolveWorkspaceMcpServers, workspaceMcpServerSource } from "./workspace-repository-mcp.js";

const server = (id: string, name: string): RuntimeMcpServer => ({ id, name, transport: "http", url: `https://mcp.example.test/${id}`, auth: "none" });
const workspace = { id: "22222222-2222-4222-8222-222222222222", organizationId: "11111111-1111-4111-8111-111111111111", repository: "withso/api",
  projectId: "33333333-3333-4333-8333-333333333333", folder: "zeros-app" } as CloudV2Workspace;
// The later repositories, as otherRepositories reads them.
const tx = { query: vi.fn(async () => ({ rows: [{ repository: "withso/web", repository_id: "43", folder: "web", base_branch: "main" }] })) } as never;

describe("MCP servers of a workspace of several repositories", () => {
  it("delivers every repository's servers once, an organization-wide one once, each resolved with its own repository's identity", async () => {
    const shared = server("org-1", "linear");
    const resolve = vi.fn(async (_org: string, _user: string, repository: string) =>
      repository === "withso/api" ? [shared, server("api-1", "api-db")] : [shared, server("web-1", "web-browser")]);
    const servers = await resolveWorkspaceMcpServers({ resolve }, tx, workspace, "user", { repositoryId: "42" });
    expect(servers.map(entry => entry.id)).toEqual(["org-1", "api-1", "web-1"]);
    expect(resolve.mock.calls.map(call => [call[2], call[3]])).toEqual([["withso/api", { repositoryId: "42" }], ["withso/web", { repositoryId: "43" }]]);
  });

  it("keeps the first repository's server when two repositories configure the same name differently, and says so in the log", async () => {
    const log = vi.fn();
    const resolve = vi.fn(async (_org: string, _user: string, repository: string) =>
      repository === "withso/api" ? [server("api-db", "database")] : [server("web-db", "database")]);
    const servers = await resolveWorkspaceMcpServers({ resolve }, tx, workspace, "user", { repositoryId: "42" }, log);
    expect(servers.map(entry => entry.id)).toEqual(["api-db"]);
    expect(log).toHaveBeenCalledWith('[cloud-v2] mcp server "database" is configured differently for withso/web; withso/api\'s is used');
  });

  it("asks every repository's resolve for both run, which MCP_BOTH_RUN alone then decides", async () => {
    const resolve = vi.fn(async () => [server("a", "x")]);
    await resolveWorkspaceMcpServers({ resolve }, tx, workspace, "user", { repositoryId: "42" });
    expect(resolve.mock.calls.map(call => (call as unknown[])[5])).toEqual([{ bothRun: true }, { bothRun: true }]);
  });

  it("delivers a server once when both run renamed it in one repository only", async () => {
    const own = server("own-1", "linear"), shared = server("org-1", "linear");
    const resolve = vi.fn(async (_org: string, _user: string, repository: string) =>
      repository === "withso/api" ? [shared] : [own, { ...shared, name: "linear-org" }]);
    // The first repository's "linear" keeps the name across the workspace, as before both run.
    const servers = await resolveWorkspaceMcpServers({ resolve }, tx, workspace, "user", { repositoryId: "42" });
    expect(servers.map(entry => [entry.id, entry.name])).toEqual([["org-1", "linear"]]);
    expect(await workspaceMcpServerSource({ resolve }, tx, workspace, "user", { repositoryId: "42" }, "org-1"))
      .toEqual({ repository: "withso/api", admitted: { repositoryId: "42" } });
  });

  it("keeps a name configured in another repository and moves the generated one to its next free name", async () => {
    const own = server("own-1", "linear"), alias = withMcpGeneratedName(server("0f2e9a1c-0000-4000-8000-000000000001", "linear"), "linear-org");
    const configured = server("web-1", "linear-org");
    const resolve = vi.fn(async (_org: string, _user: string, repository: string) => repository === "withso/api" ? [own, alias] : [configured]);
    const servers = await resolveWorkspaceMcpServers({ resolve }, tx, workspace, "user", { repositoryId: "42" });
    expect(servers.map(entry => [entry.id, entry.name])).toEqual([
      ["own-1", "linear"], ["0f2e9a1c-0000-4000-8000-000000000001", "linear-org-0f2e9a1c"], ["web-1", "linear-org"]]);
    // Sign-in still finds each through the repository that delivers it.
    expect(await workspaceMcpServerSource({ resolve }, tx, workspace, "user", { repositoryId: "42" }, "web-1"))
      .toEqual({ repository: "withso/web", admitted: { repositoryId: "43" } });
  });

  it("moves a clashing alias on with its organization's suffix (D21)", async () => {
    const own = server("own-1", "linear"), alias = withMcpGeneratedName(server("0f2e9a1c-0000-4000-8000-000000000001", "linear"), "linear-acme", "-acme");
    const resolve = vi.fn(async (_org: string, _user: string, repository: string) => repository === "withso/api" ? [own, alias] : [server("web-1", "linear-acme")]);
    const servers = await resolveWorkspaceMcpServers({ resolve }, tx, workspace, "user", { repositoryId: "42" });
    expect(servers.map(entry => entry.name)).toEqual(["linear", "linear-acme-0f2e9a1c", "linear-acme"]);
  });

  it("compares names as the Mac gateway's tool namespaces, without case", async () => {
    const own = server("own-1", "Linear"), alias = withMcpGeneratedName(server("0f2e9a1c-0000-4000-8000-000000000001", "Linear"), "Linear-org");
    const resolve = vi.fn(async (_org: string, _user: string, repository: string) =>
      repository === "withso/api" ? [own, alias] : [server("web-1", "LINEAR-org ")]);
    const servers = await resolveWorkspaceMcpServers({ resolve }, tx, workspace, "user", { repositoryId: "42" });
    expect(servers.map(entry => entry.name)).toEqual(["Linear", "Linear-org-0f2e9a1c", "LINEAR-org "]);
  });

  it("leaves a generated name no other repository configures as it is", async () => {
    const own = server("own-1", "linear"), alias = withMcpGeneratedName(server("org-1", "linear"), "linear-org");
    const resolve = vi.fn(async (_org: string, _user: string, repository: string) => repository === "withso/api" ? [own, alias] : [server("web-1", "web")]);
    const servers = await resolveWorkspaceMcpServers({ resolve }, tx, workspace, "user", { repositoryId: "42" });
    expect(servers.map(entry => entry.name)).toEqual(["linear", "linear-org", "web"]);
  });

  it("leaves a workspace of one repository exactly as before", async () => {
    const one = { ...workspace, projectId: undefined, folder: undefined } as CloudV2Workspace;
    const resolve = vi.fn(async () => [server("a", "x"), server("b", "x")]);
    expect((await resolveWorkspaceMcpServers({ resolve }, tx, one, "user", { repositoryId: "42" })).map(entry => entry.id)).toEqual(["a", "b"]);
  });
});

describe("the repository that delivers a workspace's MCP server, for its sign-in", () => {
  const resolve = (api: RuntimeMcpServer[], web: RuntimeMcpServer[]) =>
    vi.fn(async (_org: string, _user: string, repository: string) => repository === "withso/api" ? api : web);

  it("is the second repository for a server only it delivers", async () => {
    const store = { resolve: resolve([server("api-1", "api-db")], [server("web-1", "web-browser")]) };
    expect(await workspaceMcpServerSource(store, tx, workspace, "user", { repositoryId: "42" }, "web-1"))
      .toEqual({ repository: "withso/web", admitted: { repositoryId: "43" } });
  });

  it("is the first repository for a server both deliver, as delivery keeps it", async () => {
    const shared = server("org-1", "linear"), store = { resolve: resolve([shared], [shared]) };
    expect(await workspaceMcpServerSource(store, tx, workspace, "user", { repositoryId: "42" }, "org-1"))
      .toEqual({ repository: "withso/api", admitted: { repositoryId: "42" } });
  });

  it("is none for a later repository's server that delivery drops for the first repository's same name, or for a server neither delivers", async () => {
    const store = { resolve: resolve([server("api-db", "database")], [server("web-db", "database")]) };
    expect(await workspaceMcpServerSource(store, tx, workspace, "user", { repositoryId: "42" }, "web-db")).toBeUndefined();
    expect(await workspaceMcpServerSource(store, tx, workspace, "user", { repositoryId: "42" }, "missing")).toBeUndefined();
  });

  it("is the only repository of a workspace of one, with its admitted identity, and reads no other", async () => {
    const one = { ...workspace, projectId: undefined, folder: undefined } as CloudV2Workspace;
    const store = { resolve: resolve([server("a", "x"), server("b", "x")], [server("web-1", "web")]) };
    expect(await workspaceMcpServerSource(store, tx, one, "user", { repositoryId: "42" }, "b"))
      .toEqual({ repository: "withso/api", admitted: { repositoryId: "42" } });
    expect(await workspaceMcpServerSource(store, tx, one, "user", { repositoryId: "42" }, "web-1")).toBeUndefined();
    expect(store.resolve.mock.calls.map(call => call[2])).toEqual(["withso/api", "withso/api"]);
  });
});
