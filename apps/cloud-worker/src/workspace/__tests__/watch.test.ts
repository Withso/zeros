import { cpSync, renameSync } from "node:fs";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { commandRunner } from "../commands";
import { WorkspaceService } from "../service";
import { SyncService } from "../sync-service";
import { CheckoutWatch } from "../watch";
import { repositoryFixture } from "./repository-fixture";

// Runs right after a watch is set, to replace its folder at the worst moment.
let afterWatch: ((path: string) => void) | undefined;
vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, watch: (...args: Parameters<typeof fs.watch>) => { const watcher = fs.watch(...args); afterWatch?.(String(args[0])); return watcher; } };
});
// Runs before a folder is read, to decide the order of readings that are made side by side.
let beforeStat: ((path: string) => Promise<void> | void) | undefined;
vi.mock("node:fs/promises", async original => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, stat: async (...args: Parameters<typeof fs.stat>) => {
    const after = beforeStat?.(String(args[0]));
    if (after) await after;
    return fs.stat(...args);
  } };
});

const LOOK_MS = 3_000;
const disposals: (() => Promise<void>)[] = [];
beforeEach(() => { vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] }); });
afterEach(async () => { afterWatch = undefined; beforeStat = undefined; for (const dispose of disposals.splice(0)) await dispose(); vi.useRealTimers(); });
/** In steps, so that a busy computer still reads the waiting events in between. */
const pause = async (ms: number) => { for (let left = ms; left > 0; left -= 50) await new Promise(resolve => setTimeout(resolve, 50)); };

/** As the machine does once every file is loaded: the folder is moved aside and another with the same files takes its place. */
function replace(path: string): void { renameSync(path, `${path}-old`); cpSync(`${path}-old`, path, { recursive: true }); }

async function watching() {
  const fixture = await repositoryFixture();
  await mkdir(join(fixture.root, "src")); await writeFile(join(fixture.root, "src/a.txt"), "a\n");
  await fixture.git("add", "."); await fixture.git("commit", "-m", "src");
  const state = { allowed: true }, activity = vi.fn(), lossy = vi.fn();
  /** What the checkout held when each content message went out. */
  const messages: string[][] = [];
  const watch = new CheckoutWatch(fixture.scope, commandRunner(fixture.root), async content => {
    if (content) messages.push([...await readdir(fixture.root), ...await readdir(join(fixture.root, "src")).catch(() => [])]);
  }, { pollingAllowed: () => state.allowed, activity, lossy });
  disposals.push(() => watch.dispose());
  /** Until the events of what was just done are over. */
  const settle = async () => { await pause(250); await watch.flush(); messages.length = 0; lossy.mockClear(); activity.mockClear(); };
  /** Replaces the checkout without one event reaching the watch, as a mount does. */
  const replaceUnheard = async () => { state.allowed = false; replace(fixture.root); await pause(250); await watch.flush(); state.allowed = true; activity.mockClear(); };
  const look = async () => { vi.advanceTimersByTime(LOOK_MS); await watch.flush(); };
  return { ...fixture, watch, state, messages, lossy, activity, settle, replaceUnheard, look };
}

