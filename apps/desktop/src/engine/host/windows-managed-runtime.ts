import { lstat, mkdir } from "node:fs/promises";
import path from "node:path";
import { createPrivateWindowsProfile, inspectWindowsStorage, localWindowsPath } from "./windows-profile";

export interface WindowsManagedStorage {
  /** Makes a new folder whose access list admits only this account. */
  create(root: string): void;
  /** Rejects unless `root` and `children` are this account's alone by their access lists as read now. */
  inspect(root: string, children: string[]): Promise<void>;
}

const native: WindowsManagedStorage = { create: createPrivateWindowsProfile, inspect: inspectWindowsStorage };

/** Where under a host's `.zeros-host` folder it keeps managed runtimes on Windows. */
export function windowsManagedRoot(base: string) {
  return path.join(base, "agent-runtimes");
}

/** The folders from just below `root` down to `target`. */
function inside(root: string, target: string) {
  const relative = path.relative(root, target);
  if (!relative || path.isAbsolute(relative) || relative.split(path.sep).includes("..")) throw new Error("Outside managed storage");
  const chain: string[] = [];
  for (let at = root, parts = relative.split(path.sep); parts.length; ) chain.push(at = path.join(at, parts.shift()!));
  return chain;
}

async function existingFolder(folder: string) {
  const info = await lstat(folder).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (info && (info.isSymbolicLink() || !info.isDirectory())) throw new Error("Unsafe managed storage");
  return !!info;
}

async function folderCreated(folder: string) {
  await mkdir(folder).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
  if (!await existingFolder(folder)) throw new Error("Unsafe managed storage");
}

/**
 * Makes the private root under `base` when it is missing, and the folders down to `target` inside it, which
 * inherit its access list. An existing root is checked, never changed.
 */
export async function prepareWindowsManagedFolder(base: string, target: string, storage = native) {
  const root = windowsManagedRoot(base);
  const chain = inside(root, target);
  await folderCreated(base);
  if (!await existingFolder(root)) {
    try { storage.create(root); } catch (error) {
      if (!await existingFolder(root)) throw error;
    }
  }
  await storage.inspect(root, []);
  for (const folder of chain) await folderCreated(folder);
  await storage.inspect(root, chain);
}

/** Rejects unless `file` and every folder above it up to the private root are this account's alone. */
export async function inspectWindowsManagedFile(base: string, file: string, storage = native) {
  const root = windowsManagedRoot(base);
  await storage.inspect(root, inside(root, file));
}

/** Windows' own tar.exe, and the environment it and the version check run with: only the system folder on PATH. */
export function windowsTar(system = process.env.SystemRoot) {
  if (!system || !/^[a-z]:\\Windows$/i.test(system) || !localWindowsPath(system)) throw new Error("Unsupported Windows host location.");
  const bin = path.win32.join(system, "System32");
  return { tar: path.win32.join(bin, "tar.exe"), env: { SystemRoot: system, PATH: bin } };
}
