import { cloudCatalogGeneration, cloudProjectForFolder, isCloudWorkspaceCatalogOnlyRow, subscribeCloudWorkspaceRefresh, subscribeCloudWorkspaces } from "./cloud-workspace-catalog";
import { WorkspaceRuntimeClient } from "../platform/bridge/workspace-runtime-client";
import { useBridgeStatus } from "../platform/bridge/use-bridge";
import { useReadRecovery, useReadRecoveryRetry } from "./use-read-recovery";
import { isCloudOwnedSlug, isCloudWorkspace } from "../platform/bridge/cloud-workspace-key";
import { parseRemoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { remoteWorkspaceRow } from "../platform/bridge/remote-panel-requests";
import { isRemoteDestinationValue } from "./remote-destination";
import { openRemoteWorkspaceKeys } from "./remote-workspace-catalog";
import { forgetViewedWorkspaces } from "../shell/workbench/tabs/use-viewed-files";
import { forgetLastRunActions } from "../shell/terminal/last-run-action";
import { forgetPinnedWorkspaces } from "./pinned-workspaces";
import { forgetSectionWorkspaces } from "./sidebar-sections";
// React bindings for the persisted projects registry and per-project workspace
// lists. Projects use a small publish bus over localStorage, since they are
// small and change rarely; workspace lists are one keyed renderer-wide cache, so
// every surface reads the same immutable rows.

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";
import { unstable_batchedUpdates } from "react-dom";
import {
  recordAdoptedWorktree,
  forgetAdoptedWorktreesForRepo,
} from "./adopted-worktrees";
import {
  commitProjectMove,
  loadProjects,
  normalizeProjectRoot,
  syncProjectsToEngine,
  refreshNativeProjectOrigins,
  subscribeNativeProjectOrigins,
  type Project,
} from "./projects-store";
import {
  findProjectForFolder,
  indexWorkspaceRoots,
  repoSlugFromWorktreePath,
} from "./workspace-resolution";
import {
  isGitErrorShape,
  workspaceCreateFromBranchStatus,
  workspaceGet,
  workspaceLifecycleStatus,
  workspaceListSnapshot,
  type CreateWorkspaceFromBranchStatus,
  type DesignWorkspaceSnapshotWire,
  type WorkspaceLifecycleStatus,
  type Workspace,
} from "../platform/git";
import { primeDesignWorkspaceSnapshot } from "../features/design-workspace/state/design-workspace-cache";
import { invalidateRepoReadCaches } from "./read-caches";
import {
  getActiveBridge,
  onActiveBridgeConnected,
} from "../platform/bridge/active-bridge";
import {
  KeyedAsyncCache,
  type AsyncCacheSnapshot,
} from "../shared/lib/keyed-async-cache";
import {
  forgetPersistedWorkspaceList,
  loadPersistedArchivedWorkspaces,
  loadPersistedWorkspaceLists,
  persistArchivedWorkspaces,
  persistWorkspaceList,
} from "./workspace-list-persistence";

const MAX_BOOT_PREFETCH_PROJECTS = 8;

type ProjectsListener = () => void;
const projectListeners = new Set<ProjectsListener>();
let projectsSnapshot: Project[] | null = null;

function getProjectsSnapshot(): Project[] {
  if (projectsSnapshot === null) projectsSnapshot = loadProjects();
  return projectsSnapshot;
}

function subscribeProjects(listener: ProjectsListener): () => void {
  projectListeners.add(listener);
  return () => {
    projectListeners.delete(listener);
  };
}

function sameProject(a: Project, b: Project): boolean {
  return (
    a.id === b.id &&
    a.name === b.name &&
    a.repoRoot === b.repoRoot &&
    a.registeredRoot === b.registeredRoot &&
    a.previousRepoSlug === b.previousRepoSlug &&
    a.repoSlug === b.repoSlug &&
    a.originUrl === b.originUrl &&
    a.originRevision === b.originRevision &&
    a.isGitRepository === b.isGitRepository &&
    a.hasCommits === b.hasCommits &&
    a.addedAt === b.addedAt &&
    a.cloudProjectName === b.cloudProjectName
  );
}

function stableProjectRows(
  previous: Project[] | null,
  next: Project[],
): Project[] {
  if (!previous) return next;
  const previousById = new Map(
    previous.map((project) => [project.id, project] as const),
  );
  const stable = next.map((project) => {
    const prior = previousById.get(project.id);
    return prior && sameProject(prior, project) ? prior : project;
  });
  return stable.length === previous.length &&
    stable.every((project, index) => project === previous[index])
    ? previous
    : stable;
}

/** Notify every mounted `useProjects()` consumer that the registry
 *  changed. Call this after any upsert/remove/rename. */
export function notifyProjectsChanged(): void {
  // Replace the shared immutable array BEFORE notifying so every subscriber
  // observes the same registry version in the same React commit.
  projectsSnapshot = stableProjectRows(projectsSnapshot, loadProjects());
  for (const fn of projectListeners) {
    try {
      fn();
    } catch {
      /* listeners shouldn't throw, but keep going if they do */
    }
  }
}

/** The registry `useProjects` paints, read without subscribing. */
export function peekProjects(): Project[] {
  return getProjectsSnapshot();
}

/** Hook returning the current projects list. Re-renders when
 *  `notifyProjectsChanged()` fires. */
export function useProjects(): {
  projects: Project[];
  refresh: () => void;
} {
  const projects = useSyncExternalStore(
    subscribeProjects,
    getProjectsSnapshot,
    getProjectsSnapshot,
  );
  return { projects, refresh: notifyProjectsChanged };
}

/** Resolve the project that owns `folder`, using the same list the global top
 *  bar renders so Conversation pane surfaces stay reactive to project-list changes. */
export function useProjectForFolder(
  folder: string | null | undefined,
): Project | null {
  const { projects } = useProjects();
  return useFolderProject(folder, projects);
}

/** The project of `folder` among `projects`. A Cloud workspace can change its
 *  project while that list stays the same: Create puts it under its first
 *  repository, and the complete document into a project that is already there. */
export function useFolderProject(
  folder: string | null | undefined,
  projects: readonly Project[],
): Project | null {
  const readCloudProject = () => folder && isCloudWorkspace(folder) ? cloudProjectForFolder(folder) : null;
  const cloudProject = useSyncExternalStore(subscribeCloudWorkspaces, readCloudProject, readCloudProject);
  const read = () => cloudProject ?? findProjectForFolder(folder ?? null, projects);
  return useSyncExternalStore(subscribeFolderOwners, read, read);
}

/** Reconcile the Local repository cache on connection boundaries, including
 *  recovery when the renderer's origin-scoped cache is empty. */
export function useSyncProjectsToEngine(): void {
  useEffect(() => {
    let warmed = false;
    let cancelWarm = () => {};
    let stopChanges = () => {};
    const run = () => {
      const bridge = getActiveBridge();
      if (!bridge || bridge.status !== "connected") return;
      stopChanges();
      stopChanges = bridge.on("DB_CHANGED", message => {
        const { kinds, snapshotPublication } = message as { kinds?: string[]; snapshotPublication?: boolean };
        if (getActiveBridge() !== bridge || snapshotPublication || !kinds?.includes("projects")) return;
        void refreshNativeProjectOrigins({ invalidated: true }).then(changed => { if (changed) notifyProjectsChanged(); });
      });
      void syncProjectsToEngine().then((recovered) => {
        if (recovered) notifyProjectsChanged();
      });
      if (warmed) return;
      warmed = true;
      // Warm inactive repository indexes only after critical workspace/chat
      // hydration has had the connection and main thread to itself.
      const warm = () => {
        for (const project of loadProjects().slice(
          0,
          MAX_BOOT_PREFETCH_PROJECTS,
        )) {
          prefetchWorkspacesFor(project.repoSlug);
        }
      };
      if (typeof window.requestIdleCallback === "function") {
        const id = window.requestIdleCallback(warm, { timeout: 1_000 });
        cancelWarm = () => window.cancelIdleCallback(id);
      } else {
        const id = window.setTimeout(warm, 0);
        cancelWarm = () => window.clearTimeout(id);
      }
    };
    const stop = onActiveBridgeConnected(run);
    const stopOrigins = subscribeNativeProjectOrigins(notifyProjectsChanged);
    return () => {
      cancelWarm();
      stop();
      stopChanges();
      stopOrigins();
    };
  }, []);
}

type WorkspacesListener = (repoSlug: string) => void;
const workspaceListeners = new Set<WorkspacesListener>();

/** Metadata consumers also need mutations made by this renderer: those do
 * not echo a DB_CHANGED broadcast back to the originating connection. */
export function subscribeProjectCatalogChanges(listener: () => void): () => void {
  projectListeners.add(listener);
  workspaceListeners.add(listener);
  return () => {
    projectListeners.delete(listener);
    workspaceListeners.delete(listener);
  };
}

// Workspace lists are renderer-wide server state. TopBar, Conversation pane, Workbench,
// useActiveWorkspace, and repo pages all read the same slug; one keyed cache
// prevents those consumers from issuing independent IPC calls and guarantees
// they observe one atomic immutable array.
const workspaceCache = new KeyedAsyncCache<Workspace[]>(64);
interface WorkspaceCollectionData {
  workspaces: Workspace[];
  localComplete: boolean;
  cloudComplete: boolean;
  cloudGeneration: number;
}
const workspaceCollectionCache = new KeyedAsyncCache<WorkspaceCollectionData>(32);

/** Per-repository publication clock. Cross-repo discovery captures these
 * before its bridge read and may only write keys that no newer exact-key read
 * or confirmed mutation published meanwhile. */
const workspaceRevisionBySlug = new Map<string, number>();
/** Any workspace mutation invalidates an in-flight cross-repo discovery as a
 * whole; its response may have been assembled before the SQLite commit. */
let workspaceMutationEpoch = 0;
/** Boot snapshots may render, but only a live response may use them to reject a
 * remembered workspace target. */
const provisionalWorkspaceSlugs = new Set<string>();
/** id → repoSlug for every live row we've observed. Lets a scoped DB_CHANGED
 * broadcast (which carries opaque ids) map to the exact repo(s) to refresh
 * instead of a global invalidate storm. A workspace's repoSlug is immutable, so
 * a stale entry only yields a slightly coarser (still correct) scope; cleared
 * per repo in forgetWorkspacesFor. */
const workspaceSlugById = new Map<string, string>();
/** Slugs whose seeded (provisional) rows were kept over a transient empty live
 * read; the one scheduled confirming read is allowed to accept [] so a
 * genuinely-empty repo isn't stranded on stale rows. */
const provisionalEmptyGuardHeld = new Set<string>();

function advanceWorkspaceRevision(repoSlug: string): void {
  workspaceRevisionBySlug.set(
    repoSlug,
    (workspaceRevisionBySlug.get(repoSlug) ?? 0) + 1,
  );
}
/** Cross-repo live-union consumers (Dashboard board, sidebar counts). Notified
 * when discovery/reload writes a slug the union may not be individually
 * subscribed to yet (e.g. an unregistered-repo row) so the union re-renders and
 * re-derives its slug set. */
const liveUnionListeners = new Set<() => void>();
function subscribeFolderOwners(listener: () => void) {
  liveUnionListeners.add(listener);
  return () => { liveUnionListeners.delete(listener); };
}
function notifyLiveUnion(): void {
  for (const fn of liveUnionListeners) {
    try {
      fn();
    } catch {
      /* one subscriber must not stop the fan-out */
    }
  }
}
const WORKSPACE_CACHE_MAX_AGE_MS = 30_000;
const EMPTY_WORKSPACES: Workspace[] = [];
const NO_WORKSPACE_SNAPSHOT: AsyncCacheSnapshot<Workspace[]> = Object.freeze({
  data: EMPTY_WORKSPACES,
  loading: false,
  refreshing: false,
  error: null,
  updatedAt: 0,
  invalidationVersion: 0,
});

// Seed before any React consumer renders. Mark each entry stale so the first
// exact-key bridge connection revalidates behind the retained rows.
for (const [repoSlug, rows] of loadPersistedWorkspaceLists()) {
  workspaceCache.setData(repoSlug, rows);
  workspaceCache.invalidate(repoSlug);
  provisionalWorkspaceSlugs.add(repoSlug);
  indexWorkspaceRoots(repoSlug, rows, workspaceCache.keys());
  for (const w of rows) {
    workspaceSlugById.set(w.id, repoSlug);
    if (!repoSlugFromWorktreePath(w.path)) {
      recordAdoptedWorktree(w.path, repoSlug);
    }
  }
}
// The cross-repo archive list paints the same way. It stays incomplete
// (localComplete: false) and stale until the engine confirms it, so surfaces
// that need a complete list still wait for that answer.
{
  const archived = loadPersistedArchivedWorkspaces();
  if (archived) {
    const key = archivedWorkspacesKey(undefined);
    workspaceCollectionCache.setData(key, {
      workspaces: archived, localComplete: false, cloudComplete: false, cloudGeneration: cloudCatalogGeneration(),
    });
    workspaceCollectionCache.invalidate(key);
  }
}

function sameWorkspace(a: Workspace, b: Workspace): boolean {
  const left = a as unknown as Record<string, unknown>;
  const right = b as unknown as Record<string, unknown>;
  const keys = Object.keys(left);
  return (
    // A placeholder and a confirmed worker snapshot can have equal values but
    // different provenance. Keep the latter for subsequent update comparisons.
    isCloudWorkspaceCatalogOnlyRow(a) === isCloudWorkspaceCatalogOnlyRow(b) &&
    keys.length === Object.keys(right).length &&
    keys.every((key) => left[key] === right[key])
  );
}

/** Preserve the exact array/object graph when an authoritative refresh is
 * semantically unchanged. This lets Zustand/React subscribers bail instead of
 * reconciling every workspace tab/card after a no-op DB broadcast. */
function stableWorkspaceRows(
  previous: Workspace[] | undefined,
  next: Workspace[],
): Workspace[] {
  if (!previous) return next;
  const previousById = new Map(
    previous.map((workspace) => [workspace.id, workspace] as const),
  );
  const stable = next.map((workspace) => {
    const prior = previousById.get(workspace.id);
    return prior && sameWorkspace(prior, workspace) ? prior : workspace;
  });
  return stable.length === previous.length &&
    stable.every((workspace, index) => workspace === previous[index])
    ? previous
    : stable;
}

/** Fetch one repository's complete live list while retaining the cold-boot
 * provisional-empty guard. Shared by ordinary background reads and awaited
 * create settlement so both paths participate in the same cache generation. */
async function fetchLiveWorkspaceRows(repoSlug: string): Promise<Workspace[]> {
  const prior = workspaceCache.getSnapshot(repoSlug).data;
  if (isRemoteDestinationValue(repoSlug)) return stableWorkspaceRows(prior, [await workspaceGet(repoSlug)]);
  const { workspaces: fresh, confirmedCloudWorkspaces, confirmedLocalWorkspaces } = await workspaceListSnapshot({
    repoSlug,
    archived: false,
    includeDesign: true,
  });
  const cloudOwner = isCloudOwnedSlug(repoSlug) || [...fresh, ...(prior ?? [])]
    .some(row => isCloudWorkspace(row.path));
  if (cloudOwner ? confirmedCloudWorkspaces === false : !confirmedLocalWorkspaces)
    throw new Error("Workspace list owner is not confirmed");
  // Cold-boot defense-in-depth ONLY: a seeded (provisional) slug that reads
  // empty on its first live response is usually a mid-swap / unsynced engine,
  // not a genuine emptying. Keep the seed and require one confirming read.
  if (
    !(confirmedCloudWorkspaces && prior?.some(row => isCloudWorkspace(row.path))) &&
    provisionalWorkspaceSlugs.has(repoSlug) &&
    fresh.length === 0 &&
    prior &&
    prior.length > 0 &&
    !provisionalEmptyGuardHeld.has(repoSlug)
  ) {
    provisionalEmptyGuardHeld.add(repoSlug);
    window.setTimeout(() => loadCachedWorkspaces(repoSlug, true), 400);
    // This exact-key response completed after any discovery that captured the
    // prior revision. Even though the cold-start guard retained old rows, that
    // older aggregate response must not become authoritative over this key.
    advanceWorkspaceRevision(repoSlug);
    return prior;
  }
  provisionalEmptyGuardHeld.delete(repoSlug);
  const stable = stableWorkspaceRows(prior, fresh);
  // Advance before returning to KeyedAsyncCache publication. This closes the
  // microtask gap where a slower aggregate discovery could otherwise publish
  // between the exact response completing and its `.then` finalizer running.
  advanceWorkspaceRevision(repoSlug);
  return stable;
}

/** Accept post-read side effects only when `rows` is still the cache's winning
 * generation. An invalidated or superseded response may resolve its caller but
 * must not bless provisional data, persistence, or exact-key indexes. */
function finalizeWorkspaceRows(repoSlug: string, rows: Workspace[]): boolean {
  const snapshot = workspaceCache.getSnapshot(repoSlug);
  if (snapshot.data !== rows || snapshot.loading || snapshot.refreshing) {
    return false;
  }
  // A remote workspace is listed by its machine, never among Local rows or saved.
  if (isRemoteDestinationValue(repoSlug)) return true;
  // The empty guard deliberately retained a seed. Callers waiting to reveal a
  // new workspace must keep waiting for the scheduled authoritative confirm.
  if (provisionalEmptyGuardHeld.has(repoSlug)) return false;
  provisionalWorkspaceSlugs.delete(repoSlug);
  persistWorkspaceList(repoSlug, rows);
  reindexWorkspaceSlugs(repoSlug, rows);
  notifyLiveUnion();
  return true;
}

/** Populate one live-workspace cache entry. A disconnected bridge leaves an
 * existing snapshot untouched; onActiveBridgeConnected retries automatically. */
function loadCachedWorkspaces(
  repoSlug: string,
  force: boolean,
  maxAgeMs = WORKSPACE_CACHE_MAX_AGE_MS,
): void {
  const bridge = getActiveBridge();
  if (!bridge || (bridge.status !== "connected" && !(bridge instanceof WorkspaceRuntimeClient))) return;
  void workspaceCache
    .load(repoSlug, () => fetchLiveWorkspaceRows(repoSlug), { force, maxAgeMs })
    .then((rows) => {
      finalizeWorkspaceRows(repoSlug, rows);
    })
    .catch(() => {
      // The immutable cache snapshot carries the error while retaining any
      // confirmed rows. Consumers decide whether that error needs visible UI.
    });
}

/** Populate a dashboard/archive collection while preserving its prior rows. */
function loadCachedWorkspaceCollection(
  key: string,
  fetcher: () => ReturnType<typeof workspaceListSnapshot>,
  force: boolean,
  maxAgeMs = WORKSPACE_CACHE_MAX_AGE_MS,
): void {
  const bridge = getActiveBridge();
  if (!bridge || (bridge.status !== "connected" && !(bridge instanceof WorkspaceRuntimeClient))) return;
  void workspaceCollectionCache
    .load(
      key,
      async () => {
        const snapshot = await fetcher();
        const prior = workspaceCollectionCache.getSnapshot(key).data;
        if (!snapshot.confirmedLocalWorkspaces && snapshot.confirmedCloudWorkspaces !== true)
          throw new Error("Workspace collection has no confirmed backend");
        const retained = (prior?.workspaces ?? []).filter(row => isCloudWorkspace(row.path)
          ? snapshot.confirmedCloudWorkspaces === false : !snapshot.confirmedLocalWorkspaces);
        const confirmed = snapshot.workspaces.filter(row => isCloudWorkspace(row.path)
          ? snapshot.confirmedCloudWorkspaces !== false : snapshot.confirmedLocalWorkspaces);
        const rows = [...new Map([...retained, ...confirmed].map(row => [row.id, row])).values()];
        const cloudGeneration = cloudCatalogGeneration();
        const next: WorkspaceCollectionData = {
          workspaces: stableWorkspaceRows(prior?.workspaces, rows),
          localComplete: snapshot.confirmedLocalWorkspaces || prior?.localComplete === true,
          cloudComplete: snapshot.confirmedCloudWorkspaces !== false ||
            (prior?.cloudGeneration === cloudGeneration && prior.cloudComplete),
          cloudGeneration,
        };
        if (prior && prior.workspaces === next.workspaces &&
          prior.localComplete === next.localComplete &&
          prior.cloudComplete === next.cloudComplete &&
          prior.cloudGeneration === next.cloudGeneration) return prior;
        // Save the confirmed cross-repo Local archive for the next cold launch.
        if (snapshot.confirmedLocalWorkspaces && key === archivedWorkspacesKey(undefined))
          persistArchivedWorkspaces(next.workspaces);
        return next;
      },
      { force, maxAgeMs },
    )
    .catch(() => {});
}

/** Publish an authoritative git-free row set for one slug into the single
 * source cache (superseding any in-flight per-repo load via the cache's
 * generation guard), persist it, index its ids, and wake cross-repo union
 * consumers — including for slugs they aren't individually subscribed to yet. */
function ingestWorkspaceRows(repoSlug: string, rows: Workspace[], acceptEmpty = false): void {
  if (!repoSlug) return;
  const prior = workspaceCache.peekSnapshot(repoSlug).data;
  // Provisional-empty guard, as in loadCachedWorkspaces: a seeded slug that
  // discovery returns empty is usually a mid-swap or unsynced engine, so keep the
  // seed and confirm once with a forced per-repo read. A real archive-to-empty is
  // no longer provisional and still reaches []. Without it, one transient empty
  // response would blank every repo and persist [].
  if (
    !acceptEmpty &&
    rows.length === 0 &&
    provisionalWorkspaceSlugs.has(repoSlug) &&
    prior &&
    prior.length > 0
  ) {
    if (!provisionalEmptyGuardHeld.has(repoSlug)) {
      provisionalEmptyGuardHeld.add(repoSlug);
      window.setTimeout(() => loadCachedWorkspaces(repoSlug, true), 400);
    }
    return;
  }
  const stable = stableWorkspaceRows(prior, rows);
  workspaceCache.setData(repoSlug, stable);
  advanceWorkspaceRevision(repoSlug);
  provisionalWorkspaceSlugs.delete(repoSlug);
  provisionalEmptyGuardHeld.delete(repoSlug);
  reindexWorkspaceSlugs(repoSlug, stable);
  persistWorkspaceList(repoSlug, stable);
  notifyLiveUnion();
}

/** Capture before a native Local catalog read. Publish only its destination
 * repository, and only if no mutation or newer exact-key snapshot won the race.
 * This makes adopted paths resolvable before navigation without retaining a
 * second workspace snapshot that could outlive an archive or deletion. */
export function beginLocalWorkspaceRead(): (
  project: Pick<Project, "repoRoot" | "repoSlug">,
  rows: readonly Workspace[],
) => boolean {
  const bridge = getActiveBridge();
  const epoch = workspaceMutationEpoch;
  const revisions = new Map(workspaceRevisionBySlug);
  return (project, rows) => {
    const { repoSlug, repoRoot } = project;
    if (
      !repoSlug ||
      isCloudOwnedSlug(repoSlug) ||
      isCloudWorkspace(repoRoot) ||
      !bridge ||
      bridge !== getActiveBridge() ||
      bridge.status !== "connected" ||
      bridge.executionIdentity.kind !== "local" ||
      epoch !== workspaceMutationEpoch ||
      (revisions.get(repoSlug) ?? 0) !==
        (workspaceRevisionBySlug.get(repoSlug) ?? 0)
    )
      return false;
    ingestWorkspaceRows(
      repoSlug,
      rows.filter(
        (row) =>
          row.repoSlug === repoSlug &&
          normalizeProjectRoot(row.repoRoot) === normalizeProjectRoot(repoRoot) &&
          row.archivedAt == null &&
          row.placement !== "cloud" &&
          !isCloudWorkspace(row.path),
      ),
    );
    return !provisionalWorkspaceSlugs.has(repoSlug);
  };
}

function patchArchivedCollections(
  workspace: Workspace,
  action: "upsert" | "remove",
): void {
  for (const key of workspaceCollectionCache.keys()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(key);
    } catch {
      continue;
    }
    if (
      !Array.isArray(parsed) ||
      parsed[0] !== "archived" ||
      (parsed[1] !== null && parsed[1] !== workspace.repoSlug)
    ) {
      continue;
    }
    const prior = workspaceCollectionCache.peekSnapshot(key).data;
    const rows = prior?.workspaces ?? [];
    const without = rows.filter((row) => row.id !== workspace.id);
    if (action === "remove" && without.length !== rows.length && key === archivedWorkspacesKey(undefined))
      persistArchivedWorkspaces(without);
    const next =
      action === "upsert"
        ? [workspace, ...without].sort(
            (a, b) =>
              (b.archivedAt ?? 0) - (a.archivedAt ?? 0) ||
              b.createdAt - a.createdAt,
          )
        : without;
    workspaceCollectionCache.setData(key, {
      ...(prior ?? { localComplete: false, cloudComplete: false, cloudGeneration: cloudCatalogGeneration() }),
      workspaces: stableWorkspaceRows(rows, next),
    });
  }
}

