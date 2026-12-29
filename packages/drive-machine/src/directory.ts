import { closeSync, constants, mkdirSync, openSync, realpathSync } from "node:fs";
import path from "node:path";

/** Resolve only macOS system aliases; never canonicalize mutable descendants here. */
export function resolveSystemPath(file: string): string {
  const target = path.resolve(file);
  if (process.platform === "darwin") {
    for (const prefix of ["/tmp", "/var", "/etc"]) {
      if (target === prefix || target.startsWith(`${prefix}/`))
        return realpathSync(prefix) + target.slice(prefix.length);
    }
  }
  return target;
}

/** Use a held directory descriptor on Linux and Darwin's no-follow path for later rename, unlink and mkdir. */
export function openBoundedDirectorySync(
  directory: string,
  create = false,
  mode = 0o777,
): { fd: number; path: string; close(): void } {
  const target = resolveSystemPath(directory);
  if (process.platform === "darwin") {
    const guarded = `/.nofollow${target}`;
    if (create) mkdirSync(guarded, { recursive: true, mode });
    const fd = openSync(guarded, constants.O_RDONLY | constants.O_DIRECTORY | 0x20000000);
    return { fd, path: guarded, close: () => closeSync(fd) };
  }
  if (process.platform !== "linux") throw new Error("Safe file operations are unavailable on this host.");
  const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  let fd = openSync("/", flags);
  try {
    for (const component of target.split(path.sep).filter(Boolean)) {
      const child = `/proc/self/fd/${fd}/${component}`;
      if (create) {
        try {
          mkdirSync(child, { mode });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
      }
      const next = openSync(child, flags);
      closeSync(fd);
      fd = next;
    }
    return { fd, path: `/proc/self/fd/${fd}`, close: () => closeSync(fd) };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}
