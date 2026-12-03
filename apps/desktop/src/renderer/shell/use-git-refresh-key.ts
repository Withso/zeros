// ──────────────────────────────────────────────────────────
// useGitRefreshKey — a counter that bumps when the workspace's git/file state
// may have changed, so a view can re-fetch without a manual Refresh.
// ──────────────────────────────────────────────────────────
//
// Every workbench surface (File viewers, the Changes/Files/Review tabs, the
// strip's change-count badge) subscribes to this ONE refresh bus. It bumps on:
//   1. DB_CHANGED { kinds: ["workspaces"] } — a bridge git write (stage /
//      unstage / discard / commit / …) or a cross-device write reached the
//      engine. The engine broadcasts this immediately after the op, so it's the
//      live signal for a Discard or any in-app git mutation.
//   2. Any chat's agent finishing a turn — the agent edits files / runs git via
//      its OWN shell (bypassing the bridge), so the streaming→idle transition
//      is the renderer-visible "its work just landed" signal. A single
//      coordinator watches every chat, including workspaces currently hidden.
//
//   3. triggerGitRefresh() — a renderer/native write that bypassed the bridge
//      (the workbench editor save, or a completed workbench Discard flow).
//
// Every publisher invalidates the affected exact cwd (or all cwd keys when the
// engine can only provide a coarse signal) before counters bump. All Files and
// Changes therefore advance as one coherent generation instead of the file
// tree serving a deleted path for the cache's remaining TTL.

import { cloudRepositoryTargets } from "../platform/bridge/cloud-repository-routing";
import { cloudWorkspaceKey, parseCloudWorkspaceKey } from "../platform/bridge/cloud-workspace-key";
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { useShallow } from "zustand/react/shallow";

import { subscribeContextGraphChanged } from "../platform/context-graph";
import { useBridge } from "../platform/bridge/use-bridge";
import { onActiveBridgeConnected } from "../platform/bridge/active-bridge";
import type { RuntimeClient } from "../platform/bridge/ws-client";
import { useSessionsStore } from "../features/agent/sessions-store";
import { useWorkspaceStore } from "../state/store";
import {
  invalidateAllWorkspaceFiles,
  invalidateWorkspaceFiles,
} from "./workspace-files-cache";
import {
  invalidateAllWorkspaceFileData,
  invalidateWorkspaceFileData,
} from "./workspace-file-data-cache";
import {
  invalidateAllEngineReadCaches,
  invalidateCreateSourceCaches,
  invalidateDesignReviewCache,
  invalidateDesignDirectoryTargetReadCache,
  invalidateExternalGitRefCaches,
  invalidateWorkingDirectoriesReadCache,
} from "../state/read-caches";
import { invalidateAgentsCache } from "../features/agent/agents-cache";
import {
  notifyWorkspacesChanged,
  notifyWorkspacesChangedForIds,
} from "../state/use-projects";
import { invalidateWorkspacePrRefs, recordWorkspacePrTurns } from "./pr/pr-ref-version";

// Renderer-side refresh generations — for writes that DON'T go through the
// engine bridge (so no DB_CHANGED broadcast), e.g. the Files-tab editor saving
// via the electron `write_file` IPC. A subscriber owns both its local cwd and,
// when available, the engine's opaque workspace id. Either exact identity can
// advance it; coarse engine broadcasts remain the explicit all-workspace
// fallback.
const MAX_REFRESH_SCOPE_VERSIONS = 256;
const MAX_KNOWN_WORKSPACES = 128;
const MAX_CWDS_PER_WORKSPACE = 8;
const MAX_RUN_STATUS_RESUME_REFRESH_TAGS = 64;
const refreshListeners = new Map<string | null, Set<() => void>>();
const refreshVersionsByScope = new Map<string, number>();
const unrelatedRefreshVersionsByScope = new Map<string, number>();
const runStatusResumeRefreshTags = new Map<
  string,
  { intentId: string; previousUnrelatedGeneration: number }