/** Commit a confirmed archive across the live exact-key cache and every
 * retained Archived collection in one React batch. Presentation may already
 * hide a local archive intent; only this result changes server-state membership. */
export function commitWorkspaceArchived(workspace: Workspace): void {
  unstable_batchedUpdates(() => {
    forgetLastRunActions([workspace.id]);
    // Another computer lists its own, live and archived.
    if (workspace.placement === "remote") return;
    const prior = workspaceCache.peekSnapshot(workspace.repoSlug).data;
    // A mutation result is authoritative for this row, not for every sibling
    // in its repository. Never turn a cold key into a partial/empty exact-key
    // list; the scoped revalidation below will populate the complete list.
    if (prior !== undefined) {
      ingestWorkspaceRows(
        workspace.repoSlug,
        prior.filter((row) => row.id !== workspace.id),
      );
    }
    patchArchivedCollections(workspace, "upsert");
  });
}

/** Confirmed inverse of commitWorkspaceArchived. */
export function commitWorkspaceRestored(workspace: Workspace): void {
  if (workspace.placement === "remote") return;
  unstable_batchedUpdates(() => {
    const prior = workspaceCache.peekSnapshot(workspace.repoSlug).data;
    if (prior !== undefined) {
      ingestWorkspaceRows(workspace.repoSlug, [
        workspace,
        ...prior.filter((row) => row.id !== workspace.id),
      ]);
    }
    patchArchivedCollections(workspace, "remove");
  });
}

