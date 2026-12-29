import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import path from "node:path";

import { resolveSystemPath } from "@zeros/drive-machine/directory";
export { resolveSystemPath, openBoundedDirectorySync } from "@zeros/drive-machine/directory";

/** Only an independently approved root may be canonicalized; never follow descendant symlinks. */
export function openBoundedFileSync(file: string, root?: string): number {
  let target = path.resolve(file);
  if (root) {
    const relative = path.relative(path.resolve(root), target);
    if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
      throw new Error("File is outside its approved root.");
    target = path.join(realpathSync(root), relative);
  } else target = resolveSystemPath(target);
  if (process.platform === "darwin")
    return openSync(target, constants.O_RDONLY | constants.O_NONBLOCK | 0x20000000, 0o600);
  if (process.platform === "win32") return openWindowsFileNoFollow(target);
  if (process.platform !== "linux") throw new Error("Safe configuration reads are unavailable on this host.");
  const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  let directory = openSync("/", directoryFlags);
  try {
    for (const component of path.dirname(target).split(path.sep).filter(Boolean)) {
      const next = openSync(`/proc/self/fd/${directory}/${component}`, directoryFlags);
      closeSync(directory);
      directory = next;
    }
    return openSync(`/proc/self/fd/${directory}/${path.basename(target)}`, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  } finally { closeSync(directory); }
}

/**
 * Windows has no O_NOFOLLOW or descriptor-relative open. Node's lstat reports symlinks and junctions as links, so
 * each component is refused if it is one, and the opened file must be the one lstat saw. A link swapped into a
 * folder between those checks by a program running as this user is not caught.
 */
function openWindowsFileNoFollow(target: string): number {
  const { root } = path.parse(target);
  let current = root;
  let seen: { dev: bigint; ino: bigint } | null = null;
  for (const component of target.slice(root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    const info = lstatSync(current, { bigint: true });
    if (info.isSymbolicLink()) throw Object.assign(new Error("Refusing to follow a link."), { code: "ELOOP" });
    seen = info;
  }
  const fd = openSync(target, constants.O_RDONLY, 0o600);
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!seen || opened.dev !== seen.dev || opened.ino !== seen.ino) throw Object.assign(new Error("File changed while opening."), { code: "ELOOP" });
    return fd;
  } catch (error) { closeSync(fd); throw error; }
}

/** The caller owns the checked descriptor and its current offset; never reopen its path. */
export function readBoundedUtf8DescriptorSync(
  fd: number,
  maxBytes: number,
): string {
  return readBoundedBufferDescriptorSync(fd, maxBytes).toString("utf8");
}

export function readBoundedBufferDescriptorSync(fd: number, maxBytes: number): Buffer {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0)
    throw new Error("Invalid file read limit.");
  const info = fstatSync(fd);
  if (!info.isFile())
    throw Object.assign(new Error("Expected a regular file."), {
      code: info.isDirectory() ? "EISDIR" : "EINVAL",
    });
  if (info.size > maxBytes) throw new Error("File is too large.");
  const bytes = Buffer.alloc(info.size + 1);
  let offset = 0;
  while (offset < bytes.length) {
    const count = readSync(fd, bytes, offset, bytes.length - offset, null);
    if (count === 0) break;
    offset += count;
  }
  const after = fstatSync(fd);
  if (offset !== info.size || after.size !== info.size || after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs)
    throw new Error("File changed during read.");
  return bytes.subarray(0, offset);
}

/** The default permits symlinks for native configuration; nonblocking open prevents a FIFO from waiting for a writer. */
export function readBoundedUtf8FileSync(
  file: string,
  maxBytes: number,
  policy?: { noFollow: true; root?: string },
): string {
  const fd = policy ? openBoundedFileSync(file, policy.root) : openSync(file, constants.O_RDONLY | constants.O_NONBLOCK, 0o600);
  try {
    return readBoundedUtf8DescriptorSync(fd, maxBytes);
  } finally {
    closeSync(fd);
  }
}