describe("a checkout whose folder is replaced under it", () => {
  it("hears a file written in the folder that took its place, and in one below it", async () => {
    const f = await watching(); await f.watch.start(); await f.settle();
    await f.replaceUnheard(); await f.look();
    expect(f.messages).toHaveLength(1); expect(f.lossy).toHaveBeenCalledOnce();
    // Nobody did anything: a switch must not keep the machine awake.
    expect(f.activity).not.toHaveBeenCalled();
    f.messages.length = 0;
    await writeFile(join(f.root, "new.txt"), "1\n");
    await expect.poll(() => f.messages.at(-1)).toContain("new.txt");
    await f.settle();
    await writeFile(join(f.root, "src/below.txt"), "1\n");
    await expect.poll(() => f.messages.at(-1)).toContain("below.txt");
    await f.settle();
    await f.look(); await f.look();
    expect(f.messages).toEqual([]); expect(f.lossy).not.toHaveBeenCalled();
  });

  it("tells of a change made between the replacement and the next look", async () => {
    const f = await watching(); await f.watch.start(); await f.settle();
    await f.replaceUnheard();
    await writeFile(join(f.root, "src/between.txt"), "1\n");
    await pause(250);
    expect(f.messages).toEqual([]);
    await f.look();
    expect(f.messages).toHaveLength(1); expect(f.messages[0]).toContain("between.txt");
  });

  it("notices a replacement that an event of the old folder reports first", async () => {
    const f = await watching(); await f.watch.start(); await f.settle();
    replace(f.root);
    await expect.poll(() => f.messages.length).toBeGreaterThan(0);
    expect(f.lossy).toHaveBeenCalledOnce();
    await f.settle();
    await writeFile(join(f.root, "src/below.txt"), "1\n");
    await expect.poll(() => f.messages.at(-1)).toContain("below.txt");
  });

  it("notices a folder replaced while its watch is being set", async () => {
    const f = await watching();
    afterWatch = path => { if (path === f.root) { afterWatch = undefined; replace(f.root); } };
    await f.watch.start(); await f.settle();
    await writeFile(join(f.root, "src/below.txt"), "1\n");
    await expect.poll(() => f.messages.at(-1)).toContain("below.txt");
    await f.settle();
    await writeFile(join(f.root, "new.txt"), "1\n");
    await expect.poll(() => f.messages.at(-1)).toContain("new.txt");
  });

  // The readings of one scan are made side by side: the checkout can show its new folder when one below it was read
  // before the replacement. The next look compares only the checkout and Git's folder, so this scan has to notice.
  it.each([["compares its folders", 1], ["checks the watches it has set", 2]] as const)(
    "hears a file below a checkout that is replaced while a scan %s", async (_name, reading) => {
      const f = await watching(), below = join(f.root, "src"), read = new Map<string, number>();
      if (reading === 1) { await f.watch.start(); await f.settle(); }
      let belowRead!: () => void;
      // Its reading is on its way to the old folder; 50 ms later it is there, and only then the checkout is replaced.
      const replacement = new Promise<void>(resolve => { belowRead = resolve; }).then(() => { f.state.allowed = false; replace(f.root); });
      beforeStat = path => {
        const count = (read.get(path) ?? 0) + 1; read.set(path, count);
        if (count !== reading) return;
        if (path === below) setTimeout(belowRead, 50);
        // The next look compares these two: both already show the new folders.
        if (path === f.root || path === join(f.root, ".git")) return replacement;
      };
      if (reading === 1) { f.watch.schedule(true); await f.watch.flush(); } else await f.watch.start();
      // What the old folders still tell of the replacement is not heard, as with a mount.
      await pause(250); await f.watch.flush(); beforeStat = undefined; f.state.allowed = true;
      await f.look(); f.messages.length = 0;
      await writeFile(join(f.root, "src/below.txt"), "1\n");
      await expect.poll(() => f.messages.at(-1)).toContain("below.txt");
    });

  it("watches the replaced Git folder again", async () => {
    const f = await watching(); await f.watch.start(); await f.settle();
    replace(join(f.root, ".git")); await pause(250); await f.look(); await f.settle();
    await writeFile(join(f.root, ".git/index.lock"), "");
    await expect.poll(() => f.messages.length).toBeGreaterThan(0);
  });

  it("keeps its watches while the folder is away, and sends nothing for it", async () => {
    const f = await watching(); await f.watch.start(); await f.settle();
    renameSync(f.root, `${f.root}-old`); await f.settle();
    await f.look(); await f.look();
    expect(f.messages).toEqual([]); expect(f.lossy).not.toHaveBeenCalled();
    renameSync(`${f.root}-old`, f.root); await f.look(); await f.settle();
    await writeFile(join(f.root, "src/below.txt"), "1\n");
    await expect.poll(() => f.messages.at(-1)).toContain("below.txt");
  });
});

it("hears a file in a folder that was deleted and made again", async () => {
  const f = await watching(); await f.watch.start(); await f.settle();
  await rm(join(f.root, "src"), { recursive: true }); await f.settle();
  await mkdir(join(f.root, "src")); await writeFile(join(f.root, "src/a.txt"), "a\n"); await f.settle();
  await writeFile(join(f.root, "src/later.txt"), "1\n");
  await expect.poll(() => f.messages.at(-1)).toContain("later.txt");
  // Only the checkout's own folders end what a Mac may trust.
  expect(f.lossy).not.toHaveBeenCalled();
});

it("gives a Mac a full inventory after the replacement, then each later change", async () => {
  const fixture = await repositoryFixture(), hint = vi.fn();
  const sync = new SyncService(fixture.scope, commandRunner(fixture.root), hint, { bundleDirectory: join(fixture.directory, "bundles") });
  let allowed = true;
  const service = await WorkspaceService.open(fixture.scope, fixture.state, { publish: () => {}, pollingAllowed: () => allowed,
    onContentChange: () => sync.changed(), onWatchLossy: () => sync.lossy(), watchContext: () => sync.active });
  disposals.push(async () => { sync.dispose(); await service.dispose(); });
  type Snapshot = { epoch: string; seq: number; entries?: { path: string }[]; changes?: { path: string }[]; resyncReason?: string };
  const snapshot = async (known?: Snapshot) => await sync.handle("sync.snapshot", known ? { epoch: known.epoch, seq: known.seq } : {}) as Snapshot;
  const first = await snapshot();
  await pause(250); await service.flush(); hint.mockClear();
  allowed = false; replace(fixture.root); await pause(250); await service.flush(); allowed = true;
  vi.advanceTimersByTime(LOOK_MS);
  await expect.poll(() => hint.mock.calls.length).toBeGreaterThan(0);
  const second = await snapshot(first);
  expect(second).toMatchObject({ resyncReason: "unknown_epoch" }); expect(second.epoch).not.toBe(first.epoch);
  await service.flush(); hint.mockClear();
  await writeFile(join(fixture.root, "for-the-mac.txt"), "1\n");
  await expect.poll(() => hint.mock.calls.length).toBeGreaterThan(0);
  expect((await snapshot(second)).changes?.map(entry => entry.path)).toEqual(["for-the-mac.txt"]);
});
