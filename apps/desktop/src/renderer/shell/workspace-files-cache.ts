// ──────────────────────────────────────────────────────────
// workspace-files-cache — one shared, short-lived file list per cwd
// ──────────────────────────────────────────────────────────
//
// `listWorkspaceFiles` runs `git ls-files` (up to ~20k paths) — too heavy to
// call on every file-tree render or every agent-chat chip click. This caches
// the result briefly so:
//
//   • ordinary remounts reuse the SAME array reference so setState bails (no
//     re-render / tree resetPaths churn), while an explicit git/files refresh
//     invalidates the active cwd first and therefore never serves a deleted
//     path from the TTL cache; and
//   • agent-chat chip clicks resolve SYNCHRONOUSLY against the warm cache
//     (`peekWorkspaceFiles`) and open the tab instantly — no IPC before the tab
//     appears, which otherwise reads as a pause with no response.
//
// Bounded to a handful of workspaces so it never grows with usage (the user
// cares about RAM). Each cwd carries a generation: invalidating while an older
// request is in flight prevents that older response from overwriting the fresh
// result and resurrecting a file that was just discarded/deleted.
// ──────────────────────────────────────────────────────────

import { isRemoteDestinationValue } from "@zeros/protocol/remote-host";
import { remoteRouter } from "../platform/bridge/remote-router";
import { listWorkspaceFileListing } from "@/renderer/platform/git";
import { invalidateMentionFiles } from "../features/agent/mention-files-cache";
import { isCloudWorkspace } from "../platform/bridge/cloud-workspace-key";
import {
  cloudFileListAccess,
  peekCloudFileList,
  rememberCloudFileList,
  resetCloudFileListsForTests,
  subscribeCloudFileListAccess,
} from "../state/cloud-file-list-presentation";

import type { WorkspaceFileListing } from "../platform/bridge/workspace-bridge";
export type { WorkspaceFileListing } from "../platform/bridge/workspace-bridge";

type Entry = { listing: WorkspaceFileListing; at: number; stale: boolean; readKey?: string; cloudFolder?: string };
type InflightEntry = {
  generation: number;
  readKey?: string;
  promise: Promise<WorkspaceFileListing>;
};

const cache = new Map<string, Entry>();
const inflight = new Map<string, InflightEntry>();
const generations = new Map<string, number>();
const failures = new Map<string, unknown>();
const failureListeners = new Map<string, Set<() => void>>();
let offCloudCacheAccess: (() => void) | undefined;

function listingKey(cwd: string): string | undefined {
  const folder = workspaceCacheKey(cwd);
  if (isRemoteDestinationValue(folder)) return remoteRouter()?.fileListKey?.(folder);
  return isCloudWorkspace(folder) ? cloudFileListAccess(folder)?.key : folder;
}

export function workspaceFileListingFailure(
  cwd: string | undefined,
): unknown | null {
  const key = cwd && listingKey(cwd);
  return key ? (failures.get(key) ?? null) : null;
}
export function subscribeWorkspaceFileListingFailure(
  cwd: string | undefined,
  listener: () => void,
): () => void {
  const key = cwd && listingKey(cwd);
  if (!key) return () => {};
  const listeners = failureListeners.get(key) ?? new Set();
  listeners.add(listener);
  failureListeners.set(key, listeners);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) failureListeners.delete(key);
  };
}
function publishListingFailure(key: string, error: unknown | null): void {
  if (error === null) failures.delete(key);
  else failures.set(key, error);
  for (const listener of failureListeners.get(key) ?? []) listener();
  for (const oldest of failures.keys()) {
    if (failures.size <= MAX_GENERATIONS) break;
    if (!failureListeners.has(oldest)) failures.delete(oldest);
  }
}

const FRESH_MS = 4_000;
const MAX_ENTRIES = 12;
const MAX_GENERATIONS = 48;

function touchCacheEntry(key: string, entry: Entry): void {
  // Map iteration order is the LRU queue: a successful read/peek makes this
  // workspace the newest candidate instead of letting idle prefetch evict the
  // folder the user is actively navigating.
  cache.delete(key);
  cache.set(key, entry);
}

