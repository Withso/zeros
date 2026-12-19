import { beforeEach, describe, expect, it, vi } from "vitest";
import { OAuthVault } from "../oauth-provider";
import type { GatewayBackend } from "../../mcp-registry";

const mocks = vi.hoisted(() => ({ start: vi.fn(), reload: vi.fn(), stop: vi.fn(), getStatuses: vi.fn(() => []) }));
vi.mock("../server", () => ({
  McpGateway: class {
    start = mocks.start;
    reload = mocks.reload;
    stop = mocks.stop;
    getStatuses = mocks.getStatuses;
  },
}));
import { ScopedMcpGateways, sameGatewayBackends } from "../scoped-gateways";

const backend: GatewayBackend = { name: "one", url: "https://example.test/mcp", auth: "oauth", source: "user" };
describe("project MCP gateway lifetime", () => {
  beforeEach(() => {
    mocks.start.mockReset().mockResolvedValue(undefined);
    mocks.reload.mockReset().mockResolvedValue(undefined);
    mocks.stop.mockReset().mockResolvedValue(undefined);
  });
  it("reloads for a new account name, so an Ask card names the current account", () => {
    expect(sameGatewayBackends([backend], [{ ...backend, account: "ada@acme.example" }])).toBe(false);
    expect(sameGatewayBackends([{ ...backend, account: "ada@acme.example" }], [{ ...backend, account: "ada@acme.example" }])).toBe(true);
    expect(sameGatewayBackends([backend], [{ ...backend, url: "https://example.test/other" }])).toBe(false);
  });
  it("reloads only when Always allow is offered or withdrawn, not for each resolve's new callback", () => {
    const allow = () => ({ ...backend, alwaysAllow: async () => {} });
    expect(sameGatewayBackends([allow()], [allow()])).toBe(true);
    expect(sameGatewayBackends([backend], [allow()])).toBe(false);
    expect(sameGatewayBackends([allow()], [backend])).toBe(false);
  });
  it("shares the admitted initialization without extra startup work", async () => {
    const gateways = new ScopedMcpGateways(() => new OAuthVault(), () => undefined);
    const [one, two] = await Promise.all([gateways.get("project", [backend]), gateways.get("project", [backend])]);
    expect(one).toBe(two);
    expect(mocks.start).toHaveBeenCalledTimes(1);
    expect(mocks.reload).not.toHaveBeenCalled();
    await gateways.stop();
  });
  it("does not run a queued reload after its project was removed", async () => {
    let release!: () => void;
    mocks.start.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    const gateways = new ScopedMcpGateways(() => new OAuthVault(), () => undefined);
    const first = gateways.get("project", [backend]);
    const queued = gateways.get("project", [{ ...backend, url: "https://changed.test/mcp" }]);
    const results = Promise.allSettled([first, queued]);
    const removed = gateways.remove("project");
    release();
    await removed;
    expect((await results).map(result => result.status)).toEqual(["rejected", "rejected"]);
    expect(mocks.reload).not.toHaveBeenCalled();
    expect(gateways.roots()).toEqual([]);
  });
  it("a retired startup failure cannot evict the replacement project", async () => {
    let reject!: (error: Error) => void;
    mocks.start.mockImplementationOnce(() => new Promise<void>((_resolve, fail) => { reject = fail; }));
    const gateways = new ScopedMcpGateways(() => new OAuthVault(), () => undefined);
    const first = gateways.get("project", [backend]).catch(() => {});
    const removed = gateways.remove("project");
    const replacement = await gateways.get("project", [backend]);
    reject(new Error("Retired startup"));
    await Promise.all([first, removed]);
    expect(gateways.roots()).toEqual(["project"]);
    expect(await gateways.get("project", [backend])).toBe(replacement);
    expect(mocks.start).toHaveBeenCalledTimes(2);
    await gateways.stop();
  });
  it("lists its connected gateways, projects' and workspaces' organization ones, for Retry (C5)", async () => {
    mocks.start.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("Couldn't start"));
    const gateways = new ScopedMcpGateways(() => new OAuthVault(), () => undefined);
    const project = await gateways.get("project", [backend]);
    const organization = await gateways.get("organization:workspace-1", [backend]);
    await gateways.get("broken", [backend]).catch(() => {});
    expect(await gateways.gateways()).toEqual([project, organization]);
    await gateways.stop();
  });
  it("reads one open gateway's statuses without opening one (U1)", async () => {
    const gateways = new ScopedMcpGateways(() => new OAuthVault(), () => undefined);
    expect(gateways.statuses("organization:workspace")).toBeUndefined();
    const status = { name: "one", url: backend.url, state: "connected", toolCount: 2 };
    mocks.getStatuses.mockReturnValue([status] as never);
    await gateways.get("organization:workspace", [backend]);
    expect(gateways.statuses("organization:workspace")).toEqual([status]);
    expect(gateways.statuses("other")).toBeUndefined();
    expect(mocks.start).toHaveBeenCalledTimes(1);
    await gateways.stop();
  });
});
