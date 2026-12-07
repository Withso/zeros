import { describe, expect, it, vi } from "vitest";
import type { SyncEngine } from "../workspace-sync/engine";
import { SyncManager, type SyncManagerDeps } from "../workspace-sync/manager";
import { SyncConnectError } from "../workspace-sync/connection";
import type { WorkspaceSyncStatus } from "../../shared/workspace-sync";

const WS = "11111111-1111-4111-8111-111111111111";
function fixture(options: { connect?: SyncManagerDeps["connect"]; open?: typeof SyncEngine.open; pull?: () => Promise<{ state: "in_sync" | "retry" | "stopped"; problems: []; skipped: []; stopped?: "too_many_files" }>;
  pausedMs?: SyncManagerDeps["pausedMs"]; now?: SyncManagerDeps["now"] } = {}) {
  const settings = new Map<string, string>(), flags: Array<[string, boolean]> = [], published: WorkspaceSyncStatus[][] = [];
  let account: { accountId: string; deviceId: string } | null = { accountId: "acct-a", deviceId: "22222222-2222-4222-8222-222222222222" };
  const pull = vi.fn(options.pull ?? (async () => ({ state: "in_sync" as const, problems: [] as [], skipped: [] as [] })));
  const closed = vi.fn();
  const waits: Array<{ ms: number; resolve(): void }> = [];
  const logs: string[] = [];
  const manager = new SyncManager({
    settings: { get: key => settings.get(key), set: (key, value) => { settings.set(key, value); } },
    identity: () => account,
    connect: options.connect ?? (async () => ({ snapshot: async () => { throw new Error("unused"); }, read: async () => { throw new Error("unused"); }, close: closed })),
    setSyncing: async (workspaceId, syncing) => { flags.push([workspaceId, syncing]); },
    publish: statuses => { published.push(statuses); },
    open: options.open ?? (async (folder: string) => ({ root: `/real${folder}`, pull })) as unknown as typeof SyncEngine.open,
    wait: (ms, wake) => new Promise<void>(resolve => { waits.push({ ms, resolve }); void wake.promise.then(resolve); }),
    log: line => { logs.push(line); },
    ...(options.pausedMs ? { pausedMs: options.pausedMs } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  return { logs, manager, settings, flags, published, pull, closed, waits, setAccount: (next: typeof account) => { account = next; }, last: () => published.at(-1) ?? [] };
}

describe("SyncManager", () => {
  it("resolves the actively synced folder only for the current account and device", async () => {
    const f = fixture();
    expect(f.manager.itemFolderFor(WS)).toBeUndefined();
    await f.manager.enable(WS, "/f");
    expect(f.manager.itemFolderFor(WS)).toBe("/real/f");
    f.setAccount({ accountId: "acct-b", deviceId: "22222222-2222-4222-8222-222222222222" });
    expect(f.manager.itemFolderFor(WS)).toBeUndefined();
    await f.manager.stop();
  });

  it("joins the sync writer before copying an archive and forgets only the completed archive's binding", async () => {
    let entered!: () => void, finish!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const f = fixture({ pull: async () => { entered(); await pending; return { state: "in_sync", problems: [], skipped: [] }; } });
    await f.manager.enable(WS, "/f"); await started;
    const copy = vi.fn(async (_folder: string, _identity: unknown, isCurrent: () => boolean) => { expect(isCurrent()).toBe(true); });
    const archiving = f.manager.archive(WS, copy);
    expect(f.closed).toHaveBeenCalled();
    expect(copy).not.toHaveBeenCalled();
    expect(f.manager.folderFor(WS)).toBe("/real/f");
    finish(); await archiving;
    expect(copy).toHaveBeenCalledWith("/real/f", { workspaceId: WS, accountId: "acct-a", deviceId: "22222222-2222-4222-8222-222222222222" }, expect.any(Function));
    expect(f.manager.folderFor(WS)).toBeUndefined();
    expect(f.last()).toEqual([]);
    expect(f.manager.archivedCleanups()).toEqual([{ workspaceId: WS, folder: "/real/f" }]);
    f.setAccount({ accountId: "acct-b", deviceId: "22222222-2222-4222-8222-222222222222" });
    expect(f.manager.archivedCleanups()).toEqual([]);
  });

  it("fences an archive while the account changes and preserves a failed copy for retry", async () => {
    const f = fixture();
    await f.manager.enable(WS, "/f");
    await vi.waitFor(() => expect(f.last()[0]?.state).toBe("in_sync"));
    await expect(f.manager.archive(WS, async () => { throw new Error("disk full"); })).rejects.toThrow("disk full");
    expect(f.manager.folderFor(WS)).toBe("/real/f");
    expect(f.last()[0]).toMatchObject({ state: "error", reason: "archive_failed" });
    const copy = vi.fn(async (_folder: string, _identity: unknown, isCurrent: () => boolean) => {
      f.setAccount({ accountId: "acct-b", deviceId: "33333333-3333-4333-8333-333333333333" });
      expect(isCurrent()).toBe(false);
    });
    await f.manager.archive(WS, copy);
    f.setAccount({ accountId: "acct-a", deviceId: "22222222-2222-4222-8222-222222222222" });
    expect(f.manager.folderFor(WS)).toBe("/real/f");
    await f.manager.stop();
  });

  it("keeps the archived folder on disk and records the choice across app launches", async () => {
    const f = fixture();
    await f.manager.enable(WS, "/f");
    await f.manager.archive(WS, async () => {}, "My workspace");
    expect(f.manager.archivedCleanups()).toEqual([{ workspaceId: WS, folder: "/real/f", workspaceName: "My workspace" }]);
    f.manager.keepArchivedFiles(WS);
    const reopened = fixture();
    for (const [key, value] of f.settings) reopened.settings.set(key, value);
    await reopened.manager.start();
    expect(reopened.manager.archivedCleanups()).toEqual([]);
  });

  it("discards a held folder admission after A to B to A rather than registering it in the resumed account", async () => {
    let release!: () => void, entered!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; }), pending = new Promise<void>(resolve => { release = resolve; });
    const f = fixture({ open: (async (folder: string) => { entered(); await pending; return { root: folder }; }) as unknown as typeof SyncEngine.open });
    const enabling = f.manager.enable(WS, "/old-admission");
    await ready;
    f.setAccount({ accountId: "acct-b", deviceId: "33333333-3333-4333-8333-333333333333" }); await f.manager.start();
    f.setAccount({ accountId: "acct-a", deviceId: "22222222-2222-4222-8222-222222222222" }); await f.manager.start();
    const rejected = expect(enabling).rejects.toMatchObject({ code: "other_workspace" });
    release(); await rejected;
    expect(f.flags).toEqual([]); expect(f.manager.folderFor(WS)).toBeUndefined(); expect(f.last()).toEqual([]);
    await f.manager.stop();
  });

  it("turns sync on for a validated folder, flags the Mac, pulls until in sync, and turns off keeping the files", async () => {
    const f = fixture();
    await f.manager.enable(WS, "/Users/alex/w-7");
    expect(f.flags).toEqual([[WS, true]]);
    await vi.waitFor(() => expect(f.last()).toEqual([{ workspaceId: WS, state: "in_sync", problems: 0 }]));
    expect(f.manager.folderFor(WS)).toBe("/real/Users/alex/w-7");
    expect([...f.settings.values()][0]).toBe(JSON.stringify({ [WS]: "/real/Users/alex/w-7" }));
    await f.manager.disable(WS);
    expect(f.flags.at(-1)).toEqual([WS, false]);
    expect(f.last()).toEqual([]);
    expect(f.manager.folderFor(WS)).toBeUndefined();
    expect(f.closed).toHaveBeenCalled();
  });

  it("shows Paused while the workspace sleeps and an update error for an old worker, without waking anything", async () => {
    let answer: Error = new SyncConnectError("paused");
    const f = fixture({ connect: async () => { throw answer; } });
    await f.manager.enable(WS, "/f");
    await vi.waitFor(() => expect(f.last()).toEqual([{ workspaceId: WS, state: "paused", problems: 0 }]));
    expect(f.waits.at(-1)!.ms).toBe(60_000);
    answer = new SyncConnectError("update_required");
    f.waits.at(-1)!.resolve();
    await vi.waitFor(() => expect(f.last()).toEqual([{ workspaceId: WS, state: "error", reason: "update_required", problems: 0 }]));
    expect(f.pull).not.toHaveBeenCalled();
    await f.manager.stop();
  });

  it("pulls again when the worker hints, and reports a stopped inventory as an error", async () => {
    let hint!: () => void;
    const f = fixture({ connect: async (_id, handlers) => { hint = handlers.hint; return { snapshot: async () => { throw new Error(); }, read: async () => { throw new Error(); }, close: () => {} }; } });
    await f.manager.enable(WS, "/f");
    await vi.waitFor(() => expect(f.pull).toHaveBeenCalledTimes(1));
    hint();
    await vi.waitFor(() => expect(f.pull).toHaveBeenCalledTimes(2));
    f.pull.mockResolvedValueOnce({ state: "stopped", problems: [], skipped: [], stopped: "too_many_files" } as never);
    hint();
    await vi.waitFor(() => expect(f.last()).toEqual([{ workspaceId: WS, state: "error", reason: "too_many_files", problems: 0 }]));
    await f.manager.stop();
  });

  it("runs only the signed-in account's syncs on this Mac", async () => {
    const f = fixture();
    await f.manager.enable(WS, "/f");
    await vi.waitFor(() => expect(f.last()).toHaveLength(1));
    f.setAccount({ accountId: "acct-b", deviceId: "33333333-3333-4333-8333-333333333333" });
    await f.manager.start();
    expect(f.last()).toEqual([]);
    f.setAccount({ accountId: "acct-a", deviceId: "22222222-2222-4222-8222-222222222222" });
    await f.manager.start();
    await vi.waitFor(() => expect(f.last()).toEqual([expect.objectContaining({ workspaceId: WS })]));
    f.setAccount(null);
    await f.manager.start();
    expect(f.last()).toEqual([]);
  });

  it("logs each run with ids and counts only: started, the pull's kind, files, bytes and duration, git, and every stop with its closed reason", async () => {
    let connects = 0;
    const f = fixture({
      connect: async () => { if (connects++ === 0) throw new SyncConnectError("paused"); return { snapshot: async () => { throw new Error("unused"); }, read: async () => { throw new Error("unused"); }, close: () => {} }; },
      pull: async () => ({ state: "in_sync", problems: [], skipped: [], git: "ok", stats: { kind: "full", files: 8000, bytes: 123456, deletes: 0 } }) as never,
    });
    await f.manager.enable(WS, "/Users/alex/secret-project");
    await vi.waitFor(() => expect(f.logs.some(line => line.startsWith("paused"))).toBe(true));
    f.waits.at(-1)!.resolve();
    await vi.waitFor(() => expect(f.logs.some(line => line.startsWith("pulled"))).toBe(true));
    const text = f.logs.join("\n");
    expect(f.logs[0]).toMatch(/^started workspace=11111111 resumed=false$/);
    expect(text).toMatch(/^paused workspace=11111111 reason=workspace_stopped$/m);
    expect(text).toMatch(/^reconnect workspace=11111111 attempt=1$/m);
    expect(text).toMatch(/^pulled workspace=11111111 kind=full files=8000 bytes=123456 deletes=0 ms=\d+ git=ok state=in_sync$/m);
    expect(text).not.toMatch(/alex|secret|\//);
    await f.manager.disable(WS);
    expect(f.logs.at(-1)).toBe("stopped workspace=11111111 reason=turned_off");
  });

  it("resumes every synced workspace after an app restart from this Mac's settings, without asking for the folder", async () => {
    const f = fixture();
    await f.manager.enable(WS, "/f");
    await vi.waitFor(() => expect(f.last()).toEqual([{ workspaceId: WS, state: "in_sync", problems: 0 }]));
    await f.manager.stop();   // app quit
    const restarted = new SyncManager({ settings: { get: key => f.settings.get(key), set: () => {} }, identity: () => ({ accountId: "acct-a", deviceId: "22222222-2222-4222-8222-222222222222" }),
      connect: async () => ({ snapshot: async () => { throw new Error("unused"); }, read: async () => { throw new Error("unused"); }, close: () => {} }),
      setSyncing: async () => {}, publish: () => {}, log: () => {},
      open: (async (folder: string) => ({ root: folder, pull: async () => ({ state: "in_sync", problems: [], skipped: [] }) })) as unknown as typeof SyncEngine.open,
      wait: (_ms, wake) => wake.promise });
    await restarted.start();
    await vi.waitFor(() => expect(restarted.statuses()).toEqual([{ workspaceId: WS, state: "in_sync", problems: 0 }]));
    expect(restarted.folderFor(WS)).toBe("/real/f");
    await restarted.stop();
  });

  it("backs off a workspace it cannot reach (2 s doubling to 5 min), says so, turns to an error after 5 failures, and logs each closed reason", async () => {
    const f = fixture({ connect: async () => { throw new SyncConnectError("unavailable", "close_1006"); } });
    await f.manager.enable(WS, "/f");
    const delays: number[] = [];
    for (let attempt = 0; attempt < 9; attempt++) {
      await vi.waitFor(() => expect(f.waits.length).toBe(attempt + 1));
      delays.push(f.waits.at(-1)!.ms);
      if (attempt === 0) expect(f.last()).toEqual([{ workspaceId: WS, state: "paused", reason: "unreachable", problems: 0 }]);
      if (attempt === 4) expect(f.last()).toEqual([{ workspaceId: WS, state: "error", reason: "unreachable", problems: 0 }]);
      f.waits.at(-1)!.resolve();
    }
    expect(delays).toEqual([2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 256_000, 300_000]);
    expect(f.logs).toContain("paused workspace=11111111 reason=unavailable detail=close_1006");
    await f.manager.disable(WS);
  });

  it("turns off at once even while a pull is stuck: clears this Mac's entry, says syncing false, and stops showing it", async () => {
    let started!: () => void;
    const pulling = new Promise<void>(resolve => { started = resolve; });
    const f = fixture({ pull: () => { started(); return new Promise(() => {}); } });
    await f.manager.enable(WS, "/f");
    await pulling;
    const off = f.manager.disable(WS);
    await expect(Promise.race([off.then(() => "off"), new Promise(resolve => setTimeout(() => resolve("stuck"), 500))])).resolves.toBe("off");
    expect(f.flags.at(-1)).toEqual([WS, false]);
    expect(f.manager.folderFor(WS)).toBeUndefined();
    expect(f.last()).toEqual([]);
    expect(f.closed).toHaveBeenCalled();
  });
});

describe("SyncManager after this person lost access (team sharing 3A)", () => {
  it("stops syncing for good with its own reason and keeps the folder's files", async () => {
    let connects = 0;
    const f = fixture({ connect: async () => { connects++; throw new SyncConnectError("access_revoked"); } });
    await f.manager.enable(WS, "/f");
    await vi.waitFor(() => expect(f.last()).toEqual([{ workspaceId: WS, state: "error", reason: "access_revoked", problems: 0 }]));
    await new Promise(resolve => setTimeout(resolve, 20));
    for (const wait of f.waits) wait.resolve();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(connects).toBe(1);
    expect(f.logs.some(line => line.includes("reason=access_revoked"))).toBe(true);
    expect(f.manager.folderFor(WS)).toBe("/real/f");
    expect(f.manager.itemFolderFor(WS)).toBeUndefined();
  });
});

describe("idle is quiet: a paused run tells the follower once", () => {
  it("reports unavailable when a run becomes paused or not connected, not on every retry", async () => {
    let unavailable = 0, attempts = 0, kind: "paused" | "not_connected" = "paused";
    const manager = new SyncManager({
      settings: { get: () => undefined, set: () => {} },
      identity: () => ({ accountId: "acct-a", deviceId: "22222222-2222-4222-8222-222222222222" }),
      connect: async () => { attempts++; throw new SyncConnectError(kind); },
      setSyncing: async () => {}, publish: () => {}, log: () => {}, unavailable: () => { unavailable++; },
      open: (async (folder: string) => ({ root: folder, pull: async () => ({ state: "in_sync", problems: [], skipped: [] }) })) as unknown as typeof SyncEngine.open,
      wait: () => new Promise<void>(resolve => setTimeout(resolve, 1)),
    });
    await manager.enable("33333333-3333-4333-8333-333333333333", "/tmp/zeros-sync-quiet");
    await vi.waitFor(() => expect(attempts).toBeGreaterThan(20));
    expect(unavailable).toBe(1);
    kind = "not_connected";
    const before = attempts;
    await vi.waitFor(() => expect(attempts).toBeGreaterThan(before + 20));
    expect(unavailable).toBe(2);
    await manager.stop();
  });
});

describe("a sleeping workspace waits for its catalog lifecycle hint", () => {
  const OTHER = "33333333-3333-4333-8333-333333333333";

  it("while catalog events are live, a paused run retries on that workspace's hint, not every minute", async () => {
    let live = true, connects = 0, answer: Error | null = new SyncConnectError("paused");
    const f = fixture({ pausedMs: () => live ? 10 * 60_000 : 60_000,
      connect: async () => { connects++; if (answer) throw answer; return { snapshot: async () => { throw new Error("unused"); }, read: async () => { throw new Error("unused"); }, close: () => {} }; } });
    await f.manager.enable(WS, "/f");
    await vi.waitFor(() => expect(f.last()).toEqual([{ workspaceId: WS, state: "paused", problems: 0 }]));
    expect(f.waits.at(-1)!.ms).toBe(10 * 60_000);
    expect(connects).toBe(1);
    // Another workspace's hint wakes nothing.
    f.manager.catalogHint(OTHER);
    await Promise.resolve(); await Promise.resolve();
    expect(connects).toBe(1);
    // This workspace's hint (it started) retries at once.
    answer = null;
    f.manager.catalogHint(WS);
    await vi.waitFor(() => expect(f.pull).toHaveBeenCalledTimes(1));
    expect(connects).toBe(2);
    // A hint for a run that is syncing, not paused, wakes no extra pull.
    await vi.waitFor(() => expect(f.waits.at(-1)!.ms).toBe(60_000));
    f.manager.catalogHint(WS);
    await Promise.resolve(); await Promise.resolve();
    expect(f.pull).toHaveBeenCalledTimes(1);
    live = false;
    await f.manager.stop();
  });

  it("a hint can come before the VM's sync is ready: the run retries at 5 s, 15 s, then each minute for 5 minutes, without another hint", async () => {
    let clock = 0, connects = 0, readyAt = Number.POSITIVE_INFINITY;
    const f = fixture({ pausedMs: () => 10 * 60_000, now: () => clock,
      connect: async () => { connects++; if (clock < readyAt) throw new SyncConnectError("paused");
        return { snapshot: async () => { throw new Error("unused"); }, read: async () => { throw new Error("unused"); }, close: () => {} }; } });
    await f.manager.enable(WS, "/f");
    await vi.waitFor(() => expect(f.waits.at(-1)?.ms).toBe(10 * 60_000));
    // The running hint lands before the worker's sync is ready: still paused.
    readyAt = 40_000;
    f.manager.catalogHint(WS);
    await vi.waitFor(() => expect(connects).toBe(2));
    const retries: number[] = [];
    for (const ms of [5_000, 15_000, 60_000]) {
      await vi.waitFor(() => expect(f.waits.at(-1)!.ms).toBe(ms));
      retries.push(ms);
      clock += ms;
      f.waits.at(-1)!.resolve();
      if (clock >= readyAt) break;
      await vi.waitFor(() => expect(connects).toBe(2 + retries.length));
    }
    // Ready on the 60 s retry (at 80 s): synced, with no second hint.
    await vi.waitFor(() => expect(f.pull).toHaveBeenCalledTimes(1));
    expect(retries).toEqual([5_000, 15_000, 60_000]);
    await f.manager.stop();
  });

  it("a hinted run that stays paused for 5 minutes goes back to the long wait", async () => {
    let clock = 0, connects = 0;
    const f = fixture({ pausedMs: () => 10 * 60_000, now: () => clock, connect: async () => { connects++; throw new SyncConnectError("paused"); } });
    await f.manager.enable(WS, "/f");
    await vi.waitFor(() => expect(f.waits.at(-1)?.ms).toBe(10 * 60_000));
    f.manager.catalogHint(WS);
    const seen: number[] = [];
    while (seen.length < 10) {
      await vi.waitFor(() => expect(connects).toBe(2 + seen.length));
      const ms = f.waits.at(-1)!.ms;
      seen.push(ms);
      if (ms === 10 * 60_000) break;
      clock += ms;
      f.waits.at(-1)!.resolve();
    }
    // Retries at 5, 20, 80, 140, 200, 260 and 320 s; the one at 320 s is past the 5 minutes.
    expect(seen).toEqual([5_000, 15_000, 60_000, 60_000, 60_000, 60_000, 60_000, 10 * 60_000]);
    await f.manager.stop();
  });

  it("when catalog events stop, paused runs retry at once and go back to the minute", async () => {
    let live = true, connects = 0;
    const f = fixture({ pausedMs: () => live ? 10 * 60_000 : 60_000, connect: async () => { connects++; throw new SyncConnectError("paused"); } });
    await f.manager.enable(WS, "/f");
    await vi.waitFor(() => expect(f.waits.at(-1)?.ms).toBe(10 * 60_000));
    live = false;
    f.manager.catalogStream(false);
    await vi.waitFor(() => expect(connects).toBe(2));
    await vi.waitFor(() => expect(f.waits.at(-1)!.ms).toBe(60_000));
    // A live stream again changes nothing until the next wait.
    f.manager.catalogStream(true);
    await Promise.resolve(); await Promise.resolve();
    expect(connects).toBe(2);
    await f.manager.stop();
  });
});
