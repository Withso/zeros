// A send during an idle stop's final capture (status "stopping", no Stop asked on this Mac): the real workspace client
// over the real cloud open, with the catalog and the connect request faked.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ControlPlaneError } from "../../../features/team/control-plane";

const mocks = vi.hoisted(() => ({
  status: "stopping",
  listeners: new Set<() => void>(),
  connects: [] as boolean[],
}));
vi.mock("../../cloud-v2", () => ({
  connectCloudV2Workspace: vi.fn(async (_target: unknown, options: { wake: boolean }) => {
    mocks.connects.push(options.wake);
    // The control plane refuses every connection while the VM stops (wakePolicy=explicit).
    if (mocks.status === "stopping")
      throw new ControlPlaneError(409, "cloud_workspace_not_running", "This cloud workspace is not ready for a connection");
    throw new Error(options.wake ? "asked to wake" : "asked to attach");
  }),
}));
vi.mock("../../../state/cloud-workspace-catalog", () => ({
  acceptCloudEngineWorkspace: vi.fn(),
  cloudCatalogGeneration: () => 1,
  cloudWorkspaceOwnerGeneration: () => 1,
  cloudWorkspaceStopVersion: () => 0,
  subscribeCloudWorkspaces: (listener: () => void) => { mocks.listeners.add(listener); return () => mocks.listeners.delete(listener); },
  isCloudWorkspaceLifecyclePending: (doc: { status: string } | undefined) => ["stopping", "waking", "provisioning", "setting_up"].includes(doc?.status ?? ""),
  cloudWorkspaceDocument: () => ({ status: mocks.status, capabilities: { canWrite: true }, deletedAt: null }),
  canReadCloudWorkspace: () => true,
  refreshCloudWorkspace: vi.fn(async () => {}),
  cloudWorkspaceLifecycleTask: () => undefined,
}));

import { WorkspaceRuntimeClient } from "../workspace-runtime-client";
import { openCloudV2Runtime } from "../open-cloud-v2-runtime";

const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };
const clients: WorkspaceRuntimeClient[] = [];
const publish = (status: string) => { mocks.status = status; for (const listener of [...mocks.listeners]) listener(); };
const settle = () => new Promise(resolve => setTimeout(resolve, 0));
const outcome = (promise: Promise<unknown>) => promise.then(() => "opened", (error: Error) => error.message);
const client = () => {
  const created = new WorkspaceRuntimeClient({ open: openCloudV2Runtime, workspaces: () => [], canAccess: () => true });
  clients.push(created);
  return created;
};

beforeEach(() => { mocks.status = "stopping"; mocks.listeners.clear(); mocks.connects.length = 0; });
afterEach(() => { for (const created of clients.splice(0)) created.dispose(); });

it("a send waits for an idle stop to finish, then wakes the workspace", async () => {
  const send = outcome(client().openWorkspace(target));
  await settle();
  // Before: the send failed at once ("not available for new work") with no request.
  expect(mocks.connects).toEqual([]);
  publish("stopped");
  expect(await send).toBe("asked to wake");
  expect(mocks.connects).toEqual([true]);
});

it("a send that joins a waiting background open waits for the stop too; the background open fails locally", async () => {
  const workspaces = client();
  const background = outcome(workspaces.warmWorkspace(target));
  await settle();
  const send = outcome(workspaces.openWorkspace(target));
  await settle();
  // Before: the join made the background open dial; it and its readers got the 409 (and a 30 s hold), then the send
  // failed ("not available for new work").
  expect(mocks.connects).toEqual([]);
  publish("stopped");
  expect(await background).toBe("The cloud workspace is stopped");
  expect(await send).toBe("asked to wake");
  expect(mocks.connects).toEqual([true]);
});
