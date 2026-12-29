import { AsyncResource } from "node:async_hooks";
import { existsSync } from "node:fs";
import { realpath, rm, stat, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { accountGitSetting, findWorktreeTerritory, runFile, runGit } from "./git-exec";
import { clearLeftIndexFolders, createIndexFolder, readIndex, removeIndexFolder, swapIndex } from "./index-swap";
import { lfsProgram, usesLfs } from "./lfs-files";
import { commonGitDirectory, withWorkspaceMutation } from "./mutation-lock";

/* In a new checkout many files carry the same second as Git's list of them. Git can't tell by the time whether such a file changed, so it reads
 * them again at every look, and Zeros' looks never write the list. So once, in a later second, Git renews a copy of the list, which then takes
 * its place. Nothing waits for this, and without it a workspace is only slower. */

const GIT_MS = 60_000, LOOKUP_MS = 10_000, DRIVE_MS = 2_000, CLOCK_MS = 2_000;
/** Parts of the list that stand for a person's settings: a list in two files, untracked cache, file watcher, folders left out. */
const SETTINGS = ["link", "UNTR", "FSMN", "sdir"];

/** Only an engine turns this on. So nothing begins any more once it quits, and a workspace that is made without one is left alone. */
let on = false;
const refreshes = new Map<string, { stop: AbortController; done: Promise<void> }>();
// A refresh outlives the operation that starts it, and so must not run inside that operation's lock.
const outside = new AsyncResource("zeros-index-refresh");
let turn: Promise<void> = Promise.resolve();
let making = 0, made: Promise<void> = Promise.resolve(), allMade = () => {};
/** Of the refresh that works right now, unless that has given way before. */
let giveWay: AbortController | undefined;

/** Runs what makes a workspace's checkout. No refresh works meanwhile, as it would take the computer from what somebody waits for. */
export async function makingCheckout<T>(make: () => Promise<T>): Promise<T> {
  if (making++ === 0) made = new Promise(resolve => { allMade = resolve; });
  giveWay?.abort();
  try { return await make(); } finally { if (--making === 0) allMade(); }
}

/** Waits no longer than until the stop for something that can't be stopped itself. */
async function untilStopped<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  let stop!: () => void;
  const stopped = new Promise<never>((_, reject) => { stop = () => reject(signal.reason); });
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
  try { return await Promise.race([stopped, work]); } finally { signal.removeEventListener("abort", stop); }
}

/** One at a time, as several workspaces can be made at once. Who is stopped while waiting leaves the queue as it is for the others. */
async function inTurn<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const before = turn;
  let end!: () => void;
  const ended = new Promise<void>(resolve => { end = resolve; });
  turn = before.then(() => ended);
  try {
    await untilStopped(signal, before);
    while (making > 0) await untilStopped(signal, made);
    return await run();
  } finally { end(); }
}

/** Gives way to a workspace that is being made, and then waits for another turn. Only once, so that it ends where many are made one after the other. */
async function inTurnTwice<T>(signal: AbortSignal, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const way = new AbortController();
  try {
    return await inTurn(signal, async () => {
      giveWay = way;
      try { return await run(AbortSignal.any([signal, way.signal])); } finally { giveWay = undefined; }
    });
  } catch (error) {
    if (signal.aborted || !way.signal.aborted) throw error;
    return inTurn(signal, () => run(signal));
  }
}

/** The oldest Git that this was tried with is 2.30. */
async function supported(signal: AbortSignal): Promise<boolean> {
  const [, major, minor] = /(\d+)\.(\d+)/.exec((await runFile("git", ["--version"], { timeoutMs: 5_000, signal })).stdout) ?? [];
  return Number(major) > 2 || Number(major) === 2 && Number(minor) >= 30;
}

/** Without a file's change time, nothing shows an edit of the same size whose old time was put back, once Git's list is newer than the file.
 * Git for Windows gives the time when the file was made instead. */
async function seesChangeTime(root: string, signal: AbortSignal): Promise<boolean> {
  return process.platform !== "win32" && await accountGitSetting(root, "core.trustctime", { unset: "true", signal }) === "true" &&
    /^(?:|default)$/i.test(await accountGitSetting(root, "core.checkStat", { signal }));
}

/** The version of a list and the parts of it that stand for a setting. The parts follow the files, each with a name and a length, up to a
 * checksum of 20 or 32 bytes. */
function form(list: Buffer): string[] {
  const starts = ["TREE", "REUC", "EOIE", "IEOT", ...SETTINGS].flatMap(name => {
    const found: number[] = [];
    for (let at = list.indexOf(name, 12); at >= 0; at = list.indexOf(name, at + 1)) found.push(at);
    return found;
  }).sort((a, b) => a - b);
  for (const start of starts) {
    const names: string[] = [];
    let at = start;
    while (at + 8 <= list.length - 20) {
      names.push(list.toString("latin1", at, at + 4));
      at += 8 + list.readUInt32BE(at + 4);
      if (at === list.length - 32 && start !== at) break;
    }
    if (at === list.length - 20 || at === list.length - 32) return [String(list.readUInt32BE(4)), ...names.filter(name => SETTINGS.includes(name))];
  }
  return [String(list.readUInt32BE(4))];
}

/** Now, by the clock of the disk that keeps the list. */
async function diskTime(folder: string): Promise<number> {
  const file = path.join(folder, "now");
  await writeFile(file, ".");
  return (await stat(file)).mtimeMs;
}

const secondOf = (list: { mtimeMs: number | bigint }) => Math.floor(Number(list.mtimeMs) / 1_000);