function writeCacheEntry(key: string, entry: Entry): void {
  if (entry.cloudFolder && !offCloudCacheAccess) {
    offCloudCacheAccess = subscribeCloudFileListAccess(() => {
      for (const [key, entry] of cache) {
        if (entry.cloudFolder && cloudFileListAccess(entry.cloudFolder)?.key !== key) cache.delete(key);
      }
    });
  }
  touchCacheEntry(key, entry);
  while (cache.size > MAX_ENTRIES) {
    const oldest = cache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/** Canonical cache identity for a workspace folder. Async operations can capture
 * `/repo/` while the active chat resolves to `/repo`. Treat them as one
 * workspace without mangling POSIX `/` or a Windows drive root (`C:\\`).
 * Exported so the sibling per-workspace listing caches key one folder one way. */
export function workspaceCacheKey(cwd: string): string {
  if (cwd === "/" || /^[A-Za-z]:[\\/]$/.test(cwd)) return cwd;
  return cwd.replace(/[\\/]+$/, "");
}

function pruneGenerations(): void {
  if (generations.size <= MAX_GENERATIONS) return;
  for (const cwd of generations.keys()) {
    // Never forget the guard for a request that can still resolve, or its old
    // generation could become current again and publish stale paths.
    if (inflight.has(cwd) || cache.has(cwd)) continue;
    generations.delete(cwd);
    if (generations.size <= MAX_GENERATIONS) break;
  }
}

/** Cached file list for `cwd`. Returns the cached array (same reference) when
 * it's fresher than FRESH_MS; otherwise fetches once (deduping concurrent
 * callers) and caches. A failed refresh keeps and returns prior exact-key rows;
 * a cold failure rejects so no consumer can mistake transport absence for an
 * authoritative empty workspace. */
export async function loadWorkspaceFiles(cwd: string): Promise<string[]> {
  return (await loadWorkspaceFileListing(cwd)).files;
}

/** Paths and Design ownership publish as one exact-key snapshot. */
export async function loadWorkspaceFileListing(
  cwd: string,
  options?: { refresh: boolean },
): Promise<WorkspaceFileListing> {
  const folder = workspaceCacheKey(cwd);
  const cloud = isCloudWorkspace(folder);
  const access = cloud ? cloudFileListAccess(folder) : null;
  const remote = isRemoteDestinationValue(folder);
  const key = remote ? listingKey(folder) : cloud ? access?.key : folder;
  if (!key) throw new Error("File listing access changed");
  const retainedListing = () => {
    const latest = cache.get(key);
    if (latest) return latest.listing;
    return access ? peekCloudFileList(folder, access.lineage) : undefined;
  };
  if (access && !access.ready) {
    const retained = peekWorkspaceFileListing(folder);
    if (retained) return retained;
    throw new Error("Cloud file listing requires a running workspace");
  }
  let accessChanged = false;
  const current = () => {
    if (remote) return listingKey(folder) === key;
    if (!access) return true;
    const next = cloudFileListAccess(folder);
    return !accessChanged && next?.ready && next.readKey === access.readKey;
  };
  const hit = cache.get(key);
  if (!options?.refresh && hit && hit.readKey === access?.readKey && !hit.stale && Date.now() - hit.at < FRESH_MS) {
    touchCacheEntry(key, hit);
    return hit.listing;
  }

  const generation = generations.get(key) ?? 0;
  const pending = inflight.get(key);
  if (pending?.generation === generation && pending.readKey === access?.readKey) return pending.promise;

  let offAccess: (() => void) | undefined;
  const p = listWorkspaceFileListing(cwd)
    .then((listing) => {
      if (!current()) throw new Error("File listing access changed");
      // An invalidation may have happened while git ls-files was running. That
      // response describes the OLD disk generation: return it to its original
      // caller, but never publish it into the shared cache.
      if ((generations.get(key) ?? 0) !== generation) {
        if (cloud) throw new Error("Cloud file listing changed");
        return listing;
      }
      // Preserve the published array when the listing is byte-for-byte the
      // same. @pierre/trees treats `paths` as model input; handing it a fresh
      // but equal array needlessly resets/reconciles every visible row.
      const previous = retainedListing();
      const files = sameFileList(previous?.files, listing.files)
        ? previous!.files
        : listing.files;
      const designDirectories =
        listing.designDirectories !== undefined &&
        sameFileList(previous?.designDirectories, listing.designDirectories)
          ? previous!.designDirectories
          : listing.designDirectories;
      const stable =
        previous &&
        previous.truncated === listing.truncated &&
        previous.files === files &&
        previous.designDirectories === designDirectories
          ? previous
          : {
              files,
              ...(listing.truncated && { truncated: true }),
              ...(designDirectories !== undefined ? { designDirectories } : {}),
            };
      writeCacheEntry(key, { listing: stable, at: Date.now(), stale: false,
        ...(access ? { readKey: access.readKey, cloudFolder: folder } : {}) });
      if (access) rememberCloudFileList(folder, access.lineage, stable);
      publishListingFailure(key, null);
      return stable;
    })
    .catch((error: unknown) => {
      if (!current() || cloud && (generations.get(key) ?? 0) !== generation) throw error;
      if ((generations.get(key) ?? 0) === generation)
        publishListingFailure(key, error);
      const retained = retainedListing();
      if (retained !== undefined) return retained;
      throw error;
    })
    .finally(() => {
      offAccess?.();
      // A newer generation may already own this cwd's in-flight slot. Never
      // let the old request's finally delete the newer request.
      if (inflight.get(key)?.promise === p) inflight.delete(key);
    });

  inflight.set(key, { generation, readKey: access?.readKey, promise: p });
  if (access) {
    offAccess = subscribeCloudFileListAccess(() => {
      accessChanged ||= !current();
      if (accessChanged && inflight.get(key)?.promise === p) inflight.delete(key);
    });
    accessChanged ||= !current();
  }
  return p;
}

/** Mark one workspace's file list stale. The next load bypasses both the TTL
 * cache and any older in-flight request. Called by the shared git refresh hook
 * before consumers render with their new refresh key. */
export function invalidateWorkspaceFiles(cwd: string | undefined): void {
  if (!cwd) return;
  invalidateMentionFiles(cwd);
  const key = listingKey(cwd);
  if (!key) return;
  generations.set(key, (generations.get(key) ?? 0) + 1);
  const retained = cache.get(key);
  if (retained) retained.stale = true;
  pruneGenerations();
}

/** A coarse engine DB_CHANGED does not identify which workspace changed. Drop
 * every bounded file-list entry so a background worktree edit cannot remain
 * stale when the user switches back to it within the normal TTL. */
export function invalidateAllWorkspaceFiles(): void {
  invalidateMentionFiles();
  const cwds = new Set([
    ...cache.keys(),
    ...inflight.keys(),
    ...generations.keys(),
  ]);
  for (const cwd of cwds) {
    generations.set(cwd, (generations.get(cwd) ?? 0) + 1);
    const retained = cache.get(cwd);
    if (retained) retained.stale = true;
  }
  pruneGenerations();
}

/** Test-only reset for the module singleton. */
export function resetWorkspaceFilesCacheForTests(): void {
  cache.clear();
  inflight.clear();
  generations.clear();
  failures.clear();
  offCloudCacheAccess?.();
  offCloudCacheAccess = undefined;
  resetCloudFileListsForTests();
}

/** Publish a listing directly into the cache (harness/tests) — lets the real
 *  tree render in a plain browser, where the `git ls-files` IPC is absent.
 *  The sibling of `primeWorkspaceFileDiff` in workspace-file-data-cache. */
export function primeWorkspaceFiles(
  cwd: string,
  files: string[],
  designDirectories?: string[],
): void {
  const folder = workspaceCacheKey(cwd);
  const access = isCloudWorkspace(folder) ? cloudFileListAccess(folder) : null;
  const key = listingKey(folder);
  if (!key) return;
  const listing = {
    files,
    ...(designDirectories !== undefined ? { designDirectories } : {}),
  };
  writeCacheEntry(key, {
    listing,
    at: Date.now(),
    stale: false,
    ...(access ? { readKey: access.readKey, cloudFolder: folder } : {}),
  });
}

/** Synchronous best-effort peek — the cached list (even if slightly stale) or
 *  null if this cwd was never loaded. Lets a click resolve without waiting. */
export function peekWorkspaceFiles(cwd: string): string[] | null {
  return peekWorkspaceFileListing(cwd)?.files ?? null;
}

export function peekWorkspaceFileListing(
  cwd: string,
): WorkspaceFileListing | null {
  const key = workspaceCacheKey(cwd);
  if (isCloudWorkspace(key)) {
    const access = cloudFileListAccess(key);
    if (!access) return null;
    const hit = cache.get(access.key);
    if (hit) {
      touchCacheEntry(access.key, hit);
      return hit.listing;
    }
    return peekCloudFileList(key, access.lineage) ?? null;
  }
  const identity = listingKey(key);
  if (!identity) return null;
  const entry = cache.get(identity);
  if (!entry) return null;
  touchCacheEntry(identity, entry);
  return entry.listing;
}

/** Prime the cache in the background (no await) — call when a chat / folder
 *  becomes active so the first file click resolves synchronously. */
export function warmWorkspaceFiles(cwd: string | undefined): void {
  if (cwd) void loadWorkspaceFiles(cwd).catch(() => {});
}

function sameFileList(
  previous: readonly string[] | undefined,
  next: readonly string[],
): boolean {
  return (
    previous !== undefined &&
    previous.length === next.length &&
    previous.every((path, index) => path === next[index])
  );
}
