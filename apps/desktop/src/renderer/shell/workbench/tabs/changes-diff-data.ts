import {
  parseDiffFromFile,
  parsePatchFiles,
  type FileContents,
  type FileDiffLoadedFiles,
  type FileDiffMetadata,
} from "@pierre/diffs";
import { parseMergeConflicts } from "@zeros/protocol/merge-conflicts";
import { KeyedAsyncCache } from "@/renderer/shared/lib/keyed-async-cache";
import { fileReadErrorText } from "@/renderer/shared/lib/file-read-error";
import { isCloudWorkspace } from "@/renderer/platform/bridge/cloud-workspace-key";
import {
  loadWorkspaceFileDiff,
  loadWorkspaceFileRead,
  workspaceFileDiffKey,
  type WorkspaceFileDiffQuery,
} from "../../workspace-file-data-cache";
import type { ChangedFile } from "./changes-parse";
import { isChangesImage, loadChangesImages, type ChangesImages } from "./changes-image-diff";
import { untrackedFileReadQuery } from "./changes-untracked-files";
import { hashString } from "./use-viewed-files";

export interface ChangesDiffData {
  patch?: string;
  fileDiff?: FileDiffMetadata;
  loadedFiles?: FileDiffLoadedFiles;
  loading?: boolean;
  message?: string;
  notice?: string;
  copyText?: string;
  /** A Git-conflicted file with markers: its working-tree text, shown with
   * the blocks marked in place instead of a diff. */
  conflictFile?: FileContents;
  /** People cannot write it here (a cloud Design path), so no accept rows. */
  conflictReadOnly?: boolean;
  /** A changed image's pictures, shown instead of a diff. */
  images?: ChangesImages;
}

/** An image card shows its pictures rather than "Binary file changed". */
export function showsChangesImages(file: ChangedFile): boolean {
  return isChangesImage(file.path) && file.status !== "conflicted" && (file.binary || !file.patch);
}

const MAX_PLACEHOLDER_FILES = 4096;
const MAX_PLACEHOLDER_LINES = 1024;
export const CHANGES_LOADING_CACHE_KEY = "changes-diff-loading";
const placeholderFiles = new Map<string, FileContents>();

export function changesLoadingCacheKey(path: string, contents: string): string {
  return `${CHANGES_LOADING_CACHE_KEY}:${hashString(`${path}\0${contents}`)}`;
}

export function changesDiffLoadingState(
  value: ChangesDiffData | undefined,
  seed: ChangesDiffData,
): boolean {
  return value ? value.loading === true : seed.loading === true;
}

/** One shared object per (path, message) placeholder card.
 *
 * Pierre's virtualizer prepares a collapsed file item's layout against the
 * object it already holds and then asserts the render committed that same
 * object. Re-rendering a plain-text item with an equal-but-new `file` object
 * (which is what a collapse or expand of a "No textual changes" card did) made
 * the collapsed path commit the new object and throw "VirtualizedFile.render:
 * rendered a different file than its prepared layout", unmounting the whole
 * Changes surface. Reusing one identity per content keeps both sides equal. */
export function placeholderFileContents(
  path: string,
  contents: string,
  cacheKey?: string,
): FileContents {
  const key = `${path}\0${cacheKey ?? ""}\0${contents}`;
  const existing = placeholderFiles.get(key);
  if (existing) {
    // Re-insert so files still on screen stay newest and never get evicted
    // out from under a mounted card.
    placeholderFiles.delete(key);
    placeholderFiles.set(key, existing);
    return existing;
  }
  while (placeholderFiles.size >= MAX_PLACEHOLDER_FILES) {
    placeholderFiles.delete(placeholderFiles.keys().next().value!);
  }
  const file: FileContents = { name: path, contents, lang: "text", cacheKey };
  placeholderFiles.set(key, file);
  return file;
}

const initialData = new WeakMap<ChangedFile, ChangesDiffData>();

export function cachedInitialChangesDiff(file: ChangedFile) {
  let data = initialData.get(file);
  if (!data) {
    data = initialChangesDiff(file);
    initialData.set(file, data);
  }
  return data;
}

