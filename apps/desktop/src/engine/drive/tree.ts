import { basename, dirname, join } from "node:path";
import { homedir } from "node:os";
import { lstatSync, mkdirSync, readdirSync, renameSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { checkPath, Refusal, pathKey } from "@zeros/protocol/drive/names";
import { openBoundedDirectorySync } from "../files/bounded-read-sync";
import { openZerosDb } from "../db/database";
import { absent, ignored, mark, publish, readMark, removeVacant, type Place } from "./folder-io";
import { names } from "./projects";
import type { DriveStore } from "./store";
import type { DriveFolder } from "../../shared/drive";
import { driveChanged } from "./events";

export const prefixFor = (folder: string) => (folder ? pathKey(checkPath(folder)) + "/" : "");
export const bounds = (prefix: string) => [prefix, prefix ? prefix.slice(0, -1) + "0" : "\u{10ffff}"];
export function validPath(path: string, folder = false) {
  const parts = checkPath(path).split("/");
  if (parts.some(ignored) || parts.length > (folder ? 16 : 17))
    throw new Refusal("name", "Choose a visible name within 16 folders.");
  return parts.join("/");
}
function directory(path: string) {
  try {
    return openBoundedDirectorySync(path);
  } catch (error) {
    if (!absent(error)) throw error;
  }
}
async function own(place: Place, create = false) {
  const held = directory(place.root);
  if (!held && !create) return false;
  held?.close();
  if (!held) openBoundedDirectorySync(place.root, true).close();
  const owner = await readMark(place.root);
  if (owner && owner.id !== place.drive) throw new Refusal("gone", "Another Drive owns this folder.");
  if (!owner && create) await publish(place.root, mark, Buffer.from(place.drive), undefined, () => true);
  return !!owner || create;
}
async function childFolders(root: string, path: string) {
  const held = directory(join(root, path));
  if (!held) return [];
  try {
    const entries = await readdir(held.path, { withFileTypes: true });
    if (entries.some((e) => e.name === ".git")) return [];
    const paths: string[] = [];
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      try {
        paths.push(validPath(path ? path + "/" + e.name : e.name, true));
      } catch (error) {
        if (!(error instanceof Refusal)) throw error;
      }
    }
    return paths;
  } finally {
    held.close();
  }
}
export async function* directoryNames(place: Place) {
  if (!(await own(place))) return;
  const queue = [""];
  for (const folder of queue) {
    for (const path of await childFolders(place.root, folder)) {
      yield path;
      queue.push(path);
    }
  }
}
export async function foldersIn(place: Place, folder: string) {
  const prefix = prefixFor(folder);
  const map = new Map<string, DriveFolder>();
  if (await own(place))
    for (const path of await childFolders(place.root, folder)) map.set(pathKey(path), { path, files: 0 });
  const start = Array.from(prefix).length + 1;
  const [from, to] = bounds(prefix);
  // The shipped engine uses Bun's SQLite, which cannot mix positional and named values.
  const rows = openZerosDb()
    .prepare(
      `SELECT path,count(*) files FROM drive_files INDEXED BY drive_live_path
 WHERE drive_id=@drive AND deleted_at IS NULL AND path_key>=@from AND path_key<@to AND instr(substr(path_key,@start),'/')>0
 GROUP BY substr(path_key,@start,instr(substr(path_key,@start),'/')-1)`,
    )
    .all({ drive: place.drive, from, to, start }) as DriveFolder[];
  const depth = folder ? folder.split("/").length + 1 : 1;
  for (const row of rows) {
    const path = row.path.split("/").slice(0, depth).join("/");
    map.set(pathKey(path), { path, files: row.files });
  }
  return [...map.keys()].sort().map((key) => map.get(key)!);
}

