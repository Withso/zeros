import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ base: "https://control.example.test" as string | null, request: vi.fn() }));
vi.mock("../../team/control-plane", () => ({ get CONTROL_PLANE_URL() { return mocks.base; } }));
vi.mock("../../team/team-store", () => ({
  getTeamStoreState: () => ({ me: { user: { id: "account-a" } } }),
  getOrganizationStoreGeneration: () => 1,
}));
vi.mock("../../../platform/cloud-workspaces", () => ({ cloudAccountRequest: mocks.request }));
vi.mock("../../../platform/cloud-github", () => ({ readCloudGithubCatalog: vi.fn(), readCloudGithubRepositories: vi.fn() }));
vi.mock("../../../platform/cloud-github-connection", () => ({ readCloudGithubConnection: vi.fn(), readSelectedCloudRepositories: vi.fn() }));

import { cloudMcpKey, probeCloudMcp } from "../mcp-cloud-api";
import type { RawServer } from "../mcp-server-model";

const organization = "11111111-1111-4111-8111-111111111111";
const config = { name: "tool", transport: "http", url: "https://mcp.example.test/mcp", auth: "oauth", oauth_client_mode: "metadata" } as unknown as RawServer;

describe("published cloud MCP client identity", () => {
  beforeEach(() => { vi.clearAllMocks(); mocks.request.mockResolvedValue({ status: "connected", stages: [] }); });
  it.each([
    ["https://control.example.test", "https://control.example.test/.well-known/mcp-client.json"],
    // A Zeros Dev preview's control plane is reached only through its router path.
    ["https://dev-api.example.test/p/zd-1/0123456789ab", "https://dev-api.example.test/p/zd-1/0123456789ab/.well-known/mcp-client.json"],
  ])("names the identity the control plane %s publishes", async (base, expected) => {
    mocks.base = base;
    await probeCloudMcp(cloudMcpKey(organization), config, {}, null, new AbortController().signal);
    expect(mocks.request.mock.calls[0]![2].body.config.oauth_client_id).toBe(expected);
  });
});
