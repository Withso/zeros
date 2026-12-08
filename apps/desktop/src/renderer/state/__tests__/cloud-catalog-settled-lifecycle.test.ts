import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudWorkspaceDocument } from "../../platform/cloud-workspaces";

const api = vi.hoisted(() => ({ read: vi.fn(), wake: vi.fn(), list: vi.fn() }));
vi.mock("../cloud-workspace-stream-rollout", () => ({ cloudCatalogStreamRolloutEnabled: () => false }));
vi.mock("../../features/settings/internal-features", () => ({ isInternalFeatureActive: () => true }));
vi.mock("../../features/team/team-store", async original => {
  const me = { user: { id: "member", staffRole: null }, teams: [],
    organizations: [{ id: "11111111-1111-4111-8111-111111111111", isPersonal: false, workspaceCapabilities: { cloud: true } }] };
  return { ...await original<typeof import("../../features/team/team-store")>(), getTeamStoreState: () => ({ me }), useTeams: () => ({ me }) };
});
vi.mock("../../platform/cloud-workspaces", async original => ({
  ...await original<typeof import("../../platform/cloud-workspaces")>(),
  getCloudWorkspaceDocument: api.read,
  changeCloudWorkspaceLifecycle: api.wake,
  listCloudWorkspaceCatalogSnapshot: async (...args: unknown[]) => ({ workspaces: await api.list(...args), catalogVersion: null, complete: true }),
}));
import { wakeCloudWorkspace } from "../cloud-workspace-wake";
import { acceptCloudWorkspaceDocument, clearCloudWorkspaceCatalog, waitForCloudWorkspaceLifecycle } from "../cloud-workspace-catalog";
import { CATALOG_SETTLED_FALLBACK_MS, watchCloudCatalogEvents } from "../cloud-catalog-events";

const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };
let version = 1;
function doc(status: string): CloudWorkspaceDocument {
  version++;
  return {
    id: target.workspaceId, organizationId: target.organizationId, teamId: target.organizationId,
    createdBy: target.organizationId, name: "Settled fixture", placement: "cloud", status, version,
    createdAt: "2026-09-26T00:00:00Z", updatedAt: new Date(Date.UTC(2026, 8, 26) + version * 1000).toISOString(), deletedAt: null, error: null,
    capabilities: { canWrite: true, canManage: false, canStart: false, startUnavailableReason: null },
    repository: { forge: "github.com", owner: "example", name: "fixture", revision: "main" },
    generation: { number: 7, architecture: "x86_64", observedState: "stopped", lastObservedAt: null,
      resources: { cpuMillicores: 2000, memoryMiB: 4096, storageMiB: 20480 } },
  };
}

/** Main's cloud-catalog-stream announcements, through the renderer's own watcher. */
let announce: (state: unknown) => void, stopWatcher: () => void;
const proven = (epoch = 1, contactAt = Date.now()) => announce({ catalogEvents: true, delivery: "proven", epoch, contactAt });
/** The server's state at a time: `ready` from `readyAt` on. The detail read answers it, as a hint-driven read would. */
let readyAt = Infinity, started = 0;
const server = (pending: string, done: string) => () => Promise.resolve(doc(Date.now() - started >= readyAt ? done : pending));
const hint = (done: string) => acceptCloudWorkspaceDocument(doc(done));

beforeEach(async () => {
  vi.useFakeTimers(); vi.clearAllMocks();
  clearCloudWorkspaceCatalog(); readyAt = Infinity;
  const handlers = new Map<string, (payload: unknown) => void>();
  const watcher = watchCloudCatalogEvents(async (name, handler) => { handlers.set(name, handler); return () => handlers.delete(name); },
    { refresh: () => {}, modeChanged: () => {} });
  await vi.advanceTimersByTimeAsync(0);
  announce = state => handlers.get("cloud-catalog-stream")!(state);
  stopWatcher = watcher.stop;
  started = Date.now();
});
afterEach(() => { stopWatcher(); clearCloudWorkspaceCatalog(); vi.useRealTimers(); });

