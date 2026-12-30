// ──────────────────────────────────────────────────────────
// Projects store — Repository panel's top-level entity
// ──────────────────────────────────────────────────────────
//
// A Project = a repository or plain folder opened in Zeros. Holds:
//   - `repoRoot`: absolute path of the main checkout
//   - `repoSlug`: derived from origin URL (matches engine state.db)
//   - `name`:    user-visible label (defaults to the repo's basename)
//   - `addedAt`: when the project first appeared in the sidebar
//
// Each Project is the parent of zero or more Workspaces (worktrees,
// see workspaces-cache.ts). Each Workspace is the parent of zero or
// more Chats (existing chats table, joined by chat.folder === ws.path).
//
// Persistence: localStorage under `zeros-projects-v1`. Mirrors the
// pattern in apps/desktop/src/renderer/platform/recent-projects.ts so the two stay in sync —
// recent-projects-v1 still drives "Open project" recents, projects-v1
// is the sidebar's permanent registry.
//
// Boot-time backfill (Option A): on first load after this lands,
// `ensureProjectFromFolder()` walks every existing chat's `folder`
// and registers a project for each unique repo root. Existing chats
// keep working; users just see them grouped under their project.
// ──────────────────────────────────────────────────────────

import { deriveProjectName, repoSlugFromOriginUrl, repoSlugFromPath } from "./project-slug";
export { deriveProjectName, repoSlugFromOriginUrl, repoSlugFromPath } from "./project-slug";
import { forgetRepoHistoryPreference } from "./repo-history-preferences";
import { forgetSidebarRepositoryFilter } from "./sidebar-list-preferences";
import { createComposerDrafts } from "./create-composer-drafts";
import { getSetting, setSetting } from "../platform/settings";
import { getActiveBridge } from "../platform/bridge/active-bridge";
import { isWorktreePath, folderIsOwnedByProject } from "./workspace-resolution";
import type { InspectFolderResult } from "../platform/git";
import { getCloudProjects } from "./cloud-workspace-catalog";
import { isCloudWorkspace } from "../platform/bridge/cloud-workspace-key";
import { isRemoteDestinationValue } from "./remote-destination";
import {
  bridgeProjectUpsert,
  bridgeProjectRemove,
  bridgeProjectBulkUpsert,
  requestProjectList,
} from "../platform/bridge/workspace-bridge";

const STORAGE_KEY = "projects-v1";
/** Sibling key holding the last non-empty project list. Mirrors the
 *  CHATS_BACKUP_KEY pattern in app-shell.tsx — survives the "my LS
 *  got wiped by a tooling mishap" class of bugs, where the primary
 *  key disappears but the backup carries the last good state. */
const BACKUP_KEY = "projects-v1-backup";

// Session-local generations prevent a background inspection from overwriting
// a newer explicit Git setup. Entries are removed with their project owner.
const gitRevisions = new Map<string, number>();
// A native registry read must not undo a concurrent add/remove in this view.
let projectMutationRevision = 0;
const nativeOriginListeners = new Set<() => void>();
export function subscribeNativeProjectOrigins(listener: () => void): () => void {
  nativeOriginListeners.add(listener);
  return () => { nativeOriginListeners.delete(listener); };
}
interface ProjectReadFlight {
  bridge: NonNullable<ReturnType<typeof getActiveBridge>>;
  revision: number;
  request: Promise<boolean>;
}
let projectSync: ProjectReadFlight | null = null;
let nativeOriginRead: {
  bridge: ProjectReadFlight["bridge"];
  state: { revision: number; invalidated: boolean };
  request: Promise<boolean>;
} | null = null;
export function projectGitRevision(id: string): number {
  return gitRevisions.get(id) ?? 0;
}

