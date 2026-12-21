import { createRequire } from "node:module";
import { expect, it, vi } from "vitest";
import { fixtureDesktop } from "../dev-acceptance/native.mjs";
import { fixtureGateway } from "../dev-acceptance/gateway.mjs";
import { Unverified } from "../dev-acceptance/run.mjs";

const context = {
  id: "abcde123", generation: "12345678-1234-4000-8000-111111111111", commit: "a".repeat(40),
  organizationId: "11111111-1111-4000-8000-111111111111", title: "Dev acceptance",
  current: async () => {}, check: async (_name: string, _reason: string, probe: () => Promise<unknown>) => probe(),
};
const tester = "zeros-dev-tester-1";
function fixture() {
  const operator = vi.fn(async () => true);
  const call = vi.fn(async (_name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => ({
    state: "assigned", preview_id: args.preview_id, lease_generation: args.lease_generation, fixture: args.fixture,
    tester: { login: tester, id: 43 }, released_at: null,
  }));
  const gateway = fixtureGateway(call, operator);
  const desktop = {
    connectTester: vi.fn(async () => true), registrationReady: vi.fn(async () => true), providerReadiness: vi.fn(async () => true),
    createFixture: vi.fn(async () => ({ workspaceId: "aaaaaaaa-1234-4123-8123-012345678abc", repository: tester + "/zd-fixture-1" })),
  };
  const seed = () => gateway.seedSharedWorkspace({ ...context, desktop });
  return { operator, call, gateway, desktop, seed };
}

it("reuses the original grant operation only while running and requires a confirmed result", async () => {
  const { gateway, call } = fixture();
  call.mockImplementation(async (_, args) => ({
    preview_id: args.preview_id, operation_id: args.operation_id, fixture: args.fixture, grant: args.grant,
    state: call.mock.calls.length === 1 ? "running" : "applied",
  }));
  await gateway.grantPro(context);
  expect(call).toHaveBeenCalledTimes(2);
  const request = call.mock.calls[0]![1];
  expect(request).toEqual({ environment: "dev", grant: "pro", fixture: "a", preview_id: context.id,
    lease_generation: context.generation, operation_id: expect.stringMatching(/^[a-f0-9-]{36}$/) });
  expect(call.mock.calls[1]).toEqual(call.mock.calls[0]);
  call.mockResolvedValueOnce({ state: "applied", lease_generation: context.generation.slice(0, -1) + "2" });
  await expect(gateway.grantPro(context)).rejects.toThrow();
  call.mockResolvedValueOnce({ state: "queued" });
  await expect(gateway.grantPro(context)).rejects.toThrow(Unverified);
});

it("keeps the same operation while a Dev grant is running beyond twelve polls", async () => {
  const { call } = fixture();
  let now = 1;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  const pause = vi.fn(async (ms: number) => { now += ms; });
  try {
    const current = vi.fn(async () => {});
    call.mockImplementation(async (_, request) => ({
      ...request, state: call.mock.calls.length === 15 ? "applied" : "running", retry_after_seconds: 15,
    }));
    await fixtureGateway(call, undefined, pause).grantPro({ ...context, current });
    expect(call).toHaveBeenCalledTimes(15);
    expect(current).toHaveBeenCalledTimes(15);
    expect(pause).toHaveBeenCalledTimes(14);
    expect(new Set(call.mock.calls.map(([, request]) => request.operation_id))).toHaveLength(1);
  } finally { clock.mockRestore(); }
});

it("stops a running grant at the time budget or if the lease changes", async () => {
  const { call } = fixture();
  const pause = vi.fn(async () => {});
  call.mockImplementation(async (_, request) => ({ ...request, state: "running", retry_after_seconds: 15 }));
  const current = vi.fn(async (): Promise<void> => { throw new Unverified(); }).mockResolvedValueOnce(undefined);
  await expect(fixtureGateway(call, undefined, pause).grantPro({ ...context, current })).rejects.toThrow(Unverified);
  expect(call).toHaveBeenCalledOnce();
  expect(pause).toHaveBeenCalledOnce();
  call.mockClear();
  let now = 0;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    await expect(fixtureGateway(call, undefined, async (ms: number) => { now += ms; }).grantPro(context)).rejects.toThrow(Unverified);
    expect(now).toBe(720_000);
    expect(call).toHaveBeenCalledTimes(48);
  } finally { clock.mockRestore(); }
});