async function refresh(workspacePath: string, signal: AbortSignal): Promise<void> {
  const found = findWorktreeTerritory(workspacePath);
  // Without its own Git data a folder would be taken for a part of a repository around it.
  if (!found || found.root !== await realpath(workspacePath)) return;
  const { root } = found, index = await realpath(path.join(found.metadata[0]!, "index")), made = secondOf(await stat(index));
  await sleep(1_050 - Date.now() % 1_000, undefined, { signal, ref: false });
  const folder = await createIndexFolder(found.metadata.at(-1)!, "zeros-index-");
  try {
    const now = await diskTime(folder), early = (made + 1) * 1_000 - now;
    if (Math.abs(now - Date.now()) > CLOCK_MS || early > CLOCK_MS) return;
    if (early > 0) await sleep(early + 50, undefined, { signal, ref: false });
    const swap = await inTurnTwice(signal, stop => renew(root, index, folder, stop));
    if (swap) await withWorkspaceMutation(root, async () => { swap(); }, { signal });
  } finally { await removeIndexFolder(folder); }
}

/** Returns how to put the renewed list in place, or null when it has to stay as it is. */
async function renew(root: string, index: string, folder: string, signal: AbortSignal): Promise<(() => boolean) | null> {
  const able = await supported(signal) && await seesChangeTime(root, signal);
  signal.throwIfAborted();
  if (!able) return null;
  const before = await readIndex(index), listed = secondOf(before.stat), kept = form(before.bytes), start = await diskTime(folder);
  // Another Git wrote it just now, and compared the files itself for that.
  if (start < (listed + 1) * 1_000) return null;
  if (kept.includes("link")) return null;
  // Older Git than 2.36 writes a watcher's part with Zeros' own settings. Only a person's own watcher needs what is in it.
  if (kept.includes("FSMN") && !/^(?:|false|no|off|0)$/i.test(await accountGitSetting(root, "core.fsmonitor", { signal }))) return null;
  const copy = path.join(folder, "index"), program = await usesLfs(root, { signal, timeoutMs: LOOKUP_MS }) ? await untilStopped(signal, lfsProgram(root)) : null;
  signal.throwIfAborted();
  // Left by a Git that had to give way.
  await rm(`${copy}.lock`, { force: true });
  await writeFile(copy, before.bytes);
  // Git reads a file again that isn't older than its list. With a newer time the copy would hide an edit from the second of the checkout.
  await utimes(copy, listed, listed);
  await runGit(root, ["-c", "core.splitIndex=false", "-c", "core.untrackedCache=keep", "update-index", "-q", "--unmerged", "--refresh", "--force-write-index"],
    { env: { GIT_INDEX_FILE: copy }, ...(program ? { lfs: { program } } : {}), signal, timeoutMs: GIT_MS, retryLock: false, withoutFileWatcher: !kept.includes("FSMN") });
  const renewed = await readIndex(copy);
  if (secondOf(renewed.stat) === listed || form(renewed.bytes).join() !== kept.join()) return null;
  // The same for an edit since Git compared the files.
  await utimes(copy, start / 1_000, start / 1_000);
  return () => swapIndex(index, before, copy);
}

export function startIndexRefreshes(): void {
  on = true;
}

/** After a workspace's checkout was made. Returns at once. */
export function refreshIndexLater(workspaceId: string, workspacePath: string): void {
  if (!on) return;
  const stop = new AbortController(), earlier = stopIndexRefresh(workspaceId);
  const done = outside.runInAsyncScope(async () => {
    try {
      await earlier;
      await refresh(workspacePath, stop.signal);
    } catch (error) {
      // Stopped, or the checkout is gone.
      if (stop.signal.aborted || (error as NodeJS.ErrnoException).code === "ENOENT" || !existsSync(workspacePath)) return;
      console.warn("[git-index] the list of a new workspace wasn't refreshed:", error instanceof Error ? error.message : error);
    } finally { if (refreshes.get(workspaceId)?.stop === stop) refreshes.delete(workspaceId); }
  });
  refreshes.set(workspaceId, { stop, done });
}

/** Resolves when its Git has ended and its copy is gone. Undefined when there is nothing to wait for. */
export function stopIndexRefresh(workspaceId: string): Promise<void> | undefined {
  const running = refreshes.get(workspaceId);
  running?.stop.abort();
  return running?.done;
}

export async function stopIndexRefreshes(): Promise<void> {
  on = false;
  await Promise.all([...refreshes.keys()].map(stopIndexRefresh));
}

/** For tests. */
export function indexRefreshSettled(workspaceId: string): Promise<void> {
  return refreshes.get(workspaceId)?.done ?? Promise.resolve();
}

/** After a start: a lock that a killed Zeros left would stop every Git command in its workspace. */
export async function clearLeftIndexLocks(repoRoots: Iterable<string>, signal?: AbortSignal): Promise<void> {
  const cleared = new Set<string>();
  let silent = 0;
  for (const root of new Set(Array.from(repoRoots, root => path.resolve(root)))) {
    // Each drive that doesn't answer keeps one of the few threads that every file of the engine is read with.
    if (signal?.aborted || silent === 2) return;
    const limit = AbortSignal.timeout(DRIVE_MS);
    await untilStopped(signal ? AbortSignal.any([signal, limit]) : limit, (async () => {
      const common = await commonGitDirectory(root);
      if (!common || cleared.has(common)) return;
      cleared.add(common);
      await clearLeftIndexFolders(common);
    })()).catch(() => { if (limit.aborted) silent++; });
  }
}