>();
const knownCwdsByWorkspaceId = new Map<string, Set<string>>();
let refreshVersion = 0;
let coarseRefreshVersion = 0;
let unrelatedCoarseRefreshVersion = 0;
const bridgeRefreshSubscriptions = new WeakMap<
  RuntimeClient,
  { users: number; unsubscribe: () => void }
>();

/** Treat trailing-separator variants as one refresh/cache identity. */
function normalizeRefreshCwd(cwd: string | null | undefined): string | null {
  if (!cwd) return null;
  if (cwd === "/" || /^[A-Za-z]:[\\/]$/.test(cwd)) return cwd;
  return cwd.replace(/[\\/]+$/, "") || null;
}

function normalizeWorkspaceId(
  workspaceId: string | null | undefined,
): string | null {
  return workspaceId?.trim() || null;
}

interface RefreshScope {
  cwd: string | null;
  workspaceId: string | null;
}

function cwdScopeKey(cwd: string): string {
  return `cwd:${cwd}`;
}

function workspaceScopeKey(workspaceId: string): string {
  return `workspace:${workspaceId}`;
}

function scopeKeys(scope: RefreshScope): string[] {
  const keys: string[] = [];
  if (scope.cwd) keys.push(cwdScopeKey(scope.cwd));
  if (scope.workspaceId) keys.push(workspaceScopeKey(scope.workspaceId));
  return keys;
}

function makeRefreshScope(
  cwd: string | null | undefined,
  workspaceId?: string | null,
): RefreshScope {
  return {
    cwd: normalizeRefreshCwd(cwd),
    workspaceId: normalizeWorkspaceId(workspaceId),
  };
}

/** Retain the latest renderer path for an opaque id so a watcher event can
 * invalidate an inactive workspace's bounded path-keyed caches without ever
 * putting that host path on the wire. */
function rememberWorkspaceCwd(scope: RefreshScope): void {
  if (!scope.workspaceId || !scope.cwd) return;
  const knownCwds = knownCwdsByWorkspaceId.get(scope.workspaceId) ?? new Set();
  const alreadyKnown = knownCwds.has(scope.cwd);
  knownCwds.delete(scope.cwd);
  knownCwds.add(scope.cwd);
  while (knownCwds.size > MAX_CWDS_PER_WORKSPACE) {
    const oldest = knownCwds.values().next().value as string | undefined;
    if (!oldest) break;
    knownCwds.delete(oldest);
  }
  knownCwdsByWorkspaceId.delete(scope.workspaceId);
  knownCwdsByWorkspaceId.set(scope.workspaceId, knownCwds);
  while (knownCwdsByWorkspaceId.size > MAX_KNOWN_WORKSPACES) {
    const oldest = knownCwdsByWorkspaceId.keys().next().value as
      | string
      | undefined;
    if (!oldest) break;
    knownCwdsByWorkspaceId.delete(oldest);
  }
  // The id may have changed before this path was first observed (for example
  // intent-prefetch followed by a background agent edit). Mark its cache stale
  // as soon as the mapping becomes available.
  if (
    !alreadyKnown &&
    refreshVersionsByScope.has(workspaceScopeKey(scope.workspaceId))
  ) {
    invalidateWorkspaceFiles(scope.cwd);
    invalidateWorkspaceFileData(scope.cwd, scope.workspaceId);
  }
}

/** Bound inactive generations while retaining every currently owned scope. */
function pruneRefreshVersions(): void {
  if (refreshVersionsByScope.size <= MAX_REFRESH_SCOPE_VERSIONS) return;
  for (const key of refreshVersionsByScope.keys()) {
    if ((refreshListeners.get(key)?.size ?? 0) > 0) continue;
    refreshVersionsByScope.delete(key);
    unrelatedRefreshVersionsByScope.delete(key);
    if (refreshVersionsByScope.size <= MAX_REFRESH_SCOPE_VERSIONS) break;
  }
}

/** Read the newest exact or coarse generation visible to one subscriber. */
function refreshSnapshot(scope: RefreshScope): number {
  const keys = scopeKeys(scope);
  if (keys.length === 0) return refreshVersion;
  return Math.max(
    coarseRefreshVersion,
    ...keys.map((key) => refreshVersionsByScope.get(key) ?? 0),
  );
}