/** Publish all recovered siblings together, including a move into a project
 * with a different slug. Preserve the other clones sharing either list. */
export function commitReconnectedRepository(original: Workspace, result: import("../platform/git").ReconnectedRepository): void {
  unstable_batchedUpdates(() => {
    commitProjectMove(original.repoRoot, result.project);
    const ids = new Set(result.workspaces.map(ws => ws.id));
    for (const slug of new Set([original.repoSlug, ...result.workspaces.map(ws => ws.repoSlug)])) {
      const prior = workspaceCache.peekSnapshot(slug).data;
      if (!prior) continue;
      const live = result.workspaces.filter(ws => ws.repoSlug === slug && ws.archivedAt == null);
      ingestWorkspaceRows(slug, [...prior.filter(ws => !ids.has(ws.id)), ...live]
        .sort((a, b) => b.createdAt - a.createdAt), true);
    }
    for (const ws of result.workspaces) {
      if (original.repoSlug !== ws.repoSlug) patchArchivedCollections({ ...ws, repoSlug: original.repoSlug }, "remove");
      patchArchivedCollections(ws, ws.archivedAt == null ? "remove" : "upsert");
    }
    notifyProjectsChanged();
    notifyWorkspacesChanged(original.repoSlug);
    if (result.project.repoSlug !== original.repoSlug) notifyWorkspacesChanged(result.project.repoSlug);
  });
}