const MAX_COMPLETE_PATCH_CHARS = 8 * 1024 * 1024;

export const TOO_BIG = "This file is too big to show here.";

/** The engine's and the cloud worker's size replies also answer for the whole
 * list and advise selecting one file, which a file's own card must not repeat. */
function isOverOutputLimit(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  if (code === "REMOTE_TOO_LARGE") return true;
  return typeof message === "string" && (
    message.startsWith("diff is larger than ") ||
    message.startsWith("Selected history is too large to display.") ||
    (code === "GIT_OUTPUT_TOO_LARGE" &&
      message.startsWith("This result is too large."))
  );
}

const BINARY_PATCH = /(?:^|\n)(?:GIT binary patch|Binary files .+ differ)(?:\n|$)/;

/** Only the explicitly complete Git response may be used to reconstruct file
 * contents. Ordinary -U3 patches are partial and cannot expand hidden context. */
export function completeChangesDiff(
  patch: string,
  path: string,
): ChangesDiffData {
  if (!patch) return { message: "No textual changes" };
  if (patch.length > MAX_COMPLETE_PATCH_CHARS) {
    return { notice: "Unchanged lines are unavailable for this large file." };
  }
  const files = parsePatchFiles(patch, undefined, true).flatMap((p) => p.files);
  const parsed = files.find(
    (file) => file.name === path || file.prevName === path,
  );
  if (!parsed) return { message: "No textual diff available for this file" };
  if (BINARY_PATCH.test(patch)) return { message: "Binary file changed" };
  if (!parsed.hunks.length) return { message: "File metadata changed" };
  const before = parsed.deletionLines.join("");
  const after = parsed.additionLines.join("");
  const snapshotKey = hashString(patch);
  // Pierre owns the hydration and hunk expansion. The complete Git response
  // supplies exact before/after contents only when its `loadDiffFiles` hook is
  // invoked; ordinary list rendering keeps using the compact patch metadata.
  const oldFile = {
    name: parsed.prevName ?? path,
    contents: before,
    cacheKey: `${snapshotKey}:old`,
  };
  const newFile = {
    name: parsed.name,
    contents: after,
    cacheKey: `${snapshotKey}:new`,
  };
  const loadedFiles =
    parsed.type === "change" || parsed.type === "rename-changed"
      ? { oldFile, newFile }
      : undefined;
  return {
    patch,
    ...(loadedFiles ? { loadedFiles } : {}),
    copyText: parsed.type === "deleted" ? before : after,
  };
}

export function initialChangesDiff(file: ChangedFile): ChangesDiffData {
  if (showsChangesImages(file)) return { loading: true };
  if (file.binary) return { message: "Binary file changed" };
  if (!file.patch) return { loading: true };
  try {
    const parsed = parsePatchFiles(file.patch, undefined, true)
      .flatMap((p) => p.files)
      .find((diff) => diff.name === file.path || diff.prevName === file.path);
    if (!parsed) return { message: "Unable to parse this diff" };
    if (!parsed.hunks.length) return { message: "File metadata changed" };
    return {
      fileDiff: parsed,
      ...(parsed.type === "new"
        ? { copyText: parsed.additionLines.join("") }
        : parsed.type === "deleted"
          ? { copyText: parsed.deletionLines.join("") }
          : {}),
    };
  } catch {
    return { message: "Unable to parse this diff" };
  }
}

/** With Hide whitespace on, each card reads its own whitespace-blind patch
 * instead of drawing the list's. The hash stays the list patch's, so Viewed
 * marks and retained cards still follow the file's real content. */
export function withoutListPatches(files: readonly ChangedFile[]): ChangedFile[] {
  return files.map((file) =>
    file.patch && !file.binary && file.status !== "conflicted"
      ? { ...file, hash: file.hash ?? hashString(file.patch), patch: "" }
      : file,
  );
}

/** A card that arrived without a list patch draws from its own -U3 patch, as
 * the list would have; hidden lines expand later from the complete read. */