function free(parent: string, name: string, except?: string) {
  const key = pathKey(name);
  if (readdirSync(parent).some((item) => item !== except && pathKey(item) === key))
    throw new Refusal("taken", "Another file or folder uses this name.");
}
export async function createItem(store: DriveStore, place: Place, path: string, folder: boolean) {
  const { drive, root } = place;
  const view = names(openZerosDb(), drive);
  const parts = path.split("/");
  for (let i = 1; i <= parts.length; i++)
    if (view.taken(pathKey(parts.slice(0, i).join("/")), i === parts.length))
      throw new Refusal("taken", "Another file or folder uses this name.");
  if (await own(place, folder)) {
    const parentPath = dirname(path);
    const parent =
      directory(join(root, parentPath)) ??
      (folder && parentPath !== "." && view.taken(pathKey(parentPath), true)
        ? openBoundedDirectorySync(join(root, parentPath), true)
        : undefined);
    if (parent) {
      try {
        free(parent.path, basename(path));
        if (folder) mkdirSync(join(parent.path, basename(path)), { mode: 0o700 });
      } finally {
        parent.close();
      }
    } else if (folder) throw new Refusal("gone", "Open an existing folder first.");
  }
  if (folder) {
    driveChanged();
    return;
  }
  const answer = await store.create(drive, path);
  if (answer.result === "refused") throw new Refusal(answer.code, answer.code);
  return answer.newest!;
}

export async function renameItem(
  store: DriveStore,
  place: Place,
  path: string,
  name: string,
  folder: boolean,
  fileId?: string,
) {
  const parent = (await own(place)) ? directory(join(place.root, dirname(path))) : undefined;
  try {
    const from = basename(path);
    const disk = parent && readdirSync(parent.path).find((item) => pathKey(item) === pathKey(from));
    if (parent) free(parent.path, name, disk);
    if (disk && parent) {
      const stat = lstatSync(join(parent.path, disk));
      if (folder ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)
        throw new Refusal("name", "Choose a regular file or folder.");
    }
    if (folder && !disk && !subtree(place.drive, path).length) throw new Refusal("gone", "The folder has moved.");
    const result = await store.rename(
      place.drive,
      path,
      name,
      folder,
      fileId,
      parent && disk
        ? (next) => {
            free(parent.path, basename(next), disk);
            renameSync(join(parent.path, disk), join(parent.path, basename(next)));
          }
        : undefined,
    );
    driveChanged();
    return result;
  } finally {
    parent?.close();
  }
}
function subtree(drive: string, folder: string) {
  const prefix = prefixFor(folder);
  return openZerosDb()
    .prepare(
      "SELECT id file,newest_id base,path FROM drive_files WHERE drive_id=? AND deleted_at IS NULL AND path_key>=? AND path_key<?",
    )
    .all(drive, ...bounds(prefix)) as { file: string; base: string; path: string }[];
}
async function descendants(place: Place, folder: string) {
  const all = [folder];
  if (await own(place)) for (const path of all) all.push(...(await childFolders(place.root, path)));
  return all;
}
export async function deleteFolder(store: DriveStore, place: Place, folder: string, sync: () => Promise<unknown>) {
  await own(place);
  const paths = await descendants(place, folder);
  const result = await store.deleteSelection(
    place.drive,
    subtree(place.drive, folder),
    { who: "person" },
    undefined,
    folder,
  );
  let kept = false;
  if (result.count)
    await sync().catch(() => {
      kept = true;
    });
  // The deletion may have committed already. Preserve the receipt even
  // if Finder has an unsupported file or a concurrent writer.
  for (const path of paths.reverse())
    await removeVacant(place.root, path, true).catch(() => {
      kept = true;
    });
  const remaining = directory(join(place.root, folder));
  if (remaining) {
    kept = true;
    remaining.close();
  }
  driveChanged();
  return { count: result.count, groupId: result.groupId, skipped: result.skipped.length, kept };
}
export async function downloadFolder(store: DriveStore, place: Place, folder: string) {
  const paths = await descendants(place, folder);
  const files = subtree(place.drive, folder);
  if (!files.length && !paths.slice(1).length) {
    const check = directory(join(place.root, folder));
    if (!check) throw new Refusal("gone", "The folder has moved.");
    check.close();
  }
  const downloads = join(homedir(), "Downloads");
  const parent = openBoundedDirectorySync(downloads, true);
  let saved: string;
  try {
    for (let i = 1; ; i++) {
      const name = basename(folder) + (i === 1 ? "" : " " + i);
      try {
        mkdirSync(join(parent.path, name), { mode: 0o700 });
        saved = join(downloads, name);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
  } finally {
    parent.close();
  }
  const depth = folder.split("/").length;
  const relative = (path: string) => checkPath(path.split("/").slice(depth).join("/"));
  for (const path of paths.slice(1)) openBoundedDirectorySync(join(saved, relative(path)), true).close();
  for (const row of files) await publish(saved, relative(row.path), await store.read(row.base), undefined, () => true);
  return { saved };
}
