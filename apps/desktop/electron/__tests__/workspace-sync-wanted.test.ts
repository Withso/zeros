import { afterEach, describe, expect, it, vi } from "vitest";
import { SyncWantedFollower, type SyncWantedDeps } from "../workspace-sync/wanted";
import { CloudContextArchiver } from "../workspace-sync/archive";

const A = "11111111-1111-4111-8111-111111111111", B = "22222222-2222-4222-8222-222222222222", C = "33333333-3333-4333-8333-333333333333";
const row = (workspaceId: string, syncWanted: boolean, extra: Record<string, unknown> = {}) =>
  ({ workspaceId, repository: "Withso/zeros", number: 19, name: "Fix login", syncWanted, ...extra });

function fixture(pages: Array<{ connections: ReturnType<typeof row>[]; nextCursor: string | null } | Error>, running: string[] = [], pushed?: () => boolean) {
  let now = 1_000_000;
  const runs = new Set(running), calls: string[] = [], cursors: Array<string | undefined> = [];
  const deps: SyncWantedDeps = {
    list: vi.fn(async (cursor?: string) => { cursors.push(cursor); const page = pages.shift(); if (!page || page instanceof Error) throw page ?? new Error("none"); return page; }),
    running: () => [...runs],
    folderFor: () => undefined,
    enable: vi.fn(async (workspaceId: string, folder: string) => { calls.push(`enable ${workspaceId.slice(0, 1)} ${folder}`); runs.add(workspaceId); }),
    disable: vi.fn(async (workspaceId: string) => { calls.push(`disable ${workspaceId.slice(0, 1)}`); runs.delete(workspaceId); }),
    channel: "/Users/alex/zeros-alpha", now: () => now, log: () => {}, ...(pushed ? { pushed } : {}),
  };
  return { follower: new SyncWantedFollower(deps), calls, cursors, runs, advance: (ms: number) => { now += ms; } };
}

describe("following syncWanted for this Mac (12.z)", () => {
  it("collects every page, then starts wanted workspaces in their default folder, and stops one set to false or no longer connected here", async () => {
    const f = fixture([{ connections: [row(A, true)], nextCursor: A }, { connections: [row(B, false), row(C, true, { number: null, name: "Docs" })], nextCursor: null }], [B, "44444444-4444-4444-8444-444444444444"]);
    await f.follower.refresh();
    expect(f.cursors).toEqual([undefined, A]);
    // 4444… is not among this Mac's live connections (disconnected): an app restart must not keep syncing it.
    expect(f.calls).toEqual(["enable 1 /Users/alex/zeros-alpha/cloud-sync/zeros/w-19", "disable 2", "enable 3 /Users/alex/zeros-alpha/cloud-sync/zeros/Docs", "disable 4"]);
    expect([...f.runs].sort()).toEqual([A, C].sort());
  });

  it("changes nothing when any page fails (the prior state stays), and backs off a control plane without the route", async () => {
    const f = fixture([{ connections: [row(A, true)], nextCursor: A }, new Error("network")], [B]);
    await f.follower.refresh();
    expect(f.calls).toEqual([]);
    const old = fixture([Object.assign(new Error("not found"), { status: 404 })]);
    await old.follower.refresh();
    old.advance(60_000);
    await old.follower.refresh();
    expect(old.cursors).toEqual([undefined]);   // no retry storm on an older control plane
  });

  it("archives a confirmed workspace before a dropped connection can forget its local mirror", async () => {
    const f = fixture([{ connections: [row(B, true)], nextCursor: null }], [A, B]);
    const deps = (f.follower as unknown as { deps: SyncWantedDeps }).deps;
    deps.archive = async (workspaceId) => {
      f.calls.push(`archive-check ${workspaceId.slice(0, 1)}`);
      if (workspaceId !== A) return false;
      f.runs.delete(workspaceId);
      return true;
    };
    await f.follower.refresh();
    expect(f.calls).toEqual(["archive-check 2", "archive-check 1"]);
    expect([...f.runs]).toEqual([B]);
  });

  it("does not restart a still-listed archived workspace, and retries unknown archive state", async () => {
    const f = fixture([{ connections: [row(A, true)], nextCursor: null }], [B]);
    const deps = (f.follower as unknown as { deps: SyncWantedDeps }).deps;
    deps.archive = async (workspaceId) => {
      if (workspaceId === A) return true;
      throw new Error("read unavailable");
    };
    await f.follower.refresh();
    expect(f.calls).toEqual([]);
    expect([...f.runs]).toEqual([B]);
  });

  it("rechecks a local switch and account generation after the passive archive read", async () => {
    for (const change of ["switch", "account", "stop"]) {
      const f = fixture([{ connections: [row(A, true)], nextCursor: null }]);
      const deps = (f.follower as unknown as { deps: SyncWantedDeps }).deps;
      let account = "account-a", entered!: () => void, release!: () => void;
      const probing = new Promise<void>(resolve => { entered = resolve; });
      const gate = new Promise<void>(resolve => { release = resolve; });
      deps.identityKey = () => account;
      deps.archive = async () => { entered(); await gate; return false; };
      const pending = f.follower.refresh(); await probing;
      if (change === "switch") f.follower.noteLocalChange(A);
      else if (change === "account") account = "account-b";
      else f.follower.stop();
      release(); await pending;
      expect(f.calls).toEqual([]);
    }
  });

  it("never undoes this Mac's own switch flipped while a read was in flight, and refreshes at most every 10 s on hints", async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const f = fixture([{ connections: [row(A, false)], nextCursor: null }], [A]);
    const list = (f.follower as unknown as { deps: SyncWantedDeps }).deps.list as ReturnType<typeof vi.fn>;
    const original = list.getMockImplementation() as SyncWantedDeps["list"];
    list.mockImplementationOnce(async (cursor?: string) => { await gate; return original(cursor); });
    const pending = f.follower.refresh();
    f.follower.noteLocalChange(A);   // the person just turned it on here
    release();
    await pending;
    expect(f.calls).toEqual([]);
    f.advance(1_000);
    await f.follower.hint(); await f.follower.hint();
    expect(list).toHaveBeenCalledTimes(1);
  });
});

