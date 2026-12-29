import { useEffect } from "react";
import { drive, type DriveOperations, type DriveReply, type DriveFile } from "../../platform/drive";
import { KeyedAsyncCache } from "../../shared/lib/keyed-async-cache";
import { useCachedRead } from "../../state/use-cached-read";
import { driveFileFolder } from "./drive-model";

type Data<K extends keyof DriveOperations> = DriveOperations[K][1];
const entries = new KeyedAsyncCache<Data<"drives">>(1);
const directories = new KeyedAsyncCache<Data<"folder">>({
  maxEntries: 64,
  reconcile(previous, next) {
    if (!previous) return next;
    const old = new Map(previous.files.map((file) => [file.fileId, file]));
    const files = next.files.map((file) => {
      const last = old.get(file.fileId);
      return last && last.versionId === file.versionId && last.path === file.path && last.versions === file.versions
        ? last
        : file;
    });
    if (
      previous.after === next.after &&
      files.length === previous.files.length &&
      files.every((file, i) => previous.files[i] === file) &&
      previous.folders.length === next.folders.length &&
      next.folders.every(
        ({ path, files }, i) => previous.folders[i].path === path && previous.folders[i].files === files,
      )
    )
      return previous;
    return { ...next, files };
  },
});
export const peekFolder = (key: string) => directories.peekSnapshot(key);
export const retryFolder = (key: string) =>
  void directories.load(key, () => readFolder(key), { force: true }).catch(() => {});
const searches = new KeyedAsyncCache<Data<"find">>(12);
const bins = new KeyedAsyncCache<Data<"bin">>(8);
const histories = new KeyedAsyncCache<Data<"history">>(16);
const previews = new KeyedAsyncCache<Data<"read">>(12);
function confirmed<T>(reply: DriveReply<T>): T {
  if (!reply.available) throw new Error(reply.message ?? reply.reason);
  return reply;
}
export function refreshDrive() {
  for (const cache of [entries, directories, searches, bins, histories]) cache.invalidateAll();
}
export function useDrives() {
  useEffect(() => drive.subscribe(refreshDrive), []);
  return useCachedRead(entries, "local", async () => confirmed(await drive.drives({})));
}
export const folderKey = (id: string, folder: string) => JSON.stringify([id, folder]);
async function folderPage(key: string, after?: string) {
  const [id, folder] = JSON.parse(key) as [string, string];
  return confirmed(await drive.folder({ id, folder, after }));
}
function mergePages(first: Data<"folder">, next: Data<"folder">) {
  return { folders: [...first.folders, ...next.folders], files: [...first.files, ...next.files], after: next.after };
}
async function readFolder(key: string) {
  const previous = directories.getSnapshot(key).data;
  const limit = previous ? previous.files.length + previous.folders.length : 0;
  let result = await folderPage(key);
  while (result.after && result.files.length + result.folders.length < limit)
    result = mergePages(result, await folderPage(key, result.after));
  return result;
}
export function useFolder(id: string, folder: string, enabled = true) {
  return useCachedRead(directories, enabled ? folderKey(id, folder) : null, readFolder, { maxAgeMs: 2000 });
}
export function warmFolder(id: string, folder: string) {
  const key = folderKey(id, folder);
  void directories.load(key, () => readFolder(key), { maxAgeMs: 2000 }).catch(() => {});
}
export async function moreFiles(id: string, folder: string) {
  const key = folderKey(id, folder);
  const old = directories.getSnapshot(key).data;
  if (!old?.after) return;
  const next = await folderPage(key, old.after);
  if (directories.getSnapshot(key).data === old) directories.patchData(key, mergePages(old, next));
}
export async function resolveFile(id: string, path: string) {
  const folder = driveFileFolder(path),
    key = folderKey(id, folder);
  let current = await directories.load(key, () => readFolder(key), { maxAgeMs: 2000 });
  while (true) {
    const file = current.files.find((f) => f.path === path);
    if (file || !current.after) return file;
    await moreFiles(id, folder);
    const next = directories.getSnapshot(key).data;
    if (!next || next === current) return;
    current = next;
  }
}
export function useMatches(query: string) {
  const result = useCachedRead(searches, query || null, async (search) => confirmed(await drive.find({ search })));
  const { data, refresh } = result;
  // A different window can supersede this engine search. Retry only while
  // this exact filter is mounted. Stagger retries so two windows can finish.
  useEffect(() => {
    if (!data?.cancelled) return;
    const timer = setTimeout(refresh, 250 + Math.random() * 250);
    return () => clearTimeout(timer);
  }, [data, refresh]);
  return data?.cancelled ? { ...result, data: undefined } : result;
}
export function useDriveBin(id: string) {
  return useCachedRead(bins, id, async (key) => confirmed(await drive.bin({ id: key })));
}
export async function loadMoreDriveBin(id: string) {
  const old = bins.getSnapshot(id).data;
  if (!old?.more) return;
  const next = confirmed(await drive.bin({ id, page: Math.floor(old.files.length / 200) }));
  if (bins.getSnapshot(id).data === old) bins.patchData(id, { files: [...old.files, ...next.files], more: next.more });
}
export function useDriveHistory(file: DriveFile) {
  return useCachedRead(histories, file.fileId, async (fileId) => confirmed(await drive.history({ fileId })));
}
export async function loadOlderDriveVersions(fileId: string) {
  const old = histories.getSnapshot(fileId).data;
  if (old?.before == null) return;
  const next = confirmed(await drive.history({ fileId, before: old.before }));
  if (histories.getSnapshot(fileId).data === old)
    histories.patchData(fileId, { versions: [...old.versions, ...next.versions], before: next.before });
}
export function useDrivePreview(versionId: string | null) {
  return useCachedRead(previews, versionId, async (id) => confirmed(await drive.read({ versionId: id })), {
    maxAgeMs: Infinity,
  });
}
export async function readSavedVersion(versionId: string) {
  return previews.load(versionId, async () => confirmed(await drive.read({ versionId })), { maxAgeMs: Infinity });
}
