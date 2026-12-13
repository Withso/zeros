// ──────────────────────────────────────────────────────────
// Create-from-source request — a one-shot "open the source picker" intent
// ──────────────────────────────────────────────────────────
//
// A repository's "Create from…" action and ⇧⌘N route to Create AND ask its
// source picker to open. The route and project publish through
// OPEN_CREATE_PAGE; this module carries only the ephemeral picker intent, which
// is dialog state and therefore never persisted. The Create page consumes it
// once the requested repository is selected, or drops it when the page shows
// a different (or removed) repository. A request without a repository follows
// Create's own choice, and opens the repository menu when there is none.

import { useSyncExternalStore } from "react";

export interface CreateFromSourceRequest {
  /** Stable project id the picker should open for; null follows Create's
   * own repository choice. */
  projectId: string | null;
  /** Monotonic identity, so a repeated request re-opens the picker. */
  id: number;
}

let current: CreateFromSourceRequest | null = null;
let nextId = 0;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Ask the Create page to open its source picker for `projectId`. Publish it
 * immediately before the navigation that shows that project; a null project
 * goes with a navigation that names none. */
export function requestCreateFromSource(projectId: string | null): void {
  if (projectId === "") return;
  current = { projectId, id: ++nextId };
  emit();
}

/** Settle one request. A newer request is left untouched. */
export function consumeCreateFromSourceRequest(id: number): void {
  if (current?.id !== id) return;
  current = null;
  emit();
}

export function peekCreateFromSourceRequest(): CreateFromSourceRequest | null {
  return current;
}

export function useCreateFromSourceRequest(): CreateFromSourceRequest | null {
  return useSyncExternalStore(
    subscribe,
    peekCreateFromSourceRequest,
    () => null,
  );
}

/** What the Create page should do with a pending request right now. It waits
 * while the routed repository is still being selected (`selectedProjectId`
 * undefined, or another project); it opens only when the selection is the
 * requested repository; with no repository at all it asks for one first;
 * anything else is a stale request. */
export function resolveCreateFromSourceRequest(args: {
  request: CreateFromSourceRequest;
  routedProjectId: string | null | undefined;
  selectedProjectId: string | null | undefined;
  projectIds: readonly string[];
  sourceAvailable: boolean;
}): "open" | "choose-repository" | "wait" | "drop" {
  const { request } = args;
  if ((args.routedProjectId ?? null) !== request.projectId) return "drop";
  if (request.projectId !== null && !args.projectIds.includes(request.projectId)) return "drop";
  if (args.selectedProjectId === undefined) return "wait";
  if (request.projectId === null) {
    if (args.selectedProjectId === null) return "choose-repository";
  } else if (args.selectedProjectId !== request.projectId) return "wait";
  return args.sourceAvailable ? "open" : "drop";
}

/** Test-only reset for the module singleton. */
export function resetCreateFromSourceRequestForTests(): void {
  current = null;
  nextId = 0;
  listeners.clear();
}