describe("archive reads on an idle Mac", () => {
  it("reads only workspaces this Mac syncs or keeps a folder for, even after a catalog gap expires every held answer", async () => {
    const D = "44444444-4444-4444-8444-444444444444", E = "55555555-5555-4555-8555-555555555555";
    const list = Array.from({ length: 3 }, () => ({ connections: [row(A, false), row(B, false), row(C, true), row(D, false), row(E, false)], nextCursor: null }));
    // C is wanted and runs here; D is stopped but keeps its folder; A, B and E are only connected (opened here, never synced).
    const f = fixture(list, [C]);
    const deps = (f.follower as unknown as { deps: SyncWantedDeps }).deps;
    deps.folderFor = id => id === C || id === D ? `/Users/alex/zeros-alpha/cloud-sync/zeros/${id.slice(0, 1)}` : undefined;
    let now = 1_000_000;
    const reads: string[] = [], archived: string[] = [];
    const archiver = new CloudContextArchiver({
      ownerKey: () => "account-a", now: () => now, channel: "/Users/alex/zeros-alpha",
      read: async id => { reads.push(id.slice(0, 1)); return { workspace: { id, organizationId: "66666666-6666-4666-8666-666666666666",
        repository: "Withso/zeros", number: 19, name: "Fix login", archivedAt: null } }; },
      manager: { archive: async id => { archived.push(id); } },
    });
    deps.archive = (id, isCurrent, options) => archiver.inspect(id, isCurrent, options);
    archiver.catalogStream(true);
    await f.follower.refresh();
    expect(reads.sort()).toEqual(["3", "4"]);
    // The account stream drops and returns (a deploy, a socket reconnect): held answers fall back to five minutes.
    archiver.catalogStream(false); archiver.catalogStream(true);
    now += 5 * 60_000; f.advance(5 * 60_000);
    reads.length = 0;
    await f.follower.refresh();
    expect(reads.sort()).toEqual(["3", "4"]);
    expect(archived).toEqual([]);
    expect(f.calls).toEqual([]);
  });

  it("still checks archive intent before starting a wanted workspace that does not run here yet", async () => {
    const f = fixture([{ connections: [row(A, true), row(B, false)], nextCursor: null }]);
    const deps = (f.follower as unknown as { deps: SyncWantedDeps }).deps;
    const checked: string[] = [];
    deps.archive = async id => { checked.push(id.slice(0, 1)); return true; };
    await f.follower.refresh();
    expect(checked).toEqual(["1"]);
    expect(f.calls).toEqual([]);
  });
});

describe("the periodic read is only a staleness bound", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("reads on its timer only when no read (a device-channel hint, a reconnect's ready) happened in the last 5 minutes", async () => {
    vi.useFakeTimers();
    const f = fixture(Array.from({ length: 10 }, () => ({ connections: [], nextCursor: null })));
    const list = (f.follower as unknown as { deps: SyncWantedDeps }).deps.list as ReturnType<typeof vi.fn>;
    const step = async (ms: number) => { f.advance(ms); await vi.advanceTimersByTimeAsync(ms); };
    f.follower.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(list).toHaveBeenCalledTimes(1);
    // The device channel's reconnect (about every token) reads at 4 minutes...
    await step(4 * 60_000);
    await f.follower.hint();
    expect(list).toHaveBeenCalledTimes(2);
    // ...so the 5-minute mark reads nothing; the next timer read is 5 minutes after that one.
    await step(60_000);
    expect(list).toHaveBeenCalledTimes(2);
    await step(4 * 60_000 - 1);
    expect(list).toHaveBeenCalledTimes(2);
    await step(60_000);
    expect(list).toHaveBeenCalledTimes(3);
    f.follower.stop();
    await step(10 * 60_000);
    expect(list).toHaveBeenCalledTimes(3);
  });

  it("waits 30 minutes between timer reads while the device stream pushes each change (device-sync-hints-v1)", async () => {
    vi.useFakeTimers();
    let pushed = true;
    const f = fixture(Array.from({ length: 10 }, () => ({ connections: [], nextCursor: null })), [], () => pushed);
    const list = (f.follower as unknown as { deps: SyncWantedDeps }).deps.list as ReturnType<typeof vi.fn>;
    const step = async (ms: number) => { f.advance(ms); await vi.advanceTimersByTimeAsync(ms); };
    f.follower.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(list).toHaveBeenCalledTimes(1);
    await step(30 * 60_000 - 60_000);
    expect(list).toHaveBeenCalledTimes(1);
    await step(60_000);
    expect(list).toHaveBeenCalledTimes(2);
    // Pushes lost: the five-minute bound applies again at the next check.
    pushed = false;
    await step(5 * 60_000);
    expect(list).toHaveBeenCalledTimes(3);
    f.follower.stop();
  });
});