/** Publish workspace.setMode's authoritative row mutation immediately. The
 * response confirms only this field, so patch the newest exact-key row instead
 * of replacing siblings or replaying the stale object captured by the menu. */
export function commitWorkspaceMode(args: {
  workspaceId: string;
  repoSlug: string;
  mode: "code" | "design";
  snapshot?: DesignWorkspaceSnapshotWire;
}): void {
  if (args.mode === "design" && args.snapshot) {
    // The active surface still sees the code row at this point, so seed the
    // aggregate first. The following row publication reveals Design with data
    // in its very first render instead of mounting into another bridge read.
    primeDesignWorkspaceSnapshot(args.workspaceId, args.snapshot);
  }
  const prior = workspaceCache.peekSnapshot(args.repoSlug).data;
  if (!prior) return;
  let changed = false;
  const next = prior.map((workspace) => {
    if (workspace.id !== args.workspaceId || workspace.kind === args.mode) {
      return workspace;
    }
    changed = true;
    return { ...workspace, kind: args.mode };
  });
  if (changed) ingestWorkspaceRows(args.repoSlug, next);
}

/** Patch the live row from the engine's rename response and supersede older reads. */
export function commitWorkspaceTitle(workspaceId: string, repoSlug: string, title: string): void {
  const prior = workspaceCache.peekSnapshot(repoSlug).data;
  if (!prior?.some(row => row.id === workspaceId && row.title !== title)) return;
  ingestWorkspaceRows(repoSlug, prior.map(row => row.id === workspaceId ? { ...row, title } : row));
  notifyWorkspacesChanged(repoSlug, [workspaceId]);
}

/** Patch the live row with the status the engine took and supersede older reads. */
export function commitWorkspaceStatus(workspaceId: string, repoSlug: string, status: Workspace["status"]): void {
  const prior = workspaceCache.peekSnapshot(repoSlug).data;
  if (prior?.some(row => row.id === workspaceId && row.status !== status))
    ingestWorkspaceRows(repoSlug, prior.map(row => row.id === workspaceId ? { ...row, status } : row));
  notifyWorkspacesChanged(repoSlug);
}

/** Confirmed permanent deletion from either live or archived state. */
export function commitWorkspaceDeleted(workspace: Workspace): void {
  unstable_batchedUpdates(() => {
    forgetViewedWorkspaces([workspace.id]);
    forgetLastRunActions([workspace.id]);
    forgetPinnedWorkspaces([workspace.id]);
    forgetSectionWorkspaces([workspace.id]);
    const prior = workspaceCache.peekSnapshot(workspace.repoSlug).data;
    if (prior !== undefined) {
      ingestWorkspaceRows(
        workspace.repoSlug,
        prior.filter((row) => row.id !== workspace.id),
        true, // A confirmed deletion can empty a provisional list.
      );
    }
    patchArchivedCollections(workspace, "remove");
  });
}

/** Catalog tombstones are authoritative even for unmounted retained lists.
 * Prune exact cloud identities without reading or discarding Local state. */
export function pruneCloudWorkspaceCollections(workspaceIds: readonly string[]): void {
  const removed = new Set(workspaceIds.filter(isCloudWorkspace));
  if (!removed.size) return;
  workspaceMutationEpoch++;
  unstable_batchedUpdates(() => {
    for (const slug of workspaceCache.keys()) {
      const prior = workspaceCache.peekSnapshot(slug).data;
      if (!prior) continue;
      const next = prior.filter(row => !removed.has(row.id));
      if (next.length !== prior.length) ingestWorkspaceRows(slug, next, true);
    }
    for (const key of workspaceCollectionCache.keys()) {
      const prior = workspaceCollectionCache.peekSnapshot(key).data;
      if (!prior) continue;
      const next = prior.workspaces.filter(row => !removed.has(row.id));
      if (next.length !== prior.workspaces.length)
        workspaceCollectionCache.setData(key, { ...prior, workspaces: next });
    }
  });
}

/** Exact-key seed seam for cache transition tests. Production population goes
 * through bridge reads; exposing this explicitly keeps tests from pretending a
 * one-row mutation result is a complete repository collection. */
