import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { zerosDataDir } from "../src/engine/db/paths";
import { readBoundedUtf8FileSync } from "../src/engine/files/bounded-read-sync";

export interface SavedOpenApp {
  id: string;
  bundleId: string;
  name: string;
  path: string;
  foundPath?: string;
}

export const MAX_ADDED_APPS = 50;
const MAX_BYTES = 512 * 1024;
const file = () => path.join(zerosDataDir(), "open-apps.json");

export function validBundleId(id: unknown): id is string {
  return typeof id === "string" && id.length <= 255 && /^[\w-]+(?:\.[\w-]+)+$/.test(id);
}

function validEntry(row: SavedOpenApp): boolean {
  return row && typeof row.id === "string" &&
    /^(?:added:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|[a-z][a-z0-9-]*)$/.test(row.id) &&
    validBundleId(row.bundleId) &&
    typeof row.name === "string" && row.name.length > 0 &&
    (row.foundPath === undefined || (typeof row.foundPath === "string" && path.isAbsolute(row.foundPath) && row.foundPath.endsWith(".app"))) &&
    typeof row.path === "string" && path.isAbsolute(row.path) && /\.app$/i.test(row.path);
}

function validList(apps: SavedOpenApp[]): boolean {
  return Array.isArray(apps) && apps.length <= MAX_ADDED_APPS + 64 &&
    apps.every(validEntry) && new Set(apps.map(row => row.id)).size === apps.length &&
    new Set(apps.map(row => row.bundleId.toLowerCase())).size === apps.length;
}

function read(): { apps: SavedOpenApp[]; status: "ok" | "newer" | "damaged" | "unreadable" } {
  let text: string;
  try {
    text = readBoundedUtf8FileSync(file(), MAX_BYTES, { root: zerosDataDir(), noFollow: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { apps: [], status: "ok" };
    try {
      const info = lstatSync(file());
      if (info.isFile() && info.size > MAX_BYTES) return { apps: [], status: "damaged" };
    } catch {
      // Other read failures must not authorize replacing the file.
    }
    return { apps: [], status: "unreadable" };
  }
  try {
    const data = JSON.parse(text);
    if (data.version > 1) return { apps: [], status: "newer" };
    if (data.version === 1 && validList(data.apps)) return { apps: data.apps, status: "ok" };
  } catch {
    // Preserve malformed data on the next explicit edit.
  }
  return { apps: [], status: "damaged" };
}

export function savedOpenApps(): SavedOpenApp[] {
  return read().apps;
}

// Re-read immediately before mutation so a background name refresh cannot
// overwrite another window's removal or a file from a newer version.
export function changeOpenApps(edit: (apps: SavedOpenApp[]) => boolean): void {
  const { apps, status } = read();
  if (status === "newer" || status === "unreadable") throw new Error("Cannot update the app list.");
  if (!edit(apps)) return;
  const text = JSON.stringify({ version: 1, apps });
  if (!validList(apps) || Buffer.byteLength(text) > MAX_BYTES) throw new Error("App list too large.");
  const target = file();
  const temp = target + "." + randomUUID() + ".tmp";
  const backup = status === "damaged" ? target + ".damaged-" + randomUUID() : null;
  mkdirSync(path.dirname(target), { recursive: true });
  try {
    writeFileSync(temp, text, { flag: "wx", mode: 0o600 });
    if (backup) renameSync(target, backup);
    try {
      renameSync(temp, target);
    } catch (error) {
      if (backup) renameSync(backup, target);
      throw error;
    }
  } finally {
    rmSync(temp, { force: true });
  }
}
