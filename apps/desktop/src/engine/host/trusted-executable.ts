import { realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute } from "node:path";
import { groupWriteIsTrusted } from "./private-group";
import { localWindowsPath } from "./windows-profile";

const windows = process.platform === "win32";

export async function trustedPath(filename: string, privateGroup = groupWriteIsTrusted) {
  if (!isAbsolute(filename) || await realpath(filename) !== filename) return false;
  if (windows) return localWindowsPath(filename);
  const self = process.getuid?.();
  for (let path = filename; ; path = dirname(path)) {
    const file = await stat(path);
    if (file.uid !== 0 && file.uid !== self) return false;
    // A sticky parent such as /tmp protects this account's directory entry.
    if (!(file.isDirectory() && (file.mode & 0o1000))) {
      if (file.mode & 0o002) return false;
      if ((file.mode & 0o020) && !(file.uid === self && privateGroup(file))) return false;
    }
    if (path === dirname(path)) return true;
  }
}

export async function trustedExecutable(filename: string, name: string, privateGroup = groupWriteIsTrusted) {
  try {
    if (windows && basename(filename).toLowerCase() !== name + ".exe") return false;
    if (!await trustedPath(filename, privateGroup)) return false;
    const info = await stat(filename);
    return info.isFile() && (windows || !!(info.mode & 0o111));
  } catch { return false; }
}