export function setWorkspaceRowsForTesting(
  repoSlug: string,
  rows: Workspace[],
): void {
  ingestWorkspaceRows(repoSlug, rows);
}

/** Re-map this slug's live ids in workspaceSlugById, pruning any id that left
 * the slug so the id→slug index tracks only currently-live rows (no unbounded
 * growth across a session's archives/deletes). */
function reindexWorkspaceSlugs(repoSlug: string, rows: Workspace[]): void {
  indexWorkspaceRoots(repoSlug, rows, workspaceCache.keys());
  const liveIds = new Set(rows.map((w) => w.id));
  for (const [id, slug] of workspaceSlugById) {
    if (slug === repoSlug && !liveIds.has(id)) workspaceSlugById.delete(id);
  }
  for (const w of rows) {
    workspaceSlugById.set(w.id, repoSlug);
    if (!repoSlugFromWorktreePath(w.path)) {
      recordAdoptedWorktree(w.path, repoSlug);
    }
  }
}

/** Every repo slug the cross-repo live union must cover: registered projects
 * plus any slug already present in the cache (discovery can surface a live
 * workspace whose repo isn't in the local registry). */
function collectLiveSlugs(): string[] {
  const set = new Set<string>();
  for (const project of getProjectsSnapshot()) {
    if (project.repoSlug) set.add(project.repoSlug);
  }
  for (const key of workspaceCache.keys()) if (!isRemoteDestinationValue(key)) set.add(key);
  return [...set].sort();
}

// One cross-repo git-free discovery read at a time; a forced request arriving
// mid-flight queues exactly one follow-up so a change during discovery is never
// missed. A non-forced request honours a freshness window.
let discoveryInFlight = false;
let discoveryQueued = false;
let lastDiscoveryAt = 0;
let discoveryPromise: Promise<void> | null = null;

/** One git-free `workspaceList({archived:false})` read across all repos:
 * ingest each repo's rows, and [] for known slugs now absent (archive-to-empty,
 * unregistered-repo rows). This drives the cross-repo union; invalidation only
 * marks entries stale. */
function runDiscovery(force: boolean): Promise<void> {
  const bridge = getActiveBridge();
  if (!bridge || (bridge.status !== "connected" && !(bridge instanceof WorkspaceRuntimeClient))) return Promise.resolve();
  if (discoveryInFlight) {
    if (force) discoveryQueued = true;
    return discoveryPromise ?? Promise.resolve();
  }
  if (!force && Date.now() - lastDiscoveryAt < WORKSPACE_CACHE_MAX_AGE_MS) {
    return Promise.resolve();
  }
  discoveryInFlight = true;
  const mutationEpoch = workspaceMutationEpoch;
  const revisionsAtStart = new Map(workspaceRevisionBySlug);
  discoveryPromise = (async () => {
    try {
      const { workspaces: rows, confirmedLocalWorkspaces, confirmedCloudWorkspaces } = await workspaceListSnapshot({
        archived: false,
        includeDesign: true,
      });
      if (mutationEpoch !== workspaceMutationEpoch) {
        // A create/archive/restore/delete landed while this aggregate snapshot
        // was being assembled. Never project its pre-mutation rows; queue one
        // fresh aggregate read after this flight releases.
        discoveryQueued = true;
        return;
      }
      const bySlug = new Map<string, Workspace[]>();
      for (const w of rows) {
        if (!w.repoSlug) continue; // synthetic local-main is already stripped
        const list = bySlug.get(w.repoSlug);
        if (list) list.push(w);
        else bySlug.set(w.repoSlug, [w]);
      }
      const known = new Set<string>([
        ...getProjectsSnapshot()
          .map((p) => p.repoSlug)
          .filter((s): s is string => !!s),
        ...workspaceCache.keys(),
        ...bySlug.keys(),
      ]);
      for (const slug of known) {
        if (isRemoteDestinationValue(slug)) continue;
        const cloudOwner = [...(bySlug.get(slug) ?? []), ...(workspaceCache.peekSnapshot(slug).data ?? [])]
          .some(row => isCloudWorkspace(row.path)) || getProjectsSnapshot()
          .some(project => project.repoSlug === slug && isCloudWorkspace(project.repoRoot));
        if (!confirmedLocalWorkspaces && !cloudOwner) continue;
        if (cloudOwner && confirmedCloudWorkspaces === false) continue;
        if (
          (workspaceRevisionBySlug.get(slug) ?? 0) !==
          (revisionsAtStart.get(slug) ?? 0)
        ) {
          // A newer exact-key load already won this repository while discovery
          // was in flight. Keep it; other untouched slugs can still ingest.
          continue;
        }
        ingestWorkspaceRows(slug, bySlug.get(slug) ?? [], cloudOwner && confirmedCloudWorkspaces === true);
      }
      lastDiscoveryAt = Date.now();
    } catch {
      /* leave existing snapshots intact; reconnect / next notify retries */
    } finally {
      discoveryInFlight = false;
      if (discoveryQueued) {
        discoveryQueued = false;
        runDiscovery(true);
      }
    }
  })();
  return discoveryPromise;
}

/** Test seam for the aggregate-vs-exact publication race. Production callers
 * use the live-union hook, which drives the same function on mount/reconnect. */
export function runWorkspaceDiscoveryForTesting(): Promise<void> {
  return runDiscovery(true);
}

/** Return the confirmed rows from this generation, not a later root-scoped
 * Local read that may replace the slug cache before the caller resumes. */
export async function reloadWorkspaceRowsFor(
  repoSlug: string,
): Promise<Workspace[] | null> {
  if (!repoSlug) return null;
  const bridge = getActiveBridge();
  if (!bridge || (bridge.status !== "connected" && !(bridge instanceof WorkspaceRuntimeClient))) return null;
  try {
    const rows = await workspaceCache.load(
      repoSlug,
      () => fetchLiveWorkspaceRows(repoSlug),
      { force: true },
    );
    return finalizeWorkspaceRows(repoSlug, rows) ? rows : null;
  } catch {
    /* keep prior rows; the list bus retries */
    return null;
  }
}

/** Await a forced authoritative refresh and commit it to the single source. */
export async function reloadWorkspacesFor(repoSlug: string): Promise<boolean> {
  return (await reloadWorkspaceRowsFor(repoSlug)) !== null;
}

export type TimedOutWorkspaceCreateResolution =
  | "pending"
  | "ready"
  | "rolled-back"
  | "interrupted"
  | "archived";

/** Pure timeout observation classifier, exported to pin the rowless pre-journal
 * race in tests. A missing row is NOT rollback while the engine still owns the
 * prepared id; an inactive durable journal is interrupted and needs recovery. */
export function classifyTimedOutWorkspaceCreate(
  status: WorkspaceLifecycleStatus,
  workspace: Workspace | null,
): TimedOutWorkspaceCreateResolution {
  if (workspace?.archivedAt != null) return "archived";
  if (status.active) return "pending";
  if (status.operation != null) return "interrupted";
  return workspace ? "ready" : "rolled-back";
}

/** Follow a create whose client request timed out without guessing from elapsed
 * time. Live exact-key membership proves publication; the engine's exact
 * lifecycle observation covers the rowless fetch phase and durable journal.
 * The cache subscription normally settles immediately from DB_CHANGED, while
 * polling covers a dropped broadcast or reconnect. */