export function getRunStatusUnrelatedRefreshGeneration(
  cwd: string | null | undefined,
  workspaceId?: string | null,
): number {
  const keys = scopeKeys(makeRefreshScope(cwd, workspaceId));
  return Math.max(
    unrelatedCoarseRefreshVersion,
    ...keys.map((key) => unrelatedRefreshVersionsByScope.get(key) ?? 0),
  );
}

export function getRunStatusResumeRefreshIntent(
  cwd: string | null | undefined,
  generation: number,
): { intentId: string; previousUnrelatedGeneration: number } | undefined {
  const normalizedCwd = normalizeRefreshCwd(cwd);
  if (!normalizedCwd) return undefined;
  return runStatusResumeRefreshTags.get(
    JSON.stringify([cwdScopeKey(normalizedCwd), generation]),
  );
}

/** Register one exact subscriber under both identities. No identity
 * intentionally observes every publish. */
function subscribeRefresh(
  scope: RefreshScope,
  listener: () => void,
): () => void {
  rememberWorkspaceCwd(scope);
  const keys: Array<string | null> = scopeKeys(scope);
  if (keys.length === 0) keys.push(null);
  for (const key of keys) {
    const listeners = refreshListeners.get(key) ?? new Set<() => void>();
    listeners.add(listener);
    refreshListeners.set(key, listeners);
  }
  return () => {
    for (const key of keys) {
      const listeners = refreshListeners.get(key);
      listeners?.delete(listener);
      if (listeners?.size === 0) refreshListeners.delete(key);
    }
    pruneRefreshVersions();
  };
}

/** Advance generations first, then wake only subscribers whose snapshot moved. */
function publishRefreshVersion(
  changedScopes: ReadonlySet<string>,
  coarse: boolean,
  runStatusResumeTag?: {
    intentId: string;
    previousUnrelatedGeneration: number;
  },
): void {
  const version = ++refreshVersion;
  if (coarse) {
    coarseRefreshVersion = version;
    unrelatedCoarseRefreshVersion = version;
  } else {
    if (runStatusResumeTag) {
      for (const key of changedScopes) {
        if (!key.startsWith("cwd:")) continue;
        const tagKey = JSON.stringify([key, version]);
        runStatusResumeRefreshTags.set(tagKey, runStatusResumeTag);
        while (runStatusResumeRefreshTags.size > MAX_RUN_STATUS_RESUME_REFRESH_TAGS) {
          const oldest = runStatusResumeRefreshTags.keys().next().value as
            | string
            | undefined;
          if (oldest === undefined) break;
          runStatusResumeRefreshTags.delete(oldest);
        }
      }
    }
    for (const key of changedScopes) {
      // Map order is the inactive-scope LRU queue.
      refreshVersionsByScope.delete(key);
      refreshVersionsByScope.set(key, version);
      if (!runStatusResumeTag) {
        unrelatedRefreshVersionsByScope.delete(key);
        unrelatedRefreshVersionsByScope.set(key, version);
      }
    }
  }
  pruneRefreshVersions();

  const listeners = new Set(refreshListeners.get(null) ?? []);
  if (coarse) {
    for (const scoped of refreshListeners.values()) {
      for (const listener of scoped) listeners.add(listener);
    }
  } else {
    for (const key of changedScopes) {
      for (const listener of refreshListeners.get(key) ?? []) {
        listeners.add(listener);
      }
    }
  }
  for (const listener of listeners) listener();
}

/** Invalidate every exact workspace first, then notify once. Multiple agents
 * can finish in the same store update; batching prevents a burst of redundant
 * React renders while preserving exact-key cache correctness. An unknown cwd
 * deliberately falls back to a coarse invalidation rather than risking stale
 * content in a chat that was removed while its turn completed. */