export function partialChangesDiff(
  patch: string,
  file: ChangedFile,
): ChangesDiffData {
  if (patch.length > MAX_COMPLETE_PATCH_CHARS)
    return { message: TOO_BIG };
  if (BINARY_PATCH.test(patch)) return { message: "Binary file changed" };
  return { patch, ...initialChangesDiff({ ...file, patch }) };
}

export function conflictViewportReservationLines(
  viewportHeight: number,
  lineHeight: number,
): number {
  if (
    !Number.isFinite(viewportHeight) ||
    !Number.isFinite(lineHeight) ||
    viewportHeight <= 0 ||
    lineHeight <= 0
  )
    return 1;
  return Math.min(
    MAX_PLACEHOLDER_LINES,
    Math.max(1, Math.ceil(viewportHeight / lineHeight)),
  );
}

export function renderedDiffLineHeight(root: ParentNode): number {
  const lineHeight = (line: HTMLElement) => {
    const value = line.ownerDocument.defaultView?.getComputedStyle(line).lineHeight;
    const height = Number.parseFloat(value ?? "");
    return Number.isFinite(height) && height > 0 ? height : 0;
  };
  const directLine = root.querySelector<HTMLElement>("[data-line]");
  const directHeight = directLine ? lineHeight(directLine) : 0;
  if (directHeight > 0) return directHeight;
  const rootElement = root as Element;
  const hosts = [
    ...(rootElement.matches?.("diffs-container")
      ? [rootElement as HTMLElement]
      : []),
    ...root.querySelectorAll<HTMLElement>("diffs-container"),
  ];
  for (const host of hosts) {
    const line = host.shadowRoot?.querySelector<HTMLElement>("[data-line]");
    if (!line) continue;
    const height = lineHeight(line);
    if (height > 0) return height;
  }
  return 0;
}

export function loadingDiffContents(
  file: ChangedFile,
  conflictViewportLines = 1,
): string {
  const lines = Math.min(
    MAX_PLACEHOLDER_LINES,
    file.status === "conflicted"
      ? Math.max(1, conflictViewportLines)
      : Math.max(1, file.additions, file.deletions),
  );
  return "\n".repeat(lines - 1);
}

export function changesDiffDataWeight(value: ChangesDiffData): number {
  let lines = 0;
  for (const line of value.fileDiff?.deletionLines ?? []) lines += line.length;
  for (const line of value.fileDiff?.additionLines ?? []) lines += line.length;
  lines += value.loadedFiles?.oldFile?.contents.length ?? 0;
  lines += value.loadedFiles?.newFile.contents.length ?? 0;
  lines += value.conflictFile?.contents.length ?? 0;
  return Math.max(
    1,
    2 * (lines + (value.copyText?.length ?? 0) + (value.message?.length ?? 0)),
  );
}

/** Metadata-only patches (pure rename, mode change) contain no hunk text, so
 * their copy action uses the current source without changing the diff card. */
export function withChangesDiffCopyText(
  value: ChangesDiffData,
  copyText: string,
): ChangesDiffData {
  return value.copyText === undefined ? { ...value, copyText } : value;
}

const cache = new KeyedAsyncCache<ChangesDiffData>({
  maxEntries: 96,
  maxWeight: 32 * 1024 * 1024,
  weightOf: changesDiffDataWeight,
});
let inFlight = 0;
const queue: Array<() => void> = [];
async function bounded<T>(run: () => Promise<T>): Promise<T> {
  if (inFlight >= 4) await new Promise<void>((resolve) => queue.push(resolve));
  else inFlight++;
  try {
    return await run();
  } finally {
    const next = queue.shift();
    if (next) next();
    else inFlight--;
  }
}

/** `patch` is a card's first draw (three lines of context); `full` is the
 * complete read behind hidden-line expansion and copy. */
export type ChangesDiffDepth = "patch" | "full";

export function changesDiffDataKey(
  query: WorkspaceFileDiffQuery,
  file: ChangedFile,
  refreshKey: number,
  depth: ChangesDiffDepth = "full",
): string {
  return JSON.stringify([
    workspaceFileDiffKey(query),
    file.hash ?? hashString(file.patch),
    file.status,
    refreshKey,
    ...(depth === "patch" ? ["patch"] : []),
  ]);
}

