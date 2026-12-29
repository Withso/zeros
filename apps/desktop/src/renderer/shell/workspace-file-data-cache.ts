import {
  changesHistoryKey,
  type ChangesHistory,
} from "@zeros/protocol/changes-history";
// ──────────────────────────────────────────────────────────
// Workspace file data cache — content + per-file diff snapshots
// ──────────────────────────────────────────────────────────
//
// File navigation is a query transition, not component-local state. A viewer
// may unmount when its workbench tab or workspace is parked, while the exact
// content/diff it resolved remains useful. These bounded caches make that
// resolved snapshot available during the destination's first render and
// revalidate it in the background.
//
// Changes already downloads a whole-worktree patch to build its file list. It
// primes the per-file diff cache from that response, avoiding a second git
// process on row click. Hover/intent prefetch primes file content before the
// corresponding viewer becomes visible.
//
// Reading a file for display also warms its SYNTAX grammar (prewarmFileSyntax),
// so the grammar import races the read instead of following it — that is what
// lets the viewer's editor paint its first frame already in the code theme
// instead of flashing chrome-colored text.
// ──────────────────────────────────────────────────────────

import { useCallback, useSyncExternalStore } from "react";
import { fileMediaType } from "@zeros/protocol/file-media";
import { isRemoteDestinationValue } from "@zeros/protocol/remote-host";
import { encodingName, readText } from "@zeros/protocol/text-encoding";
import { isNativeRuntime } from "@/renderer/platform/runtime";

import { gitBlame, gitDiff } from "@/renderer/platform/git";
import type { GitBlameResult } from "@zeros/protocol/git-review-actions";
import {
  readWorkspaceFile,
  type ReadFileResult,
} from "@/renderer/platform/files";
import { turnDiff } from "@/renderer/platform/turns";
import { isCloudWorkspace } from "@/renderer/platform/bridge/cloud-workspace-key";
import {
  KeyedAsyncCache,
  type AsyncCacheSnapshot,
} from "@/renderer/shared/lib/keyed-async-cache";
import { prewarmFileSyntax } from "./workbench/tabs/code-editor/prewarm-file-syntax";
import { readSkillSource, type SkillSource } from "../platform/skill-source";
import { workspaceMediaBytes } from "./workspace-media-bytes";

export interface WorkspaceFileReadQuery {
  cwd: string;
  path: string;
  /** Destructive resets get their own snapshot so an old editor value can
   * never seed the replacement editor before the authoritative read lands. */
  contentRevision?: number;
  skillSource?: SkillSource;
  /** Read a previewable text format the reader serves as an image (SVG) as
   *  its source text, for the Code view. */
  source?: boolean;
}

export interface WorkspaceFileDiffQuery {
  fullContext?: boolean;
  /** Changes' Hide whitespace. */
  ignoreWhitespace?: boolean;
  baseBranch?: string;
  workspaceId: string;
  path: string;
  oldPath?: string;
  diffScope?:
    | "all"
    | "uncommitted"
    | "staged"
    | "unstaged"
    | "commit"
    | "turn"
    | "history";
  diffSha?: string;
  diffHistory?: ChangesHistory;
  turnChatId?: string;
  turnId?: string;
}

export interface WorkspaceFileBlameQuery {
  workspaceId: string;
  path: string;
}

