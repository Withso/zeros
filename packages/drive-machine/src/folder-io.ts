import { randomUUID } from "node:crypto";
import { constants, copyFileSync, linkSync, lstatSync, renameSync, unlinkSync, type Stats } from "node:fs";
import { copyFile, lstat, open, readdir, unlink, rmdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { openBoundedDirectorySync } from "./directory";
import { checkPath, DriveError, Refusal, maxBytes, maxFiles, pathKey } from "@zeros/protocol/drive/names";

export const mark = ".zeros-drive";
export type Seen = { path: string; stat: Stats };
export const absent = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";
export const reason = (error: unknown) =>
  error instanceof Refusal
    ? error.code
    : error instanceof DriveError
      ? error.message
      : "Could not read or write this file.";
export const same = (a: Stats, b: Stats) =>
  a.isFile() &&
  b.isFile() &&
  a.nlink === 1 &&
  b.nlink === 1 &&
  a.size === b.size &&
  a.ino === b.ino &&
  a.dev === b.dev &&
  a.mtimeMs === b.mtimeMs &&
  a.ctimeMs === b.ctimeMs;

export async function localStat(root: string, path: string) {
  let parent = root;
  const parts = path.split("/");
  try {
    for (const part of parts.slice(0, -1)) {
      parent = join(parent, part);
      if (!(await lstat(parent)).isDirectory()) throw new DriveError("Choose a folder without links.");
      if (
        await lstat(join(parent, ".git")).catch((error) => {
          if (!absent(error)) throw error;
        })
      )
        throw new DriveError("This folder belongs to another repository.");
    }
    const stat = await lstat(join(root, path));
    if (!stat.isFile() || stat.nlink !== 1) throw new DriveError("Choose a regular file without links.");
    return stat;
  } catch (error) {
    if (!absent(error)) throw error;
  }
}

export function checkFolders(root: string, path: string) {
  let current = root;
  for (const component of [".", ...path.split("/").slice(0, -1)]) {
    current = join(current, component);
    if (lstatSync(join(current, ".git"), { throwIfNoEntry: false }))
      throw new DriveError("Another repository owns this folder.");
  }
}

// A Mac never tells of the deletion of a file that had two names, even for a
// moment. A clone has only one: it's there whole and at once, and refuses a
// name that's taken. Node can't clone on a Mac, nor can a disk without APFS.
function clone(source: string, target: string) {
  if (process.platform !== "darwin") return false;
  try {
    copyFileSync(source, target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE_FORCE);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw error;
    return false;
  }
}

// Pin the parent through publication. A new file is cloned or linked into a
// free slot atomically, so a concurrent creator always wins. A replacement
// must still match the file inspected on intake, including inode and change time.
export async function publish(
  root: string,
  path: string,
  data: Uint8Array | null,
  expected: Stats | undefined,
  allowed: () => boolean,
  beforePublish?: (file: Stats) => void,
) {
  if (path !== mark) checkPath(path);
  const parent = openBoundedDirectorySync(join(root, dirname(path)), !!data);
  const target = join(parent.path, basename(path)),
    temp = join(parent.path, ".zeros-" + randomUUID());
  let staged = false;
  try {
    if (data) {
      const handle = await open(temp, "wx", 0o600);
      staged = true;
      try {
        await handle.writeFile(data);
        await handle.sync();
        if (beforePublish) beforePublish(await handle.stat());
      } finally {
        await handle.close();
      }
    }
    checkFolders(root, path);
    if (!allowed()) return;
    if (expected && !same(expected, lstatSync(target))) throw new DriveError("File changed while saving.");
    if (!data) {
      if (expected) unlinkSync(target);
      return;
    }
    if (expected) renameSync(temp, target);
    else {
      try {
        if (!clone(temp, target)) linkSync(temp, target);
      } catch (error) {
        if (
          !["ENOTSUP", "EOPNOTSUPP", "EPERM", "ENOSYS", "EXDEV"].includes((error as NodeJS.ErrnoException).code ?? "")
        )
          throw error;
        await copyFile(temp, target, constants.COPYFILE_EXCL);
      }
      // A clone or a copy is another file than the staged one.
      const put = lstatSync(target);
      if (put.ino !== lstatSync(temp).ino) beforePublish?.(put);
      unlinkSync(temp);
    }
    staged = false;
    return lstatSync(target);
  } finally {
    if (staged) await unlink(temp).catch(() => {});
    parent.close();
  }
}

export async function readMark(root: string) {
  const folder = openBoundedDirectorySync(root);
  try {
    const file = join(folder.path, mark);
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error) => {
      if (error.code === "ELOOP" || error.code === "ENXIO") throw new DriveError("Unexpected Drive mark.");
      if (!absent(error)) throw error;
    });
    if (!handle) return;
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 128) throw new DriveError("Unexpected Drive mark.");
      if (!same(stat, await lstat(file))) throw new DriveError("The Drive mark changed.");
      const bytes = Buffer.alloc(129);
      const { bytesRead } = await handle.read(bytes, 0, 129, 0);
      return { id: bytes.toString("utf8", 0, bytesRead).trim(), stat };
    } finally {
      await handle.close();
    }
  } finally {
    folder.close();
  }
}