export interface Project {
  canonicalId?: string;
  id: string;
  name: string;
  repoRoot: string;
  repoSlug: string;
  /** GitHub origin URL when we could read it. Used by the PR picker. */
  originUrl: string | null;
  /** Absent in legacy caches and older engines; native origin writes use CAS. */
  originRevision?: number;
  /** The engine's original real folder when this entry was added through a link. */
  registeredRoot?: string;
  /** Managed and adopted paths may still carry the former shared name. */
  previousRepoSlug?: string;
  /** Last confirmed folder inspection. Absent in older boot caches. */
  isGitRepository?: boolean;
  hasCommits?: boolean;
  publishOfferPending?: true;
  addedAt: number;
  /** A cloud repository group whose workspaces all come from one project the
   * person named: that project's name. Labels only; never groups or joins. */
  cloudProjectName?: string;
}

/** Renderer-side path normalization for the localStorage boot cache.
 *
 *  The engine performs realpath canonicalization before writing `repos`. The
 *  renderer cannot reliably realpath in the browser context, but it can still
 *  remove lexical duplicates and macOS `/private/{var,tmp,etc}` aliases so the
 *  sidebar does not create obvious duplicate projects before the engine syncs.
 */
export function normalizeProjectRoot(repoRoot: string): string {
  const trimmed = repoRoot.trim().replace(/\/+$/, "") || repoRoot.trim();
  return trimmed.replace(/^\/private(\/(?:var|tmp|etc)(?:\/|$))/, "$1");
}

function isRemoteProject(project: Pick<Project, "id" | "repoRoot" | "repoSlug">): boolean {
  return [project.id, project.repoRoot, project.repoSlug].some(isRemoteDestinationValue);
}

function normalizeProjectList(projects: Project[]): {
  projects: Project[];
  changed: boolean;
} {
  let changed = false;
  const byRoot = new Map<string, Project>();
  for (const project of projects) {
    // A remote host's repository is never a Local project: drop it from the
    // boot cache so it cannot be restored or pushed to the Local engine.
    if (isRemoteProject(project)) {
      changed = true;
      continue;
    }
    if (project.originUrl && project.publishOfferPending) {
      delete project.publishOfferPending;
      changed = true;
    }
    const root = normalizeProjectRoot(project.repoRoot);
    const existing = byRoot.get(root);
    if (root !== project.repoRoot) changed = true;
    if (!existing) {
      byRoot.set(root, { ...project, repoRoot: root });
      continue;
    }
    changed = true;
    if (!existing.originUrl && project.originUrl)
      existing.originUrl = project.originUrl;
    if (!existing.repoSlug && project.repoSlug)
      existing.repoSlug = project.repoSlug;
    if (!existing.name && project.name) existing.name = project.name;
    if (existing.isGitRepository === undefined)
      existing.isGitRepository = project.isGitRepository;
    if (existing.hasCommits === undefined)
      existing.hasCommits = project.hasCommits;
    existing.addedAt = Math.min(existing.addedAt, project.addedAt);
  }
  return { projects: Array.from(byRoot.values()), changed };
}

// ── Storage ──────────────────────────────────────────────

export function loadProjects(): Project[] {
  const local = loadStoredProjects();
  const cloud = getCloudProjects();
  return cloud.length ? [...local, ...cloud] : local;
}

/** Whether this computer has a repository or folder of its own in Zeros. */
export const hasLocalProjects = (): boolean => loadStoredProjects().length > 0;

function loadStoredProjects(): Project[] {
  const primary = getSetting<Project[]>(STORAGE_KEY, []);
  if (Array.isArray(primary) && primary.length > 0) {
    const normalized = normalizeProjectList(primary);
    if (normalized.changed) {
      setSetting(STORAGE_KEY, normalized.projects);
      setSetting(BACKUP_KEY, normalized.projects);
    }
    return normalized.projects;
  }
  // Primary empty → fall back to backup if it has entries. Re-seed the
  // primary so subsequent reads short-circuit on the fast path and the
  // mirror effect doesn't repeatedly trip the recovery branch.
  const backup = getSetting<Project[]>(BACKUP_KEY, []);
  if (Array.isArray(backup) && backup.length > 0) {
    const normalized = normalizeProjectList(backup);
    console.warn(
      `[Zeros] projects empty — restored ${normalized.projects.length} from backup`,
    );
    setSetting(STORAGE_KEY, normalized.projects);
    if (normalized.changed) setSetting(BACKUP_KEY, normalized.projects);
    return normalized.projects;
  }
  return [];
}

