import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  account: "account-a",
  generation: 1,
  catalog: vi.fn(),
  repositories: vi.fn(),
  cloudConnection: vi.fn(),
  cloudRepositories: vi.fn(),
  request: vi.fn(),
}));
vi.mock("../../team/control-plane", () => ({ CONTROL_PLANE_URL: "https://control.example.test" }));
vi.mock("../../team/team-store", () => ({
  getTeamStoreState: () => ({ me: { user: { id: mocks.account } } }),
  getOrganizationStoreGeneration: () => mocks.generation,
}));
vi.mock("../../../platform/cloud-workspaces", () => ({ cloudAccountRequest: mocks.request }));
vi.mock("../../../platform/cloud-github", () => ({
  readCloudGithubCatalog: mocks.catalog,
  readCloudGithubRepositories: mocks.repositories,
}));
vi.mock("../../../platform/cloud-github-connection", () => ({
  readCloudGithubConnection: mocks.cloudConnection,
  readSelectedCloudRepositories: mocks.cloudRepositories,
}));

import { pngLogo } from "./mcp-custom-logo-fixture";
import {
  addCloudMcpAccount,
  cloudMcpAuthStatus,
  cloudMcpCache,
  cloudMcpKey,
  probeCloudMcp,
  readCloudMcp,
  readCloudMcpRemoval,
  readCloudMcpRepositories,
  removeCloudMcp,
  removeCloudMcpAccount,
  restoreCloudMcp,
  saveCloudMcp,
  setCloudMcpAccountRepository,
  setCloudMcpLogo,
  setCloudMcpMemberToolRules,
  setCloudMcpRequired,
  setCloudMcpUse,
  signOutCloudMcp,
  setCloudMcpUsedIn,
  signOutCloudMcpAccount,
  startCloudMcpAuth,
  updateCloudMcpAccount,
  type CloudMcpExtension,
} from "../mcp-cloud-api";

const organization = "11111111-1111-4111-8111-111111111111";
const installation = (id: string, connected = true, suspendedAt: string | null = null) => ({ id, connected, suspendedAt });

describe("explicit cloud MCP repository selection", () => {
  beforeEach(() => {
    vi.clearAllMocks(); mocks.account = "account-a"; mocks.generation = 1;
    mocks.cloudConnection.mockResolvedValue({ selectedMethod: "pat", generation: "selected", methods: { pat: { health: "connected" } } });
    mocks.cloudRepositories.mockResolvedValue({ generation: "selected", repositories: [{ owner: "cloud", name: "project" }], nextPage: null, complete: true });
  });
  it("uses the selected cloud method without borrowing the native catalog", async () => {
    await expect(readCloudMcpRepositories(cloudMcpKey(organization, "cloud"))).resolves.toEqual([{ value: "cloud/project", label: "cloud/project" }]);
    expect(mocks.cloudRepositories).toHaveBeenCalledWith("account-a", organization, "selected", 1);
    expect(mocks.catalog).not.toHaveBeenCalled();
    expect(mocks.request).not.toHaveBeenCalled();
  });
  it("keeps each selected repository's GitHub ID, so Share's Used in names the repository, not its name", async () => {
    mocks.cloudRepositories.mockResolvedValue({ generation: "selected", repositories: [{ id: "7", owner: "cloud", name: "project" }], nextPage: null, complete: true });
    await expect(readCloudMcpRepositories(cloudMcpKey(organization, "cloud"))).resolves.toEqual([{ value: "cloud/project", label: "cloud/project", id: "7" }]);
  });
  it("does not fall back to Local when cloud sign-in is unavailable", async () => {
    mocks.cloudConnection.mockResolvedValue({ selectedMethod: null });
    await expect(readCloudMcpRepositories(cloudMcpKey(organization, "cloud"))).rejects.toThrow("cloud GitHub");
    expect(mocks.catalog).not.toHaveBeenCalled();
  });
  it("does not offer fixture-only GitHub repositories for Cloud MCP configuration", async () => {
    mocks.cloudConnection.mockResolvedValue({
      fixtureOnly: true, selectedMethod: "github-app", methods: { "github-app": { health: "connected" } },
    });
    await expect(readCloudMcpRepositories(cloudMcpKey(organization, "cloud"))).rejects.toThrow("Cloud MCP");
    expect(mocks.cloudRepositories).not.toHaveBeenCalled();
    expect(mocks.catalog).not.toHaveBeenCalled();
  });
  it("rejects an owner change during selected-connection enumeration", async () => {
    mocks.cloudRepositories.mockImplementation(async () => { mocks.generation += 2; return { repositories: [], nextPage: null, complete: true }; });
    await expect(readCloudMcpRepositories(cloudMcpKey(organization, "cloud"))).rejects.toThrow("account changed");
  });
});