function publishRefreshForCwds(
  changedCwds: readonly (string | null | undefined)[],
  coarse = false,
  workingDirectoriesAlreadyInvalidated = false,
  runStatusResumeTag?: {
    intentId: string;
    previousUnrelatedGeneration: number;
  },
): void {
  const normalizedCwds = changedCwds.map(normalizeRefreshCwd);
  const hasUnknownCwd = normalizedCwds.some((cwd) => cwd === null);
  const exactCwds = new Set(
    normalizedCwds.filter((cwd): cwd is string => cwd !== null),
  );
  if (!workingDirectoriesAlreadyInvalidated) {
    if (coarse || hasUnknownCwd) {
      invalidateWorkingDirectoriesReadCache();
    } else {
      for (const cwd of exactCwds) {
        invalidateWorkingDirectoriesReadCache(cwd);
      }
    }
  }
  if (coarse || hasUnknownCwd) {
    invalidateAllWorkspaceFiles();
    invalidateAllWorkspaceFileData();
  } else {
    for (const cwd of exactCwds) {
      invalidateWorkspaceFiles(cwd);
      const workspaceIds = Array.from(knownCwdsByWorkspaceId.entries())
        .filter(([, knownCwds]) => knownCwds.has(cwd))
        .map(([workspaceId]) => workspaceId);
      if (workspaceIds.length === 0) {
        // A rowless primary checkout uses its cwd as the git target. For a
        // not-yet-observed managed worktree this harmlessly matches no diff
        // key; the engine watcher supplies its opaque-id invalidation.
        invalidateWorkspaceFileData(cwd, cwd);
      } else {
        workspaceIds.forEach((workspaceId, index) =>
          invalidateWorkspaceFileData(
            index === 0 ? cwd : undefined,
            workspaceId,
          ),
        );
      }
    }
  }
  publishRefreshVersion(
    new Set(Array.from(exactCwds, cwdScopeKey)),
    coarse || hasUnknownCwd,
    runStatusResumeTag,
  );
}

function publishRefresh(
  changedCwd?: string,
  coarse = false,
  workingDirectoriesAlreadyInvalidated = false,
  runStatusResumeTag?: {
    intentId: string;
    previousUnrelatedGeneration: number;
  },
): void {
  publishRefreshForCwds(
    [changedCwd],
    coarse,
    workingDirectoriesAlreadyInvalidated,
    runStatusResumeTag,
  );
}

export function refreshGitAfterAgentTurns(cwds: readonly (string | null)[]): void {
  const cloud = new Set<string>();
  for (const cwd of cwds) {
    const target = parseCloudWorkspaceKey(cwd);
    if (!target) continue;
    const root = cloudWorkspaceKey(target);
    cloud.add(root);
    for (const repository of cloudRepositoryTargets(root)) cloud.add(repository);
  }
  recordWorkspacePrTurns([...cloud]);
  publishRefreshForCwds([...cwds, ...cloud]);
}

function publishRefreshForWorkspaceIds(
  changedWorkspaceIds: readonly unknown[],
): void {
  const workspaceIds = new Set(
    changedWorkspaceIds
      .filter((id): id is string => typeof id === "string")
      .map(normalizeWorkspaceId)
      .filter((id): id is string => id !== null)
      // Every repository of a workspace of several shares its worker's ID, so a
      // change to the workspace reaches each repository's own key.
      .flatMap(id => [id, ...cloudRepositoryTargets(id)]),
  );
  if (workspaceIds.size === 0) {
    publishRefresh(undefined, true);
    return;
  }
  for (const workspaceId of workspaceIds) {
    invalidateWorkingDirectoriesReadCache(undefined, workspaceId);
    const cwds = Array.from(knownCwdsByWorkspaceId.get(workspaceId) ?? []);
    for (const cwd of cwds) invalidateWorkspaceFiles(cwd);
    if (cwds.length === 0) {
      invalidateWorkspaceFileData(undefined, workspaceId);
    } else {
      for (const cwd of cwds) invalidateWorkspaceFileData(cwd, workspaceId);
    }
  }
  publishRefreshVersion(
    new Set(Array.from(workspaceIds, workspaceScopeKey)),
    false,
  );
}