/** True when `cwd` is the root of a registered project — the synthetic
 *  "Local main" trunk. Sync localStorage read. Used by the file-read façade to
 *  route trunk reads (which have no workspace row and aren't under electron-main's
 *  trusted IPC roots) through the engine bridge instead of electron IPC. */
export function isKnownProjectRoot(cwd: string): boolean {
  if (!cwd) return false;
  const root = normalizeProjectRoot(cwd);
  return loadProjects().some((p) => p.repoRoot === root);
}

function saveProjects(projects: Project[]): void {
  projectMutationRevision += 1;
  projects = projects.filter(project => !isCloudWorkspace(project.repoRoot) && !isRemoteProject(project));
  setSetting(STORAGE_KEY, projects);
  // Only update the backup when we have something worth keeping. An
  // accidental wipe-then-render cycle should NOT poison the backup
  // with an empty list — that would defeat recovery.
  if (projects.length > 0) {
    setSetting(BACKUP_KEY, projects);
  }
}

// Git setup survives a failed workspace creation and the Create page can unmount before retry.
export function rememberPublishOffer(owner: Project): void {
  const projects = loadStoredProjects();
  const project = projects.find(p => p.id === owner.id && p.repoRoot === owner.repoRoot);
  if (!project || project.originUrl || project.publishOfferPending) return;
  project.publishOfferPending = true;
  saveProjects(projects);
}

export function takePublishOffer(owner: Project): boolean {
  const projects = loadStoredProjects();
  const project = projects.find(p => p.id === owner.id && p.repoRoot === owner.repoRoot);
  if (!project?.publishOfferPending || project.originUrl) return false;
  delete project.publishOfferPending;
  saveProjects(projects);
  return true;
}

/** The engine already committed the move. Preserve the curated project id
 * or, when already added, the destination's own entry. */
export function commitProjectMove(from: string, project: Project): void {
  const old = normalizeProjectRoot(from);
  const root = normalizeProjectRoot(project.repoRoot);
  if (old === root) return;
  const projects = loadStoredProjects();
  const added = projects.some(p => (p.registeredRoot ?? p.repoRoot) === root);
  saveProjects(projects.flatMap(p => (p.registeredRoot ?? p.repoRoot) !== old ? [p] : added ? [] :
    [{ ...p, repoRoot: root, registeredRoot: undefined, canonicalId: project.canonicalId ?? p.canonicalId,
      repoSlug: project.repoSlug || p.repoSlug,
      originUrl: project.originUrl, originRevision: project.originRevision }]));
}

// ── Engine write-through ─────────────────────────────────────
//
// localStorage stays the desktop's boot cache, but the engine's `repos` table
// is the source of truth exposed to optional remote relay clients. So every
// mutation is mirrored to the engine, keyed on repoRoot. Best-effort + fire-and-forget:
// a bridge hiccup must never break the local sidebar. No-op when no bridge is
// attached (e.g. before connect — the boot sync below re-pushes on connect).

function pushUpsert(p: Project): void {
  if (isCloudWorkspace(p.repoRoot) || isRemoteProject(p)) return;
  const bridge = getActiveBridge();
  if (!bridge) return;
  const revision = projectGitRevision(p.id);
  void bridgeProjectUpsert(bridge, {
    repoRoot: p.repoRoot,
    repoSlug: p.repoSlug,
    name: p.name,
    originUrl: p.originUrl,
    ...(p.originRevision === undefined ? {} : { originRevision: p.originRevision }),
  }).then(native => {
    if (!native || getActiveBridge() !== bridge) return;
    const root = normalizeProjectRoot(native.repoRoot);
    if (root !== p.repoRoot) {
      const projects = loadStoredProjects();
      const saved = projects.find(row => row.id === p.id && row.repoRoot === p.repoRoot);
      if (!saved || saved.registeredRoot || revision !== projectGitRevision(p.id)) return;
      saved.registeredRoot = root;
      applyRegisteredSlug(saved, native);
      if (native.canonicalId) saved.canonicalId = native.canonicalId;
      saveProjects(projects);
    } else if (!applyNativeProjectOrigin(p, revision, native)) return;
    for (const listener of nativeOriginListeners) listener();
  }).catch(() => {});
}

