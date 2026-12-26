import { beforeEach, expect, it, vi } from "vitest";

// Worker readiness must refresh the catalog even when a hidden window is not polling.
const mocks = vi.hoisted(() => ({
  status: "waking",
  document: {} as Record<string, unknown>,
  refresh: vi.fn(async () => ({})),
  connect: vi.fn(async () => ({ url: "wss://relay.example.test/v2", protocols: ["zeros.cloud.v2"], expiresAt: new Date(Date.now() + 60_000).toISOString() })),
}));
vi.mock("../../cloud-v2", () => ({ connectCloudV2Workspace: mocks.connect, cloudV2CheckoutPath: () => "" }));
vi.mock("../../../state/cloud-workspace-catalog", () => ({
  acceptCloudEngineWorkspace: vi.fn(),
  cloudCatalogGeneration: () => 1,
  cloudWorkspaceOwnerGeneration: () => 1,
  cloudWorkspaceStopVersion: () => 0,
  subscribeCloudWorkspaces: () => () => {},
  cloudWorkspaceDocument: () => ({ ...mocks.document, status: mocks.status, capabilities: { canWrite: true }, deletedAt: null, error: null }),
  canReadCloudWorkspace: () => true,
  cloudWorkspaceLifecycleTask: () => undefined,
  isCloudWorkspaceLifecyclePending: (doc: { status: string; error: unknown } | undefined) =>
    !!doc && !doc.error && ["stopping", "waking", "provisioning", "setting_up"].includes(doc.status),
  refreshCloudWorkspace: mocks.refresh,
}));
vi.mock("../ws-client", () => ({
  RuntimeClient: class {
    status = "connected"; lastRejection = undefined;
    connect() { return Promise.resolve(); }
    onStatusChange() { return () => {}; }
    dispose() {}
  },
}));
vi.mock("../workspace-bridge", () => ({
  bridgeWorkspaceList: async () => [{ id: "22222222-2222-4222-8222-222222222222", path: "/home/user/two/api" }],
}));

import { openCloudV2Runtime } from "../open-cloud-v2-runtime";

const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };
const several = { root: "/home/user/two", repositories: [{ repository: "o/api", checkoutPath: "/home/user/two/api" }, { repository: "o/web", checkoutPath: "/home/user/two/web" }] };
beforeEach(() => { mocks.refresh.mockReset().mockResolvedValue({}); mocks.connect.mockClear(); mocks.document = {}; });

it.each(["waking", "provisioning"])("confirms a %s workspace as soon as its worker answers", async status => {
  mocks.status = status;
  const peer = await openCloudV2Runtime(target, { wake: true });
  expect(mocks.refresh).toHaveBeenCalledExactlyOnceWith(target, "runtime_open");
  peer.release();
});

it("does not re-read a workspace the catalog already shows as running", async () => {
  mocks.status = "ready";
  const peer = await openCloudV2Runtime(target, { wake: true });
  expect(mocks.refresh).not.toHaveBeenCalled();
  peer.release();
});

it("roots a new workspace of several repositories at its project folder, though Create's answer didn't name them", async () => {
  mocks.status = "provisioning";
  mocks.refresh.mockImplementation(async () => { await new Promise(resolve => setTimeout(resolve, 20)); mocks.document = several; return {}; });
  const peer = await openCloudV2Runtime(target, { wake: true });
  expect(peer.scope.root).toBe("/home/user/two");
  peer.release();
});

it("opens at the confirmed checkout when that read fails", async () => {
  mocks.status = "provisioning";
  mocks.refresh.mockRejectedValue(new Error("offline"));
  const peer = await openCloudV2Runtime(target, { wake: true });
  expect(peer.scope.root).toBe("/home/user/two/api");
  peer.release();
});

it.each([["waking", {}], ["provisioning", several]])("doesn't wait for the read when a %s workspace is known already", async (status, document) => {
  mocks.status = status; mocks.document = document;
  mocks.refresh.mockReturnValue(new Promise(() => {}));
  const peer = await openCloudV2Runtime(target, { wake: true });
  expect(peer.scope.root).toBe("root" in document ? "/home/user/two" : "/home/user/two/api");
  peer.release();
});