describe("MCP connection response ownership", () => {
  it.each(["probe", "authorize", "status"])("rejects a late %s reply after account A → B → A", async operation => {
    mocks.account = "account-a"; mocks.generation = 1;
    const key = cloudMcpKey(organization);
    const signal = new AbortController().signal;
    let settle!: (value: unknown) => void;
    mocks.request.mockImplementation(() => new Promise(resolve => { settle = resolve; }));
    const pending = operation === "probe" ? probeCloudMcp(key, {}, {}, null, signal)
      : operation === "authorize" ? startCloudMcpAuth(key, { config: {}, id: organization, revision: 1 } as CloudMcpExtension, signal)
        : cloudMcpAuthStatus(key, organization, signal);
    mocks.generation += 2;
    settle({ status: "connected", authorizationUrl: "https://identity.example.test/authorize" });
    await expect(pending).rejects.toThrow("account changed");
  });
});

describe("MCP probe inventory compatibility", () => {
  it.each([undefined, [], ["allowed", "disabled"]])("preserves unknown, empty and complete inventories: %j", async tools => {
    const response = { status: "connected", stages: [], toolCount: tools?.length ?? 2, ...(tools === undefined ? {} : { tools }) };
    mocks.request.mockImplementation(async (_path, schema) => schema.parse(response));
    const result = await probeCloudMcp(cloudMcpKey(organization), { name: "tools", transport: "http", url: "https://tools.example.test/mcp" }, {}, null, new AbortController().signal);
    expect(result.tools).toEqual(tools);
    if (tools === undefined) expect(result).not.toHaveProperty("tools");
  });

  it("rejects an oversized inventory at the renderer boundary", async () => {
    mocks.request.mockImplementation(async (_path, schema) => schema.parse({ status: "connected", stages: [], tools: Array.from({ length: 1025 }, (_, index) => `tool_${index}`) }));
    await expect(probeCloudMcp(cloudMcpKey(organization), { name: "tools", transport: "http", url: "https://tools.example.test/mcp" }, {}, null, new AbortController().signal)).rejects.toThrow();
  });
});