function pushRemove(repoRoot: string): void {
  if (isRemoteDestinationValue(repoRoot)) return;
  const bridge = getActiveBridge();
  if (!bridge) return;
  void bridgeProjectRemove(bridge, repoRoot).catch(() => {});
}

function captureProjectOrigins(projects: Project[]) {
  return new Map(projects.map(project => [project.id, { project, revision: projectGitRevision(project.id) }]));
}

function applyRegisteredSlug(project: Project, row: Partial<Project>): boolean {
  if (!row.canonicalId || !row.repoSlug || row.repoSlug === project.repoSlug) return false;
  project.previousRepoSlug = project.repoSlug;
  project.repoSlug = row.repoSlug;
  return true;
}

function applyNativeProjectOrigins(owners: ReturnType<typeof captureProjectOrigins>, native: Project[]): boolean {
  const origins = new Map(native.map(row => [normalizeProjectRoot(row.repoRoot), row]));
  let changed = false;
  const next = loadStoredProjects().map(project => {
    const owner = owners.get(project.id);
    if (!owner || owner.project.repoRoot !== project.repoRoot || owner.project.originUrl !== project.originUrl ||
        owner.revision !== projectGitRevision(project.id)) return project;
    const row = origins.get(project.registeredRoot ?? project.repoRoot);
    if (!row || row.originRevision === undefined || row.originRevision < (project.originRevision ?? 0)) return project;
    if (!applyRegisteredSlug(project, row) && row.originUrl === project.originUrl && row.originRevision === project.originRevision && row.canonicalId === project.canonicalId) return project;
    changed = true;
    if (project.originUrl !== row.originUrl)
      gitRevisions.set(project.id, projectGitRevision(project.id) + 1);
    return { ...project, canonicalId: row.canonicalId, originUrl: row.originUrl, originRevision: row.originRevision };
  });
  if (changed) saveProjects(next);
  return changed;
}

/** A DB_CHANGED notification is a read, never another bulk write. Invalidate
 * an older in-flight read explicitly so it cannot consume a newer notification.
 * Apply replies only to their captured project owners, preserving other edits. */
export function refreshNativeProjectOrigins(options: { invalidated?: boolean } = {}): Promise<boolean> {
  const bridge = getActiveBridge();
  if (!bridge || bridge.status !== "connected") return Promise.resolve(false);
  const revision = projectMutationRevision;
  if (nativeOriginRead?.bridge === bridge) {
    if (options.invalidated || nativeOriginRead.state.revision !== revision) nativeOriginRead.state.invalidated = true;
    return nativeOriginRead.request;
  }
  const state = { revision, invalidated: false };
  const request = (async () => {
    let changed = false;
    do {
      state.invalidated = false;
      state.revision = projectMutationRevision;
      const owners = captureProjectOrigins(loadStoredProjects());
      if (!owners.size) break;
      try {
        const native = await requestProjectList(bridge);
        if (getActiveBridge() !== bridge || bridge.status !== "connected") break;
        if (!state.invalidated) changed = applyNativeProjectOrigins(owners, native) || changed;
      } catch { /* Retain confirmed Origins. Only a new invalidation requests another read. */ }
    } while (state.invalidated && getActiveBridge() === bridge && bridge.status === "connected");
    return changed;
  })().finally(() => {
    if (nativeOriginRead?.request === request) nativeOriginRead = null;
  });
  nativeOriginRead = { bridge, state, request };
  return request;
}

/** Reconcile the Local boot cache with the native registry on connection.
 * Curated names remain local. Native Origin revisions survive a stale
 * boot cache, a lost mutation reply, and restart on either side of the bridge. */
