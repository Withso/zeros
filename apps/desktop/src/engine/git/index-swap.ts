import { createHash } from "node:crypto";
import { closeSync, linkSync, lstatSync, openSync, readFileSync, renameSync, rmSync, statSync, type BigIntStats } from "node:fs";
import { lstat, mkdtemp, open, readdir, realpath, rm } from "node:fs/promises";
import { hostname, uptime } from "node:os";
import path from "node:path";

/* Git's list of files is renewed in a copy, so that nobody's Git has to wait, and the copy then takes the list's place under Git's own lock.
 * That lock is a second name of the copy. After a kill or a power loss this proves whose lock was left, so that the next start can remove it. */

export interface IndexFile { bytes: Buffer; stat: BigIntStats }

const SECOND = 1_000_000_000n, DAY_MS = 86_400_000;
const COMPUTER = createHash("sha256").update(hostname()).digest("hex").slice(0, 8);
const OWNED = /^zeros-(?:index|lfs)-(\d+)-(?:([0-9a-f]{8})-)?/;
/** Where a disk can't link a file, by the system. */
const NO_LINKS = new Set(["ENOTSUP", "EOPNOTSUPP", "EPERM", "ENOSYS", "EMLINK", "EINVAL", "EISDIR"]);
const inUse = new Set<string>();

export async function readIndex(index: string): Promise<IndexFile> {
  // Git never writes into its list but puts a new file in its place, so one open file is one state of it.
  const handle = await open(index);
  try { return { stat: await handle.stat({ bigint: true }), bytes: await handle.readFile() }; } finally { await handle.close(); }
}

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

/** Puts `renewed` in place of Git's list, unless that has changed since `before` or another Git command has the lock. No Git command waits for
 * this lock, it fails. So the content is compared before the lock is taken, and under it only whether that is still the same file. All at once,
 * so that a quit can't come in between. `withoutLinks` is for a caller that has to renew the list on a disk without hard links too. */
export function swapIndex(index: string, before: IndexFile, renewed: string, options: { withoutLinks?: boolean } = {}): boolean {
  const lock = `${index}.lock`;
  if (!sameFile(statSync(index, { bigint: true }), before.stat) || !readFileSync(index).equals(before.bytes)) return false;
  let linked = true;
  try {
    linkSync(renewed, lock);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    if (code === "EEXIST") return false;
    if (!NO_LINKS.has(code)) throw error;
    if (!options.withoutLinks) return false;
    linked = false;
    try { closeSync(openSync(lock, "wx")); } catch (taken) {
      if ((taken as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw taken;
    }
  }
  let held = true;
  try {
    const now = statSync(index, { bigint: true });
    if (!sameFile(now, before.stat)) return false;
    // A disk that keeps only whole seconds shows no difference when a file number is used again within one.
    if ((now.mtimeNs % SECOND === 0n || now.ctimeNs % SECOND === 0n) && !readFileSync(index).equals(before.bytes)) return false;
    renameSync(linked ? lock : renewed, index);
    held = !linked;
  } finally { if (held) rmSync(lock, { force: true }); }
  // Whoever writes into the copy again must not write into Git's list.
  if (linked) rmSync(renewed);
  return true;
}

/** A folder for copies, on the same disk as Git's lists. Its name says which process of which computer uses it. */
export async function createIndexFolder(common: string, prefix: "zeros-index-" | "zeros-lfs-"): Promise<string> {
  const folder = await mkdtemp(path.join(common, `${prefix}${process.pid}-${COMPUTER}-`));
  inUse.add(folder);
  return folder;
}

export async function removeIndexFolder(folder: string): Promise<void> {
  // A Git that was just stopped can still make a file in it.
  try { await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }); } finally { inUse.delete(folder); }
}

function isRunning(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

function isLeft(folder: string, madeMs: number): boolean {
  const [, pid, computer] = OWNED.exec(path.basename(folder)) ?? [];
  if (!pid || inUse.has(folder)) return false;
  // On a network drive it can belong to a Zeros on another computer.
  if (computer && computer !== COMPUTER) return Date.now() - madeMs > DAY_MS;
  // After a restart of the computer the number can belong to any other program.
  if (madeMs < Date.now() - uptime() * 1_000 - 60_000) return true;
  return Number(pid) === process.pid || !isRunning(Number(pid));
}

async function indexLocks(common: string): Promise<string[]> {
  const worktrees = path.join(common, "worktrees"), names = await readdir(worktrees).catch(() => []);
  return Promise.all([common, ...names.map(name => path.join(worktrees, name))].map(async gitDir => {
    const index = path.join(gitDir, "index");
    return `${await realpath(index).catch(() => index)}.lock`;
  }));
}

/** Removes the folders of a Zeros that is gone, and a lock only when it is the same file as a copy in such a folder. */
export async function clearLeftIndexFolders(common: string): Promise<void> {
  for (const name of await readdir(common)) {
    const folder = path.join(common, name), info = OWNED.test(name) ? await lstat(folder).catch(() => null) : null;
    if (!info?.isDirectory() || !isLeft(folder, info.mtimeMs)) continue;
    const copies = (await readdir(folder)).map(file => path.join(folder, file));
    for (const lock of await indexLocks(common)) for (const copy of copies) if (isSameEntry(copy, lock)) rmSync(lock, { force: true });
    await rm(folder, { recursive: true, force: true });
  }
}

function isSameEntry(a: string, b: string): boolean {
  const [one, two] = [a, b].map(file => { try { return lstatSync(file, { bigint: true }); } catch { return null; } });
  return !!one && !!two && one.isFile() && one.dev === two.dev && one.ino === two.ino;
}