describe("MCP organization project admission", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.account = "account-a";
    mocks.generation = 1;
    mocks.catalog.mockResolvedValue({ complete: true, installations: [installation("connected")] });
    mocks.repositories.mockResolvedValue({ repositories: [], nextPage: null });
    mocks.request.mockResolvedValue({ repositories: [{ repository: "team/project" }] });
  });

  it("refreshes the native human/App repository intersection before reading a cold catalog", async () => {
    const events: string[] = [];
    mocks.catalog.mockImplementation(async () => {
      events.push("catalog");
      return { complete: true, installations: [installation("connected"), installation("disconnected", false), installation("suspended", true, "2026-01-01")] };
    });
    mocks.repositories.mockImplementation(async (_org: string, _id: string, page: number) => {
      events.push(`page:${page}`);
      return { repositories: [], nextPage: page === 1 ? 2 : null };
    });
    mocks.request.mockImplementation(async () => {
      events.push("admitted");
      return { repositories: [{ repository: "team/project" }] };
    });
    await expect(readCloudMcpRepositories(cloudMcpKey(organization))).resolves.toEqual([{ value: "team/project", label: "team/project" }]);
    expect(events).toEqual(["catalog", "page:1", "page:2", "admitted"]);
    expect(mocks.repositories.mock.calls).toEqual([[organization, "connected", 1], [organization, "connected", 2]]);
  });

  it("keeps the GitHub ID the control plane admitted, where it knows one", async () => {
    mocks.request.mockImplementation(async (_path, schema) => schema.parse({ repositories: [
      { repository: "team/project", repositoryId: "42" }, { repository: "team/other", repositoryId: null }, { repository: "team/old" }] }));
    await expect(readCloudMcpRepositories(cloudMcpKey(organization))).resolves.toEqual([
      { value: "team/old", label: "team/old" }, { value: "team/other", label: "team/other" }, { value: "team/project", label: "team/project", id: "42" }]);
  });

  it("refreshes expired admission on a later load rather than trusting cached repository names", async () => {
    const key = cloudMcpKey(organization);
    await readCloudMcpRepositories(key);
    await readCloudMcpRepositories(key);
    expect(mocks.catalog).toHaveBeenCalledTimes(2);
    expect(mocks.repositories).toHaveBeenCalledTimes(2);
  });

  it("does not admit stale repositories after an account A → B → A replacement", async () => {
    mocks.repositories.mockImplementation(async () => {
      mocks.generation += 2;
      return { repositories: [], nextPage: 2 };
    });
    await expect(readCloudMcpRepositories(cloudMcpKey(organization))).rejects.toThrow("account changed");
    expect(mocks.repositories).toHaveBeenCalledTimes(1);
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("stops before repository enumeration when the catalog belongs to a retired owner", async () => {
    mocks.catalog.mockImplementation(async () => {
      mocks.account = "account-b";
      return { complete: true, installations: [installation("connected")] };
    });
    await expect(readCloudMcpRepositories(cloudMcpKey(organization))).rejects.toThrow("account changed");
    expect(mocks.repositories).not.toHaveBeenCalled();
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("refuses a repeated pagination cursor without an unbounded request loop", async () => {
    mocks.repositories.mockResolvedValue({ repositories: [], nextPage: 2 });
    await expect(readCloudMcpRepositories(cloudMcpKey(organization))).rejects.toThrow("repository catalog");
    expect(mocks.repositories).toHaveBeenCalledTimes(2);
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("does not fall back to stale admission after native GitHub authorization fails", async () => {
    mocks.repositories.mockRejectedValue(new Error("Reconnect GitHub"));
    await expect(readCloudMcpRepositories(cloudMcpKey(organization))).rejects.toThrow("Reconnect GitHub");
    expect(mocks.request).not.toHaveBeenCalled();
  });
});

describe("MCP list compatibility", () => {
  const server = { id: organization, kind: "mcp", owner: "organization", repository: null, revision: 1,
    config: { name: "service", transport: "http", url: "https://mcp.example.test/mcp", auth: "oauth" },
    secrets: { env: [], headers: [], oauthClientSecret: false }, canEdit: true, updatedAt: "2026-12-10T00:00:00.000Z",
    oauth: { status: "connected" } };
  beforeEach(() => { vi.clearAllMocks(); mocks.account = "account-a"; mocks.generation = 1; });
  it("reads the accounts and member choices a server carries", async () => {
    const choices = {
      accounts: [{ id: "22222222-2222-4222-8222-222222222222", label: null, identity: null, isDefault: true, status: "connected" }],
      use: false, usedIn: { excluded: ["acme/old"] }, accountRepositories: [{ repository: "acme/app", accountId: "22222222-2222-4222-8222-222222222222" }],
    };
    mocks.request.mockImplementation(async (_path: string, schema: { parse(value: unknown): unknown }) => schema.parse({ extensions: [{ ...server, ...choices }] }));
    await expect(readCloudMcp(cloudMcpKey(organization))).resolves.toEqual([{ ...server, ...choices }]);
  });
  it("reads a list from a control plane without them", async () => {
    mocks.request.mockImplementation(async (_path: string, schema: { parse(value: unknown): unknown }) => schema.parse({ extensions: [server] }));
    await expect(readCloudMcp(cloudMcpKey(organization))).resolves.toEqual([server]);
  });
});

describe("MCP member choices", () => {
  const server = "33333333-3333-4333-8333-333333333333";
  const account = "22222222-2222-4222-8222-222222222222";
  const listed = (extra: Partial<CloudMcpExtension> = {}): CloudMcpExtension => ({ id: server, kind: "mcp", owner: "organization", repository: null, revision: 1,
    config: { name: "service" }, secrets: { env: [], headers: [], oauthClientSecret: false }, canEdit: false, updatedAt: "2026-12-10T00:00:00.000Z", ...extra });
  const saved = { use: false, usedIn: { excluded: ["acme/app"] }, accountRepositories: [] };
  beforeEach(() => {
    vi.clearAllMocks(); mocks.account = "account-a"; mocks.generation = 1;
    cloudMcpCache.clear();
    mocks.request.mockImplementation(async (_path: string, schema: { parse(value: unknown): unknown }) => schema.parse(saved));
  });
  it("puts each choice on its route, with the GitHub placement only where a repository is admitted", async () => {
    await setCloudMcpUse(cloudMcpKey(organization, "cloud"), server, false);
    await setCloudMcpUsedIn(cloudMcpKey(organization, "cloud"), server, "acme/app", false);
    await setCloudMcpAccountRepository(cloudMcpKey(organization), server, "acme/app", null);
    await setCloudMcpAccountRepository(cloudMcpKey(organization), server, "acme/app", account);
    const base = `/v1/organizations/${organization}/extensions/${server}/mcp`;
    expect(mocks.request.mock.calls.map(([path, , input]) => [path, (input as { method: string }).method, (input as { body: unknown }).body])).toEqual([
      [`${base}/use`, "PUT", { use: false }],
      [`${base}/used-in?githubPlacement=cloud`, "PUT", { repository: "acme/app", used: false }],
      [`${base}/account-repositories`, "PUT", { repository: "acme/app", accountId: null }],
      [`${base}/account-repositories`, "PUT", { repository: "acme/app", accountId: account }],
    ]);
  });
  it("signs out of the caller's own sign-in on its route (Cust-MCP-Accounts #2)", async () => {
    mocks.request.mockImplementation(async (_path: string, schema: { parse(value: unknown): unknown }) => schema.parse({ ok: true }));
    await signOutCloudMcp(cloudMcpKey(organization), server);
    const [path, , input] = mocks.request.mock.calls[0]!;
    expect([path, (input as { method: string }).method]).toEqual([`/v1/organizations/${organization}/extensions/${server}/mcp/authorization`, "DELETE"]);
  });
  it("gives the listed server the saved choices without another read", async () => {
    const key = cloudMcpKey(organization);
    cloudMcpCache.setData(key, [listed({ use: true, usedIn: { excluded: [] }, accountRepositories: [] })]);
    await setCloudMcpUsedIn(cloudMcpKey(organization, "cloud"), server, "acme/app", false);
    expect(cloudMcpCache.getSnapshot(key).data).toEqual([listed(saved)]);
  });
  it("requires a server on its own route, without a GitHub placement, and lists it with the member's Use (D81)", async () => {
    const key = cloudMcpKey(organization);
    cloudMcpCache.setData(key, [listed({ use: false, usedIn: { excluded: [] }, accountRepositories: [] })]);
    mocks.request.mockImplementation(async (_path: string, schema: { parse(value: unknown): unknown }) =>
      schema.parse({ use: true, required: true, usedIn: { excluded: [] }, accountRepositories: [] }));
    await expect(setCloudMcpRequired(cloudMcpKey(organization, "cloud"), server, true)).resolves.toMatchObject({ use: true, required: true });
    const [path, , input] = mocks.request.mock.calls[0]!;
    expect([path, (input as { method: string }).method, (input as { body: unknown }).body])
      .toEqual([`/v1/organizations/${organization}/extensions/${server}/mcp/required`, "PUT", { required: true }]);
    expect(cloudMcpCache.getSnapshot(key).data).toEqual([listed({ use: true, required: true, usedIn: { excluded: [] }, accountRepositories: [] })]);
  });
  it("keeps a member's own stricter tool rules on their route and lists them without another read (U9)", async () => {
    const key = cloudMcpKey(organization), rules = { v: 1 as const, defaults: { changes: "off" as const }, tools: { search: "ask" as const } };
    cloudMcpCache.setData(key, [listed({ memberToolPermissions: null })]);
    mocks.request.mockImplementation(async (_path: string, schema: { parse(value: unknown): unknown }) => schema.parse({ memberToolPermissions: rules }));
    await expect(setCloudMcpMemberToolRules(cloudMcpKey(organization, "cloud"), server, rules)).resolves.toEqual(rules);
    const [path, , input] = mocks.request.mock.calls[0]!;
    expect([path, (input as { method: string }).method, (input as { body: unknown }).body])
      .toEqual([`/v1/organizations/${organization}/extensions/${server}/mcp/tool-rules`, "PUT", { toolPermissions: rules }]);
    expect(cloudMcpCache.getSnapshot(key).data).toEqual([listed({ memberToolPermissions: rules })]);
    mocks.request.mockImplementation(async (_path: string, schema: { parse(value: unknown): unknown }) => schema.parse({ memberToolPermissions: null }));
    await expect(setCloudMcpMemberToolRules(cloudMcpKey(organization), server, null)).resolves.toBeNull();
    expect(mocks.request.mock.calls[1]![2]).toMatchObject({ body: { toolPermissions: null } });
    expect(cloudMcpCache.getSnapshot(key).data).toEqual([listed({ memberToolPermissions: null })]);
  });
  it("lists a member's rules from a control plane that keeps them, and none from one that doesn't (U9)", async () => {
    const rules = { v: 1, tools: { search: "off" } };
    mocks.request.mockImplementation(async (_path: string, schema: { parse(value: unknown): unknown }) =>
      schema.parse({ extensions: [listed({ memberToolPermissions: rules as never }), listed({ id: account }), listed({ id: organization, memberToolPermissions: { v: 3 } as never })] }));
    const read = await readCloudMcp(cloudMcpKey(organization));
    expect(read.map((extension) => extension.memberToolPermissions)).toEqual([rules, undefined, undefined]);
  });
  it("changes a server's logo on its own route and lists it without another read (Cust-MCP-Add-flows #2)", async () => {
    const key = cloudMcpKey(organization), logo = pngLogo();
    cloudMcpCache.setData(key, [listed({ logo: null })]);
    mocks.request.mockImplementation(async (_path: string, schema: { parse(value: unknown): unknown }) => schema.parse({ logo }));
    await expect(setCloudMcpLogo(cloudMcpKey(organization, "cloud"), server, logo)).resolves.toBe(logo);
    const [path, , input] = mocks.request.mock.calls[0]!;
    expect([path, (input as { method: string }).method, (input as { body: unknown }).body])
      .toEqual([`/v1/organizations/${organization}/extensions/${server}/mcp/logo`, "PUT", { logo }]);
    expect(cloudMcpCache.getSnapshot(key).data).toEqual([listed({ logo })]);
    // Reset: the logo Zeros finds again.
    mocks.request.mockImplementation(async (_path: string, schema: { parse(value: unknown): unknown }) => schema.parse({ logo: null }));
    await expect(setCloudMcpLogo(cloudMcpKey(organization), server, null)).resolves.toBeNull();
    expect(cloudMcpCache.getSnapshot(key).data).toEqual([listed({ logo: null })]);
  });
  it("never sends an SVG or large logo, and reads one it can't show as none", async () => {
    const svg = `data:image/svg+xml;base64,${btoa("<svg xmlns='http://www.w3.org/2000/svg'/>")}`;
    await expect(setCloudMcpLogo(cloudMcpKey(organization), server, svg)).rejects.toThrow("PNG");
    await expect(setCloudMcpLogo(cloudMcpKey(organization), server, pngLogo(512, 512))).rejects.toThrow("PNG");
    expect(mocks.request).not.toHaveBeenCalled();
    mocks.request.mockImplementation(async (_path: string, schema: { parse(value: unknown): unknown }) =>
      schema.parse({ extensions: [listed({ logo: svg }), listed({ id: account, logo: pngLogo() }), listed({ id: organization })] }));
    const read = await readCloudMcp(cloudMcpKey(organization));
    expect(read.map((extension) => extension.logo)).toEqual([null, pngLogo(), undefined]);
  });
  it("drops a reply for another account", async () => {
    mocks.request.mockImplementation(async (_path: string, schema: { parse(value: unknown): unknown }) => { mocks.generation += 2; return schema.parse(saved); });
    await expect(setCloudMcpUse(cloudMcpKey(organization), server, false)).rejects.toThrow("account changed");
  });
  it("refuses a malformed reply", async () => {
    mocks.request.mockImplementation(async (_path: string, schema: { parse(value: unknown): unknown }) => schema.parse({ use: "off" }));
    await expect(setCloudMcpUse(cloudMcpKey(organization), server, false)).rejects.toThrow();
  });
});

describe("several accounts per server", () => {
  const server = "33333333-3333-4333-8333-333333333333";
  const first = "22222222-2222-4222-8222-222222222222", second = "44444444-4444-4444-8444-444444444444";
  const account = (id: string, isDefault: boolean, status: "connected" | "needs-auth" = "connected") => ({ id, label: null, identity: null, isDefault, status });
  const listed = (extra: Partial<CloudMcpExtension> = {}): CloudMcpExtension => ({ id: server, kind: "mcp", owner: "user", repository: null, revision: 1,
    config: { name: "service", auth: "oauth" }, secrets: { env: [], headers: [], oauthClientSecret: false }, canEdit: true, updatedAt: "2026-12-10T00:00:00.000Z",
    oauth: { status: "connected" }, accounts: [account(first, true)], accountRepositories: [], ...extra });
  const calls = () => mocks.request.mock.calls.map(([path, , input]) => [path, (input as { method: string }).method, (input as { body: unknown }).body]);
  const base = `/v1/organizations/${organization}/extensions/${server}/mcp`;
  beforeEach(() => {
    vi.clearAllMocks(); mocks.account = "account-a"; mocks.generation = 1;
    cloudMcpCache.clear();
  });
  it("adds an account and lists it on the cached server without another read", async () => {
    const key = cloudMcpKey(organization);
    cloudMcpCache.setData(key, [listed()]);
    mocks.request.mockImplementation(async (_path: string, schema: { parse(value: unknown): unknown }) =>
      schema.parse({ account: { ...account(second, false, "needs-auth"), label: "Personal" } }));
    await expect(addCloudMcpAccount(key, server, "Personal")).resolves.toMatchObject({ id: second, label: "Personal" });
    expect(calls()).toEqual([[`${base}/accounts`, "POST", { label: "Personal" }]]);
    expect(cloudMcpCache.getSnapshot(key).data?.[0]?.accounts).toEqual([account(first, true), { ...account(second, false, "needs-auth"), label: "Personal" }]);
  });
  it("makes another account the Default and takes the server's status from it", async () => {
    const key = cloudMcpKey(organization);
    cloudMcpCache.setData(key, [listed({ accounts: [account(first, true), account(second, false, "needs-auth")] })]);
    mocks.request.mockImplementation(async (_path: string, schema: { parse(value: unknown): unknown }) =>
      schema.parse({ accounts: [account(second, true, "needs-auth"), account(first, false)] }));
    await updateCloudMcpAccount(key, server, second, { isDefault: true });
    expect(calls()).toEqual([[`${base}/accounts/${second}`, "PATCH", { isDefault: true }]]);
    expect(cloudMcpCache.getSnapshot(key).data?.[0]).toMatchObject({ oauth: { status: "needs-auth" }, accounts: [{ id: second, isDefault: true }, { id: first }] });
  });
  it("removes an account, returning its repositories to the Default, and signs one out on its own route", async () => {
    const key = cloudMcpKey(organization);
    cloudMcpCache.setData(key, [listed({ accounts: [account(first, true), account(second, false)], accountRepositories: [{ repository: "acme/app", accountId: second }] })]);
    mocks.request.mockImplementation(async (_path: string, schema: { parse(value: unknown): unknown }) => schema.parse({ accounts: [account(first, true)] }));
    await removeCloudMcpAccount(key, server, second);
    expect(cloudMcpCache.getSnapshot(key).data?.[0]).toMatchObject({ accounts: [{ id: first }], accountRepositories: [] });
    await signOutCloudMcpAccount(key, server, first);
    expect(calls()).toEqual([[`${base}/accounts/${second}`, "DELETE", {}], [`${base}/accounts/${first}/sign-in`, "DELETE", {}]]);
  });
  it("signs a chosen account in, and the Default without naming one", async () => {
    mocks.request.mockImplementation(async (_path: string, schema: { parse(value: unknown): unknown }) =>
      schema.parse({ attemptId: first, authorizationUrl: "https://auth.example.test/authorize", expiresAt: 1 }));
    await startCloudMcpAuth(cloudMcpKey(organization), listed(), new AbortController().signal, second);
    await startCloudMcpAuth(cloudMcpKey(organization), listed(), new AbortController().signal);
    expect(calls().map(([, , body]) => (body as { accountId?: string }).accountId)).toEqual([second, undefined]);
  });
  it("drops a reply for another account", async () => {
    mocks.request.mockImplementation(async (_path: string, schema: { parse(value: unknown): unknown }) => { mocks.generation += 2; return schema.parse({ accounts: [] }); });
    await expect(removeCloudMcpAccount(cloudMcpKey(organization), server, second)).rejects.toThrow("account changed");
  });
});

describe("removing a Zeros server with Undo", () => {
  const server = "33333333-3333-4333-8333-333333333333";
  const listed: CloudMcpExtension = { id: server, kind: "mcp", owner: "user", repository: null, revision: 3,
    config: { name: "service" }, secrets: { env: [], headers: [], oauthClientSecret: false }, canEdit: true, updatedAt: "2026-12-10T00:00:00.000Z" };
  const reply = (value: unknown) => mocks.request.mockImplementation(async (_path: string, schema: { parse(input: unknown): unknown }) => schema.parse(value));
  beforeEach(() => { vi.clearAllMocks(); mocks.account = "account-a"; mocks.generation = 1; cloudMcpCache.clear(); });

  it("offers Undo only when Zeros says it keeps the removed server", async () => {
    reply({ ok: true, restorableUntil: "2027-01-11T00:00:00.000Z" });
    await expect(removeCloudMcp(cloudMcpKey(organization), listed)).resolves.toEqual({ restorable: true });
    expect(mocks.request).toHaveBeenCalledWith(`/v1/organizations/${organization}/extensions/${server}`, expect.anything(),
      expect.objectContaining({ method: "DELETE", body: { expectedRevision: 3 } }));
    // A control plane from before restore answers only ok.
    reply({ ok: true });
    await expect(removeCloudMcp(cloudMcpKey(organization), listed)).resolves.toEqual({ restorable: false });
  });

  it("restores on its route and reads both lists again", async () => {
    reply({ extension: { ...listed, revision: 4 } });
    const local = cloudMcpKey(organization), cloud = cloudMcpKey(organization, "cloud");
    cloudMcpCache.setData(local, []); cloudMcpCache.setData(cloud, []);
    const version = (key: string) => cloudMcpCache.getSnapshot(key).invalidationVersion;
    const before = [version(local), version(cloud)];
    await expect(restoreCloudMcp(local, server)).resolves.toMatchObject({ id: server, revision: 4 });
    expect(mocks.request).toHaveBeenCalledWith(`/v1/organizations/${organization}/extensions/${server}/mcp/restore`, expect.anything(),
      expect.objectContaining({ method: "POST", body: {} }));
    expect([version(local), version(cloud)]).toEqual(before.map((value) => value + 1));
  });

  it("creates a server with Share's Used in in the same request, and reads both lists again", async () => {
    reply({ extension: { ...listed, owner: "organization", revision: 1, usedIn: { excluded: ["acme/app"] } } });
    const local = cloudMcpKey(organization), cloud = cloudMcpKey(organization, "cloud");
    cloudMcpCache.setData(local, []); cloudMcpCache.setData(cloud, []);
    const version = (key: string) => cloudMcpCache.getSnapshot(key).invalidationVersion;
    const before = [version(local), version(cloud)];
    const usedIn = { excluded: [{ repository: "acme/app", repositoryId: "42" }] };
    await saveCloudMcp(cloud, { id: server, owner: "organization", repository: null, expectedRevision: null, config: { name: "service" }, usedIn });
    expect(mocks.request).toHaveBeenCalledWith(`/v1/organizations/${organization}/extensions/${server}?githubPlacement=cloud`, expect.anything(),
      expect.objectContaining({ method: "PUT", body: expect.objectContaining({ kind: "mcp", owner: "organization", repository: null, usedIn }) }));
    expect([version(local), version(cloud)]).toEqual(before.map((value) => value + 1));
  });

  it("reads who removed a server on its own route, and lists who added one (migration 0322)", async () => {
    reply({ removedAt: "2026-12-16T10:00:00.000Z", removedBy: { you: false, name: "Ravi" } });
    await expect(readCloudMcpRemoval(cloudMcpKey(organization), server)).resolves.toEqual({ removedAt: "2026-12-16T10:00:00.000Z", removedBy: { you: false, name: "Ravi" } });
    expect(mocks.request.mock.calls[0]![0]).toBe(`/v1/organizations/${organization}/extensions/${server}/mcp/removal`);
    reply({ removedAt: "2026-12-16T10:00:00.000Z", removedBy: { name: "Ravi" } });
    await expect(readCloudMcpRemoval(cloudMcpKey(organization), server)).rejects.toThrow();
    // Older control planes send no author; newer ones send it with the date, or null when unknown.
    reply({ extensions: [listed, { ...listed, createdAt: "2026-12-02T09:00:00.000Z", createdBy: { you: true, name: null } }, { ...listed, createdBy: null }] });
    await expect(readCloudMcp(cloudMcpKey(organization))).resolves.toEqual([listed,
      { ...listed, createdAt: "2026-12-02T09:00:00.000Z", createdBy: { you: true, name: null } }, { ...listed, createdBy: null }]);
  });

  it("lists the last check of each server (migration 0323), and ignores one it can't read", async () => {
    const checkedAt = "2026-12-02T09:00:00.000Z";
    reply({ extensions: [
      { ...listed, lastCheck: { status: "connected", toolCount: 4, checkedAt } },
      { ...listed, lastCheck: { status: "failed", failedStage: "transport", checkedAt } },
      { ...listed, lastCheck: null },
      { ...listed, lastCheck: { status: "asleep", checkedAt } },
    ] });
    await expect(readCloudMcp(cloudMcpKey(organization))).resolves.toEqual([
      { ...listed, lastCheck: { status: "connected", toolCount: 4, checkedAt } },
      { ...listed, lastCheck: { status: "failed", failedStage: "transport", checkedAt } },
      { ...listed, lastCheck: null },
      { ...listed, lastCheck: null },
    ]);
  });

  it("refuses a reply for another server or account", async () => {
    reply({ extension: { ...listed, id: "44444444-4444-4444-8444-444444444444" } });
    await expect(restoreCloudMcp(cloudMcpKey(organization), server)).rejects.toThrow("changed identity");
    mocks.request.mockImplementation(async () => { mocks.generation += 2; return { extension: listed }; });
    await expect(restoreCloudMcp(cloudMcpKey(organization), server)).rejects.toThrow("account changed");
  });
});