// Keep the existing entry counts for normal files, but also bound large media
// payloads for both placements and Local full-context patches. String lengths
// estimate retained UTF-16 bytes without allocating a serialized copy. These
// are soft payload budgets, not file-size limits: subscribed retained viewers
// and in-flight reads remain pinned. One oversized inactive result stays warm
// outside the budget without flushing ordinary files; its exact key is retained
// until a newer oversized result replaces it or the entry limit requires LRU.
const fileReadCacheOptions = {
  maxEntries: 96,
  maxWeight: 128 * 1024 * 1024,
  retainNewest: true,
  weightOf: (value: ReadFileResult) => 64 + 2 * (
    value.path.length + (value.content?.length ?? 0) +
    (value.dataUrl?.length ?? 0) + (value.error?.length ?? 0)
  ),
};
const fileReadCache = new KeyedAsyncCache<ReadFileResult>(fileReadCacheOptions);
const fileDiffCache = new KeyedAsyncCache<string>({
  maxEntries: 160,
  maxWeight: 64 * 1024 * 1024,
  retainNewest: true,
  weightOf: (value) => value.length * 2,
});
// Separate payload budgets: Local media pressure cannot evict Cloud snapshots
// or vice versa. Cloud diff retention keeps its existing policy.
const cloudFileReadCache = new KeyedAsyncCache<ReadFileResult>(fileReadCacheOptions);
const cloudFileDiffCache = new KeyedAsyncCache<string>(160);
// Blame is small metadata for the few files annotated at once.
const fileBlameCache = new KeyedAsyncCache<GitBlameResult>(32);
const cloudFileBlameCache = new KeyedAsyncCache<GitBlameResult>(32);
const fileReadCaches = [fileReadCache, cloudFileReadCache];
const fileDiffCaches = [fileDiffCache, cloudFileDiffCache];
const fileBlameCaches = [fileBlameCache, cloudFileBlameCache];

function readCacheFor(cwd: string): KeyedAsyncCache<ReadFileResult> {
  return isCloudWorkspace(cwd) ? cloudFileReadCache : fileReadCache;
}

function diffCacheFor(workspaceId: string): KeyedAsyncCache<string> {
  return isCloudWorkspace(workspaceId) ? cloudFileDiffCache : fileDiffCache;
}

function blameCacheFor(workspaceId: string): KeyedAsyncCache<GitBlameResult> {
  return isCloudWorkspace(workspaceId) ? cloudFileBlameCache : fileBlameCache;
}

// A large Changes summary has no per-file patches to reuse. Pointer travel
// must not start a Git process for every crossed row while earlier reads are
// still running. Bound speculative reads across keys and retain only the most
// recent waiting intent; explicit viewer loads bypass these slots.
const MAX_DIFF_PREFETCHES = 2;
const diffPrefetches = new Map<string, Promise<string>>();
let queuedDiffPrefetch: WorkspaceFileDiffQuery | null = null;

function normalizeCwd(cwd: string): string {
  if (cwd === "/" || /^[A-Za-z]:[\\/]$/.test(cwd)) return cwd;
  return cwd.replace(/[\\/]+$/, "");
}

export function workspaceFileReadKey(query: WorkspaceFileReadQuery): string {
  return JSON.stringify([
    normalizeCwd(query.cwd),
    query.path,
    query.contentRevision ?? 0,
    ...(query.skillSource ? [query.skillSource.agentId, query.skillSource.path] : []),
    ...(query.source ? ["source"] : []),
  ]);
}

export function workspaceFileDiffKey(query: WorkspaceFileDiffQuery): string {
  return JSON.stringify([
    query.workspaceId,
    query.path,
    query.diffScope ?? "all",
    query.diffSha ?? "",
    query.turnChatId ?? "",
    query.turnId ?? "",
    ...(query.diffHistory ? [changesHistoryKey(query.diffHistory)] : []),
    ...(query.baseBranch !== undefined ? [query.baseBranch] : []),
    ...(query.fullContext ? ["full-context"] : []),
    ...(query.ignoreWhitespace ? ["ignore-whitespace"] : []),
    ...(query.oldPath ? [{ oldPath: query.oldPath }] : []),
  ]);
}

export function workspaceFileBlameKey(query: WorkspaceFileBlameQuery): string {
  return JSON.stringify([query.workspaceId, query.path]);
}

