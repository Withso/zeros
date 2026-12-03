import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Workspace } from "../../../platform/git";

const fixture = vi.hoisted(() => ({
  effects: [] as Array<() => void | (() => void)>,
  refreshKey: 1, sync: vi.fn(), discover: vi.fn(), changed: vi.fn(), lifetime: "l1", catalog: 1, other: 1, census: vi.fn(),
}));
vi.mock("react", async original => ({ ...await original<typeof import("react")>(),
  useCallback: (callback: unknown) => callback,
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
  useEffect: (effect: () => void | (() => void)) => { fixture.effects.push(effect); },
}));
vi.mock("../../../platform/git", () => ({ ghPrSync: fixture.sync }));
vi.mock("../../../platform/cloud-pr-direct", () => ({ discoverCloudPr: fixture.discover, cloudPrLifetime: () => fixture.lifetime,
  cloudPrDocumentRevision: (workspaceId: string) => workspaceId === id ? fixture.catalog : fixture.other }));
vi.mock("../../../state/use-projects", () => ({ notifyWorkspacesChanged: fixture.changed }));
vi.mock("../../../platform/cloud-request-census", () => ({ cloudRequestCensus: { prLookup: fixture.census } }));
vi.mock("../../use-git-refresh-key", () => ({ useGitRefreshKey: () => fixture.refreshKey }));

const id = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const found = { number: 42, url: "https://github.com/withso/project/pull/42", state: "ready" };
const declined = () => Object.assign(new Error("This pull request is read through Zeros."), { code: "MAC_READ_UNAVAILABLE" });
let useWorkspacePrSync: typeof import("../use-workspace-pr-sync").useWorkspacePrSync;
let refs: typeof import("../pr-ref-version");
const cleanups: Array<() => void> = [];
function unmount() { for (const cleanup of cleanups.splice(0)) cleanup(); }
function Show(path = id, workspaceId = id) {
  useWorkspacePrSync({ id: workspaceId, path, prNumber: null, branch: "feature", repoSlug: "withso/project" } as Workspace);
  for (const effect of fixture.effects.splice(0)) { const cleanup = effect(); if (cleanup) cleanups.push(cleanup); }
}
/** One finished agent turn while the workspace stays visible. */
async function turn(workspaceId = id) {
  unmount();
  refs.recordWorkspacePrTurns([workspaceId]); fixture.refreshKey++;
  Show(workspaceId === id ? id : "/personal/project", workspaceId);
  await vi.advanceTimersByTimeAsync(0);
}
beforeEach(async () => {
  vi.resetModules(); vi.useFakeTimers(); vi.setSystemTime(1_000_000); vi.clearAllMocks();
  fixture.effects.length = 0; fixture.refreshKey = 1; fixture.lifetime = "l1"; fixture.catalog = 1; fixture.other = 1; fixture.census.mockReset();
  fixture.sync.mockResolvedValue(null); fixture.discover.mockResolvedValue(null);
  ({ useWorkspacePrSync } = await import("../use-workspace-pr-sync"));
  refs = await import("../pr-ref-version");
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible", hasFocus: () => true }));
  vi.stubGlobal("window", Object.assign(new EventTarget(), { setInterval, clearInterval }));
});
afterEach(() => { unmount(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("a cloud workspace's PR found on this Mac", () => {
  it("asks the control plane nothing while turns finish and the branch has no PR", async () => {
    Show(); await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 5; i++) await turn();
    expect(fixture.discover).toHaveBeenCalledTimes(6);
    expect(fixture.sync).not.toHaveBeenCalled();
  });

  it("asks the control plane to record a PR it found exactly once for the branch", async () => {
    fixture.discover.mockResolvedValue(found);
    Show(); await vi.advanceTimersByTimeAsync(0);
    // The catalog has not shown it yet: later turns find it again but record nothing more.
    await turn(); await turn();
    // The control plane selects and records the branch's PR itself: the Mac's hit only says there is one.
    expect(fixture.sync).toHaveBeenCalledExactlyOnceWith(id);
    expect(fixture.changed).toHaveBeenCalled();
  });

  it("records again only after the recording failed", async () => {
    fixture.discover.mockResolvedValue(found);
    fixture.sync.mockRejectedValueOnce(new Error("Your GitHub connection or workspace changed. Refresh before continuing."));
    Show(); await vi.advanceTimersByTimeAsync(0);
    vi.setSystemTime(Date.now() + 300_000);
    await turn();
    expect(fixture.sync.mock.calls).toEqual([[id], [id]]);
  });

  it("keeps the control plane's lookup on every turn when this Mac cannot read GitHub, and counts why", async () => {
    fixture.discover.mockRejectedValueOnce(declined()).mockImplementation((_id: string, why?: (reason: string) => void) => { why?.("declined_recently"); return null; });
    Show(); await vi.advanceTimersByTimeAsync(0);
    await turn(); await turn();
    expect(fixture.sync.mock.calls).toEqual([[id], [id], [id]]);
    expect(fixture.census.mock.calls).toEqual([["declined"], ["declined_recently"], ["declined_recently"]]);
  });

  it("counts a workspace this Mac cannot look up at all, and never a found or absent PR", async () => {
    fixture.discover.mockReturnValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(found);
    Show(); await vi.advanceTimersByTimeAsync(0);
    await turn(); await turn();
    expect(fixture.census.mock.calls).toEqual([["not_readable"]]);
  });

  it("uses the control plane's lookup for an explicit retry", async () => {
    const { retryWorkspacePrDiscovery } = await import("../use-workspace-pr-sync");
    Show(); await vi.advanceTimersByTimeAsync(0);
    await retryWorkspacePrDiscovery(id);
    expect(fixture.sync).toHaveBeenCalledExactlyOnceWith(id);
  });

  it("leaves a Local workspace to the engine's lookup", async () => {
    Show("/personal/project", "local-a"); await vi.advanceTimersByTimeAsync(0);
    expect(fixture.discover).not.toHaveBeenCalled();
    expect(fixture.sync).toHaveBeenCalledExactlyOnceWith("local-a");
  });

  it.each(["found", "declined", "none"] as const)("starts nothing, and publishes nothing, when the lifetime changed during a lookup that %s", async outcome => {
    const discovery = await import("../workspace-pr-discovery-state");
    fixture.discover.mockImplementationOnce(async () => {
      // A checkout, account or connection change lands while the lookup is answered.
      fixture.lifetime = "l2";
      if (outcome === "declined") throw declined();
      return outcome === "found" ? found : null;
    });
    Show(); await vi.advanceTimersByTimeAsync(0);
    expect(fixture.sync).not.toHaveBeenCalled();
    const key = discovery.workspacePrDiscoveryKey({ id, repoSlug: "withso/project", branch: "feature" } as never);
    expect(discovery.workspacePrDiscoverySnapshot(key!).checked).toBe(false);
  });

  it("writes again once a catalog read after the write still shows no PR, at most once per such read", async () => {
    fixture.discover.mockResolvedValue(found);
    Show(); await vi.advanceTimersByTimeAsync(0);
    // A → B → A on the worker cleared the recorded PR; the catalog this Mac reads after the write shows none.
    await turn();
    expect(fixture.sync).toHaveBeenCalledOnce();
    // Another workspace's catalog change re-arms nothing here.
    fixture.other += 5;
    await turn();
    expect(fixture.sync).toHaveBeenCalledOnce();
    fixture.catalog++;
    await turn(); await turn();
    expect(fixture.sync).toHaveBeenCalledTimes(2);
    fixture.catalog++;
    await turn();
    expect(fixture.sync).toHaveBeenCalledTimes(3);
  });
});