export function watchTimedOutWorkspaceCreate(args: {
  repoSlug: string;
  workspaceId: string;
  onReady: (workspace: Workspace) => void;
  onUnavailable: (
    reason: Exclude<TimedOutWorkspaceCreateResolution, "pending" | "ready">,
  ) => void;
}): () => void {
  let stopped = false;
  let timer: number | null = null;
  let unsubscribe = () => {};
  const settle = (callback: () => void) => {
    if (stopped) return;
    stopped = true;
    if (timer !== null) window.clearTimeout(timer);
    unsubscribe();
    callback();
  };
  const findPublished = (): Workspace | null =>
    workspaceCache
      .peekSnapshot(args.repoSlug)
      .data?.find((row) => row.id === args.workspaceId) ?? null;
  const acceptPublished = (): boolean => {
    const workspace = findPublished();
    if (!workspace) return false;
    settle(() => args.onReady(workspace));
    return true;
  };
  const schedule = (delayMs: number) => {
    if (stopped) return;
    timer = window.setTimeout(() => void check(), delayMs);
  };
  const check = async () => {
    if (stopped || acceptPublished()) return;
    await reloadWorkspacesFor(args.repoSlug);
    if (stopped || acceptPublished()) return;
    let status: WorkspaceLifecycleStatus;
    try {
      status = await workspaceLifecycleStatus(args.workspaceId);
    } catch {
      schedule(10_000); // disconnected is not evidence of rollback
      return;
    }
    let workspace: Workspace | null = null;
    try {
      workspace = await workspaceGet(args.workspaceId);
    } catch (error) {
      if (!(isGitErrorShape(error) && error.code === "WORKSPACE_NOT_FOUND")) {
        schedule(10_000);
        return;
      }
    }
    const resolution = classifyTimedOutWorkspaceCreate(status, workspace);
    if (resolution === "pending") {
      schedule(3_000);
      return;
    }
    if (resolution === "ready") {
      if (!workspace) {
        schedule(3_000);
        return;
      }
      // The exact row can become live between the list read above and this probe.
      // Populate the complete repo key before dropping the pending placeholder.
      if (await reloadWorkspacesFor(args.repoSlug)) {
        if (acceptPublished()) return;
      }
      schedule(3_000);
      return;
    }
    settle(() => args.onUnavailable(resolution));
  };
  unsubscribe = workspaceCache.subscribe(args.repoSlug, () => {
    acceptPublished();
  });
  void check();
  return () => {
    if (stopped) return;
    stopped = true;
    if (timer !== null) window.clearTimeout(timer);
    unsubscribe();
  };
}

export type TimedOutBranchWorkspaceCreateResolution =
  | "pending"
  | "ready"
  | "rolled-back"
  | "interrupted"
  | "archived"
  | "missing-folder";

/** Classify the exact repo+branch probe used when the renderer does not yet
 * know the engine-generated workspace id. */
export function classifyTimedOutBranchWorkspaceCreate(
  status: CreateWorkspaceFromBranchStatus,
): TimedOutBranchWorkspaceCreateResolution {
  if (status.active) return "pending";
  if (status.operation != null) return "interrupted";
  if (!status.workspace) return "rolled-back";
  if (status.workspace.archivedAt != null) return "archived";
  if (status.workspace.present === false) return "missing-folder";
  return "ready";
}

/** Follow create-from-branch/PR after its response times out. The repo+branch
 * key remains known even though the generated workspace id did not make it back
 * to the renderer, so the engine can still distinguish active work, durable
 * interruption, publication, and rollback exactly. */
export function watchTimedOutBranchWorkspaceCreate(args: {
  repoRoot: string;
  repoSlug: string;
  branchName: string;
  onReady: (workspace: Workspace) => void;
  onUnavailable: (
    reason: Exclude<
      TimedOutBranchWorkspaceCreateResolution,
      "pending" | "ready"
    >,
    workspace: Workspace | null,
  ) => void;
}): () => void {
  let stopped = false;
  let timer: number | null = null;
  let unsubscribe = () => {};
  const stop = () => {
    if (stopped) return false;
    stopped = true;
    if (timer !== null) window.clearTimeout(timer);
    unsubscribe();
    return true;
  };
  const acceptPublished = (): boolean => {
    const workspace =
      workspaceCache
        .peekSnapshot(args.repoSlug)
        .data?.find(
          (row) =>
            row.branch === args.branchName &&
            row.repoRoot === args.repoRoot &&
            row.archivedAt == null &&
            row.present !== false,
        ) ?? null;
    if (!workspace || !stop()) return false;
    args.onReady(workspace);
    return true;
  };
  const schedule = (delayMs: number) => {
    if (stopped) return;
    timer = window.setTimeout(() => void check(), delayMs);
  };
  const check = async () => {
    if (stopped || acceptPublished()) return;
    let status: CreateWorkspaceFromBranchStatus;
    try {
      status = await workspaceCreateFromBranchStatus({
        repoRoot: args.repoRoot,
        repoSlug: args.repoSlug,
        branchName: args.branchName,
      });
    } catch {
      schedule(10_000); // a disconnect is not an operation outcome
      return;
    }
    const resolution = classifyTimedOutBranchWorkspaceCreate(status);
    if (resolution === "pending") {
      schedule(3_000);
      return;
    }
    if (resolution === "ready") {
      // Commit the complete repo list before callers navigate to the new folder.
      // A failed list read is transient, not evidence that the exact row vanished.
      if (!(await reloadWorkspacesFor(args.repoSlug))) {
        schedule(3_000);
        return;
      }
      if (acceptPublished()) return;
      // The exact row exists but a racing/stale collection response did not
      // include it yet. Keep the control pending rather than navigating into a
      // destination the shared cache cannot resolve.
      schedule(3_000);
      return;
    }
    if (stop()) args.onUnavailable(resolution, status.workspace);
  };
  unsubscribe = workspaceCache.subscribe(args.repoSlug, () => {
    acceptPublished();
  });
  void check();
  return () => {
    stop();
  };
}

/** Warm a repository without making a currently rendered view wait for it. */
export function prefetchWorkspacesFor(repoSlug: string): void {
  if (!repoSlug) return;
  loadCachedWorkspaces(repoSlug, false);
}

/** Read the last exact-key workspace snapshot without subscribing or starting
 * I/O. Navigation uses `undefined` to distinguish a cold key from an
 * authoritative empty/missing result, so it never guesses main while a valid
 * remembered worktree may merely be loading. */
export function peekWorkspacesFor(repoSlug: string): Workspace[] | undefined {
  if (!repoSlug) return undefined;
  if (provisionalWorkspaceSlugs.has(repoSlug)) return undefined;
  return workspaceCache.getSnapshot(repoSlug).data;
}

/** Pure synchronous snapshot of the same cross-repository rows painted by
 * `useLiveWorkspaces`. Unlike `peekWorkspacesFor`, this intentionally includes
 * provisional boot rows; callers that navigate to one must mark that target
 * validation-pending until its exact repository key confirms it. */
export function peekLiveWorkspaceUnion(): Workspace[] {
  const union: Workspace[] = [];
  const seenIds = new Set<string>();
  for (const slug of collectLiveSlugs()) {
    for (const workspace of workspaceCache.peekSnapshot(slug).data ?? []) {
      if (seenIds.has(workspace.id)) continue;
      seenIds.add(workspace.id);
      union.push(workspace);
    }
  }
  return union;
}

/** The archived rows the chat deck already reads, for a one-shot action
 * outside React (a send failure's Unarchive). Reads never start a fetch. */
export function peekArchivedWorkspaces(): Workspace[] {
  return workspaceCollectionCache.peekSnapshot(archivedWorkspacesKey(undefined)).data?.workspaces ?? [];
}

/** Remove every renderer-side snapshot owned by a deleted repository. */
export function forgetWorkspacesFor(repoSlug: string): void {
  if (!repoSlug) return;
  indexWorkspaceRoots(repoSlug, [], workspaceCache.keys());
  forgetAdoptedWorktreesForRepo(repoSlug);
  provisionalWorkspaceSlugs.delete(repoSlug);
  provisionalEmptyGuardHeld.delete(repoSlug);
  forgetPersistedWorkspaceList(repoSlug);
  for (const [id, slug] of workspaceSlugById) {
    if (slug === repoSlug) workspaceSlugById.delete(id);
  }
  lastDiscoveryAt = 0; // a repo left — let the next union mount re-discover
  workspaceCache.setData(repoSlug, []);
  advanceWorkspaceRevision(repoSlug);
  workspaceCache.invalidate(repoSlug);
  notifyLiveUnion();
}

/** A workspace on another computer before anybody has said its name. */
export const remoteRowIsUnnamed = (row: Workspace) => row.placement === "remote" && !row.title && !row.branch;

/** The row a remote workspace opened with, so its panels never wait for it. */
export function publishRemoteWorkspaceRow(row: Workspace): void {
  workspaceCache.setData(row.repoSlug, stableWorkspaceRows(workspaceCache.peekSnapshot(row.repoSlug).data, [row]));
}

