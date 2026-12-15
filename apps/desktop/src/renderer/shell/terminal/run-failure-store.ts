// "Run failed" on a workspace row reports one event: a run action of that
// workspace exited with an error while Zeros was watching. The first status
// read of a folder is a baseline, so an old failure (a durable last-run row,
// or a renderer reload) is never news. A failure clears once its Run tab is
// on screen or a newer run of that action starts or ends another way.
// Stopping a run records "stopped", never "failed".

import { useCallback, useSyncExternalStore } from "react";

import type { WorkspaceRunActionStatus } from "../../platform/git";

type Failure = { actionId: string; endedAt: number };
type FolderState = {
  /** Newest failed endedAt seen per action, to ignore stale and repeat reads. */
  lastFailedAt: Map<string, number>;
  failure: Failure | null;
};

const MAX_FOLDERS = 256;
const folders = new Map<string, FolderState>();
const listeners = new Set<() => void>();
let notifier: ((folder: string, actionId: string) => void) | null = null;

function emit(): void {
  for (const listener of listeners) listener();
}

function folderState(folder: string): { state: FolderState; first: boolean } {
  const known = folders.get(folder);
  if (known) return { state: known, first: false };
  const state: FolderState = { lastFailedAt: new Map(), failure: null };
  folders.set(folder, state);
  // Evicting a folder only resets its baseline: its next read is not news.
  while (folders.size > MAX_FOLDERS) {
    const oldest = folders.keys().next().value as string | undefined;
    if (oldest === undefined || oldest === folder) break;
    folders.delete(oldest);
  }
  return { state, first: true };
}

/** A newer start or a newer non-failed end of the failed action answers it.
 * Older (out-of-order) reads never do. */
function supersedes(status: WorkspaceRunActionStatus, failure: Failure): boolean {
  if (status.state === "running") return (status.startedAt ?? 0) > failure.endedAt;
  return status.state !== "failed" && (status.endedAt ?? 0) > failure.endedAt;
}

/** Feed one confirmed `workspace.runInfo` answer for `folder`. */
export function observeRunStatuses(
  folder: string,
  actions: Record<string, WorkspaceRunActionStatus>,
): void {
  if (!folder) return;
  const { state, first } = folderState(folder);
  let changed = false;
  let news: string | null = null;
  for (const [actionId, status] of Object.entries(actions)) {
    if (state.failure?.actionId === actionId && supersedes(status, state.failure)) {
      state.failure = null;
      changed = true;
    }
    if (status.state !== "failed" || status.endedAt == null) continue;
    const last = state.lastFailedAt.get(actionId);
    if (last !== undefined && status.endedAt <= last) continue;
    state.lastFailedAt.set(actionId, status.endedAt);
    // An action first seen failed after the baseline is news only when this
    // engine ran it (live); a durable row may predate the session.
    if (first || (last === undefined && !status.live)) continue;
    if (state.failure && state.failure.endedAt > status.endedAt) continue;
    state.failure = { actionId, endedAt: status.endedAt };
    changed = true;
    news = actionId;
  }
  if (changed) emit();
  if (news) notifier?.(folder, news);
}

/** The failure was seen (its Run tab is on screen). */
export function acknowledgeRunFailure(folder: string, actionId?: string): void {
  const state = folders.get(folder);
  if (!state?.failure || (actionId && state.failure.actionId !== actionId)) return;
  state.failure = null;
  emit();
}

export function runFailureShown(folder: string): boolean {
  return !!folder && !!folders.get(folder)?.failure;
}

/** One owner (the sidebar) turns new failures into toasts. */
export function setRunFailureNotifier(
  next: ((folder: string, actionId: string) => void) | null,
): void {
  notifier = next;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useRunFailureShown(folder: string | null | undefined): boolean {
  const read = useCallback(() => runFailureShown(folder ?? ""), [folder]);
  return useSyncExternalStore(subscribe, read, read);
}
