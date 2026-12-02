import { afterEach, expect, it, vi } from "vitest";
import { WorkspaceRuntimeClient, type CloudPeer } from "../workspace-runtime-client";
import type { CloudWorkspaceTarget } from "../cloud-workspace-key";
import { ControlPlaneError } from "../../../features/team/control-plane";

const target: CloudWorkspaceTarget = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "33333333-2222-4222-8222-222222222222" };
const clients: WorkspaceRuntimeClient[] = [];
afterEach(() => { for (const client of clients.splice(0)) client.dispose(); vi.useRealTimers(); });

it("does not ask for another connection to a workspace the control plane says is not running, for 30 s or until it wakes", async () => {
  vi.useFakeTimers();
  const refused = () => new ControlPlaneError(409, "cloud_workspace_not_running", "This cloud workspace is not ready for a connection");
  const open = vi.fn(async (_target: CloudWorkspaceTarget, _options?: { wake?: boolean }): Promise<CloudPeer> => { throw refused(); });
  const notRunning = vi.fn();
  const client = new WorkspaceRuntimeClient({ open, workspaces: () => [], canAccess: () => true, notRunning });
  clients.push(client);
  // A stale catalog still says running: background reads (history, Git, files, PR) each ask for the workspace.
  for (let index = 0; index < 5; index++) await expect(client.warmWorkspace(target)).rejects.toMatchObject({ code: "cloud_workspace_not_running" });
  expect(open).toHaveBeenCalledTimes(1);
  // The catalog is asked to re-read this workspace once, so it learns the VM stopped.
  expect(notRunning).toHaveBeenCalledOnce();
  expect(notRunning).toHaveBeenCalledWith(target);
  // Opening the workspace (a wake) is never held back.
  await expect(client.openWorkspace(target)).rejects.toBeDefined();
  expect(open).toHaveBeenCalledTimes(2);
  expect(open.mock.calls[1]![1]).toMatchObject({ wake: true });
  // After the hold, a background read may ask again.
  await vi.advanceTimersByTimeAsync(30_000);
  await expect(client.warmWorkspace(target)).rejects.toBeDefined();
  expect(open).toHaveBeenCalledTimes(3);
});

it("stops holding the refusal once the workspace row changes, such as another Mac waking it", async () => {
  const refused = () => new ControlPlaneError(409, "cloud_workspace_not_running", "This cloud workspace is not ready for a connection");
  const open = vi.fn(async (_target: CloudWorkspaceTarget, _options?: { wake?: boolean }): Promise<CloudPeer> => { throw refused(); });
  let revision = "7:ready";
  const client = new WorkspaceRuntimeClient({ open, workspaces: () => [], canAccess: () => true, revision: () => revision });
  clients.push(client);
  await expect(client.warmWorkspace(target)).rejects.toBeDefined();
  await expect(client.warmWorkspace(target)).rejects.toBeDefined();
  expect(open).toHaveBeenCalledTimes(1);
  // The other Mac's wake publishes a newer row: the next background read connects.
  revision = "9:ready";
  await expect(client.warmWorkspace(target)).rejects.toBeDefined();
  expect(open).toHaveBeenCalledTimes(2);
});

it("does not hold a refusal that arrives after a newer row, such as another Mac's wake", async () => {
  let revision = "7:ready";
  const open = vi.fn(async (_target: CloudWorkspaceTarget, _options?: { wake?: boolean }): Promise<CloudPeer> => {
    // The other Mac's wake publishes a newer row while this refusal is on its way.
    revision = "9:ready";
    throw new ControlPlaneError(409, "cloud_workspace_not_running", "This cloud workspace is not ready for a connection");
  });
  const notRunning = vi.fn();
  const client = new WorkspaceRuntimeClient({ open, workspaces: () => [], canAccess: () => true, revision: () => revision, notRunning });
  clients.push(client);
  await expect(client.warmWorkspace(target)).rejects.toBeDefined();
  expect(notRunning).not.toHaveBeenCalled();
  // The next background read connects instead of reusing the stale refusal.
  await expect(client.warmWorkspace(target)).rejects.toBeDefined();
  expect(open).toHaveBeenCalledTimes(2);
});
