import { afterEach, beforeEach, expect, it, vi } from "vitest";
const harness = vi.hoisted(() => ({
 effects: [] as Array<() => void | (() => void)>,
 cloudComplete: false,
 cloudRows: [] as unknown[],
}));
// These tests drive cache subscriptions outside React. Presentation recovery
// is exercised with mounted readers in read-recovery.test.ts.
vi.mock("../../platform/bridge/use-bridge", () => ({ useBridgeStatus: () => "connected" }));
vi.mock("../use-read-recovery", () => ({
  useReadRecovery: (_key: string, read: { error: Error | null; pending: boolean }) => read,
}));
vi.mock("../../platform/cloud-workspaces", async original => ({
 ...(await original<typeof import("../../platform/cloud-workspaces")>()),
 listCloudWorkspaceCatalogSnapshot: async () => ({
  workspaces: harness.cloudRows as never,
  catalogVersion: null,
  complete: harness.cloudComplete,
 }),
}));
vi.mock("react", async original => ({ ...(await original<typeof import("react")>()),
 useEffect: (effect: () => void | (() => void)) => harness.effects.push(effect),
 useCallback: (fn: unknown) => fn, useMemo: (fn: () => unknown) => fn(), useRef: (current: unknown) => ({ current }),
 useSyncExternalStore: (_subscribe: unknown, get: () => unknown) => get(),
}));
import { useArchivedWorkspaces, commitWorkspaceArchived, commitWorkspaceRestored, notifyWorkspacesChanged } from "@/renderer/state/use-projects";
import { RuntimeClient } from "@/renderer/platform/bridge/ws-client";
import { WorkspaceRuntimeClient } from "@/renderer/platform/bridge/workspace-runtime-client";
import { setActiveBridge } from "@/renderer/platform/bridge/active-bridge";
import type { Workspace } from "@/renderer/platform/git";
import { cloudWorkspaceKey } from "@/renderer/platform/bridge/cloud-workspace-key";
import { clearCloudWorkspaceCatalog, cloudWorkspaceCatalogConfirmed, refreshCloudWorkspaceCatalog } from "../cloud-workspace-catalog";
const flush = () => new Promise(resolve => setTimeout(resolve, 0));
type ArchiveRead = ReturnType<typeof useArchivedWorkspaces> & {
 localComplete: boolean;
 cloudComplete: boolean;
};
const useArchiveSnapshot = (repoSlug: string) => useArchivedWorkspaces(repoSlug) as ArchiveRead;
beforeEach(() => { harness.cloudComplete = false; harness.cloudRows.length = 0; });
afterEach(() => { setActiveBridge(null); vi.restoreAllMocks(); harness.effects.length = 0; clearCloudWorkspaceCatalog(); });
it.each([false, true])("a failed archive refresh cannot put a confirmed-restored Local workspace back in Archived (cloud: %s)", async mixed => {
 const row = { id: "v1b-archived", repoSlug: "v1b-archive-retention", path: "/v1b-archived", archivedAt: 1 } as Workspace;
 const key = cloudWorkspaceKey({ organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" });
 const cloud = { ...row, id: key, repoSlug: key, path: key };
 const cloudRows = mixed ? [cloud] : [];
 const request = vi.spyOn(RuntimeClient.prototype, "request").mockResolvedValue({ type: "WORKSPACE_RESPONSE", result: { workspaces: [row] } } as never);
 const bridge = new WorkspaceRuntimeClient({ open: vi.fn(), workspaces: () => cloudRows });
 const inbound = bridge as unknown as { setStatus: (status: string) => void; handleIncoming: (message: unknown) => void };
 inbound.setStatus("connected"); setActiveBridge(bridge);
 useArchivedWorkspaces();
 const cleanups = harness.effects.splice(0).map(effect => effect());
 try {
  notifyWorkspacesChanged(row.repoSlug);
  await flush(); expect(useArchivedWorkspaces().workspaces).toEqual([row, ...cloudRows]);
  commitWorkspaceRestored({ ...row, archivedAt: null });
  expect(useArchivedWorkspaces().workspaces).toEqual(cloudRows);
  request.mockRejectedValueOnce(new Error("Local list temporarily unavailable"));
  inbound.handleIncoming({ type: "DB_CHANGED", kinds: ["workspaces"], workspaceIds: [row.id] });
  notifyWorkspacesChanged(row.repoSlug);
  await flush(); await flush();
  expect(useArchivedWorkspaces().workspaces).toEqual(cloudRows);
 } finally { for (const off of cleanups) off?.(); bridge.dispose(); }
});

it("keeps an empty organization Archive incomplete until Cloud archives arrive", async () => {
 const repoSlug = "v1b-archive-completeness";
 const key = cloudWorkspaceKey({ organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" });
 const cloud = { id: key, repoSlug, path: key, archivedAt: 10 } as Workspace;
 const cloudRows: Workspace[] = [];
 let cloudConfirmed = false;
 const request = vi.spyOn(RuntimeClient.prototype, "request").mockResolvedValue({
  type: "WORKSPACE_RESPONSE", result: { workspaces: [] },
 } as never);
 const bridge = new WorkspaceRuntimeClient({ open: vi.fn(), workspaces: () => cloudRows as never, workspacesConfirmed: () => cloudConfirmed });
 const inbound = bridge as unknown as { setStatus: (status: string) => void };
 inbound.setStatus("connected"); setActiveBridge(bridge);
  useArchiveSnapshot(repoSlug);
 const cleanups = harness.effects.splice(0).map(effect => effect());
 try {
  await vi.waitFor(() => expect(request).toHaveBeenCalled());
  await flush();
  const partial = useArchiveSnapshot(repoSlug);
  expect(partial.workspaces).toEqual([]);
  expect(partial.localComplete).toBe(true);
  expect(partial.cloudComplete).toBe(false);

  cloudRows.push(cloud);
  cloudConfirmed = true;
  notifyWorkspacesChanged(repoSlug);
  await vi.waitFor(() => expect(useArchiveSnapshot(repoSlug).workspaces).toEqual([cloud]));
  expect(useArchiveSnapshot(repoSlug).cloudComplete).toBe(true);
 } finally { for (const off of cleanups) off?.(); bridge.dispose(); }
});

it("re-reads an empty archive when Cloud confirms without changing rows", async () => {
 const repoSlug = "v1b-archive-cloud-confirmation";
 const request = vi.spyOn(RuntimeClient.prototype, "request").mockResolvedValue({
  type: "WORKSPACE_RESPONSE", result: { workspaces: [] },
 } as never);
 const bridge = new WorkspaceRuntimeClient({
  open: vi.fn(),
  workspaces: () => [],
  workspacesConfirmed: cloudWorkspaceCatalogConfirmed,
 });
 const inbound = bridge as unknown as { setStatus: (status: string) => void };
 inbound.setStatus("connected"); setActiveBridge(bridge);
 useArchiveSnapshot(repoSlug);
 const cleanups = harness.effects.splice(0).map(effect => effect());
 try {
  await vi.waitFor(() => expect(useArchiveSnapshot(repoSlug).localComplete).toBe(true));
  expect(useArchiveSnapshot(repoSlug).cloudComplete).toBe(false);

  harness.cloudComplete = true;
  await refreshCloudWorkspaceCatalog();

  await vi.waitFor(() => expect(useArchiveSnapshot(repoSlug).cloudComplete).toBe(true));
  expect(request).toHaveBeenCalledTimes(2);
  expect(harness.cloudRows).toEqual([]);
 } finally { for (const off of cleanups) off?.(); bridge.dispose(); }
});

it("retains confirmed Local rows when a late empty read loses to a confirmed archive mutation", async () => {
 const repoSlug = "v1b-archive-retention-race";
 const first = { id: "race-first", repoSlug, path: "/race-first", archivedAt: 10 } as Workspace;
 const archived = { id: "race-next", repoSlug, path: "/race-next", archivedAt: 20 } as Workspace;
 const request = vi.spyOn(RuntimeClient.prototype, "request").mockResolvedValue({
  type: "WORKSPACE_RESPONSE", result: { workspaces: [first] },
 } as never);
 const bridge = new WorkspaceRuntimeClient({ open: vi.fn(), workspaces: () => [], workspacesConfirmed: () => false });
 const inbound = bridge as unknown as { setStatus: (status: string) => void };
 inbound.setStatus("connected"); setActiveBridge(bridge);
  useArchiveSnapshot(repoSlug);
 const cleanups = harness.effects.splice(0).map(effect => effect());
 try {
  await vi.waitFor(() => expect(useArchiveSnapshot(repoSlug).workspaces).toEqual([first]));
  let finishRead!: (value: unknown) => void;
  request.mockReturnValueOnce(new Promise(resolve => { finishRead = resolve; }) as never);
  notifyWorkspacesChanged(repoSlug);
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
  expect(useArchiveSnapshot(repoSlug).workspaces).toEqual([first]);

  commitWorkspaceArchived(archived);
  expect(useArchiveSnapshot(repoSlug).workspaces).toEqual([archived, first]);
  finishRead({ type: "WORKSPACE_RESPONSE", result: { workspaces: [] } });
  await vi.waitFor(() => expect(useArchiveSnapshot(repoSlug).workspaces).toEqual([archived, first]));
  expect(useArchiveSnapshot(repoSlug).localComplete).toBe(true);
 } finally { for (const off of cleanups) off?.(); bridge.dispose(); }
});
