// ──────────────────────────────────────────────────────────
// Changes list folded folders — per-workspace, persisted
// ──────────────────────────────────────────────────────────
//
// The Changes list remounts on every workspace switch, so a folder's fold lives
// here rather than in row state: a module cache keyed by git target (worktree
// id / trunk repo root), mirrored to localStorage so it also survives a
// restart. Entries are full folder paths; a joined row ("apps/desktop/src")
// uses its deepest folder. Bounded per target and in targets, oldest first.
// A path search reveals matching folders without touching this set.

import { useSyncExternalStore } from "react";

const STORAGE_KEY = "zeros:changes-collapsed-folders:v1";
export const MAX_COLLAPSED_FOLDER_TARGETS = 128;
export const MAX_COLLAPSED_FOLDERS_PER_TARGET = 256;

const EMPTY: ReadonlySet<string> = new Set();
const cache = new Map<string, ReadonlySet<string>>();
const listeners = new Set<() => void>();

function readMap(): Record<string, string[]> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      return {};
    const out: Record<string, string[]> = {};
    for (const [key, value] of Object.entries(
      parsed as Record<string, unknown>,
    ).slice(-MAX_COLLAPSED_FOLDER_TARGETS)) {
      if (!key || !Array.isArray(value)) continue;
      const paths = value
        .filter((path): path is string => typeof path === "string" && !!path)
        .slice(-MAX_COLLAPSED_FOLDERS_PER_TARGET);
      if (paths.length) out[key] = paths;
    }
    return out;
  } catch {
    return {};
  }
}

function writeMap(map: Record<string, string[]>): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch {
    /* quota / private mode — the folds just won't survive a restart */
  }
}

function emit(): void {
  for (const listener of listeners) listener();
}

/** The folded folder paths for `target`; a stable reference until it changes. */
export function getChangesCollapsedFolders(target: string): ReadonlySet<string> {
  if (!target) return EMPTY;
  let folders = cache.get(target);
  if (!folders) {
    const stored = readMap()[target];
    folders = stored ? new Set(stored) : EMPTY;
    cache.set(target, folders);
    while (cache.size > MAX_COLLAPSED_FOLDER_TARGETS) {
      const oldest = cache.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }
  return folders;
}

export function setChangesFolderCollapsed(
  target: string,
  path: string,
  collapsed: boolean,
): void {
  if (!target || !path) return;
  const current = getChangesCollapsedFolders(target);
  if (current.has(path) === collapsed) return;
  const next = [...current].filter((entry) => entry !== path);
  if (collapsed) next.push(path);
  const bounded = next.slice(-MAX_COLLAPSED_FOLDERS_PER_TARGET);
  cache.delete(target);
  cache.set(target, bounded.length ? new Set(bounded) : EMPTY);
  const map = readMap();
  delete map[target];
  if (bounded.length) map[target] = bounded;
  const keys = Object.keys(map);
  for (const key of keys.slice(0, keys.length - MAX_COLLAPSED_FOLDER_TARGETS))
    delete map[key];
  writeMap(map);
  emit();
}

/** Drop folded folders with their removed repository or workspace owner. */
export function clearChangesCollapsedFolders(targets: readonly string[]): void {
  const removed = new Set(targets.filter(Boolean));
  if (removed.size === 0) return;
  let changed = false;
  for (const target of removed) changed = cache.delete(target) || changed;
  const map = readMap();
  if (Object.keys(map).some((target) => removed.has(target))) {
    for (const target of removed) delete map[target];
    writeMap(map);
  }
  if (changed) emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useChangesCollapsedFolders(target: string): ReadonlySet<string> {
  return useSyncExternalStore(
    subscribe,
    () => getChangesCollapsedFolders(target),
    () => getChangesCollapsedFolders(target),
  );
}

/** Test-only reset for the module singleton. */
export function resetChangesCollapsedFoldersForTests(): void {
  cache.clear();
  listeners.clear();
}
