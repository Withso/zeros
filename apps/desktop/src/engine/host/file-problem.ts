import { randomUUID } from "node:crypto";
import { lstatSync, rmSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import { dirname, join } from "node:path";

const FULL = new Set(["ENOSPC", "EDQUOT", "SQLITE_FULL"]);
/** Node has no name for a used-up quota: it says "Unknown system error" and the system's own number. */
const isFull = ({ code, errno }: { code?: unknown; errno?: unknown }) =>
  (typeof code === "string" && FULL.has(code)) || (typeof errno === "number" && Math.abs(errno) === constants.errno.EDQUOT);
/** Lines in which Git passes on what the other side said: a server without room says nothing about this computer. */
const FROM_THERE = /^\s*(?:remote:|(?:error|fatal): remote |! \[remote )/;
const saysFull = (stderr: string) => stderr.split(/[\r\n]+/).some(line => !FROM_THERE.test(line) && /No space left on device|Disk quota exceeded/i.test(line));

/** SQLite's own words for a write that failed. Behind it can be a share of the disk that was used up before, or anything else. */
const couldNotWrite = ({ code }: { code?: unknown }) => typeof code === "string" && code.startsWith("SQLITE_IOERR");

/** Whether something failed because this computer's disk is full, or its account's share of it.
 * `look` answers for the database, which doesn't always say why it couldn't write. */
export function noSpaceLeft(error: unknown, look?: () => boolean): boolean {
  if (error === null || typeof error !== "object") return false;
  const { context, cause } = error as { context?: { stderr?: unknown }; cause?: unknown };
  // Git says it only in words.
  return isFull(error) || saysFull(String(context?.stderr ?? "")) || (!!look && couldNotWrite(error) && look()) || noSpaceLeft(cause, look);
}

/** Whether `folder` can't take even a little more. Asked only once something failed there without a reason. */
export function diskFull(folder: string): boolean {
  const file = join(folder, `.room-${randomUUID()}`);
  try {
    writeFileSync(file, Buffer.alloc(64 * 1024), { flag: "wx", mode: 0o600 });
    return false;
  } catch (error) {
    return noSpaceLeft(error);
  } finally {
    try { rmSync(file, { force: true }); } catch { /* It takes no room once there is none. */ }
  }
}

/** What the file system refused, in words for the owner at this computer. Null for any other failure. */
export function fileProblem(error: unknown): string | null {
  const { code, path, cause } = (error ?? {}) as { code?: unknown; path?: unknown; cause?: unknown };
  if (typeof path !== "string" || typeof code !== "string") return cause ? fileProblem(cause) : null;
  if (isFull(error as object)) return `There is no space left for ${path}.`;
  if (code === "EROFS") return `${path} is on a read-only disk.`;
  if (code === "ENOTDIR" || code === "EEXIST") return `${fileAbove(path)} is a file, and Zeros needs a folder there. Move it away, then try again.`;
  if (code === "EBUSY") return `Another program, such as a virus scanner, is using ${path}. Wait a moment, then try again.`;
  if (code === "EACCES" || code === "EPERM") return `Zeros may not use ${path}. Check its owner and permissions, then try again.`;
  return null;
}

/** The part of `path` that is in the way. */
function fileAbove(path: string): string {
  for (let at = path; at !== dirname(at); at = dirname(at)) {
    try { return lstatSync(at).isDirectory() ? path : at; } catch { /* below the one in the way */ }
  }
  return path;
}