async function fetchWorkspaceFileRead(
  query: WorkspaceFileReadQuery,
): Promise<ReadFileResult> {
  // The file keeps the encoding it was shown in, also when the letters that gave it away are deleted.
  const shown = peekWorkspaceFileRead(query)?.encoding;
  const encoding = encodingName(shown) && !isRemoteDestinationValue(query.cwd) ? shown : undefined;
  const result = query.skillSource
    ? await readSkillSource(query.cwd, query.skillSource)
    : isNativeRuntime() && fileMediaType(query.path)
      ? await readWorkspaceFile(query.cwd, query.path, { includeVideo: true, streamMedia: true })
      : /\.(mp4|m4v|webm|mov|ogv|mkv)$/i.test(query.path)
      ? await readWorkspaceFile(query.cwd, query.path, { includeVideo: true })
      : encoding
      ? await readWorkspaceFile(query.cwd, query.path, { encoding })
      : await readWorkspaceFile(query.cwd, query.path);
  if (!result) throw new Error("Workspace file reader unavailable");
  if (query.source && result.kind === "image") return mediaSourceText(query.cwd, result, encoding);
  // A transport/read failure is not a new file snapshot. Keep confirmed
  // exact-key content; a confirmed deletion remains an authoritative result.
  if (
    result.kind === "error" &&
    result.error !== "file no longer exists on disk"
  )
    throw new Error(result.error ?? "Workspace file read failed");
  return result;
}

/** Matches the engine's text read limit. */
const MAX_SOURCE_TEXT_BYTES = 2_000_000;

async function mediaSourceText(cwd: string, result: ReadFileResult, encoding?: string): Promise<ReadFileResult> {
  if (result.bytes > MAX_SOURCE_TEXT_BYTES) return { kind: "too-large", path: result.path, bytes: result.bytes };
  const bytes = await workspaceMediaBytes(cwd, result, MAX_SOURCE_TEXT_BYTES);
  if (!bytes) throw new Error("This file's source is unavailable");
  // Another computer keeps no encodings.
  const text = isRemoteDestinationValue(cwd)
    ? bytes.subarray(0, 8192).includes(0) ? null : { content: new TextDecoder().decode(bytes) }
    : readText(bytes, encoding);
  if (!text) return { kind: "binary", path: result.path, bytes: result.bytes };
  return {
    kind: "text",
    path: result.path,
    bytes: result.bytes,
    ...text,
    ...(result.designPath !== undefined ? { designPath: result.designPath } : {}),
  };
}

async function fetchWorkspaceFileDiff(
  query: WorkspaceFileDiffQuery,
): Promise<string> {
  const isTurn =
    query.diffScope === "turn" && !!query.turnChatId && !!query.turnId;
  const whitespace = query.ignoreWhitespace ? { ignoreWhitespace: true } : {};
  if (isTurn) {
    // turns.diff has no whitespace option; the turn-range read gives the same patch.
    if (query.fullContext || query.ignoreWhitespace) {
      const identity = { chatId: query.turnChatId!, turnId: query.turnId! };
      return (
        (
          await gitDiff({
            workspaceId: query.workspaceId,
            filePath: query.path,
            ...(query.oldPath ? { oldFilePath: query.oldPath } : {}),
            history: { kind: "turn-range", from: identity, to: identity },
            rawPatch: true,
            ...(query.fullContext ? { fullContext: true } : {}),
            ...whitespace,
          })
        ).patch ?? ""
      );
    }
    return (
      (await turnDiff({
        chatId: query.turnChatId!,
        turnId: query.turnId!,
        path: query.path,
      })) ?? ""
    );
  }
  if (query.diffScope === "history") {
    if (!query.diffHistory)
      throw new Error("Missing Changes history selection");
    return (
      (
        await gitDiff({
          workspaceId: query.workspaceId,
          filePath: query.path,
          ...(query.oldPath ? { oldFilePath: query.oldPath } : {}),
          history: query.diffHistory,
          ...(query.fullContext ? { fullContext: true } : {}),
          ...whitespace,
          ...(query.baseBranch !== undefined ? { base: query.baseBranch } : {}),
          rawPatch: true,
        })
      ).patch ?? ""
    );
  }
  const isCommit = query.diffScope === "commit" && !!query.diffSha;
  if (isCommit) {
    return (
      (
        await gitDiff({
          workspaceId: query.workspaceId,
          filePath: query.path,
          ...(query.oldPath ? { oldFilePath: query.oldPath } : {}),
          history: {
            kind: "commit-range",
            from: query.diffSha!,
            to: query.diffSha!,
          },
          ...(query.fullContext ? { fullContext: true } : {}),
          ...whitespace,
          rawPatch: true,
        })
      ).patch ?? ""
    );
  }
  const mode =
    query.diffScope === "uncommitted"
      ? "worktree-vs-head"
      : query.diffScope === "staged"
        ? "index-vs-head"
        : query.diffScope === "unstaged"
          ? "worktree-vs-index"
          : "worktree-vs-base";
  const result = await gitDiff({
    workspaceId: query.workspaceId,
    filePath: query.path,
    ...(query.oldPath ? { oldFilePath: query.oldPath } : {}),
    mode,
    ...(query.fullContext ? { fullContext: true } : {}),
    ...whitespace,
    ...(query.baseBranch !== undefined ? { base: query.baseBranch } : {}),
    rawPatch: true,
  });
  return result.patch ?? "";
}