function handleWorkspaceDbChanged(msg: unknown): void {
  const kinds = (msg as { kinds?: unknown }).kinds;
  if (!Array.isArray(kinds)) return;
  // The shell owns this listener across Create → Settings → Create. Catalogs
  // retain confirmed rows, and only active consumers fetch their replacements.
  if (kinds.includes("settings")) invalidateCreateSourceCaches();
  if (!kinds.includes("workspaces")) return;

  const workspaceIds = (msg as { workspaceIds?: unknown }).workspaceIds;
  const changedIds = Array.isArray(workspaceIds)
    ? workspaceIds.filter((id): id is string => typeof id === "string")
    : [];

  // Refresh the workspace lists. When the broadcast names ids, map each to its
  // repo slug and invalidate ONLY those repos (notifyWorkspacesChangedForIds
  // still refreshes the archived History collection and falls back to a coarse
  // '*' for an unknown/remote id) — keeping the common per-change case off the
  // global invalidate storm that made the Dashboard lag the top bar. With no
  // ids, the coarse workspace-list invalidation is the only safe choice.
  if (changedIds.length > 0) changedIds.forEach(id => invalidateDesignReviewCache(id));
  else invalidateDesignReviewCache();
  if (changedIds.length > 0) notifyWorkspacesChangedForIds(changedIds);
  else notifyWorkspacesChanged("*");

  const gitRefsChanged =
    (msg as { gitRefsChanged?: unknown }).gitRefsChanged === true;
  if (gitRefsChanged) invalidateWorkspacePrRefs(changedIds);
  const designRecognitionChanged =
    (msg as { designRecognitionChanged?: unknown }).designRecognitionChanged ===
    true;
  // Git-ref invalidation already covers Design targets because a checkout can
  // add/remove a committed marker. A marker-only watcher event takes the
  // narrower path and leaves branch catalogs untouched.
  if (designRecognitionChanged && !gitRefsChanged) {
    invalidateDesignDirectoryTargetReadCache();
  }
  if (Array.isArray(workspaceIds) && workspaceIds.length > 0) {
    if (gitRefsChanged) {
      invalidateExternalGitRefCaches(
        workspaceIds.filter((id): id is string => typeof id === "string"),
      );
    }
    publishRefreshForWorkspaceIds(workspaceIds);
  } else {
    if (gitRefsChanged) invalidateExternalGitRefCaches();
    publishRefresh(undefined, true);
  }
}

function retainBridgeRefreshSubscription(bridge: RuntimeClient): () => void {
  const existing = bridgeRefreshSubscriptions.get(bridge);
  if (existing) {
    existing.users += 1;
    return () => releaseBridgeRefreshSubscription(bridge);
  }
  const unsubscribe = bridge.on("DB_CHANGED", handleWorkspaceDbChanged);
  bridgeRefreshSubscriptions.set(bridge, { users: 1, unsubscribe });
  return () => releaseBridgeRefreshSubscription(bridge);
}

function releaseBridgeRefreshSubscription(bridge: RuntimeClient): void {
  const subscription = bridgeRefreshSubscriptions.get(bridge);
  if (!subscription) return;
  subscription.users -= 1;
  if (subscription.users > 0) return;
  subscription.unsubscribe();
  bridgeRefreshSubscriptions.delete(bridge);
}

/** Publish a renderer/native write to the matching cwd subscribers. An omitted
 * cwd is the deliberate coarse fallback for a mutation with unknown scope. */
export function triggerGitRefresh(changedCwd?: string): void {
  publishRefresh(changedCwd);
}

export function triggerGitRefreshForRunStatusResume(
  changedCwd: string,
  intentId: string,
): void {
  const cwd = normalizeRefreshCwd(changedCwd);
  if (!cwd) {
    triggerGitRefresh(changedCwd);
    return;
  }
  const workspaceScopes = Array.from(knownCwdsByWorkspaceId)
    .filter(([, knownCwds]) => knownCwds.has(cwd))
    .map(([workspaceId]) => workspaceScopeKey(workspaceId));
  const previousUnrelatedGeneration = Math.max(
    unrelatedCoarseRefreshVersion,
    unrelatedRefreshVersionsByScope.get(cwdScopeKey(cwd)) ?? 0,
    ...workspaceScopes.map((key) => unrelatedRefreshVersionsByScope.get(key) ?? 0),
  );
  publishRefresh(changedCwd, false, false, {
    intentId,
    previousUnrelatedGeneration,
  });
}

