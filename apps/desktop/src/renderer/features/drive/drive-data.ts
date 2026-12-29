import { useEffect, useState } from "react";

import {
  drive,
  type DriveFile,
  type DriveInfo,
  type DrivePreview,
  type DriveReply,
  type DriveUnavailable,
  type DriveVersion,
} from "../../platform/drive";
import { KeyedAsyncCache } from "../../shared/lib/keyed-async-cache";
import { useCachedRead } from "../../state/use-cached-read";
import { mergeDriveChanges } from "./drive-model";

const DRIVE_PAGE = 200;

export interface DriveListing {
  available: true;
  info: DriveInfo;
  files: DriveFile[];
  more: boolean;
}
interface DriveFiles {
  files: DriveFile[];
  more: boolean;
}

const listings = new KeyedAsyncCache<DriveListing | DriveUnavailable>(32);
const searches = new KeyedAsyncCache<DriveFiles>(16);
const bins = new KeyedAsyncCache<DriveFiles>(32);
const histories = new KeyedAsyncCache<{ versions: DriveVersion[]; before: number | null }>(32);
/** A version never changes, so its content is read once. */
const previews = new KeyedAsyncCache<DrivePreview>(24);

/** A passing failure keeps the last confirmed files; a refusal is an answer. */
function confirmed<T>(reply: DriveReply<T>): { available: true } & T {
  if (!reply.available) throw new Error(reply.reason);
  return reply;
}

async function readListing(repoRoot: string): Promise<DriveListing | DriveUnavailable> {
  const info = await drive.get({ repoRoot });
  if (!info.available) {
    if (info.reason === "io") throw new Error(info.reason);
    return info;
  }
  const last = listings.getSnapshot(repoRoot).data;
  if (last?.available && last.info.id === info.id) {
    let { files } = last;
    for (let since = last.info.counter; ; ) {
      const changes = confirmed(await drive.changes({ repoRoot, since }));
      if (changes.reset) break;
      files = mergeDriveChanges(files, changes.files);
      if (!changes.more) return { available: true, info: { ...info, counter: changes.next }, files, more: last.more };
      since = changes.next;
    }
  }
  const first = confirmed(await drive.list({ repoRoot, page: 0 }));
  return { available: true, info, files: [...(first.pinned ?? []), ...first.files], more: first.more };
}

export function useDriveListing(repoRoot: string, active: boolean) {
  useEffect(() => {
    if (!active) return;
    return drive.subscribe(() => refreshDrive(repoRoot));
  }, [repoRoot, active]);
  return useCachedRead(listings, repoRoot, () => readListing(repoRoot), { enabled: active });
}

export function refreshDrive(repoRoot: string): void {
  listings.invalidate(repoRoot);
  bins.invalidate(repoRoot);
  for (const key of searches.keys()) if ((JSON.parse(key) as string[])[0] === repoRoot) searches.invalidate(key);
}

/** Overlaps the shown files instead of trusting page edges, which move as files change. */
export async function loadMoreDriveFiles(repoRoot: string): Promise<void> {
  const last = listings.getSnapshot(repoRoot).data;
  if (!last?.available || !last.more) return;
  const page = confirmed(await drive.list({ repoRoot, page: Math.floor(last.files.length / DRIVE_PAGE) }));
  const now = listings.getSnapshot(repoRoot).data;
  if (!now?.available) return;
  const shown = new Set(now.files.map((file) => file.fileId));
  listings.patchData(repoRoot, {
    ...now,
    files: [...now.files, ...page.files.filter((file) => !shown.has(file.fileId))],
    more: page.more,
  });
}

interface TextHits {
  key: string | null;
  files: DriveFile[];
  searching: boolean;
  /** The Drive's counter that a finished search read, else null. */
  read: number | null;
}

/** Names answer at once; the lines inside files follow in short steps, which
 * stop with the search that asked for them. */
export function useDriveSearch(repoRoot: string, query: string, revision: number, active: boolean) {
  const [settled, setSettled] = useState(query);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(query), 120);
    return () => clearTimeout(timer);
  }, [query]);
  const key = settled ? JSON.stringify([repoRoot, settled]) : null;
  const names = useCachedRead(searches, key, async () => {
    const { files, more } = confirmed(await drive.list({ repoRoot, search: settled }));
    return { files, more };
  }, { enabled: active });
  const [hits, setHits] = useState<TextHits>({ key: null, files: [], searching: false, read: null });
  // Busy agents change a Drive all the time: a search finishes before it starts over.
  const [reading, setReading] = useState(revision);
  if (revision !== reading && (hits.key !== key || hits.read === reading)) setReading(revision);
  useEffect(() => {
    if (!active || !key) return;
    let stopped = false;
    setHits((last) => (last.key === key ? last : { key, files: [], searching: true, read: null }));
    void (async () => {
      let files: DriveFile[] = [];
      let after: string | null | undefined;
      while (after !== null && files.length < DRIVE_PAGE) {
        const step = await drive.search({ repoRoot, search: settled, ...(after ? { after } : {}) });
        if (stopped) return;
        after = step.available ? step.after : null;
        if (step.available) files = [...files, ...step.files];
        const searching = after !== null && files.length < DRIVE_PAGE;
        const found = files;
        // A search repeated after a change keeps its lines until it has as many.
        setHits((last) => (searching && last.key === key && last.files.length > found.length
          ? last
          : { key, files: found, searching, read: searching ? null : reading }));
      }
    })();
    return () => {
      stopped = true;
    };
  }, [active, key, reading, repoRoot, settled]);
  const named = new Set(names.data?.files.map((file) => file.fileId));
  const lines = hits.key === key ? hits.files.filter((file) => !named.has(file.fileId)) : [];
  return { ...names, query: settled, lines, searching: hits.key !== key || hits.searching };
}

export function useDriveBin(repoRoot: string, active: boolean) {
  return useCachedRead(bins, repoRoot, async () => {
    const { files, more } = confirmed(await drive.bin({ repoRoot, page: 0 }));
    return { files, more };
  }, { enabled: active });
}

export async function loadMoreDriveBin(repoRoot: string): Promise<void> {
  const last = bins.getSnapshot(repoRoot).data;
  if (!last?.more) return;
  const page = confirmed(await drive.bin({ repoRoot, page: Math.floor(last.files.length / DRIVE_PAGE) }));
  const shown = new Set(last.files.map((file) => file.fileId));
  bins.patchData(repoRoot, {
    files: [...last.files, ...page.files.filter((file) => !shown.has(file.fileId))],
    more: page.more,
  });
}

export function useDriveHistory(file: Pick<DriveFile, "fileId" | "versionId">) {
  const read = useCachedRead(histories, file.fileId, async () => {
    const { versions, before } = confirmed(await drive.history({ fileId: file.fileId }));
    return { versions, before };
  });
  // The listed file moved on: its history did too.
  useEffect(() => {
    if (read.data && read.data.versions[0]?.versionId !== file.versionId) histories.invalidate(file.fileId);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a new version is the only reason to read again
  }, [file.fileId, file.versionId]);
  return read;
}

export async function loadOlderDriveVersions(fileId: string): Promise<void> {
  const last = histories.getSnapshot(fileId).data;
  if (!last || last.before === null) return;
  const older = confirmed(await drive.history({ fileId, before: last.before }));
  histories.patchData(fileId, { versions: [...last.versions, ...older.versions], before: older.before });
}

export function useDrivePreview(versionId: string | null) {
  return useCachedRead(previews, versionId, async () => confirmed(await drive.read({ versionId: versionId! })), {
    maxAgeMs: Infinity,
  });
}
