import { afterEach, expect, it, vi } from "vitest";
const catalog = vi.hoisted(() => ({ confirmed: false, docs: [] as Array<{ organizationId: string; id: string; status: string }>,
  changed: new Set<() => void>(), refreshed: new Set<(organizations?: ReadonlySet<string>, confirmed?: boolean) => void>() }));
vi.mock("../cloud-workspace-catalog", () => ({
  canReadCloudWorkspace: () => true, getCloudWorkspaceDocuments: () => catalog.docs,
  cloudWorkspaceCatalogConfirmed: () => catalog.confirmed,
  subscribeCloudWorkspaces: (listener: () => void) => { catalog.changed.add(listener); return () => catalog.changed.delete(listener); },
  subscribeCloudWorkspaceRefresh: (listener: (organizations?: ReadonlySet<string>, confirmed?: boolean) => void) => {
    catalog.refreshed.add(listener); return () => catalog.refreshed.delete(listener);
  },
}));
import { startAccountStream } from "../cloud-account-stream";

const ORG = "11111111-1111-4111-8111-111111111111", W = "22222222-2222-4222-8222-222222222222";
let stop: (() => void) | undefined;
afterEach(() => { stop?.(); stop = undefined; vi.useRealTimers(); catalog.confirmed = false; catalog.docs = []; catalog.changed.clear(); catalog.refreshed.clear(); });

// Main waits for a renderer's first follow set before it proves a chat current (#1730). On a relaunch the catalog starts
// empty and fills from its first list read: an empty set sent before then would tell main to prove nothing.
it("sends no follow set until the catalog is confirmed, then the confirmed set", async () => {
  vi.useFakeTimers();
  const follow = vi.fn(async () => true);
  stop = startAccountStream({ listen: async () => () => {}, follow, state: async () => null as never, behind: async () => false });
  await vi.advanceTimersByTimeAsync(5_000);
  expect(follow).not.toHaveBeenCalled();
  catalog.docs = [{ organizationId: ORG, id: W, status: "stopped" }];
  catalog.confirmed = true;
  for (const listener of catalog.changed) listener();
  for (const listener of catalog.refreshed) listener(undefined, true);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(follow).toHaveBeenCalledTimes(1);
  expect(follow).toHaveBeenCalledWith([{ organizationId: ORG, workspaceId: W }]);
});

it("an account with no cloud workspaces sends its empty set once the catalog confirms it", async () => {
  vi.useFakeTimers();
  const follow = vi.fn(async () => true);
  stop = startAccountStream({ listen: async () => () => {}, follow, state: async () => null as never, behind: async () => false });
  expect(follow).not.toHaveBeenCalled();
  catalog.confirmed = true;
  for (const listener of catalog.refreshed) listener(undefined, true);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(follow).toHaveBeenCalledExactlyOnceWith([]);
});

it("after its first confirmation, a cleared catalog still sends its empty set", async () => {
  vi.useFakeTimers();
  const follow = vi.fn(async () => true);
  catalog.confirmed = true;
  catalog.docs = [{ organizationId: ORG, id: W, status: "running" }];
  stop = startAccountStream({ listen: async () => () => {}, follow, state: async () => null as never, behind: async () => false });
  await vi.advanceTimersByTimeAsync(5_000);
  expect(follow).toHaveBeenLastCalledWith([{ organizationId: ORG, workspaceId: W }]);
  catalog.confirmed = false;
  catalog.docs = [];
  for (const listener of catalog.changed) listener();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(follow).toHaveBeenLastCalledWith([]);
});