// Composer attachment staging writes into `.context/` over a plain IPC —
// no bridge op, no DB_CHANGED, and no turn end until the prompt is sent (if it
// ever is). The graph's own change signal is the renderer-side substitute:
// bridge it onto this refresh bus so the Files tab's tracked AND ignored
// listings pick the new folder up the moment the write lands, exactly like a
// workbench editor save. Coalesced on a short trailing timer per workspace — a
// multi-file drop stages one real write per file, and each notifies
// individually — so one gesture costs one refresh. Send-time byte-identical
// safety-net writes do not emit this signal.
const GRAPH_REFRESH_COALESCE_MS = 150;
const graphRefreshTimers = new Map<string, ReturnType<typeof setTimeout>>();
subscribeContextGraphChanged((cwd) => {
  const key = normalizeRefreshCwd(cwd);
  if (!key) return;
  const pending = graphRefreshTimers.get(key);
  if (pending) clearTimeout(pending);
  graphRefreshTimers.set(
    key,
    setTimeout(() => {
      graphRefreshTimers.delete(key);
      triggerGitRefresh(key);
    }, GRAPH_REFRESH_COALESCE_MS),
  );
});

/** Return the chats that were streaming in the previous snapshot and are no
 * longer streaming now. Kept pure so the inactive-workspace edge case remains
 * regression-testable without mounting React. */
export function finishedStreamingChatIds(
  previous: readonly string[],
  current: readonly string[],
): string[] {
  if (previous.length === 0) return [];
  const currentIds = new Set(current);
  return previous.filter((chatId) => !currentIds.has(chatId));
}

/** Mount exactly once near the persistent workspace shell. The shallow array
 * selector allocates during a token update but remains referentially stable to
 * React while the set of streaming ids is unchanged, so token chunks do not
 * rerender this coordinator. */
export function useGitRefreshCoordinator(): void {
  const bridge = useBridge();
  const streamingChatIds = useSessionsStore(
    useShallow((state) =>
      Object.entries(state.sessions)
        .filter(([, session]) => session.status === "streaming")
        .map(([chatId]) => chatId)
        .sort(),
    ),
  );
  const previousStreamingRef = useRef<readonly string[] | null>(null);
  const streamingCwdsRef = useRef(new Map<string, string>());

  useEffect(() => {
    // Keep the DB change listener alive even when Home is the only mounted
    // surface and no exact Git-key consumer exists yet. This is also the
    // workspace-list invalidation path for Dashboard and the top bar.
    if (!bridge) return;
    return retainBridgeRefreshSubscription(bridge);
  }, [bridge]);

  useEffect(() => {
    const sessions = useSessionsStore.getState().sessions;
    const workspace = useWorkspaceStore.getState();
    const resolveCwd = (chatId: string): string | null => {
      const sessionCwd = sessions[chatId]?.cwd;
      if (sessionCwd) return sessionCwd;
      const chatCwd = workspace.chats.find(
        (chat) => chat.id === chatId,
      )?.folder;
      return chatCwd || streamingCwdsRef.current.get(chatId) || null;
    };

    // Capture the cwd when streaming begins. It remains available if the chat
    // is closed/removed at exactly the same time as its final status update.
    for (const chatId of streamingChatIds) {
      const cwd = resolveCwd(chatId);
      if (cwd) streamingCwdsRef.current.set(chatId, cwd);
    }

    const previous = previousStreamingRef.current;
    previousStreamingRef.current = streamingChatIds;
    if (!previous) return;

    const finished = finishedStreamingChatIds(previous, streamingChatIds);
    if (finished.length === 0) return;
    refreshGitAfterAgentTurns(finished.map(resolveCwd));
    for (const chatId of finished) streamingCwdsRef.current.delete(chatId);
  }, [streamingChatIds]);

  useEffect(() => {
    // A cold connection or a reconnect is an authoritative freshness boundary:
    // files may have changed while the renderer could not hear watcher events.
    // The subscribe-time fire in an already healthy app is only a mount and must
    // not turn every shell remount into a global Git refresh.
    return onActiveBridgeConnected((_client, { initial }) => {
      refreshAfterBridgeConnection(initial);
    });
  }, []);
}

