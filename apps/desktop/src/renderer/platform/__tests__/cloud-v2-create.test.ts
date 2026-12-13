import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ generation: 0, session: vi.fn() }));
vi.mock("../../features/auth/auth-store", () => ({ getSession: state.session }));
vi.mock("../../features/team/team-store", () => ({ getOrganizationStoreGeneration: () => state.generation }));
vi.mock("../../features/team/control-plane", () => ({
  CONTROL_PLANE_URL: "https://api.example.test", ControlPlaneError: class extends Error {
    constructor(public status: number, public code: string, message: string) { super(message); }
  },
}));
import { createCloudWorkspaceDocument } from "../cloud-workspaces";
import { subscribeCloudPromptErasure } from "../cloud-prompt-erasure";
import { changeCloudV2Workspace, connectCloudV2Workspace, getCloudV2InstalledRepositories } from "../cloud-v2";

const organizationId = "11111111-1111-4111-8111-111111111111";
const session = { access_token: "synthetic-session", user: { sub: "provider-subject", accountId: "55555555-5555-4555-8555-555555555555" } };
function workspace(baseBranch: string) {
  return {
    id: "22222222-2222-4222-8222-222222222222", organizationId, creatorUserId: organizationId, name: "fixture",
    repository: "Example/Fixture", branch: "zeros/fixture-22222222", baseBranch, state: "creating", errorCode: null,
    createdAt: "2026-10-21T00:00:00.000Z", updatedAt: "2026-10-21T00:00:00.000Z", version: 2,
    capabilities: { design: false, browser: false, simulators: false, terminal: true, files: true, git: true, agents: ["codex"] },
  };
}
function body(fetch: { mock: { calls: unknown[][] } }, call = 0) {
  return JSON.parse((fetch.mock.calls[call]![1] as RequestInit).body as string) as Record<string, unknown>;
}
beforeEach(() => { state.generation = 0; state.session.mockReset().mockResolvedValue(session); });
afterEach(() => vi.unstubAllGlobals());

it.each([true, false])("negotiates explicit waking without changing the N-1 connect body (wake=%s)", async wake => {
  const target = { organizationId, workspaceId: workspace("main").id };
  const ticket = { url: `wss://api.example.test/v2/cloud/workspaces/${target.workspaceId}/bridge`,
    protocols: ["zeros.cloud.v2", `ticket.zw2c_${"a".repeat(43)}`], expiresAt: new Date(Date.now() + 60_000).toISOString() };
  const fetch = vi.fn(async (_url: string, _init?: RequestInit) => Response.json(ticket)); vi.stubGlobal("fetch", fetch);
  await expect(connectCloudV2Workspace(target, { wake })).resolves.toEqual(ticket);
  expect(fetch.mock.calls[0]![0]).toBe(`https://api.example.test/v1/cloud-v2/workspaces/${target.workspaceId}/connect?wakePolicy=explicit`);
  expect(body(fetch)).toEqual({ wake });
  // A workspace of several repositories opens only for a desktop that says it can.
  expect(new Headers((fetch.mock.calls[0]![1] as RequestInit).headers).get("x-zeros-client-features")).toBe("workspace-repositories-v1");
});

it("declares several repositories beside rollover on a rollover connect", async () => {
  const target = { organizationId, workspaceId: workspace("main").id };
  const ticket = { url: `wss://api.example.test/v2/cloud/workspaces/${target.workspaceId}/bridge`,
    protocols: ["zeros.cloud.v2", `ticket.zw2c_${"a".repeat(43)}`], expiresAt: new Date(Date.now() + 60_000).toISOString() };
  const fetch = vi.fn(async (_url: string, _init?: RequestInit) => Response.json(ticket)); vi.stubGlobal("fetch", fetch);
  await connectCloudV2Workspace(target, { wake: false, clientInstance: "33333333-3333-4333-8333-333333333333" });
  const headers = new Headers((fetch.mock.calls[0]![1] as RequestInit).headers);
  expect(headers.get("x-zeros-client-features")!.split(",").sort()).toEqual(["client-token-rollover-v1", "workspace-repositories-v1"]);
  expect(headers.get("x-zeros-client-instance")).toBe("33333333-3333-4333-8333-333333333333");
});