export function syncProjectsToEngine(): Promise<boolean> {
  const bridge = getActiveBridge();
  if (!bridge || bridge.status !== "connected") return Promise.resolve(false);
  const revision = projectMutationRevision;
  if (projectSync?.bridge === bridge && projectSync.revision === revision) return projectSync.request;
  const projects = loadStoredProjects();
  const request = (async () => {
    if (projects.length === 0) {
      // The existing empty backup is an explicit last-repository removal.
      // Do not resurrect it while the native removal is still in flight.
      const backup = getSetting<Project[] | null>(BACKUP_KEY, null);
      if (Array.isArray(backup) && backup.length === 0) return false;
      // Renderer storage is origin-scoped in Dev and may be empty after a port
      // change or cache reset. The native registry retains the Local repository
      // identities and their workspace/chat ownership. Recover that cache only;
      // organization repositories continue to come from the cloud catalog.
      try {
        const rows = await requestProjectList(bridge);
        if (getActiveBridge() !== bridge || bridge.status !== "connected" ||
            projectMutationRevision !== revision || loadStoredProjects().length) return false;
        const local = normalizeProjectList(rows.filter(row => !isCloudWorkspace(row.repoRoot))).projects;
        if (!local.length) return false;
        saveProjects(local);
        return true;
      } catch {
        // A failed native read is not an authoritative empty catalog.
        return false;
      }
    }
    const owners = captureProjectOrigins(projects);
    const skipped = await bridgeProjectBulkUpsert(
      bridge,
      projects.map((p) => ({
        ...(p.canonicalId && { canonicalId: p.canonicalId }),
        repoRoot: p.registeredRoot ?? p.repoRoot,
        repoSlug: p.repoSlug,
        name: p.name,
        originUrl: p.originUrl,
        ...(p.originRevision === undefined ? {} : { originRevision: p.originRevision }),
      })),
    ).catch(() => {});
    try {
      const native = await requestProjectList(bridge);
      if (getActiveBridge() !== bridge || bridge.status !== "connected") return false;
      if (skipped?.length && projectMutationRevision === revision) {
        const kept = projects.filter(p => !skipped.includes(p.registeredRoot ?? p.repoRoot));
        const local = native.filter(p => !isCloudWorkspace(p.repoRoot));
        if (local.length) {
          saveProjects(normalizeProjectList([...kept, ...local]).projects);
          applyNativeProjectOrigins(owners, native);
          return true;
        }
      }
      return applyNativeProjectOrigins(owners, native);
    } catch { return false; }
  })().finally(() => {
    if (projectSync?.request === request) projectSync = null;
  });
  projectSync = { bridge, revision, request };
  return request;
}

// ── Pure helpers ─────────────────────────────────────────

function projectId(): string {
  return `proj_${crypto.randomUUID()}`;
}

// ── CRUD ─────────────────────────────────────────────────

/** Add (or upsert) a project by repo root. Idempotent — if a project
 *  with this root already exists, its `addedAt` is bumped to now and
 *  the existing record is returned unchanged. Returns the canonical
 *  project record. */