it("assigns the Dev tester to A and creates only through the desktop after consent and readiness", async () => {
  const { seed, operator, call, desktop } = fixture();
  await seed();
  expect(call.mock.calls[0]).toMatchObject(["zeros_dev_github_assign", { environment: "dev", fixture: "a",
    preview_id: context.id, lease_generation: context.generation, tester: "any" }, undefined]);
  expect(operator).toHaveBeenCalledWith(expect.objectContaining({ id: context.id, generation: context.generation,
    organizationId: context.organizationId, commit: context.commit }));
  expect(desktop.connectTester).toHaveBeenCalledOnce();
  expect(desktop.createFixture).toHaveBeenCalledOnce();
  expect(call).toHaveBeenCalledTimes(1);
  expect(desktop.connectTester).toHaveBeenCalledWith(context.organizationId, tester, context.id);
});

it.each([
  { state: "released" }, { tester: { login: tester, id: 0 } }, { tester }, { fixture: "b" },
  { lease_generation: undefined }, { preview_id: "00000000" }, { released_at: "2026-12-01T00:00:00Z" },
])("refuses stale or incomplete assignment %# before opening GitHub", async change => {
  const f = fixture();
  f.call.mockResolvedValueOnce({ state: "existing", tester: { login: tester, id: 42 }, fixture: "a",
    preview_id: context.id, lease_generation: context.generation, released_at: null, ...change });
  await expect(f.seed()).rejects.toThrow();
  expect(f.desktop.connectTester).not.toHaveBeenCalled();
});

it.each(["tester", "operator", "models", "broker"])("stops before Cloud creation on a missing or foreign %s", async missing => {
  const f = fixture();
  if (missing === "tester") f.call.mockResolvedValueOnce({ tester: "zeros-dev-tester-3" });
  if (missing === "operator") f.operator.mockResolvedValueOnce(false);
  if (missing === "models") f.desktop.providerReadiness.mockResolvedValueOnce(false);
  if (missing === "broker") f.desktop.connectTester.mockResolvedValueOnce(false);
  await expect(f.seed()).rejects.toThrow();
  expect(f.desktop.createFixture).not.toHaveBeenCalled();
});

async function renderer() {
  const seed = createRequire(import.meta.url)("../dev-acceptance/renderer-seed.cjs");
  const organizationId = context.organizationId;
  const api = "https://dev-api.zeros.build/p/zd-abcde123/123456781234";
  const email = "zd-test-1@zeros.build";
  const me = { user: { id: "owner", email }, capabilities: { pro: true },
    organizations: [{ id: organizationId, role: "owner", isPersonal: false, seat: "pro", workspaceCapabilities: { cloud: true } }] };
  const value = { email, organizationId, tester, baseBranch: "main", repositoryId: "42", generation: "b".repeat(64),
    selection: ["claude", "codex", "cursor"].map(provider => [provider, 1, 1, 1]), title: context.title, idempotencyKey: "22222222-2222-4222-8222-222222222222",
    models: { claude: "claude-haiku-4-5", codex: "gpt-6-luna", cursor: "default" } };
  const doc = { id: "aaaaaaaa-1234-4123-8123-012345678abc", organizationId, ownerUserId: me.user.id, name: value.title,
    repository: { forge: "github.com", owner: tester, name: "zd-fixture-1" }, placement: "cloud", status: "ready",
    github: { repositoryId: "42", branch: "zd-abcde123-" + "1".repeat(32), baseBranch: "main" }, sharing: { viewerRole: "creator" },
    capabilities: { promptOutbox: 1, canWrite: true, githubPullRequests: 1 } };
  const repo = { owner: tester, name: "zd-fixture-1", private: true, defaultBranch: "main", id: "42" };
  const status = { fixtureOnly: true, appAvailable: true, selectedMethod: "github-app", generation: "b".repeat(64),
    methods: { "github-app": { login: tester, health: "connected", configured: true } } };
  const connections = Object.entries(value.models).map(([provider, model]) => ({ provider, models: [model], revision: 1,
    credentialId: provider, allModels: true, connected: true, health: { status: "ready", credentialRevision: 1, materialVersion: 1 } }));
  const credentials = connections.map(c => ({ id: c.credentialId, kind: c.provider + "-api-key", revision: 1, revoked: false }));
  const create = vi.fn(async () => doc);
  const begin = vi.fn(async () => ({ url: "held-by-hook" }));
  const open = vi.fn(async () => {});
  const modules = {
    beginCloudGithubConnection: begin, shellOpenUrl: open,
    CONTROL_PLANE_URL: api, controlPlane: { me: async () => me }, getActiveTeamId: () => organizationId,
    readCloudGithubConnection: async () => status, readSelectedCloudRepositories: async () => ({ generation: status.generation,
      complete: true, nextPage: null, repositories: [repo] }), readCloudOrganizationConnections: async () => ({ connections, credentials }),
    createCloudWorkspaceWithPending: create, refreshCloudWorkspace: async () => doc,
    cloudWorkspaceKey: () => "cloud://org/selected",
  };
  const execute = new Function("load", "return (" + seed.toString().replaceAll("await import(", "await load(") + ")")(async () => modules);
  return { begin, open, create, doc, status, repo, me, connections, credentials, value, run: (action: string) => execute(action, value, api) };
}

