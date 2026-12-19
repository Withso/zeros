import type { Stats } from "node:fs";
import { lstat, mkdir } from "node:fs/promises";
import { join, sep } from "node:path";
import { isSyncLinkTarget, isSyncPath, type SyncEntry } from "@zeros/protocol/workspace-sync";

export type SyncProblem = { path: string; reason: "invalid_path" | "not_nfc" | "case_collision" | "symlink_outside" | "unsafe_parent" | "local_file" | "type_conflict" | "changed"
  /** This user may not read or write the entry or a folder above it (permissions, macOS privacy). Its record stays. */
  | "permission_denied" };

/** APFS is case-insensitive by default and normalizes Unicode: two cloud paths
 * that fold together cannot both exist here. */
export const foldKey = (path: string) => path.normalize("NFC").toLocaleLowerCase("en-US");

// Additional destination rules leave the wire contract and Unix filenames alone.
// A short-name alias can resolve to an existing directory such as .zeros-sync.
const dosDevice = /^(?:aux|con|prn|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i;
function targetPath(path: string, platform = process.platform): boolean {
  if (!isSyncPath(path)) return false;
  if (platform !== "win32") return true;
  return path.split("/").every(part => part.length <= 255 && !/[. ]$/.test(part) &&
    !/[<>:"|?*]/.test(part) && !Array.from(part).some(c => c.charCodeAt(0) < 32) &&
    !dosDevice.test(part) && !/^[^.]{1,6}~[0-9]+(?:\.|$)/.test(part));
}

/** The cloud paths this Mac may write, in order. A path must pass the wire rule
 * and be NFC; a link target must stay inside the root; of paths that fold
 * together, the first (by byte order) wins and the rest are reported. */
export function admitEntries(entries: readonly SyncEntry[], platform = process.platform): { admitted: SyncEntry[]; problems: SyncProblem[] } {
  const admitted: SyncEntry[] = [], problems: SyncProblem[] = [], seen = new Map<string, string>();
  for (const entry of [...entries].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)) {
    if (!targetPath(entry.path, platform)) { problems.push({ path: entry.path, reason: "invalid_path" }); continue; }
    if (entry.path.normalize("NFC") !== entry.path) { problems.push({ path: entry.path, reason: "not_nfc" }); continue; }
    if (entry.symlink !== undefined && (platform === "win32" || !isSyncLinkTarget(entry.path, entry.symlink))) { problems.push({ path: entry.path, reason: "symlink_outside" }); continue; }
    // A file cannot also be a directory of another admitted path (a/b and a/b/c).
    const key = foldKey(entry.path), first = seen.get(key);
    if (first !== undefined) { problems.push({ path: entry.path, reason: "case_collision" }); continue; }
    seen.set(key, entry.path);
    admitted.push(entry);
  }
  const keys = new Set(admitted.map(entry => foldKey(entry.path)));
  return {
    admitted: admitted.filter(entry => {
      const parts = foldKey(entry.path).split("/");
      for (let index = 1; index < parts.length; index++) if (keys.has(parts.slice(0, index).join("/"))) { problems.push({ path: entry.path, reason: "type_conflict" }); return false; }
      return true;
    }),
    problems,
  };
}

/** Every parent of `path` under `root` is a real directory (never a symlink),
 * created one level at a time when missing. Returns the absolute parent, or
 * null when any component is unsafe. Nothing is created outside the root. */
export async function safeParent(root: string, path: string, create = true, onCreated?: (path: string, info: Stats) => void): Promise<string | null> {
  const parent = await inspectSyncParent(root, path, create, onCreated);
  return parent.kind === "directory" ? parent.path : null;
}

type SyncParent = { kind: "directory"; path: string } | { kind: "missing" | "unsafe" };

export async function inspectSyncParent(
  root: string, path: string, create = false, onCreated?: (path: string, info: Stats) => void,
): Promise<SyncParent> {
  if (!targetPath(path)) return { kind: "unsafe" };
  const parts = path.split("/").slice(0, -1);
  let current = root;
  for (const part of parts) {
    current = join(current, part);
    // A folder this user may not read (macOS privacy, permissions) is an error, never a missing or unsafe parent: the
    // caller skips the entry as permission_denied and keeps its record, never forgetting or replacing it.
    let info = await lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "EACCES" || error.code === "EPERM") throw error;
      return error.code === "ENOENT" ? "missing" as const : "unsafe" as const;
    });
    if (typeof info === "string" && create) {
      const created = await mkdir(current).then(() => true, error => {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        return false;
      });
      info = await lstat(current).catch(() => "unsafe" as const);
      if (created && typeof info !== "string" && info.isDirectory()) onCreated?.(current.slice(root.length + 1).split(sep).join("/"), info);
    }
    if (typeof info === "string") return { kind: info };
    if (info.isSymbolicLink() || !info.isDirectory()) return { kind: "unsafe" };
  }
  return { kind: "directory", path: current };
}
