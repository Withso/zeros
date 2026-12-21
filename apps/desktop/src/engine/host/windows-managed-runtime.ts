import { lstat, mkdir } from "node:fs/promises";
import path from "node:path";
import { createPrivateWindowsProfile, inspectWindowsStorage, localWindowsPath } from "./windows-profile";

export interface WindowsManagedStorage {
  create(root: string): void;
  inspect(root: string, children: string[]): Promise<void>;
}

const native: WindowsManagedStorage = { create: createPrivateWindowsProfile, inspect: inspectWindowsStorage };

export function windowsManagedRoot(base: string) {
  return path.join(base, "agent-runtimes");
}

function inside(root: string, target: string) {
  const relative = path.relative(root, target);
  if (!relative || path.isAbsolute(relative) || relative.split(path.sep).includes("..")) throw new Error("Outside managed storage");
  const chain: string[] = [];
  let at = root;
  for (const part of relative.split(path.sep)) {
    at = path.join(at, part);
    chain.push(at);
  }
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

// Children inherit the private root ACL. Never change permissions on an existing root.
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

export async function inspectWindowsManagedFile(base: string, file: string, storage = native) {
  const root = windowsManagedRoot(base);
  await storage.inspect(root, inside(root, file));
}

export function windowsTar(system = process.env.SystemRoot) {
  if (!system || !/^[a-z]:\\Windows$/i.test(system) || !localWindowsPath(system)) throw new Error("Unsupported Windows host location.");
  const bin = path.win32.join(system, "System32");
  return { tar: path.win32.join(bin, "tar.exe"), env: { SystemRoot: system, PATH: bin } };
}
