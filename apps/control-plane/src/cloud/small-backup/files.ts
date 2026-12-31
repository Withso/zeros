import { isUtf8 } from "node:buffer";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readlinkSync, readSync } from "node:fs";
import { check, escapeBytes } from "./git.js";
import { drive, privateFile, FILE_LIMIT } from "./format.js";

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
      const info = lstatSync(child, { throwIfNoEntry: false });
      // A file or link in a folder's place holds nothing below it. Git calls that deleted, too.
      if (!create && !info?.isDirectory()) return undefined;
      if (!info) mkdirSync(child, { mode: 0o700 });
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
    if (!info.isSymbolicLink() && (!info.isFile() || info.nlink !== 1n)) return "unsafe" as const;
    if (info.size > FILE_LIMIT) return "file_limit" as const;
    const kind = info.isSymbolicLink() ? "link" as const : "file" as const;
    return { kind, ino: info.ino, dev: info.dev, size: info.size, mode: Number(info.mode & 0o777n),
      changed: info.mtimeNs, ctime: info.ctimeNs };
  });
}

export function readFile(root: string, path: string, info: Exclude<ReturnType<typeof inspectFile>, string | undefined>) {
  const bytes = withParent(root, path, false, file => {
    if (info.kind === "link") {
      const text = readlinkSync(file, { encoding: "buffer" });
      const end = lstatSync(file, { bigint: true });
      check(end.isSymbolicLink() && info.ino === end.ino && info.dev === end.dev && info.ctime === end.ctimeNs && info.size === BigInt(text.length));
      return text;
    }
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

// The shared project directory is not itself a checkout. Never descend into
// sibling repositories, even when a checkout has been placed inside .context.
export function projectFiles(root: string, signal: AbortSignal) {
  const files: { path: string; file: ReturnType<typeof inspectFile> | "encoding" | "unreadable" }[] = [];
  function walk(directoryPath: string, prefix: string) {
    const fd = openSync(directoryPath, directory);
    try {
      const base = "/proc/self/fd/" + fd;
      const names = readdirSync(base, { encoding: "buffer" }).sort(Buffer.compare);
      if (names.some(name => name.toString() === ".git")) return;
      for (const raw of names) {
        signal.throwIfAborted();
        if (!isUtf8(raw)) {
          if (prefix) files.push({ path: prefix + escapeBytes(raw), file: "encoding" });
          continue;
        }
        const name = raw.toString();
        const path = prefix + name;
        if (drive(path) || (!prefix && name !== ".context" && !privateFile(name))) continue;
        const next = base + "/" + name;
        try {
          if (lstatSync(next).isDirectory()) {
            if (prefix || name === ".context") walk(next, path + "/");
          } else files.push({ path, file: inspectFile(root, path) });
        } catch {
          signal.throwIfAborted();
          files.push({ path, file: "unreadable" });
        }
      }
    } finally { closeSync(fd); }
  }
  walk(root, "");
  return files;
}
