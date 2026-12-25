// Keys and palette rows for the Git steps the PR row, Create PR, Checks and
// Changes already offer as buttons. Most of them are run by the surface that
// owns the button, with that button's own gates, claims and confirms: the
// request opens that surface, and the surface takes the request once its
// state is known. Open on GitHub needs no surface and opens directly.

import { useEffect, useRef, useSyncExternalStore } from "react";
import type { Workspace } from "../../platform/git";
import { shellOpenUrl } from "../../platform/app";
import { matchesShortcutLetter } from "../../shared/lib/shortcut-letter";
import { toast } from "../../shared/ui/primitives/elements";
import { isLocalMainWorkspace } from "../../state/local-main-workspace";
import { isRemoteDestinationValue } from "../../state/remote-destination";
import { selectActiveFolder, useWorkspaceStore } from "../../state/store";
import { selectWorkbench, workbenchScopeKey } from "../../state/workspace-store";
import { requestWorkbenchReveal } from "../workbench/workbench-visibility-controller";
import { createChangesTab, type ReviewSubtab } from "../workbench/tab-model";
import { isGithubDotComRemote, remoteWebUrl } from "./github-url";

export const GIT_SHORTCUTS = {
  "create-pr": { label: "Create pull request", keys: "⇧⌘P" },
  "commit-and-push": { label: "Commit and push", keys: "⇧⌘K" },
  pull: { label: "Pull", keys: "⌥⌘L" },
  merge: { label: "Merge pull request", keys: "⇧⌘M" },
  "fix-checks": { label: "Fix failing checks", keys: "⇧⌘X" },
  "open-on-github": { label: "Open on GitHub", keys: "⇧⌘G" },
  "show-uncommitted": { label: "Show uncommitted changes", keys: "⇧⌘C" },
} as const;
export type GitShortcut = keyof typeof GIT_SHORTCUTS;
export type SurfaceGitShortcut = Exclude<GitShortcut, "open-on-github">;

const SHIFT_LETTERS: Record<string, GitShortcut> = {
  p: "create-pr",
  k: "commit-and-push",
  m: "merge",
  x: "fix-checks",
  g: "open-on-github",
  c: "show-uncommitted",
};

/** Command chords only: Control+Shift letters belong to terminals. */
export function matchGitShortcut(event: KeyboardEvent): GitShortcut | null {
  if (!event.metaKey || event.ctrlKey) return null;
  if (event.altKey) {
    // Option turns L into a symbol (¬ on a US layout); fall back to the key's place.
    const l = matchesShortcutLetter(event, "l") || (!/^\p{L}$/u.test(event.key) && event.code === "KeyL");
    return !event.shiftKey && l ? "pull" : null;
  }
  if (!event.shiftKey) return null;
  for (const [letter, shortcut] of Object.entries(SHIFT_LETTERS)) {
    if (matchesShortcutLetter(event, letter)) return shortcut;
  }
  return null;
}

// ── Requests handed to the owning surface ──

/** Long enough for a cold PR status read; a request nobody took by then is
 *  dropped, so a late answer can never merge or push unexpectedly. */
export const GIT_SHORTCUT_REQUEST_MS = 10_000;

interface PendingRequest {
  id: number;
  folder: string;
  kind: SurfaceGitShortcut;
}

let pending: PendingRequest | null = null;
let nextId = 0;
const listeners = new Set<() => void>();

