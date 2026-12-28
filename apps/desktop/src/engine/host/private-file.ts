// Small private files in a host profile root (the stored unlock key, the
// service settings and its stop marker). A file another user could read or
// replace, a link, or a second name for it is refused: on POSIX by mode,
// owner and link count, on Windows by the profile's access list.
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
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

/** Somebody is writing it: it has a second name only while `writePrivateFile` publishes it exclusively, or it was replaced while Windows checked it. */
class Publishing extends Error {}

/** The file's text, or `null` when it does not exist. One that somebody is writing is read again once. */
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
  const file = path.join(root, name), platform = deps.platform ?? process.platform;
  let fd: number, text: string, opened: string | null = null;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new PrivateFileError();
  }
  try {
    const stat = fstatSync(fd);
    const uid = deps.uid ?? process.getuid?.();
    if (stat.isFile() && stat.nlink === 2) throw new Publishing();
    if (!stat.isFile() || stat.size > maxBytes || stat.nlink !== 1 ||
        (platform !== "win32" && ((stat.mode & 0o077) !== 0 || (uid !== undefined && stat.uid !== uid)))) throw new PrivateFileError();
    if (platform === "win32") opened = identityOf(fd);
    text = readFileSync(fd, "utf8");
  } catch (error) {
    throw error instanceof Publishing ? error : new PrivateFileError();
  } finally {
    closeSync(fd);
  }
  if (platform === "win32") {
    // The check starts PowerShell, which takes seconds. Windows lets nobody replace a file that is open, so it is closed by now.
    let refused = false;
    try { (deps.windowsStorage ?? assertWindowsStorage)(root, [file]); } catch { refused = true; }
    if (identityOf(file) !== opened) throw new Publishing();
    if (refused) throw new PrivateFileError();
  }
  return text;
}

function identityOf(file: string | number): string | null {
  const stat = typeof file === "number" ? fstatSync(file, { bigint: true }) : lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return stat ? `${stat.dev}:${stat.ino}` : null;
}

/**
 * Writes `text` through a new private temporary file, then renames it into
 * place, so a reader sees the old file or the whole new one. `exclusive`
 * refuses to replace an existing file; the caller holds the profile lock, so
 * nothing else creates it in between.
 */
export function writePrivateFile(root: string, name: string, text: string, options: { exclusive: boolean; expected?: string }, deps: PrivateFileDeps = {}): "written" | "exists" {
  const file = path.join(root, name);
  const temp = path.join(root, "." + name + "." + randomUUID() + ".tmp");
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    try {
      writeFileSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if ((deps.platform ?? process.platform) === "win32") (deps.windowsStorage ?? assertWindowsStorage)(root, [temp]);
    // A generated file must still have its original permissions and contents after the temporary file was flushed.
    if (options.expected !== undefined && ((lstatSync(file).mode & 0o7777) !== 0o600 ||
        readPrivateFile(root, name, Buffer.byteLength(options.expected), deps) !== options.expected)) return "exists";
    // link(2) refuses a file already there in the same step that publishes this one.
    if (options.exclusive) linkSync(temp, file);
    else renameSync(temp, file);
  } catch (error) {
    if (options.exclusive && (error as NodeJS.ErrnoException).code === "EEXIST") return "exists";
    throw error;
  } finally {
    try { unlinkSync(temp); } catch { /* renamed */ }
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
