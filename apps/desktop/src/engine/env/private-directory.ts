import { lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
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

/** Check a folder from createPrivateDirectory or createRunDirectory again before each later use. */
export function assertPrivateDirectory(directory: string): void {
  const around = path.dirname(directory);
  if (around !== runPath()) {
    assertClosed(parent());
    if (around !== realpathSync(parent())) throw new Error("This isn't one of Zeros' private folders.");
  }
  assertClosed(around);
  assertClosed(directory);
}

const REACHABLE = ".local-zeros-git";

/** A socket's whole path may be this long on macOS. */
const MAX_SOCKET_PATH = 103;

const runPath = () => path.join(realpathSync(homedir()), ".zeros-run");
function runParent(): string {
  const directory = runPath();
  makeClosed(directory);
  return directory;
}

/** The path of a socket from its `parts`, the last one its name. Sockets need a short path, so they have a private folder
 * in the person's home, where every process of this person finds them. Throws when the home's own path is too long. */
export function socketPath(...parts: string[]): string {
  const file = path.join(runParent(), ...parts);
  if (process.platform !== "win32" && Buffer.byteLength(file) > MAX_SOCKET_PATH)
    throw new Error("The path of this computer's home folder is too long for Zeros' sockets.");
  return file;
}

/** Like createPrivateDirectory, for a socket that gets the name `socket` in it, and for programs that others find
 * through PATH: many build scripts can't take a path with a space, and Zeros' data folder on macOS has one. */
export function createRunDirectory(prefix: string, socket?: string): string {
  const directory = create(runParent(), prefix);
  if (socket !== undefined) try { socketPath(path.basename(directory), socket); } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
  return directory;
}

/** Like createRunDirectory, for what an agent's commands on a connected computer must reach: their sandbox hides every
 * folder of Zeros in the home by its name (`hostSandboxDenied`), but not this one. Nothing secret may lie in it. */
export function createReachableDirectory(prefix: string, socket: string): string {
  const parent = path.join(realpathSync(homedir()), REACHABLE);
  makeClosed(parent);
  const directory = create(parent, prefix);
  if (process.platform === "win32" || Buffer.byteLength(path.join(directory, socket)) <= MAX_SOCKET_PATH) return directory;
  rmSync(directory, { recursive: true, force: true });
  throw new Error("The path of this computer's home folder is too long for Zeros' sockets.");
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
  makeClosed(parent());
  return create(realpathSync(parent()), prefix);
}

function makeClosed(directory: string): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  assertClosed(directory);
}

function create(root: string, prefix: string): string {
  if (!/^[a-z][a-z0-9-]*-$/.test(prefix)) throw new Error("A private folder's prefix is lower-case words, each with a dash after it.");
  for (const name of readdirSync(root)) {
    const pid = Number(/-(\d+)-[^-]+$/.exec(name)?.[1]);
    if (!pid || alive(pid)) continue;
    // A read-only folder in it, or on Windows an open file, can prevent that. The next call tries again.
    try { rmSync(path.join(root, name), { recursive: true, force: true }); } catch { /* It stays for now. */ }
  }
  return mkdtempSync(path.join(root, `${prefix}${process.pid}-`));
}
