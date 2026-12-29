import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync } from "node:fs";
import { check } from "./git.js";
import { FILE_LIMIT } from "./format.js";

const directory = constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_RDONLY;

// A checkout can replace a parent directory during capture. Hold each parent
// while opening the next, and never follow a link into another checkout.
export function withParent<T>(root: string, path: string, create: boolean, visit: (file: string) => T): T | undefined {
  const parts = path.split("/");
  check(parts.every(p => p && p !== ".." && p !== "." && p !== ".git"));
  const last = parts.pop()!;
  let fd = openSync(root, directory);
  try {
    for (const part of parts) {
      const child = "/proc/self/fd/" + fd + "/" + part;
      if (!lstatSync(child, { throwIfNoEntry: false })) {
        if (!create) return undefined;
        mkdirSync(child, { mode: 0o700 });
      }
      const next = openSync(child, directory);
      closeSync(fd);
      fd = next;
    }
    return visit("/proc/self/fd/" + fd + "/" + last);
  } finally { closeSync(fd); }
}

export function inspectFile(root: string, path: string) {
  return withParent(root, path, false, file => {
    const info = lstatSync(file, { throwIfNoEntry: false, bigint: true });
    if (!info || info.isDirectory()) return;
    if (!info.isFile() || info.nlink !== 1n) return "unsafe" as const;
    if (info.size > FILE_LIMIT) return "file_limit" as const;
    return { ino: info.ino, dev: info.dev, size: info.size, mode: Number(info.mode & 0o777n),
      changed: info.mtimeNs, ctime: info.ctimeNs };
  });
}

export function readFile(root: string, path: string, info: Exclude<ReturnType<typeof inspectFile>, string | undefined>) {
  const bytes = withParent(root, path, false, file => {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const buffer = Buffer.alloc(Number(info.size) + 1);
      let size = 0;
      while (size < buffer.length) {
        const count = readSync(fd, buffer, size, buffer.length - size, size);
        if (!count) break;
        size += count;
      }
      const end = fstatSync(fd, { bigint: true });
      check(info.ino === end.ino && info.dev === end.dev && info.changed === end.mtimeNs &&
        info.ctime === end.ctimeNs && info.size === BigInt(size) && end.size === info.size);
      return buffer.subarray(0, size);
    } finally { closeSync(fd); }
  });
  check(bytes);
  return bytes;
}
