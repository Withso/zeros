import { lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import path from "node:path";
import { zerosDataDir } from "../db/paths";

const parent = () => path.join(zerosDataDir(), "private");
const alive = (pid: number) => {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
};

/** A real folder, not a link, that belongs to this person and is closed to everybody else. */
function assertClosed(directory: string): void {
  const stat = lstatSync(directory, { throwIfNoEntry: false });
  const closed = process.platform === "win32" || stat && stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0;
  if (!stat?.isDirectory() || !closed) throw new Error("Zeros' private folder is missing or open to others.");
}

/** Check a folder from createPrivateDirectory again before each later use. */
export function assertPrivateDirectory(directory: string): void {
  assertClosed(parent());
  if (path.dirname(directory) !== realpathSync(parent())) throw new Error("This isn't one of Zeros' private folders.");
  assertClosed(directory);
}

let start: string | null = null;
/** An empty folder for programs that only need some folder to start in: they may read settings from it and from those
 * around it. One for this whole process, made again when it has gone. */
export function privateStartDirectory(): string {
  try {
    if (start) { assertPrivateDirectory(start); return start; }
  } catch { /* Made again below. */ }
  return start = createPrivateDirectory("zeros-start-");
}

/**
 * A new folder for whatever Zeros runs, reads settings from or starts a program in. It lies in Zeros' data folder.
 * The caller removes it. Those of processes that no longer run go when the next one is made.
 */
export function createPrivateDirectory(prefix: string): string {
  if (!/^[a-z][a-z0-9-]*-$/.test(prefix)) throw new Error("A private folder's prefix is lower-case words, each with a dash after it.");
  mkdirSync(parent(), { recursive: true, mode: 0o700 });
  assertClosed(parent());
  const root = realpathSync(parent());
  for (const name of readdirSync(root)) {
    const pid = Number(/-(\d+)-[^-]+$/.exec(name)?.[1]);
    if (!pid || alive(pid)) continue;
    // A read-only folder in it, or on Windows an open file, can prevent that. The next call tries again.
    try { rmSync(path.join(root, name), { recursive: true, force: true }); } catch { /* It stays for now. */ }
  }
  return mkdtempSync(path.join(root, `${prefix}${process.pid}-`));
}