export function useGitRefreshKey(
  cwd?: string | null,
  workspaceId?: string | null,
  active = true,
): number {
  const normalizedCwd = normalizeRefreshCwd(cwd);
  const normalizedWorkspaceId = normalizeWorkspaceId(workspaceId);
  const subscribe = useCallback(
    (listener: () => void) =>
      active
        ? subscribeRefresh(
            { cwd: normalizedCwd, workspaceId: normalizedWorkspaceId },
            listener,
          )
        : () => {},
    [active, normalizedCwd, normalizedWorkspaceId],
  );
  const getSnapshot = useCallback(
    () =>
      refreshSnapshot({
        cwd: normalizedCwd,
        workspaceId: normalizedWorkspaceId,
      }),
    [normalizedCwd, normalizedWorkspaceId],
  );
  const key = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  const bridge = useBridge();
  useEffect(() => {
    if (!active || !bridge) return;
    return retainBridgeRefreshSubscription(bridge);
  }, [active, bridge]);

  return key;
}

/** Read the current exact scope for pointer/focus prefetch without subscribing. */
export function getGitRefreshKey(
  cwd?: string | null,
  workspaceId?: string | null,
): number {
  return refreshSnapshot(makeRefreshScope(cwd, workspaceId));
}

export const getGitRefreshKeyForTests = getGitRefreshKey;

/** Test-only listener binding for fan-out assertions without mounting React. */
export function subscribeGitRefreshForTests(
  cwd: string | null | undefined,
  listener: () => void,
  workspaceId?: string | null,
): () => void {
  return subscribeRefresh(makeRefreshScope(cwd, workspaceId), listener);
}

/** Test-only settings publication through the always-mounted coordinator. */
export function triggerGitSettingsChangeForTests(): void {
  handleWorkspaceDbChanged({ kinds: ["settings"] });
}

/** Test-only exact opaque-id publication, mirroring scoped DB_CHANGED. */
export function triggerGitRefreshForWorkspaceIdsForTests(
  workspaceIds: readonly string[],
  change?: {
    gitRefsChanged?: boolean;
    designRecognitionChanged?: boolean;
  },
): void {
  handleWorkspaceDbChanged({
    kinds: ["workspaces"],
    workspaceIds,
    ...change,
  });
}

function refreshAfterBridgeConnection(initial: boolean): void {
  // The subscribe-time fire in an already-healthy app is only a mount (see the
  // coordinator's comment) — an initial connection invalidates nothing.
  if (initial) return;
  // A NON-initial reconnection means the engine went away (restart, crash,
  // network drop) and anything derived from it may be stale — not just the
  // file/git caches the coarse publish below covers, but every bridge read
  // cache (branches, open PRs, picker workspaces, gh auth/owners) and the
  // agent registry snapshot. Mark them all stale here so a restarted engine's
  // state can't be shadowed by pre-restart snapshots for their full freshness
  // windows; mounted consumers revalidate silently, closed ones pay nothing.
  invalidateAllEngineReadCaches();
  invalidateAgentsCache();
  // invalidateAllEngineReadCaches already advanced Working folders. Avoid a
  // duplicate invalidation while the coarse publication refreshes file/diff
  // caches and every Git generation below.
  publishRefresh(undefined, true, true);
}

/** Test-only bridge boundary publication without mounting the coordinator. */
export function triggerGitBridgeConnectionForTests(initial: boolean): void {
  refreshAfterBridgeConnection(initial);
}

/** Test-only reset. Mounted subscribers are intentionally left registered. */
export function resetGitRefreshKeysForTests(): void {
  refreshVersionsByScope.clear();
  unrelatedRefreshVersionsByScope.clear();
  runStatusResumeRefreshTags.clear();
  knownCwdsByWorkspaceId.clear();
  refreshVersion = 0;
  coarseRefreshVersion = 0;
  unrelatedCoarseRefreshVersion = 0;
}