/** Keep mounted cards and the active search on the same cache entries. */
export function retainChangesDiffData(key: string): () => void {
  return cache.subscribe(key, () => {});
}

export function peekChangesDiffData(key: string): ChangesDiffData | undefined {
  return cache.peekSnapshot(key).data;
}

// A visible card can join a queued search read. Closing find must cancel
// only work that no other reader has claimed.
const readers = new Map<string, Set<AbortSignal | undefined>>();

export function loadChangesDiffData(
  key: string,
  query: WorkspaceFileDiffQuery,
  file: ChangedFile,
  cwd: string,
  depth: ChangesDiffDepth = "full",
  /** A retry reads again: after a failed read, the file's last answer still
   *  counts as recent, though it may be of an older version. */
  retry = false,
  signal?: AbortSignal,
): Promise<ChangesDiffData> {
  const owners = readers.get(key) ?? new Set<AbortSignal | undefined>();
  owners.add(signal);
  readers.set(key, owners);
  const checkActive = () => {
    if (signal && [...owners].every(owner => owner?.aborted)) signal.throwIfAborted();
  };
  const recent = retry ? { force: true } : { maxAgeMs: 15_000 };
  return cache.load(
    key,
    () =>
      bounded(async () => {
        checkActive();
        if (showsChangesImages(file)) {
          const patch = file.patch || (file.status === "untracked" ? "" : await loadWorkspaceFileDiff(query, recent));
          return { images: await loadChangesImages(cwd, file, query, patch) };
        }
        if (file.binary) return { message: "Binary file changed" };
        if (file.status === "conflicted") {
          const result = await loadWorkspaceFileRead(
            { cwd, path: file.path },
            recent,
          );
          const contents = result.kind === "text" ? (result.content ?? "") : "";
          const parsed = parseMergeConflicts(contents);
          if (parsed.conflicts.length || parsed.errors.length)
            return {
              conflictFile: {
                name: file.path,
                contents,
                cacheKey: `conflict:${hashString(contents)}`,
              },
              ...(result.designPath === true && isCloudWorkspace(cwd)
                ? { conflictReadOnly: true }
                : {}),
              copyText: contents,
            };
          // No markers left (or none to show): the ordinary diff explains it.
        }
        checkActive();
        let patch: string | null;
        try {
          patch = await loadWorkspaceFileDiff(
            { ...query, fullContext: depth === "full" },
            recent,
          );
        } catch (error) {
          if (isOverOutputLimit(error))
            return { message: TOO_BIG };
          throw error;
        }
        checkActive();
        if (patch) {
          const complete =
            depth === "full"
              ? completeChangesDiff(patch, file.path)
              : partialChangesDiff(patch, file);
          if (
            complete.message === "File metadata changed" &&
            file.status !== "deleted"
          ) {
            const result = await loadWorkspaceFileRead(
              { cwd, path: file.path },
              recent,
            );
            if (result.kind === "text")
              return withChangesDiffCopyText(complete, result.content ?? "");
          }
          return complete;
        }
        if (file.status === "untracked" || file.isNewFile) {
          const result = await loadWorkspaceFileRead(
            untrackedFileReadQuery(cwd, file.path),
            recent,
          );
          if (result.kind === "text") {
            if (!result.content) return { message: "Empty file", copyText: "" };
            return {
              fileDiff: {
                ...parseDiffFromFile(
                  { name: file.path, contents: "" },
                  { name: file.path, contents: result.content },
                ),
                type: "new",
              },
              copyText: result.content,
            };
          }
          if (result.kind === "error")
            throw new Error(fileReadErrorText(result.error) ?? "Unable to read this file");
          if (result.kind === "too-large")
            return { message: TOO_BIG };
          return { message: "Binary file changed" };
        }
        return { message: query.ignoreWhitespace ? "Only whitespace changed" : "No textual changes" };
      }),
    { maxAgeMs: 15_000 },
  ).finally(() => {
    if (readers.get(key) === owners) readers.delete(key);
  });
}

export function resetChangesDiffDataForTests(): void {
  cache.clear();
  placeholderFiles.clear();
  inFlight = 0;
  queue.length = 0;
}
