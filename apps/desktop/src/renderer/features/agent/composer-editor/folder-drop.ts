import type { JSONContent } from "@tiptap/core";
import { nativePathForFile } from "@/renderer/platform/runtime";

/** A Files tree row dragged inside the app: its workspace and relative path. */
export const WORKSPACE_PATH_DRAG_TYPE = "application/x-zeros-workspace-path";

export interface WorkspacePathDrag {
  owner: string;
  path: string;
  kind: "file" | "folder";
}

export function writeWorkspacePathDrag(transfer: DataTransfer, value: WorkspacePathDrag): void {
  transfer.setData(WORKSPACE_PATH_DRAG_TYPE, JSON.stringify(value));
  // The tree offers a move for its own reordering; the composer copies.
  transfer.effectAllowed = "copyMove";
}

/** Tag a Files tree row's drag (its row sits inside the tree's shadow root,
 * so it is found on the event's composed path). */
export function tagWorkspaceRowDrag(owner: string | null | undefined, composedPath: readonly EventTarget[], transfer: DataTransfer | null): boolean {
  const row = composedPath.find((target): target is Element =>
    typeof Element !== "undefined" && target instanceof Element && target.hasAttribute("data-item-path"));
  const path = row?.getAttribute("data-item-path");
  if (!owner || !path || !transfer) return false;
  writeWorkspacePathDrag(transfer, { owner, path, kind: row?.getAttribute("data-item-type") === "folder" ? "folder" : "file" });
  return true;
}

export function readWorkspacePathDrag(transfer: DataTransfer | null | undefined): WorkspacePathDrag | null {
  const raw = transfer?.getData(WORKSPACE_PATH_DRAG_TYPE);
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<WorkspacePathDrag>;
    const path = typeof value.path === "string" ? value.path.replace(/\/+$/, "") : "";
    if (typeof value.owner !== "string" || !value.owner || !path || path.startsWith("/") ||
      path.split("/").some(part => part === "" || part === "." || part === "..")) return null;
    return { owner: value.owner, path, kind: value.kind === "folder" ? "folder" : "file" };
  } catch {
    return null;
  }
}

/** The same mention node the @ menu inserts for a workspace file or folder. */
export function pathMentionContent(mentions: readonly { path: string; kind: "file" | "folder" }[]): JSONContent[] {
  return mentions.flatMap(({ path, kind }) => {
    const display = kind === "folder" ? `${path}/` : path;
    const label = (path.split("/").pop() ?? path) + (kind === "folder" ? "/" : "");
    return [
      { type: "mention", attrs: { token: `\`${display}\``, label, path, kind } },
      { type: "text", text: " " },
    ];
  });
}

/** Outside folders attach at most this much, as one group. */
export const MAX_FOLDER_FILES = 50;
export const MAX_FOLDER_BYTES = 25 * 1024 * 1024;
// Hidden entries and these dependency or build folders are never attached.
const SKIPPED_FOLDERS = new Set([
  "node_modules", "bower_components", "vendor", "dist", "build", "out", "target", "coverage",
  "__pycache__", "venv", "Pods", "DerivedData",
]);

export type DroppedItem =
  | { kind: "file"; file: File }
  | { kind: "folder"; name: string; entry: FileSystemDirectoryEntry; path: string | null };

/** Sort a drop or paste into files and folders. Must run during the event:
 * the browser empties the transfer afterwards. */
export function droppedItems(transfer: DataTransfer | null | undefined): DroppedItem[] {
  if (!transfer) return [];
  const items = Array.from(transfer.items ?? []).filter(item => item.kind === "file");
  if (items.length === 0) return Array.from(transfer.files ?? []).map(file => ({ kind: "file", file }));
  const result: DroppedItem[] = [];
  for (const item of items) {
    const entry = item.webkitGetAsEntry?.() ?? null;
    const file = item.getAsFile();
    if (entry?.isDirectory) {
      result.push({ kind: "folder", name: entry.name, entry: entry as FileSystemDirectoryEntry, path: file ? nativePathForFile(file) : null });
    } else if (file) {
      result.push({ kind: "file", file });
    }
  }
  return result;
}

export function hasDroppedFolder(items: readonly DroppedItem[]): boolean {
  return items.some(item => item.kind === "folder");
}

/** A folder's path relative to a Local workspace it sits in, or null. */
export function workspaceRelativeFolder(cwd: string | null | undefined, path: string | null): string | null {
  if (!cwd || !path || !cwd.startsWith("/") || !path.startsWith("/")) return null;
  const root = cwd.replace(/\/+$/, "");
  const folder = path.replace(/\/+$/, "");
  if (!folder.startsWith(`${root}/`)) return null;
  const relative = folder.slice(root.length + 1);
  return relative.split("/").some(part => part === "." || part === "..") ? null : relative;
}

function readBatch(reader: FileSystemDirectoryReader): Promise<FileSystemEntry[]> {
  return new Promise((resolve, reject) => reader.readEntries(resolve, reject));
}

function entryFile(entry: FileSystemFileEntry): Promise<File> {
  return new Promise((resolve, reject) => entry.file(resolve, reject));
}

/** A folder's files, breadth first, within the count and size bounds. */
export async function readFolderFiles(folder: FileSystemDirectoryEntry): Promise<{ files: File[]; complete: boolean }> {
  const files: File[] = [];
  let bytes = 0;
  const queue: FileSystemDirectoryEntry[] = [folder];
  while (queue.length > 0) {
    const reader = queue.shift()!.createReader();
    for (let batch = await readBatch(reader); batch.length > 0; batch = await readBatch(reader)) {
      const sorted = [...batch].sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of sorted) {
        if (entry.name.startsWith(".")) continue;
        if (entry.isDirectory) {
          if (!SKIPPED_FOLDERS.has(entry.name)) queue.push(entry as FileSystemDirectoryEntry);
          continue;
        }
        if (!entry.isFile) continue;
        const file = await entryFile(entry as FileSystemFileEntry);
        if (files.length >= MAX_FOLDER_FILES || bytes + file.size > MAX_FOLDER_BYTES) return { files, complete: false };
        files.push(file);
        bytes += file.size;
      }
    }
  }
  return { files, complete: true };
}