export function upsertProject(args: {
  repoRoot: string;
  repoSlug?: string;
  originUrl?: string | null;
  name?: string;
  isGitRepository?: boolean;
  hasCommits?: boolean;
}): Project {
  if (isRemoteDestinationValue(args.repoRoot)) throw new Error("A remote host's repository cannot be added as a Local project");
  const repoRoot = normalizeProjectRoot(args.repoRoot);
  const projects = loadProjects();
  const existing = projects.find((p) => p.repoRoot === repoRoot);
  if (existing) {
    let changed = false;
    if (
      args.isGitRepository !== undefined &&
      existing.isGitRepository !== args.isGitRepository
    ) {
      existing.isGitRepository = args.isGitRepository;
      changed = true;
    }
    if (args.hasCommits !== undefined && existing.hasCommits !== args.hasCommits) {
      existing.hasCommits = args.hasCommits;
      changed = true;
    } else if (args.isGitRepository && args.hasCommits === undefined && existing.hasCommits === false) {
      // Other initialization paths confirm Git without a fresh HEAD inspection.
      delete existing.hasCommits;
      changed = true;
    }
    if (args.hasCommits === false && args.originUrl === null && existing.originUrl) {
      // A stale remote would suppress the first-commit notice for an empty repository.
      existing.originUrl = null;
      changed = true;
    } else if (args.originUrl && !existing.originUrl) {
      existing.originUrl = args.originUrl;
      changed = true;
    }
    if (args.repoSlug && !existing.repoSlug) {
      existing.repoSlug = args.repoSlug;
      changed = true;
    }
    // Self-heal a blank name (e.g. a no-origin repo adopted before this fix) —
    // derive it from the path on the next upsert (re-adopt, boot sync, etc.).
    if (!existing.name) {
      existing.name = deriveProjectName(existing.repoRoot);
      changed = true;
    }
    if (changed) {
      gitRevisions.set(existing.id, projectGitRevision(existing.id) + 1);
      saveProjects(projects);
      pushUpsert(existing);
    }
    return existing;
  }
  const slug =
    args.repoSlug ||
    (args.originUrl ? repoSlugFromOriginUrl(args.originUrl) : "") ||
    repoSlugFromPath(repoRoot);
  const project: Project = {
    id: projectId(),
    name: args.name || deriveProjectName(repoRoot),
    repoRoot,
    repoSlug: slug,
    originUrl: args.originUrl ?? null,
    ...(args.hasCommits !== undefined ? { hasCommits: args.hasCommits } : {}),
    ...(args.isGitRepository !== undefined
      ? { isGitRepository: args.isGitRepository }
      : {}),
    addedAt: Date.now(),
  };
  saveProjects([project, ...projects]);
  pushUpsert(project);
  return project;
}

/** Apply an authoritative inspection to the same still-registered owner.
 * Unlike additive upserts, this may clear or replace an origin. Names, slugs,
 * workspace IDs and chat directories are stable across Git/remote changes. */
export function applyProjectGitInspection(
  owner: Project,
  revision: number,
  inspection: InspectFolderResult,
): boolean {
  const projects = loadProjects();
  const project = projects.find((row) => row.id === owner.id);
  if (
    !project ||
    project.repoRoot !== owner.repoRoot ||
    projectGitRevision(owner.id) !== revision ||
    project.isGitRepository !== owner.isGitRepository ||
    project.hasCommits !== owner.hasCommits ||
    project.originUrl !== owner.originUrl
  )
    return false;
  const originUrl = inspection.isRepo ? inspection.originUrl : null;
  if (
    project.isGitRepository === inspection.isRepo &&
    project.hasCommits === inspection.hasCommits &&
    project.originUrl === originUrl
  )
    return false;
  project.isGitRepository = inspection.isRepo;
  project.hasCommits = inspection.hasCommits;
  project.originUrl = originUrl;
  gitRevisions.set(project.id, revision + 1);
  saveProjects(projects);
  pushUpsert(project);
  return true;
}

/** Update both boot copies without re-upserting the engine's own result.
 * Engine IDs may differ from legacy renderer IDs; roots join the two, while
 * the captured renderer ID/revision fence removal, re-add and explicit edits. */
export function applyNativeProjectOrigin(owner: Project, revision: number, native: Pick<Project, "repoRoot" | "originUrl" | "originRevision" | "canonicalId"> & { repoSlug?: string }): boolean {
  const projects = loadStoredProjects();
  const project = projects.find(row => row.id === owner.id && row.repoRoot === owner.repoRoot);
  if (!project || normalizeProjectRoot(native.repoRoot) !== owner.repoRoot || projectGitRevision(owner.id) !== revision ||
      native.originRevision === undefined || native.originRevision < (project.originRevision ?? 0) ||
      project.originUrl !== owner.originUrl) return false;
  if (!applyRegisteredSlug(project, native) && project.originUrl === native.originUrl && project.originRevision === native.originRevision && (!native.canonicalId || native.canonicalId === project.canonicalId)) return false;
  // A revision-only acknowledgement does not invalidate a concurrent repair
  // of the same URL. A changed URL still fences every earlier observation.
  if (project.originUrl !== native.originUrl) gitRevisions.set(project.id, revision + 1);
  if (native.canonicalId) project.canonicalId = native.canonicalId;
  project.originUrl = native.originUrl;
  project.originRevision = native.originRevision;
  saveProjects(projects);
  return true;
}