it("creates through the owner desktop only for the private assigned repository and current approved models", async () => {
  const { create, doc, value, run } = await renderer();
  expect(await run("fixture-create")).toEqual({ workspaceId: doc.id });
  expect(create).toHaveBeenCalledWith({ organizationId: context.organizationId, name: context.title, repository: {
    owner: tester, name: "zd-fixture-1" }, baseBranch: "main", idempotencyKey: value.idempotencyKey }, "code");
  Object.assign(value, { workspaceId: doc.id });
  expect(await run("fixture-ready")).toMatchObject({ workspaceId: doc.id, repository: tester + "/zd-fixture-1", ...doc.github });
  doc.github.repositoryId = "43";
  expect(await run("fixture-ready")).toBeNull();
  doc.github.repositoryId = "42";
  doc.github.branch = "zd-foreign1-" + "a".repeat(32);
  expect(await run("fixture-ready")).toBeNull();
});

it.each(["member", "public", "foreign", "nonfixture", "disabled", "missing model"])("blocks %s before creation", async which => {
  const f = await renderer();
  if (which === "member") f.me.organizations[0]!.role = "member";
  if (which === "public") f.repo.private = false;
  if (which === "foreign") f.status.methods["github-app"].login = "zeros-dev-tester-2";
  if (which === "nonfixture") f.status.fixtureOnly = false;
  if (which === "disabled") f.me.organizations[0]!.workspaceCapabilities.cloud = false;
  if (which === "missing model") f.connections[1]!.models = [];
  expect(await f.run("fixture-create")).toBeNull();
  expect(f.create).not.toHaveBeenCalled();
});

function nativeFixture() {
  const workspaceId = "aaaaaaaa-1234-4123-8123-012345678abc";
  const repository = tester + "/zd-fixture-1";
  const start = new URL("https://github.com/login/oauth/authorize");
  start.search = new URLSearchParams({ login: tester, prompt: "select_account", client_id: "Iv23li5iwHG6KPy64fvh",
    redirect_uri: "https://dev-api.zeros.build/v1/github/oauth/callback", state: "zgf_" + "a".repeat(43),
    code_challenge: "b".repeat(43), code_challenge_method: "S256" }).toString();
  const responses: Record<string, unknown> = {
    "before-registration": true, "tester-start": true, "github-authorize": start.href, "tester-ready": { id: "42", generation: "b".repeat(64), baseBranch: "main" },
    "provider-ready": [[1, 1, 1], [1, 1, 1], [1, 1, 1]], "fixture-create": { workspaceId },
    "fixture-ready": { workspaceId, repository, branch: "zd-abcde123-" + "a".repeat(32), baseBranch: "main" },
  };
  const owner = vi.fn(async (action: string, _data: unknown) => responses[action]);
  const openGithub = vi.fn(async () => {});
  const desktop = fixtureDesktop({ owner, email: "zd-test-1@zeros.build", openGithub,
    poll: async (read: () => Promise<unknown>) => read() });
  const { gateway } = fixture();
  const seed = () => gateway.seedSharedWorkspace({ ...context, desktop });
  return { seed, openGithub, responses, owner, desktop, start };
}

