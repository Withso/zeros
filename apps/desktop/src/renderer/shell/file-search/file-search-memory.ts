// What ⇧⌘F keeps for each workspace: where the last search stood, until the window closes, and the words of the last
// few searches, on this computer.
import { useSyncExternalStore } from "react";

import { NO_OPTIONS, type FileSearchFound, type FileSearchOptions, type FileSearchQuery } from "./file-search-model";

export interface FileSearchView {
  text: string;
  options: FileSearchOptions;
  folded: ReadonlySet<string>;
  /** A row of the list. */
  selected: string | null;
  found: FileSearchFound | null;
}
const NEW_VIEW: FileSearchView = { text: "", options: NO_OPTIONS, folded: new Set(), selected: null, found: null };

/** A long result is about a megabyte. */
const MAX_VIEWS = 8;
const views = new Map<string, FileSearchView>();

export const fileSearchView = (folder: string): FileSearchView => views.get(folder) ?? NEW_VIEW;

export function keepFileSearchView(folder: string, view: FileSearchView): void {
  views.delete(folder);
  views.set(folder, view);
  if (views.size > MAX_VIEWS) views.delete(views.keys().next().value!);
}

/** For workspaces that are deleted. */
export function forgetFileSearches(gone: (folder: string) => boolean): void {
  for (const folder of [...views.keys(), ...readRecents().keys()]) {
    if (!gone(folder)) continue;
    views.delete(folder);
    clearRecentSearches(folder);
  }
}

const STORAGE_KEY = "zeros:file-search-recents:v1";
const MAX_RECENTS = 5;
const MAX_FOLDERS = 128;
const NONE: readonly FileSearchQuery[] = [];
const watchers = new Set<() => void>();
let recents: ReadonlyMap<string, readonly FileSearchQuery[]> | null = null;

function readRecents(): ReadonlyMap<string, readonly FileSearchQuery[]> {
  if (recents) return recents;
  let stored: unknown;
  try {
    stored = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]");
  } catch {
    /* Nothing that can be read: start over. */
  }
  recents = new Map((Array.isArray(stored) ? stored : []).filter((entry): entry is [string, FileSearchQuery[]] =>
    Array.isArray(entry) && typeof entry[0] === "string" && Array.isArray(entry[1]) &&
    entry[1].every((query) => typeof query?.text === "string")));
  return recents;
}

function changeRecents(folder: string, queries: readonly FileSearchQuery[]): void {
  const others = [...readRecents()].filter(([other]) => other !== folder);
  recents = new Map(queries.length ? [...others, [folder, queries] as const].slice(-MAX_FOLDERS) : others);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify([...recents]));
  } catch {
    /* Full or not allowed: they last until the window closes. */
  }
  for (const watcher of watchers) watcher();
}

export function addRecentSearch(folder: string, query: FileSearchQuery): void {
  const others = (readRecents().get(folder) ?? NONE).filter(({ text }) => text !== query.text);
  changeRecents(folder, [query, ...others].slice(0, MAX_RECENTS));
}

export const clearRecentSearches = (folder: string): void => changeRecents(folder, []);

export function useRecentSearches(folder: string): readonly FileSearchQuery[] {
  return useSyncExternalStore((watcher) => {
    watchers.add(watcher);
    return () => { watchers.delete(watcher); };
  }, () => readRecents().get(folder) ?? NONE);
}