const staging = /^\.zeros-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export function ignored(name: string) {
  return /^(?:\.DS_Store$|\.localized$|\._|Icon\r$|Thumbs\.db$|desktop\.ini$|~\$|.*\.swp$|\.zeros-)/i.test(name);
}
export async function inspect(root: string, retiring = false, limit = maxFiles, watch?: (path: string) => void) {
  let leftovers = false;
  const directories: string[] = [];
  const files = new Map<string, Seen>(),
    refused = new Map<string, string>();
  let count = 0;
  const visit = async (prefix: string, depth: number) => {
    const folder = openBoundedDirectorySync(join(root, prefix));
    try {
      watch?.(prefix);
      const names = await readdir(folder.path);
      if (names.includes(".git")) throw new DriveError("Another repository owns this folder.");
      for (let i = 0; i < names.length; i += 64) {
        const group = names.slice(i, i + 64);
        const stats = await Promise.all(
          group.map((name) =>
            lstat(join(folder.path, name)).catch((error) => {
              if (!absent(error)) throw error;
            }),
          ),
        );
        for (const [j, name] of group.entries()) {
          if (!depth && name === mark) continue;
          const path = prefix + name,
            stat = stats[j];
          if (!stat) continue;
          if (ignored(name)) {
            if (
              stat.isFile() &&
              stat.nlink === 1 &&
              ((staging.test(name) && (retiring || stat.mtimeMs < Date.now() - 3600000)) ||
                (retiring && name === ".DS_Store"))
            ) {
              const target = join(folder.path, name);
              if (same(stat, lstatSync(target))) unlinkSync(target);
            } else leftovers = true;
            continue;
          }
          if (!stat.isDirectory() && ++count > limit) throw new DriveError(`A Drive holds up to ${limit.toLocaleString("en-US")} files.`);
          try {
            checkPath(path);
            if (stat.isDirectory()) {
              if (depth >= 16) throw new DriveError("A Drive holds up to 16 levels of folders.");
              await visit(path + "/", depth + 1);
              directories.push(path);
            } else {
              if (!stat.isFile() || stat.nlink !== 1) throw new DriveError("Choose a regular file without links.");
              if (stat.size > maxBytes) throw new DriveError("Drive files can be at most 100 MB.");
              const key = pathKey(path);
              if (files.has(key)) throw new DriveError("Another file uses the same name.");
              files.set(key, { path, stat });
            }
          } catch (error) {
            if (absent(error)) continue;
            if (count > limit || !(error instanceof DriveError)) throw error;
            refused.set(path, reason(error));
          }
        }
      }
    } finally {
      folder.close();
    }
  };
  await visit("", 0);
  return { files, refused, leftovers, directories };
}

// Only visit a directory we saw become empty or that the person chose
// to delete. Never recurse through a leftover, or unlink a link.
export async function removeVacant(root: string, path: string, explicit = false) {
  checkPath(path);
  let parent;
  try {
    parent = openBoundedDirectorySync(join(root, dirname(path)));
    const held = openBoundedDirectorySync(join(root, path));
    try {
      const items = await readdir(held.path, { withFileTypes: true });
      // A removed file makes every ancestor a candidate. Finder still
      // needs the metadata of ancestors that have other children.
      if (!explicit && items.some((item) => !item.isFile() || ![".DS_Store", ".localized"].includes(item.name))) return;
      for (const item of items) {
        if (!ignored(item.name) || !item.isFile()) continue;
        const target = join(held.path, item.name);
        const stat = await lstat(target);
        if (same(stat, lstatSync(target))) unlinkSync(target);
      }
    } finally {
      held.close();
    }
    await rmdir(join(parent.path, basename(path)));
  } catch (error) {
    if (
      !absent(error) &&
      !["ENOTEMPTY", "EEXIST", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")
    )
      throw error;
  } finally {
    parent?.close();
  }
}