describe("a lifecycle wait settled on catalog hints (catalog-delivery-v1)", () => {
  const start = (status = "waking") => {
    const initial = doc(status);
    acceptCloudWorkspaceDocument(initial);
    const settled = vi.fn();
    const pending = waitForCloudWorkspaceLifecycle(target, "wake", initial).then(current => settled(current.status, Date.now() - started));
    return { settled, pending };
  };

  it("reads every second without proven delivery, and only as a fallback while hints are pushed under proof", async () => {
    // A 12 s start whose ready hint arrives at 11.5 s.
    api.read.mockImplementation(server("waking", "ready"));
    announce({ catalogEvents: true });
    const polled = start();
    await vi.advanceTimersByTimeAsync(11_500);
    hint("ready");
    await polled.pending;
    const pollReads = api.read.mock.calls.length;
    expect(pollReads).toBe(11);

    api.read.mockClear(); started = Date.now();
    proven();
    const settledOnHints = start();
    await vi.advanceTimersByTimeAsync(11_500);
    hint("ready");
    await settledOnHints.pending;
    expect(settledOnHints.settled).toHaveBeenCalledWith("ready", 11_500);
    expect(api.read.mock.calls.length).toBe(3);
    expect(api.read).toHaveBeenCalledWith(target, "lifecycle");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("finds a lost hint within the fallback", async () => {
    proven();
    readyAt = 4_000;
    api.read.mockImplementation(server("waking", "ready"));
    const wait = start();
    await vi.advanceTimersByTimeAsync(10_000);
    await wait.pending;
    const [, at] = wait.settled.mock.calls[0]!;
    expect(at).toBeGreaterThanOrEqual(readyAt);
    expect(at - readyAt).toBeLessThanOrEqual(CATALOG_SETTLED_FALLBACK_MS);
    expect(api.read).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["a dropped stream", () => announce({ catalogEvents: false })],
    ["a reconnect", () => proven(2)],
    ["polled delivery", () => announce({ catalogEvents: true, delivery: "polled", epoch: 1, contactAt: Date.now() })],
    ["a renewal's ended stream", () => announce({ catalogEvents: true })],
  ])("returns to the one-second poll at once after %s, for the rest of the wait", async (_, lose) => {
    proven();
    api.read.mockImplementation(server("waking", "ready"));
    const wait = start();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(api.read).not.toHaveBeenCalled();
    lose();
    await vi.advanceTimersByTimeAsync(0);
    expect(api.read).toHaveBeenCalledTimes(1);
    proven(3);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(api.read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(api.read).toHaveBeenCalledTimes(3);
    hint("ready");
    await wait.pending;
  });

  it("does not trust a stream whose last contact is older than a heartbeat's slack", async () => {
    proven(1, Date.now() - 73_000);
    api.read.mockImplementation(server("waking", "ready"));
    const wait = start();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(api.read).toHaveBeenCalledTimes(2);
    hint("ready");
    await wait.pending;
  });
});

describe("a wake's fallback read settled on catalog hints", () => {
  const wake = () => {
    acceptCloudWorkspaceDocument(doc("stopped"));
    api.wake.mockImplementation(async () => doc("waking"));
    const settled = vi.fn();
    const pending = wakeCloudWorkspace(target, doc("stopped"), undefined, undefined, { id: crypto.randomUUID() })
      .then(current => settled(current.status, Date.now() - started));
    return { settled, pending };
  };

  it("keeps two seconds without proven delivery and three under it, finding a lost hint within three", async () => {
    readyAt = 7_000;
    api.read.mockImplementation(server("waking", "ready"));
    const polled = wake();
    await vi.advanceTimersByTimeAsync(10_000);
    await polled.pending;
    expect(polled.settled).toHaveBeenCalledWith("ready", 8_000);
    expect(api.read).toHaveBeenCalledTimes(4);

    api.read.mockClear(); started = Date.now();
    proven();
    const onHints = wake();
    await vi.advanceTimersByTimeAsync(10_000);
    await onHints.pending;
    expect(onHints.settled).toHaveBeenCalledWith("ready", 9_000);
    expect(api.read).toHaveBeenCalledTimes(3);
  });

  it("returns to two seconds at once when the stream drops", async () => {
    proven();
    api.read.mockImplementation(server("waking", "ready"));
    const pending = wake();
    await vi.advanceTimersByTimeAsync(2_500);
    expect(api.read).not.toHaveBeenCalled();
    announce({ catalogEvents: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(api.read).toHaveBeenCalledTimes(1);
    readyAt = 0;
    await vi.advanceTimersByTimeAsync(2_000);
    await pending.pending;
    expect(api.read).toHaveBeenCalledTimes(2);
  });
});