/** Has the engine remove a repository, before the window forgets it: a refusal has to leave it in the list. With
 *  `keepChats`, the engine also deletes the other chats in the folder for good. */
export async function removeProjectFromEngine(project: Project, keepChats?: string[]): Promise<void> {
  const bridge = getActiveBridge();
  if (!bridge) throw new Error("The engine is not connected.");
  const { repoRoot, registeredRoot: root = repoRoot } = loadProjects().find(p => p.id === project.id) ?? project;
  await (keepChats ? bridgeProjectRemove(bridge, root, { folder: repoRoot, keep: keepChats }) : bridgeProjectRemove(bridge, root));
}

/** `engineDone`: removeProjectFromEngine has succeeded. */
export function removeProject(projectId: string, engineDone = false): void {
  const projects = loadProjects();
  const target = projects.find((p) => p.id === projectId);
  if (!target) return;
  const next = projects.filter(p => p.id !== projectId && !isCloudWorkspace(p.repoRoot) && !isRemoteProject(p));
  // An empty primary restores the backup on launch. Commit the backup first
  // so a failed write leaves the old primary available for a retry.
  const previousBackup = getSetting<Project[]>(BACKUP_KEY, []);
  if (!setSetting(BACKUP_KEY, next)) throw new Error("Could not save the repository list.");
  if (!setSetting(STORAGE_KEY, next)) {
    setSetting(BACKUP_KEY, previousBackup);
    throw new Error("Could not save the repository list.");
  }
  projectMutationRevision += 1;
  gitRevisions.delete(projectId);
  forgetRepoHistoryPreference(projectId);
  forgetSidebarRepositoryFilter(projectId);
  createComposerDrafts.removeLocalProject(root => folderIsOwnedByProject(root, projectId, projects, [target.repoRoot]));
  createComposerDrafts.flush();
  if (!engineDone) pushRemove(target.registeredRoot ?? target.repoRoot);
}

// ── Worktree-path detection ──────────────────────────────

// `isWorktreePath` is defined in ./workspace-resolution — the single source of
// truth for "what a Zeros worktree path looks like" (current ~/zeros/workspaces
// root AND legacy ~/.zeros/worktrees). It's imported above for internal use and
// re-exported here so existing importers (features/repositories/repositories-panel.tsx) keep their path. A
// worktree path must never become a top-level project — that's the phantom
// W-icon row bug (root cause: this used to carry its own stale regex).
export { isWorktreePath } from "./workspace-resolution";

/** One-shot migration: walk the projects list and remove any whose
 *  `repoRoot` is a Zeros-managed worktree path. These are phantom
 *  rows that the legacy backfill created before it learned to skip
 *  worktrees. Returns the count of pruned projects so the caller can
 *  decide whether to log/toast.
 *
 *  Idempotent — re-running is a no-op once the list is clean.
 */
export function pruneWorktreePhantomProjects(): number {
  const projects = loadProjects();
  const kept: Project[] = [];
  const pruned: Project[] = [];
  for (const p of projects) {
    (isWorktreePath(p.repoRoot) ? pruned : kept).push(p);
  }
  if (pruned.length > 0) {
    saveProjects(kept);
    // Evict from the engine `repos` table too. saveProjects() only fixes the
    // local boot cache, but these phantoms were also written through to the
    // canonical repos table — leaving them there means remote relay clients keep
    // showing them. Best-effort (no-op without a bridge); the engine ALSO prunes them
    // at boot (pruneWorktreeRepos), so the DB gets cleaned either way.
    for (const p of pruned) pushRemove(p.repoRoot);
  }
  return pruned.length;
}