export function forgetRemoteWorkspaceRow(key: string): void {
  workspaceCache.forget(key);
}

for (const key of openRemoteWorkspaceKeys())
  publishRemoteWorkspaceRow(remoteWorkspaceRow(parseRemoteWorkspaceKey(key)!, { title: null, branch: "" }));

/** Tell every `useWorkspacesFor(slug)` consumer to refetch. Pass `*`
 *  to invalidate all consumers (used after sweeping operations like
 *  backfill). */
export function notifyWorkspacesChanged(
  repoSlug: string | "*" = "*",
  workspaceIds?: readonly string[],
): void {
  // Any mutation makes a cross-repo discovery stale; reset its freshness clock
  // so a Dashboard/sidebar that REMOUNTS after this actually re-runs discovery
  // (its mount fires runDiscovery(false), which the time gate would otherwise
  // skip for ~30s — showing stale cross-repo rows while it was unmounted).
  lastDiscoveryAt = 0;
  workspaceMutationEpoch++;
  if (repoSlug === "*") workspaceCache.invalidateAll();
  else workspaceCache.invalidate(repoSlug);
  // Dashboard/archive collections can contain rows from any repository. Mark
  // them stale, but let only mounted consumers perform the background read.
  if (repoSlug === "*") workspaceCollectionCache.invalidateAll();
  else for (const key of workspaceCollectionCache.keys()) {
    const [, owner] = JSON.parse(key) as [string, string | null];
    if (owner === null || owner === repoSlug) workspaceCollectionCache.invalidate(key);
  }
  // Workspace mutations move branches and checkouts, so picker rows (branch
  // lists, workspace summaries) are stale too. Marking them costs nothing
  // until a picker actually opens.
  invalidateRepoReadCaches(repoSlug, workspaceIds);
  for (const fn of workspaceListeners) {
    try {
      fn(repoSlug);
    } catch {
      /* keep going */
    }
  }
}

subscribeCloudWorkspaceRefresh((_organizations, catalogConfirmationChanged) => {
  if (catalogConfirmationChanged !== undefined) notifyWorkspacesChanged("*");
});

/** Scoped notifyWorkspacesChanged for a DB_CHANGED that carries opaque ids:
 *  invalidate only the mapped repos. Unmappable Local ids fall back to '*' plus
 *  discovery; cloud ids wait for their catalog's row publication. A global
 *  invalidate made the Dashboard lag the top bar. */
export function notifyWorkspacesChangedForIds(ids: readonly string[]): void {
  if (!ids.length) { notifyWorkspacesChanged("*"); return; }
  const owners = new Map<string, string[]>();
  for (const id of ids) {
    const cloud = isCloudWorkspace(id);
    if (isRemoteDestinationValue(id)) { notifyWorkspacesChanged(id); continue; }
    const slug = workspaceSlugById.get(id) ?? (cloud ? cloudProjectForFolder(id)?.repoSlug : undefined);
    if (!slug) {
      // An unobserved/retired cloud owner says nothing about Local. Catalog
      // publication will register its repository before notifying its rows.
      if (cloud) continue;
      notifyWorkspacesChanged("*");
      return;
    }
    owners.set(slug, [...(owners.get(slug) ?? []), id]);
  }
  for (const [slug, workspaceIds] of owners)
    notifyWorkspacesChanged(slug, workspaceIds.every(isCloudWorkspace) ? workspaceIds : undefined);
}

/** Keeps one project's live workspace list fresh: on mount, bridge (re)connect
 *  and matching `notifyWorkspacesChanged()` events. */
function useWorkspaceListRevalidation(repoSlug: string | null): void {
  const revalidate = useCallback(() => {
    if (repoSlug) loadCachedWorkspaces(repoSlug, false, -1);
  }, [repoSlug]);

  useEffect(() => {
    const listener: WorkspacesListener = (slug) => {
      if (slug === "*" || slug === repoSlug) revalidate();
    };
    workspaceListeners.add(listener);
    return () => {
      workspaceListeners.delete(listener);
    };
  }, [revalidate, repoSlug]);

  // Refetch on bridge (re)connect: the bridge singleton is null on first mount
  // and swaps on engine respawn, so worktrees would stay empty or stale. The
  // mount-time fire honours the freshness window; only real (re)connects force a
  // read.
  useEffect(() => {
    return onActiveBridgeConnected((_client, { initial }) => {
      if (!repoSlug) return;
      if (initial) loadCachedWorkspaces(repoSlug, false);
      else loadCachedWorkspaces(repoSlug, false, -1);
    });
  }, [repoSlug]);
}

function useWorkspaceListSubscription(repoSlug: string | null) {
  // Stable key-scoped functions keep useSyncExternalStore from resubscribing on
  // unrelated renders while still switching atomically to another repo entry.
  return useCallback(
    (listener: () => void) =>
      repoSlug ? workspaceCache.subscribe(repoSlug, listener) : () => {},
    [repoSlug],
  );
}

/** Live workspace list for one project. Refetches via IPC on mount,
 *  and again whenever `notifyWorkspacesChanged()` fires for matching
 *  slug. Surfaces that only read the rows use `useWorkspaceRowsFor`. */
export function useWorkspacesFor(repoSlug: string | null): {
  workspaces: Workspace[];
  resolved: boolean;
  loading: boolean;
  refreshing: boolean;
  error: Error | null;
  refresh: () => void;
} {
  const subscribe = useWorkspaceListSubscription(repoSlug);
  const getSnapshot = useCallback(
    () =>
      repoSlug ? workspaceCache.getSnapshot(repoSlug) : NO_WORKSPACE_SNAPSHOT,
    [repoSlug],
  );
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  // Explicit refreshes bypass freshness but keep the last complete list on
  // screen until the replacement array commits in one notification.
  const refresh = useCallback(() => {
    if (repoSlug) loadCachedWorkspaces(repoSlug, true);
  }, [repoSlug]);
  useWorkspaceListRevalidation(repoSlug);

  return {
    workspaces: snapshot.data ?? EMPTY_WORKSPACES,
    resolved: snapshot.data !== undefined,
    loading: repoSlug !== null && snapshot.loading,
    refreshing: repoSlug !== null && snapshot.refreshing,
    error: snapshot.error,
    refresh,
  };
}

/** The confirmed rows of `useWorkspacesFor`, kept fresh the same way. The
 *  rows keep their identity across a revalidation that confirms them, so a
 *  consumer re-renders only when they change, not on each background read's
 *  refreshing and timestamp transitions. */
export function useWorkspaceRowsFor(repoSlug: string | null): {
  workspaces: Workspace[];
  resolved: boolean;
} {
  const subscribe = useWorkspaceListSubscription(repoSlug);
  const getRows = useCallback(
    () => repoSlug ? workspaceCache.getSnapshot(repoSlug).data : EMPTY_WORKSPACES,
    [repoSlug],
  );
  const rows = useSyncExternalStore(subscribe, getRows, getRows);
  useWorkspaceListRevalidation(repoSlug);
  return useMemo(
    () => ({ workspaces: rows ?? EMPTY_WORKSPACES, resolved: rows !== undefined }),
    [rows],
  );
}

function archivedWorkspacesKey(repoSlug: string | undefined): string {
  return JSON.stringify(["archived", repoSlug ?? null]);
}

/** Keeps one archived collection fresh: on mount, bridge (re)connect and
 *  relevant workspace-bus notifications. Returns its forced reload. */