function useSnapshot<T>(
  cache: KeyedAsyncCache<T>,
  key: string,
): AsyncCacheSnapshot<T> {
  const subscribe = useCallback(
    (listener: () => void) => cache.subscribe(key, listener),
    [cache, key],
  );
  const getSnapshot = useCallback(() => cache.getSnapshot(key), [cache, key]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useWorkspaceFileReadSnapshot(
  query: WorkspaceFileReadQuery,
): AsyncCacheSnapshot<ReadFileResult> {
  return useSnapshot(readCacheFor(query.cwd), workspaceFileReadKey(query));
}

export function useWorkspaceFileDiffSnapshot(
  query: WorkspaceFileDiffQuery,
): AsyncCacheSnapshot<string> {
  return useSnapshot(diffCacheFor(query.workspaceId), workspaceFileDiffKey(query));
}

export function useWorkspaceFileBlameSnapshot(
  query: WorkspaceFileBlameQuery,
): AsyncCacheSnapshot<GitBlameResult> {
  return useSnapshot(blameCacheFor(query.workspaceId), workspaceFileBlameKey(query));
}

export function loadWorkspaceFileBlame(
  query: WorkspaceFileBlameQuery,
  options: { force?: boolean; maxAgeMs?: number } = {},
): Promise<GitBlameResult> {
  return blameCacheFor(query.workspaceId).load(
    workspaceFileBlameKey(query),
    () => gitBlame({ workspaceId: query.workspaceId, filePath: query.path }),
    options,
  );
}

export function peekWorkspaceFileBlame(
  query: WorkspaceFileBlameQuery,
): GitBlameResult | undefined {
  return blameCacheFor(query.workspaceId).getSnapshot(workspaceFileBlameKey(query)).data;
}

export function loadWorkspaceFileRead(
  query: WorkspaceFileReadQuery,
  options: { force?: boolean; maxAgeMs?: number } = {},
): Promise<ReadFileResult> {
  // Every read is a file about to be shown: start its grammar import now so it
  // finishes with (not after) the read. Deduplicated, so the revalidation calls
  // on a git refresh cost a map lookup.
  prewarmFileSyntax(query.path);
  return readCacheFor(query.cwd).load(
    workspaceFileReadKey(query),
    () => fetchWorkspaceFileRead(query),
    options,
  );
}

/** A read that guards a write. It never shares a read that began before the
 * call, so the content it returns was on disk after the caller asked. */
export function loadWorkspaceFileReadForWrite(
  query: WorkspaceFileReadQuery,
): Promise<ReadFileResult> {
  // A stale key makes a pending read queue a follow-up instead of being
  // shared, and keeps that earlier response from being published.
  readCacheFor(query.cwd).invalidate(workspaceFileReadKey(query));
  return loadWorkspaceFileRead(query, { force: true });
}

export function loadWorkspaceFileDiff(
  query: WorkspaceFileDiffQuery,
  options: { force?: boolean; maxAgeMs?: number } = {},
): Promise<string> {
  const key = workspaceFileDiffKey(query);
  if (queuedDiffPrefetch && workspaceFileDiffKey(queuedDiffPrefetch) === key) {
    queuedDiffPrefetch = null;
  }
  return diffCacheFor(query.workspaceId).load(key, () => fetchWorkspaceFileDiff(query), options);
}

export function prefetchWorkspaceFileRead(
  cwd: string | undefined,
  path: string | undefined,
  contentRevision = 0,
): void {
  if (!cwd || !path) return;
  void loadWorkspaceFileRead(
    { cwd, path, contentRevision },
    { maxAgeMs: 15_000 },
  ).catch(() => {});
}

export function prefetchWorkspaceFileDiff(
  query: WorkspaceFileDiffQuery | null | undefined,
): void {
  if (!query?.workspaceId || !query.path) return;
  queuedDiffPrefetch = query;
  drainDiffPrefetch();
}

function drainDiffPrefetch(): void {
  const query = queuedDiffPrefetch;
  if (!query) return;
  const key = workspaceFileDiffKey(query);
  if (diffPrefetches.has(key)) {
    queuedDiffPrefetch = null;
    return;
  }
  if (diffPrefetches.size >= MAX_DIFF_PREFETCHES) return;

  queuedDiffPrefetch = null;
  const pending = loadWorkspaceFileDiff(query, { maxAgeMs: 15_000 });
  diffPrefetches.set(key, pending);
  const release = () => {
    // A test reset may have installed a newer request for this same key.
    if (diffPrefetches.get(key) !== pending) return;
    diffPrefetches.delete(key);
    drainDiffPrefetch();
  };
  // A failed prefetch releases its slot too. The exact-key cache retains any
  // confirmed patch and the selected viewer owns error presentation.
  void pending.then(release, release);
}

/** Publish content already read for another purpose (currently untracked-file
 * line counts) so the viewer never repeats that IPC. */
export function primeWorkspaceFileRead(
  query: WorkspaceFileReadQuery,
  result: ReadFileResult,
): void {
  readCacheFor(query.cwd).setData(workspaceFileReadKey(query), result);
}

/** Publish a per-file patch parsed from Changes' aggregate diff. */
export function primeWorkspaceFileDiff(
  query: WorkspaceFileDiffQuery,
  patch: string,
): void {
  diffCacheFor(query.workspaceId).setData(workspaceFileDiffKey(query), patch);
}

export function peekWorkspaceFileRead(
  query: WorkspaceFileReadQuery,
): ReadFileResult | undefined {
  return readCacheFor(query.cwd).getSnapshot(workspaceFileReadKey(query)).data;
}

export function peekWorkspaceFileDiff(
  query: WorkspaceFileDiffQuery,
): string | undefined {
  return diffCacheFor(query.workspaceId).getSnapshot(workspaceFileDiffKey(query)).data;
}

/** Mark renderer file snapshots stale after a Git/file generation changes.
 * Reads scope by cwd and diffs scope by opaque workspace id when the publisher
 * has both identities. A legacy/coarse publisher can omit the id and invalidate
 * the small bounded diff cache wholesale. Confirmed values remain usable until
 * their next exact-key revalidation completes. */
export function invalidateWorkspaceFileData(
  cwd?: string,
  workspaceId?: string,
): void {
  if (cwd) {
    const normalizedCwd = normalizeCwd(cwd);
    const cache = readCacheFor(cwd);
    for (const key of cache.keys()) {
      try {
        const value = JSON.parse(key) as unknown[];
        if (value[0] === normalizedCwd) cache.invalidate(key);
      } catch {
        // Cache keys are module-owned JSON; ignore a malformed legacy key.
      }
    }
  }
  if (workspaceId) {
    for (const cache of [diffCacheFor(workspaceId), blameCacheFor(workspaceId)]) {
      for (const key of cache.keys()) {
        try {
          const value = JSON.parse(key) as unknown[];
          if (value[0] === workspaceId) cache.invalidate(key);
        } catch {
          // Cache keys are module-owned JSON; ignore a malformed legacy key.
        }
      }
    }
  } else {
    for (const cache of [...fileDiffCaches, ...fileBlameCaches]) cache.invalidateAll();
  }
}

export function invalidateAllWorkspaceFileData(): void {
  for (const cache of [...fileReadCaches, ...fileDiffCaches, ...fileBlameCaches]) cache.invalidateAll();
}

/** Test-only reset. Cache instances stay module singletons in production. */
export function resetWorkspaceFileDataCacheForTests(): void {
  queuedDiffPrefetch = null;
  diffPrefetches.clear();
  for (const cache of [...fileReadCaches, ...fileDiffCaches, ...fileBlameCaches]) cache.clear();
}
