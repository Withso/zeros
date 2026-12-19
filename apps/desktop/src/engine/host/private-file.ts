// Small private files in a host profile root (the stored unlock key, the
// service settings and its stop marker). A file another user could read or
// replace, a link, or a second name for it is refused: on POSIX by mode,
// owner and link count, on Windows by the profile's access list.
import { closeSync, constants, fstatSync, fsyncSync, linkSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { assertWindowsStorage } from "./windows-profile";

export interface PrivateFileDeps {
  platform?: NodeJS.Platform;
  windowsStorage?: typeof assertWindowsStorage;
  uid?: number;
  /** Waits before reading a file again that was still being published. */
  pause?: () => void;
}

/** The file is not a private regular file of this user, or could not be read. */
export class PrivateFileError extends Error {}

/** The file has a second name only while `writePrivateFile` publishes it exclusively: link, then unlink the temporary name. */
class Publishing extends Error {}

/** The file's text, or `null` when it does not exist. One still being published is read again once. */
export function readPrivateFile(root: string, name: string, maxBytes: number, deps: PrivateFileDeps = {}): string | null {
  try { return readOnce(root, name, maxBytes, deps); } catch (error) {
    if (!(error instanceof Publishing)) throw error;
  }
  (deps.pause ?? (() => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100)))();
  try { return readOnce(root, name, maxBytes, deps); } catch (error) {
    throw error instanceof Publishing ? new PrivateFileError() : error;
  }
}

/** Everything is checked through the one descriptor: a link is refused by O_NOFOLLOW, anything else by fstat. */
function readOnce(root: string, name: string, maxBytes: number, deps: PrivateFileDeps): string | null {
  const file = path.join(root, name);
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new PrivateFileError();
  }
  try {
    const platform = deps.platform ?? process.platform;
    const stat = fstatSync(fd);
    const uid = deps.uid ?? process.getuid?.();
    if (stat.isFile() && stat.nlink === 2) throw new Publishing();
    if (!stat.isFile() || stat.size > maxBytes || stat.nlink !== 1 ||
        (platform !== "win32" && ((stat.mode & 0o077) !== 0 || (uid !== undefined && stat.uid !== uid)))) throw new PrivateFileError();
    if (platform === "win32") (deps.windowsStorage ?? assertWindowsStorage)(root, [file]);
    return readFileSync(fd, "utf8");
  } catch (error) {
    throw error instanceof Publishing ? error : new PrivateFileError();
  } finally {
    closeSync(fd);
  }
}

/**
 * Writes `text` through a new private temporary file, then renames it into
 * place, so a reader sees the old file or the whole new one. `exclusive`
 * refuses to replace an existing file; the caller holds the profile lock, so
 * nothing else creates it in between.
 */
export function writePrivateFile(root: string, name: string, text: string, options: { exclusive: boolean }, deps: PrivateFileDeps = {}): "written" | "exists" {
  const file = path.join(root, name);
  const temp = path.join(root, "." + name + "." + randomUUID() + ".tmp");
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeFileSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    if ((deps.platform ?? process.platform) === "win32") (deps.windowsStorage ?? assertWindowsStorage)(root, [temp]);
    // link(2) refuses a file already there in the same step that publishes this one.
    if (options.exclusive) linkSync(temp, file);
    else renameSync(temp, file);
  } catch (error) {
    if (options.exclusive && (error as NodeJS.ErrnoException).code === "EEXIST") return "exists";
    throw error;
  } finally {
    try { unlinkSync(temp); } catch { /* renamed, or already removed */ }
  }
  // The new name is durable once the folder is; Windows has no folder handle to flush.
  if ((deps.platform ?? process.platform) !== "win32") {
    try {
      const dir = openSync(root, constants.O_RDONLY);
      try { fsyncSync(dir); } finally { closeSync(dir); }
    } catch { /* written; only durability across a power loss is weaker */ }
  }
  return "written";
}

/** Removes the file; `false` when it did not exist. */
export function removePrivateFile(root: string, name: string): boolean {
  try {
    unlinkSync(path.join(root, name));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
