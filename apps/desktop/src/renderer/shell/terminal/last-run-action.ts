// The run action last started in each workspace, so the Run menus can list it
// first. Cmd+R keeps starting the default action; this only orders menus.
//
// Keyed by workspace id: `ws_…` and `local:<repoSlug>` for Local,
// `cloud://<organization>/<workspace>` for cloud, so the two never collide.

import { useMemo, useSyncExternalStore } from "react";

const STORAGE_KEY = "zeros:last-run-action:v1";
const MAX_WORKSPACES = 200;

const lastRun: Map<string, string> = load();
const subscribers = new Set<() => void>();

function load(): Map<string, string> {
  const result = new Map<string, string>();
  if (typeof window === "undefined") return result;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return result;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      return result;
    const valid = Object.entries(parsed).filter(
      (entry): entry is [string, string] =>
        typeof entry[1] === "string" && entry[1] !== "",
    );
    for (const [workspaceId, actionId] of valid.slice(-MAX_WORKSPACES))
      result.set(workspaceId, actionId);
    const bounded = JSON.stringify(Object.fromEntries(result));
    if (raw !== bounded) localStorage.setItem(STORAGE_KEY, bounded);
  } catch {
    /* Parse errors and unavailable storage leave the in-memory map usable. */
  }
  return result;
}

function persist(): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(lastRun)));
  } catch {
    /* quota — ignore */
  }
}

function emit(): void {
  for (const cb of subscribers) cb();
}

function subscribe(cb: () => void): () => void {
  subscribers.add(cb);
  return () => subscribers.delete(cb);
}

export function peekLastRunAction(workspaceId: string): string | null {
  return lastRun.get(workspaceId) ?? null;
}

export function recordLastRunAction(workspaceId: string, actionId: string): void {
  if (!workspaceId || !actionId) return;
  const changed = lastRun.get(workspaceId) !== actionId;
  // Re-insert even when unchanged so recency decides which workspace is evicted.
  lastRun.delete(workspaceId);
  lastRun.set(workspaceId, actionId);
  if (lastRun.size > MAX_WORKSPACES) lastRun.delete(lastRun.keys().next().value!);
  persist();
  if (changed) emit();
}

/** Deleted or archived workspaces. */
export function forgetLastRunActions(workspaceIds: Iterable<string>): void {
  let changed = false;
  for (const id of workspaceIds) changed = lastRun.delete(id) || changed;
  if (!changed) return;
  persist();
  emit();
}

/** The last-run action first, the rest in configured order. Returns `actions`
 *  itself when nothing moves: no last run, it is gone, already first, or it is
 *  the default (the default keeps its configured place). */
export function orderRunActionsForMenu<
  T extends { id: string; isDefault?: boolean },
>(actions: T[], lastRunId: string | null): T[] {
  if (!lastRunId) return actions;
  const index = actions.findIndex((action) => action.id === lastRunId);
  if (index <= 0 || actions[index]!.isDefault) return actions;
  return [
    actions[index]!,
    ...actions.slice(0, index),
    ...actions.slice(index + 1),
  ];
}

export function useRunMenuActions<T extends { id: string; isDefault?: boolean }>(
  workspaceId: string | null | undefined,
  actions: T[],
): T[] {
  const lastRunId = useSyncExternalStore(subscribe, () =>
    workspaceId ? peekLastRunAction(workspaceId) : null,
  );
  return useMemo(
    () => orderRunActionsForMenu(actions, lastRunId),
    [actions, lastRunId],
  );
}