it("forwards ticket cancellation to the account fetch", async () => {
  const controller = new AbortController();
  let started!: (signal: AbortSignal) => void;
  const fetching = new Promise<AbortSignal>(resolve => { started = resolve; });
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    const signal = init.signal!;
    started(signal);
    return new Promise<Response>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  }));
  const request = connectCloudV2Workspace({ organizationId, workspaceId: workspace("main").id }, { wake: true, signal: controller.signal });
  const result = request.catch(error => error);
  const signal = await fetching;
  controller.abort();
  expect(signal.aborted).toBe(true);
  expect(await result).toMatchObject({ name: "AbortError" });
});

describe("cloud v2 create", () => {
  it.each([
    [404, "repository_branch_not_found", "Branch missing/topic does not exist in Example/Fixture."],
    [409, "cloud_computer_rebuild_required", "Rebuild the Cloud Computer in Settings → Cloud Computer before creating a workspace."],
    [409, "cloud_computer_rebuild_required", "Ask an organization admin to rebuild the Cloud Computer in Settings → Cloud Computer before creating a workspace."],
  ] as const)("preserves the server's %s %s message for the existing Create error surface", async (status, code, message) => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: { code, message } }, { status })));
    await expect(createCloudWorkspaceDocument({ organizationId, idempotencyKey: "rejected-intent",
      repository: { owner: "Example", name: "Fixture" }, baseBranch: "missing/topic" })).rejects.toMatchObject({ status, code, message });
  });
  it("hands the create's one submodules message to its caller, never sending the callback", async () => {
    const notice = "Some submodules weren't fetched: secret (no access).";
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ workspace: workspace("main"), submoduleNotice: notice }, { status: 201 }));
    vi.stubGlobal("fetch", fetch);
    const onNotice = vi.fn();
    await createCloudWorkspaceDocument({ organizationId, idempotencyKey: "create-notice", repository: { owner: "Example", name: "Fixture" }, onNotice });
    expect(onNotice).toHaveBeenCalledExactlyOnceWith(notice);
    expect(body(fetch)).toEqual({ organizationId, repository: "Example/Fixture" });
    // None from an older server, or with nothing skipped.
    fetch.mockImplementation(async () => Response.json({ workspace: workspace("main") }, { status: 201 }));
    await createCloudWorkspaceDocument({ organizationId, idempotencyKey: "create-quiet", repository: { owner: "Example", name: "Fixture" }, onNotice });
    expect(onNotice).toHaveBeenCalledTimes(1);
  });
  // The worker prepends origin/; a full refs/heads/ name cannot work here.
  it("sends the repository slug and a plain base branch with the caller's idempotency key", async () => {
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ workspace: workspace("feature/ui") }, { status: 201 }));
    vi.stubGlobal("fetch", fetch);
    const document = await createCloudWorkspaceDocument({ organizationId, idempotencyKey: "create-intent-1",
      repository: { owner: "Example", name: "Fixture" }, baseBranch: "feature/ui" });
    expect(fetch.mock.calls[0]![0]).toBe("https://api.example.test/v1/cloud-v2/workspaces");
    expect(body(fetch)).toEqual({ organizationId, repository: "Example/Fixture", baseBranch: "feature/ui" });
    expect((fetch.mock.calls[0]![1] as RequestInit).headers).toMatchObject({ "idempotency-key": "create-intent-1" });
    expect(document.repository).toMatchObject({ owner: "Example", name: "Fixture", revision: "feature/ui" });
  });
  it("sends a continued source branch and its target, refusing an unusable source before any request", async () => {
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ workspace: workspace("release") }, { status: 201 }));
    vi.stubGlobal("fetch", fetch);
    await createCloudWorkspaceDocument({ organizationId, idempotencyKey: "create-source",
      repository: { owner: "Example", name: "Fixture" }, sourceBranch: "fix/login", baseBranch: "release" });
    expect(body(fetch)).toEqual({ organizationId, repository: "Example/Fixture", sourceBranch: "fix/login", baseBranch: "release" });
    await expect(createCloudWorkspaceDocument({ organizationId, idempotencyKey: "create-source-bad",
      repository: { owner: "Example", name: "Fixture" }, sourceBranch: "refs/pull/7/head" })).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("asks a control plane that predates sourceBranch the previous way", async () => {
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => fetch.mock.calls.length === 1
      ? Response.json({ error: { code: "invalid_request", message: "Invalid cloud workspace request" } }, { status: 400 })
      : Response.json({ workspace: workspace("fix/login") }, { status: 201 }));
    vi.stubGlobal("fetch", fetch);
    await createCloudWorkspaceDocument({ organizationId, idempotencyKey: "create-source",
      repository: { owner: "Example", name: "Fixture" }, sourceBranch: "fix/login", baseBranch: "release" });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(body(fetch, 1)).toEqual({ organizationId, repository: "Example/Fixture", baseBranch: "fix/login" });
    expect((fetch.mock.calls[1]![1] as RequestInit).headers).toMatchObject({ "idempotency-key": "create-source:previous" });
    // Any other refusal is the answer.
    const refused = vi.fn(async (_url: string, _init?: RequestInit) =>
      Response.json({ error: { code: "repository_branch_not_found", message: "Branch fix/gone does not exist" } }, { status: 404 }));
    vi.stubGlobal("fetch", refused);
    await expect(createCloudWorkspaceDocument({ organizationId, idempotencyKey: "create-gone",
      repository: { owner: "Example", name: "Fixture" }, sourceBranch: "fix/gone" })).rejects.toThrow("does not exist");
    expect(refused).toHaveBeenCalledTimes(1);
  });
  it("sends the creator's branch prefix, empty for none", async () => {
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ workspace: workspace("main") }, { status: 201 }));
    vi.stubGlobal("fetch", fetch);
    await createCloudWorkspaceDocument({ organizationId, idempotencyKey: "create-prefix", repository: { owner: "Example", name: "Fixture" },
      sourceBranch: "main", branchPrefix: "jordan" });
    expect(body(fetch)).toEqual({ organizationId, repository: "Example/Fixture", sourceBranch: "main", branchPrefix: "jordan" });
    await createCloudWorkspaceDocument({ organizationId, idempotencyKey: "create-none", repository: { owner: "Example", name: "Fixture" }, branchPrefix: null });
    expect(body(fetch, 1)).toEqual({ organizationId, repository: "Example/Fixture", branchPrefix: "" });
  });
  it("asks a control plane that predates branchPrefix without it, then without sourceBranch", async () => {
    const older = Response.json.bind(Response, { error: { code: "invalid_request", message: "Invalid cloud workspace request" } }, { status: 400 });
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => fetch.mock.calls.length === 1 ? older()
      : Response.json({ workspace: workspace("main") }, { status: 201 }));
    vi.stubGlobal("fetch", fetch);
    await createCloudWorkspaceDocument({ organizationId, idempotencyKey: "create-prefix", repository: { owner: "Example", name: "Fixture" },
      sourceBranch: "main", branchPrefix: "jordan" });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(body(fetch, 1)).toEqual({ organizationId, repository: "Example/Fixture", sourceBranch: "main" });
    expect((fetch.mock.calls[1]![1] as RequestInit).headers).toMatchObject({ "idempotency-key": "create-prefix:unprefixed" });
    // A control plane that predates both.
    const oldest = vi.fn(async (_url: string, _init?: RequestInit) => oldest.mock.calls.length < 3 ? older()
      : Response.json({ workspace: workspace("main") }, { status: 201 }));
    vi.stubGlobal("fetch", oldest);
    await createCloudWorkspaceDocument({ organizationId, idempotencyKey: "create-oldest", repository: { owner: "Example", name: "Fixture" },
      sourceBranch: "main", branchPrefix: "jordan" });
    expect(oldest).toHaveBeenCalledTimes(3);
    expect(body(oldest, 2)).toEqual({ organizationId, repository: "Example/Fixture", baseBranch: "main" });
    expect((oldest.mock.calls[2]![1] as RequestInit).headers).toMatchObject({ "idempotency-key": "create-oldest:unprefixed:previous" });
    // Any other refusal is the answer.
    const refused = vi.fn(async (_url: string, _init?: RequestInit) =>
      Response.json({ error: { code: "repository_branch_not_found", message: "Branch main does not exist" } }, { status: 404 }));
    vi.stubGlobal("fetch", refused);
    await expect(createCloudWorkspaceDocument({ organizationId, idempotencyKey: "create-gone", repository: { owner: "Example", name: "Fixture" },
      branchPrefix: "jordan" })).rejects.toThrow("does not exist");
    expect(refused).toHaveBeenCalledTimes(1);
  });
  it("omits the base branch so the server applies the Cloud Computer's branch", async () => {
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ workspace: workspace("trunk") }, { status: 201 }));
    vi.stubGlobal("fetch", fetch);
    await createCloudWorkspaceDocument({ organizationId, idempotencyKey: "create-intent-2", name: "Named",
      repository: { owner: "Example", name: "Fixture" } });
    expect(body(fetch)).toEqual({ organizationId, repository: "Example/Fixture", name: "Named" });
  });
  it.each(["refs/heads/main", "refs/pull/7/head", "-main", "a..b"])("refuses the unusable base %s before any request", async baseBranch => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await expect(createCloudWorkspaceDocument({ organizationId, idempotencyKey: "create-intent-3",
      repository: { owner: "Example", name: "Fixture" }, baseBranch })).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("Cloud Computer repositories for members", () => {
  it("reads the member route and keys each repository by its lowercase slug", async () => {
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ repositories: [
      { repository: "Example/Fixture", defaultBranch: "trunk" },
      { repository: "example/other", defaultBranch: null },
    ] }));
    vi.stubGlobal("fetch", fetch);
    expect(await getCloudV2InstalledRepositories(organizationId)).toEqual([
      { id: "example/fixture", owner: "Example", name: "Fixture", defaultBranch: "trunk" },
      { id: "example/other", owner: "example", name: "other", defaultBranch: null },
    ]);
    expect(fetch.mock.calls[0]![0]).toBe(`https://api.example.test/v1/cloud-v2/organizations/${organizationId}/computer/repositories`);
    expect(fetch.mock.calls[0]![1]).toMatchObject({ method: "GET" });
  });
  it("reports an organization without a live build as null", async () => {
    vi.stubGlobal("fetch", vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ repositories: null })));
    expect(await getCloudV2InstalledRepositories(organizationId)).toBeNull();
  });
});

it("erases private prompts only after an exact successful workspace deletion, never on Stop or a failed delete", async () => {
  const row = workspace("main"), target = { organizationId, workspaceId: row.id }, erased = vi.fn(), unsub = subscribeCloudPromptErasure(erased);
  const fetch = vi.fn(async () => Response.json({ workspace: row })); vi.stubGlobal("fetch", fetch);
  try {
    await changeCloudV2Workspace(target, "stop"); expect(erased).not.toHaveBeenCalled();
    fetch.mockRejectedValueOnce(new Error("offline"));
    await expect(changeCloudV2Workspace(target, "delete")).rejects.toThrow(); expect(erased).not.toHaveBeenCalled();
    fetch.mockResolvedValueOnce(Response.json({ workspace: { ...row, organizationId: "33333333-3333-4333-8333-333333333333" } }));
    await expect(changeCloudV2Workspace(target, "delete")).rejects.toThrow(/identity/); expect(erased).not.toHaveBeenCalled();
    await changeCloudV2Workspace(target, "delete"); expect(erased).toHaveBeenCalledExactlyOnceWith(target);
  } finally { unsub(); }
});