function publish(next: PendingRequest | null): void {
  pending = next;
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Ask the active workspace's owning surface to run `kind`. */
export function requestGitShortcut(kind: SurfaceGitShortcut): void {
  const folder = selectActiveFolder(useWorkspaceStore.getState());
  if (!folder) return;
  const request = { id: (nextId += 1), folder, kind };
  publish(request);
  setTimeout(() => {
    if (pending !== request) return;
    publish(null);
    toast.error(`${GIT_SHORTCUTS[kind].label} isn't available right now`);
  }, GIT_SHORTCUT_REQUEST_MS);
}

/** Take the pending request if it is one of `kinds` and its workspace is
 *  still the active one. Leaving the workspace cancels it. */
export function takeGitShortcut(kinds: readonly SurfaceGitShortcut[]): SurfaceGitShortcut | null {
  const request = pending;
  if (!request) return null;
  if (selectActiveFolder(useWorkspaceStore.getState()) !== request.folder) {
    publish(null);
    return null;
  }
  if (!kinds.includes(request.kind)) return null;
  publish(null);
  return request.kind;
}

/** Run a matching request once `ready` says this surface's state is known.
 *  `kinds` must be a stable reference. */
export function useGitShortcutRequests(
  kinds: readonly SurfaceGitShortcut[],
  ready: boolean,
  handle: (kind: SurfaceGitShortcut) => void,
): void {
  const request = useSyncExternalStore(subscribe, () => pending, () => null);
  const latest = useRef(handle);
  useEffect(() => {
    latest.current = handle;
  });
  useEffect(() => {
    if (!ready || !request) return;
    const kind = takeGitShortcut(kinds);
    if (kind) latest.current(kind);
  }, [kinds, ready, request]);
}

/** Test-only reset. */
export function resetGitShortcutsForTests(): void {
  pending = null;
  listeners.clear();
}

// ── Running a shortcut ──

export interface GitShortcutTarget {
  /** The repository the side panel's PR row shows. */
  workspace: Workspace;
  /** Its origin remote, for Open on GitHub without a pull request. */
  originUrl: string | null;
}

/** Which shortcuts apply to `target`; the owning surface still checks its own
 *  rules when it runs one. */
export function gitShortcutsFor(target: GitShortcutTarget | null): ReadonlySet<GitShortcut> {
  if (!target) return new Set();
  // Local main is the merge target: it has Changes but never a pull request.
  // Another computer's row has a button once that computer named the repository on GitHub.
  const elsewhere = isRemoteDestinationValue(target.workspace.path);
  if (isLocalMainWorkspace(target.workspace) || (elsewhere && !isGithubDotComRemote(target.originUrl))) return new Set(["show-uncommitted"]);
  const hasPr = target.workspace.prNumber != null;
  const shortcuts: GitShortcut[] = ["show-uncommitted"];
  if (hasPr) shortcuts.push("commit-and-push", "pull", ...(elsewhere ? [] : ["merge", "fix-checks"] as const));
  else shortcuts.push("create-pr");
  if ((hasPr && target.workspace.prUrl) || isGithubDotComRemote(target.originUrl)) shortcuts.push("open-on-github");
  return new Set(shortcuts);
}

function openWorkbenchTab(type: "changes" | "review", subtab?: ReviewSubtab): void {
  const state = useWorkspaceStore.getState();
  const scope = workbenchScopeKey(state);
  const existing = selectWorkbench(state).tabs.find((tab) => tab.type === type);
  if (existing) {
    state.dispatch({
      type: "OPEN_WORKBENCH_TAB",
      scope,
      id: existing.id,
      ...(subtab ? { updates: { reviewSubtab: subtab } } : {}),
    });
  } else if (type === "changes") {
    state.dispatch({ type: "ADD_WORKBENCH_TAB", scope, tab: createChangesTab() });
  }
  requestWorkbenchReveal();
}

export function runGitShortcut(kind: GitShortcut, target: GitShortcutTarget | null): void {
  if (!target || !gitShortcutsFor(target).has(kind)) return;
  const { workspace } = target;
  switch (kind) {
    case "open-on-github": {
      const url =
        workspace.prNumber != null && workspace.prUrl
          ? workspace.prUrl
          : remoteWebUrl(target.originUrl)?.url;
      if (url) void shellOpenUrl(url).catch(() => toast.error("Couldn't open GitHub"));
      return;
    }
    case "fix-checks":
      openWorkbenchTab("review", "checks");
      return requestGitShortcut(kind);
    default:
      // The PR row above Changes owns Create PR, Commit and push, Pull and
      // Merge; Changes itself owns its view.
      openWorkbenchTab("changes");
      return requestGitShortcut(kind);
  }
}