it("binds tester login, private repository, model selection and workspace creation on the same desktop", async () => {
  const f = nativeFixture();
  const result = await f.seed();
  expect(result).toMatchObject(f.responses["fixture-ready"]!);
  expect(f.openGithub).toHaveBeenCalledOnce();
  expect(f.owner.mock.calls.map(([action]) => action)).toEqual(["tester-start", "github-authorize", "tester-ready",
    "before-registration", "provider-ready", "fixture-create", "fixture-ready"]);
  expect(f.owner.mock.calls[5]![1]).toMatchObject({ tester, repositoryId: "42", organizationId: context.organizationId,
    title: context.title, selection: f.responses["provider-ready"], models: result.models });
  await f.desktop.verifySelection(context.organizationId, "codex", result.models.codex);
  f.responses["provider-ready"] = [[2, 1, 1], [1, 1, 1], [1, 1, 1]];
  await expect(f.desktop.verifySelection(context.organizationId, "codex", result.models.codex)).rejects.toThrow();
});

it.each(["foreign login", "ambiguous state", "extra scope", "missing callback"])("never opens a broker with %s", async issue => {
  const f = nativeFixture();
  if (issue === "foreign login") f.start.searchParams.set("login", "zeros-dev-tester-2");
  if (issue === "ambiguous state") f.start.searchParams.append("state", "other");
  if (issue === "extra scope") f.start.searchParams.set("scope", "repo");
  if (issue === "missing callback") f.start.searchParams.delete("redirect_uri");
  f.responses["github-authorize"] = f.start.href;
  await expect(f.seed()).rejects.toThrow();
  expect(f.openGithub).not.toHaveBeenCalled();
});

it("does not retry an ambiguous workspace create", async () => {
  const f = nativeFixture();
  f.responses["fixture-create"] = null;
  await expect(f.seed()).rejects.toThrow();
  expect(f.owner.mock.calls.filter(([action]) => action === "fixture-create")).toHaveLength(1);
});

it("refreshes the exact shared workspace despite a changed title and refuses a held or read-only member", async () => {
  const { probe } = createRequire(import.meta.url)("../dev-acceptance/renderer-runtime.cjs");
  const { doc, value, me } = await renderer();
  const org = me.organizations[0]!;
  org.role = "member";
  doc.sharing.viewerRole = "member";
  const refresh = vi.fn(async () => ({ ...doc, title: "Chat title" }));
  const modules = { refreshTeams: async () => me, controlPlane: { me: async () => me },
    refreshCloudWorkspace: refresh, getActiveTeamId: () => org.id, cloudWorkspaceKey: () => "cloud://org/selected" };
  const execute = new Function("load", "return (" + probe.toString().replaceAll("await import(", "await load(") + ")")(async () => modules);
  const workspace = { ...value, workspaceId: doc.id, ...doc.github, viewerRole: "member", repository: tester + "/zd-fixture-1" };
  expect(await execute("workspace", workspace)).toBe("cloud://org/selected");
  expect(refresh).toHaveBeenCalledWith({ organizationId: org.id, workspaceId: doc.id }, "harness");
  doc.capabilities.canWrite = false;
  expect(await execute("workspace", workspace)).toBeFalsy();
  org.seat = "hold";
  expect(await execute("organization", { id: org.id, role: "member", email: value.email })).toBeFalsy();
});

it("refuses a substituted provider credential even at the same revision", async () => {
  const f = await renderer();
  f.value.selection = await f.run("provider-ready");
  expect(f.value.selection).toHaveLength(3);
  f.connections[0]!.credentialId = "different";
  f.credentials[0]!.id = "different";
  expect(await f.run("fixture-create")).toBeNull();
  expect(f.create).not.toHaveBeenCalled();
});

it("requires a clean organization before handing registration to the owner", async () => {
  const f = await renderer();
  expect(await f.run("before-registration")).toBeFalsy();
  f.connections.length = 0;
  f.credentials.length = 0;
  expect(await f.run("before-registration")).toBe(true);
});

it("starts the product GitHub connection only when the assigned account has no prior selection", async () => {
  const f = await renderer();
  expect(await f.run("tester-start")).toBeNull();
  expect(f.begin).not.toHaveBeenCalled();
  Object.assign(f.status, { selectedMethod: null });
  f.status.methods["github-app"].configured = false;
  expect(await f.run("tester-start")).toBe(true);
  expect(f.begin).toHaveBeenCalledWith(f.me.user.id, context.organizationId, f.status.generation);
  expect(f.open).toHaveBeenCalledWith("held-by-hook");
});