function useArchivedWorkspaceRevalidation(key: string, repoSlug: string | undefined): () => void {
  const refresh = useCallback(() => {
    loadCachedWorkspaceCollection(
      key,
      () =>
        workspaceListSnapshot({
          archived: true,
          includeDesign: true,
          ...(repoSlug ? { repoSlug } : {}),
        }),
      true,
    );
  }, [key, repoSlug]);

  const revalidate = useCallback(
    (maxAgeMs = -1) => {
      loadCachedWorkspaceCollection(
        key,
        () =>
          workspaceListSnapshot({
            archived: true,
            includeDesign: true,
            ...(repoSlug ? { repoSlug } : {}),
          }),
        false,
        maxAgeMs,
      );
    },
    [key, repoSlug],
  );

  useEffect(() => {
    // Cross-repo consumers refetch on any change; scoped consumers ignore
    // unrelated repos. `*` is emitted by archive/restore and reaches both.
    const listener: WorkspacesListener = (changedSlug) => {
      if (!repoSlug || changedSlug === "*" || changedSlug === repoSlug)
        revalidate();
    };
    workspaceListeners.add(listener);
    return () => {
      workspaceListeners.delete(listener);
    };
  }, [revalidate, repoSlug]);

  useEffect(() => {
    // Mount-time fire honours the freshness window; only genuine (re)connects
    // force a read (see useWorkspacesFor).
    return onActiveBridgeConnected((_client, { initial }) =>
      revalidate(initial ? WORKSPACE_CACHE_MAX_AGE_MS : -1),
    );
  }, [revalidate]);

  return refresh;
}

function useArchivedWorkspaceSubscription(key: string) {
  return useCallback(
    (listener: () => void) => workspaceCollectionCache.subscribe(key, listener),
    [key],
  );
}

/** Live list of ARCHIVED workspaces. With no `repoSlug` this is the Dashboard's
 *  flat cross-repo source; passing a slug keeps compact surfaces such as the
 *  top-bar archive browser server-scoped to one repository. Refetches on mount,
 *  bridge (re)connect, and relevant workspace-bus notifications. Surfaces that
 *  only read the rows use `useArchivedWorkspaceRows`. */
export function useArchivedWorkspaces(repoSlug?: string): {
  workspaces: Workspace[];
  resolved: boolean;
  localComplete: boolean;
  cloudComplete: boolean;
  loading: boolean;
  error: Error | null;
  refresh: () => void;
} {
  const key = archivedWorkspacesKey(repoSlug);
  const subscribe = useArchivedWorkspaceSubscription(key);
  const getSnapshot = useCallback(
    () => workspaceCollectionCache.getSnapshot(key),
    [key],
  );
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const refresh = useArchivedWorkspaceRevalidation(key, repoSlug);

  const connected = useBridgeStatus() === "connected";
  const recovery = useReadRecovery(`workspace-archives:${key}`, {
    error: snapshot.error, pending: snapshot.loading || snapshot.refreshing,
    hasContent: snapshot.data !== undefined, retry: refresh, connected,
  });
  return {
    workspaces: snapshot.data?.workspaces ?? EMPTY_WORKSPACES,
    resolved: snapshot.data !== undefined,
    localComplete: snapshot.data?.localComplete ?? false,
    cloudComplete: snapshot.data?.cloudComplete === true &&
      snapshot.data.cloudGeneration === cloudCatalogGeneration(),
    loading: snapshot.data === undefined && recovery.pending,
    error: recovery.error,
    refresh,
  };
}

/** The confirmed rows of `useArchivedWorkspaces`, kept fresh the same way.
 *  Before the first rows arrive it follows only whether the read is pending or
 *  failed, so a failed cold read still gets its one recovery retry; afterwards
 *  it re-renders only when the confirmed collection changes. */
export function useArchivedWorkspaceRows(repoSlug?: string): {
  workspaces: Workspace[];
  resolved: boolean;
  /** The engine confirmed the Local rows; saved ones alone prove nothing gone. */
  localComplete: boolean;
} {
  const key = archivedWorkspacesKey(repoSlug);
  const subscribe = useArchivedWorkspaceSubscription(key);
  // Invalidations republish an unchanged cold read; keep one object per
  // pending/error state so they do not re-render the reader.
  const getRead = useMemo(() => {
    let cold: { pending: boolean; error: Error | null } | null = null;
    return (): WorkspaceCollectionData | { pending: boolean; error: Error | null } => {
      const snapshot = workspaceCollectionCache.getSnapshot(key);
      if (snapshot.data) return snapshot.data;
      const pending = snapshot.loading || snapshot.refreshing;
      if (cold?.pending !== pending || cold.error !== snapshot.error)
        cold = { pending, error: snapshot.error };
      return cold;
    };
  }, [key]);
  const read = useSyncExternalStore(subscribe, getRead, getRead);
  const refresh = useArchivedWorkspaceRevalidation(key, repoSlug);
  const cold = "pending" in read ? read : null;
  const connected = useBridgeStatus() === "connected";
  useReadRecoveryRetry(`workspace-archives:${key}`, {
    error: cold?.error ?? null,
    pending: cold?.pending ?? false,
    hasContent: cold === null, retry: refresh, connected,
  });
  return useMemo(
    () => "pending" in read
      ? { workspaces: EMPTY_WORKSPACES, resolved: false, localComplete: false }
      : { workspaces: read.workspaces, resolved: true, localComplete: read.localComplete },
    [read],
  );
}

/** The flat cross-repo list of non-archived workspaces (Dashboard board,
 *  sidebar counts): a union of the per-repo cache entries the top bar reads, so
 *  every surface projects identical Workspace objects. Kept live by per-slug
 *  subscriptions, the union bus for discovery-only slugs, and runDiscovery on
 *  mount, reconnect and coarse events. Cards probe hasChanges lazily. */
export function useLiveWorkspaces(): {
  workspaces: Workspace[];
  loading: boolean;
} {
  const { projects } = useProjects();
  // (Re)subscription identity: the registered slugs. Discovery-only slugs
  // (unregistered repos) are folded in at snapshot time + via the union bus.
  const projectSlugsKey = useMemo(
    () =>
      projects
        .map((project) => project.repoSlug)
        .filter(Boolean)
        .sort()
        .join("\n"),
    [projects],
  );

  // Ref-memoized union so useSyncExternalStore gets a STABLE array while nothing
  // changed — rebuilt only when the slug set or any per-slug data reference
  // changes. peekSnapshot keeps the read pure (no LRU mutation during render).
  const unionRef = useRef<{
    key: string;
    refs: Array<Workspace[] | undefined>;
    union: Workspace[];
  } | null>(null);

  const getSnapshot = useCallback((): Workspace[] => {
    const slugs = collectLiveSlugs();
    const refs = slugs.map((slug) => workspaceCache.peekSnapshot(slug).data);
    const key = slugs.join("\n");
    const prev = unionRef.current;
    if (
      prev &&
      prev.key === key &&
      prev.refs.length === refs.length &&
      prev.refs.every((ref, index) => ref === refs[index])
    ) {
      return prev.union;
    }
    const union: Workspace[] = [];
    for (const rows of refs) if (rows) union.push(...rows);
    unionRef.current = { key, refs, union };
    return union;
  }, []);

  const subscribe = useCallback(
    (listener: () => void) => {
      const unsubscribes = collectLiveSlugs().map((slug) =>
        workspaceCache.subscribe(slug, listener),
      );
      liveUnionListeners.add(listener);
      return () => {
        for (const unsubscribe of unsubscribes) unsubscribe();
        liveUnionListeners.delete(listener);
      };
    },
    // Re-subscribe when the registered project set changes so a new repo's key
    // gets a direct subscription. projectSlugsKey is the intentional trigger
    // even though the body reads live module state (collectLiveSlugs) rather
    // than the key itself; discovery-only keys ride the union bus.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [projectSlugsKey],
  );

  const workspaces = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const loading =
    workspaces.length === 0 &&
    collectLiveSlugs().some(
      (slug) => workspaceCache.peekSnapshot(slug).loading,
    );

  // Fetch-driver: nothing above READS from the bridge (invalidation only marks
  // entries stale). Discovery on mount + a per-slug reload on scoped bus events
  // keeps non-focused repos fresh; a coarse '*' event re-runs discovery.
  useEffect(() => {
    runDiscovery(false);
    const listener: WorkspacesListener = (slug) => {
      if (slug === "*") runDiscovery(true);
      else loadCachedWorkspaces(slug, false, -1);
    };
    workspaceListeners.add(listener);
    return () => {
      workspaceListeners.delete(listener);
    };
  }, []);

  useEffect(() => {
    return onActiveBridgeConnected((_client, { initial }) =>
      runDiscovery(!initial),
    );
  }, []);

  return { workspaces, loading };
}
