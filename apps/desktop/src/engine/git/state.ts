// SQLite-backed state for git workspaces, detach mode, and key/value
// workspace metadata. App state now lives in the single engine-owned
// zeros.db (db/database.ts), reached by every surface through the engine
// bridge. This module is the workspace/git slice of that store:
//
//   - workspace lifecycle — the DB sits next to the worktree folders, so
//       wiping the managed worktree root wipes worktrees + DB together, and
//       we can crash-recover the DB from the app-data row seed.
//
// Crash recovery seed: each workspace drops a JSON copy of its row in the
// app-data seed dir (db/paths.ts `worktreeSeedPath` — NOT in the worktree
// working tree; the in-tree `.zeros/` was retired). If the DB is lost, scanning
// those seeds rebuilds the registry (see `seedFromDisk`). Older worktrees that
// still carry an in-tree `.zeros/workspace.json` are migrated out, and also
// recovered by the legacy scan for back-compat.

import { GitError } from "./errors";
import { canonicalRepoRoot, projectForRoot } from "../db/projects";
import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  openZerosDb,
  closeZerosDb,
  setZerosDbPathForTesting,
  zerosDesignWorkspacesRoot,
  zerosWorkspacesRoot,
} from "../db";
import {
  worktreeSeedPath,
  worktreeSeedsRoot,
  zerosStateRoot as databaseStateRoot,
} from "../db/paths";
import {
  heldWorkspaceNumber,
  renumberWorkspaces,
  saveWorkspaceNumberFloor,
  workspaceNumberTaken,
} from "../db/workspace-numbers";
import type {
  Workspace,
  WorkspaceKind,
  WorkspaceViewMode,
  WorkspaceStatus,
  PrState,
} from "./types";
import { workspaceViewMode } from "./types";
import { setManagedWorkspaceRootsForTesting } from "./workspace-ceiling";

export const WORKSPACE_OWNERSHIP_META_KEY = "workspace.ownership.v1";
export const LOCATED_WORKSPACE_PATH = "workspace.located-path.v1";

let rootOverride: string | null = null;

/** Test seam — point the DB + worktrees at a temporary directory without
 *  spawning a whole Electron app. The workspace tables live in unified zeros.db,
 *  so this also redirects that DB. Production callers should never set this. */
export function setStateRootForTesting(root: string | null): void {
  rootOverride = root;
  setZerosDbPathForTesting(root ? path.join(root, "zeros.db") : null);
  setManagedWorkspaceRootsForTesting(
    root ? [worktreesRoot(), designWorktreesRoot()] : null,
  );
  // App-data-derived paths (worktree recovery seeds, engine runtime dir) resolve
  // via zerosDataDir() → ZEROS_DATA_DIR. Isolate them under the test root too —
  // in a subdir DISTINCT from the worktrees root — so tests never write seeds
  // into real app-data. (The DB uses the explicit override set above, which
  // wins over zerosDbPath(), so this doesn't move it.)
  if (root) process.env.ZEROS_DATA_DIR = path.join(root, ".appdata");
  else delete process.env.ZEROS_DATA_DIR;
}

/** Pick the on-disk root for git state + worktrees. Split PER CHANNEL so no
 *  channel can trample another's worktrees, state.db or detach.lock. */
export function zerosStateRoot(): string {
  return rootOverride ?? databaseStateRoot();
}

/** The visible worktrees root: ~/zeros/workspaces. Deliberately NOT a hidden
 *  dotdir — users open these checkouts in Finder and their editor.
 *  Tests still isolate under the state root override. */
export function worktreesRoot(): string {
  return rootOverride
    ? path.join(rootOverride, "worktrees")
    : zerosWorkspacesRoot();
}

/** The separately visible root for design worktrees. Sharing the state-root
 * override keeps lifecycle tests hermetic while preserving kind separation. */
export function designWorktreesRoot(): string {
  return rootOverride
    ? path.join(rootOverride, "design-worktrees")
    : zerosDesignWorkspacesRoot();
}

/** The legacy hidden worktrees root (~/.zeros/worktrees). Used by the
 *  one-time relocation + as a fallback scan in seedFromDisk for any worktree the
 *  move couldn't relocate. Equals worktreesRoot() under the test override. */
export function legacyWorktreesRoot(): string {
  return path.join(zerosStateRoot(), "worktrees");
}

/** Best-effort realpath that tolerates a MISSING leaf: resolves symlinks on the
 *  deepest ancestor that still exists (e.g. macOS /var → /private/var), then
 *  re-appends the not-yet/no-longer-existing tail. A plain realpathSync throws
 *  the instant the leaf is gone and would fall back to the RAW path — leaving the
 *  /var symlink unresolved, so a comparison against a resolved root breaks (a
 *  managed worktree whose folder was deleted out-of-band then reads as foreign).
 *  Never throws — returns the input resolved as far as possible. */
function canonicalizePath(p: string): string {
  let cur = path.resolve(p);
  const tail: string[] = [];
  for (;;) {
    try {
      const real = realpathSync(cur);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(p); // hit the fs root; nothing resolved
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

/** True if `p` is (or sits inside) a Zeros-managed worktrees root — the
 *  structural way to recognize our worktrees now that the in-tree `.zeros`
 *  marker is retired. Canonicalizes both sides so symlinked roots still match
 *  AND a managed worktree whose folder was deleted out-of-band is still seen as
 *  managed (not misread as an adopted/foreign worktree — which on macOS would
 *  otherwise route archive to VALIDATION_FAILED instead of WORKTREE_MISSING). */
export function isManagedWorktreePath(p: string): boolean {
  const real = canonicalizePath(p);
  for (const root of [
    worktreesRoot(),
    designWorktreesRoot(),
    legacyWorktreesRoot(),
  ]) {
    const rr = canonicalizePath(root);
    if (real === rr || real.startsWith(rr + path.sep)) return true;
  }
  return false;
}

/** Locate keeps ownership of a verified checkout moved outside our roots. */
export function hasManagedWorkspaceLocation(ws: Pick<Workspace, "id" | "path">): boolean {
  return isManagedWorktreePath(ws.path) ||
    getWorkspaceMeta(ws.id, LOCATED_WORKSPACE_PATH) === ws.path;
}

export function stateDbPath(): string {
  return path.join(zerosStateRoot(), "state.db");
}

export function detachLockPath(): string {
  return path.join(zerosStateRoot(), "detach.lock");
}

/** The workspace tables (workspaces / workspace_meta / detach_state) now live in
 *  the unified engine zeros.db (created by migration 7). This
 *  just returns that shared handle — the engine is the single writer. */
function open(): Database.Database {
  return openZerosDb();
}

/** Close on app exit. Best-effort — closes the shared engine DB. */
export function closeState(): void {
  closeZerosDb();
}

// ──────────────────────────────────────────────────────────
// Workspace CRUD
// ──────────────────────────────────────────────────────────

interface WorkspaceRow {
  id: string;
  canonical_id: string;
  kind: string;
  view_mode: string;
  organization_id: string | null;
  placement: string;
  number: number | null;
  title: string | null;
  repo_slug: string;
  repo_root: string;
  branch: string;
  base_branch: string;
  path: string;
  status: string;
  created_at: number;
  archived_at: number | null;
  stash_ref: string | null;
  archived_head: string | null;
  archive_snapshot: string | null;
  pr_number: number | null;
  pr_state: string | null;
  pr_url: string | null;
  pr_title: string | null;
  agent_id: string | null;
  last_active_at: number | null;
  setup_state: string | null;
}

function rowToWorkspace(r: WorkspaceRow): Workspace {
  return {
    id: r.id,
    canonicalId: r.canonical_id,
    viewMode: r.view_mode === "design" ? "design" : "code",
    kind: r.view_mode === "design" ? "design" : "code",
    organizationId: r.organization_id,
    placement: r.placement === "cloud" ? "cloud" : "local",
    number: r.number ?? null,
    title: r.title ?? null,
    repoSlug: r.repo_slug,
    repoRoot: r.repo_root,
    branch: r.branch,
    baseBranch: r.base_branch,
    path: r.path,
    status: r.status as WorkspaceStatus,
    createdAt: r.created_at,
    archivedAt: r.archived_at,
    stashRef: r.stash_ref,
    archivedHead: r.archived_head,
    archiveSnapshot: r.archive_snapshot,
    prNumber: r.pr_number,
    prState: r.pr_state as PrState | null,
    prUrl: r.pr_url,
    // Only a recorded title: rows without one keep their pre-title shape.
    ...(r.pr_title != null ? { prTitle: r.pr_title } : {}),
    agentId: r.agent_id,
    lastActiveAt: r.last_active_at,
    setupState: (r.setup_state as Workspace["setupState"]) ?? null,
  };
}

function branchConflict(branch: string): GitError {
  return new GitError({
    code: "WORKSPACE_ALREADY_EXISTS",
    message: `A workspace for branch "${branch}" already exists.`,
  });
}

// Check the physical index before changing Git. A stale reservation in a
// different folder must never be returned as this folder's workspace.
export function checkBranchReservation(slug: string, branch: string, id: string): void {
  if (open().prepare(`SELECT 1 FROM workspaces
    WHERE repo_slug = ? AND lower(branch) = lower(?) AND id <> ?`).get(slug, branch, id))
    throw branchConflict(branch);
}

// The index remains the last word if another writer beat the preflight.
export function writeWorkspaceBranch<T>(branch: string, write: () => T): T {
  try {
    return write();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "SQLITE_CONSTRAINT_UNIQUE" &&
        String(error).includes("idx_workspaces_branch_unique")) throw branchConflict(branch);
    throw error;
  }
}

/** Insert a row. Without an explicit number it takes the one reserved for its
 * id (prepare announced it), else the database numbers it; either way the
 * reservation is consumed in the same transaction. */
export function insertWorkspace(w: Workspace): void {
  const handle = open();
  handle.transaction(() => {
    const number =
      w.number ?? heldWorkspaceNumber(handle, w.id, w.organizationId);
    writeWorkspaceBranch(w.branch, () => handle
      .prepare(
        `INSERT INTO workspaces
          (id, canonical_id, kind, view_mode, organization_id, placement,
           number, title,
           repo_slug, repo_root, branch, base_branch, path, status,
           created_at, archived_at, stash_ref, archived_head, archive_snapshot,
           pr_number, pr_state, pr_url,
           agent_id, last_active_at, setup_state)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        w.id,
        w.canonicalId ?? randomUUID(),
        workspaceViewMode(w),
        workspaceViewMode(w),
        w.organizationId ?? null,
        w.placement === "cloud" ? "cloud" : "local",
        number,
        w.title ?? null,
        w.repoSlug,
        w.repoRoot,
        w.branch,
        w.baseBranch,
        w.path,
        w.status,
        w.createdAt,
        w.archivedAt,
        w.stashRef,
        w.archivedHead ?? null,
        w.archiveSnapshot ?? null,
        w.prNumber,
        w.prState,
        w.prUrl,
        w.agentId,
        w.lastActiveAt,
        w.setupState ?? null,
      ));
    handle
      .prepare(`DELETE FROM workspace_number_reservations WHERE workspace_id = ?`)
      .run(w.id);
  })();
  saveWorkspaceNumberFloor();
}

/** Publish a workspace row and ownership/provenance metadata atomically. This
 * matters for adopted worktrees: a crash-visible row must never temporarily
 * look Zeros-owned merely because its metadata write had not happened yet. */
export function insertWorkspaceWithMetadata(
  workspace: Workspace,
  metadata: Record<string, string>,
): void {
  const handle = open();
  const tx = handle.transaction(() => {
    insertWorkspace(workspace);
    for (const [key, value] of Object.entries(metadata)) {
      setWorkspaceMeta(workspace.id, key, value);
    }
  });
  tx();
}

export function getWorkspaceById(id: string): Workspace | null {
  const handle = open();
  const row = handle
    .prepare<[string], WorkspaceRow>(`SELECT * FROM workspaces WHERE id = ?`)
    .get(id);
  return row ? rowToWorkspace(row) : null;
}

/** Resolve the immutable cross-placement identity used by cloud copy/sync.
 * The legacy human-readable id remains the local routing key. */
export function getWorkspaceByCanonicalId(canonicalId: string): Workspace | null {
  const row = open()
    .prepare<
      [string],
      WorkspaceRow
    >(`SELECT * FROM workspaces WHERE canonical_id = ? LIMIT 1`)
    .get(canonicalId);
  return row ? rowToWorkspace(row) : null;
}

/** Look up a workspace by its on-disk worktree path. Cross-tool detection uses
 *  this to identify a Zeros-managed worktree from the registry (the in-tree
 *  `.zeros/workspace.json` marker was retired). */
export function getWorkspaceByPath(p: string): Workspace | null {
  const handle = open();
  const row = handle
    .prepare<
      [string],
      WorkspaceRow
    >(`SELECT * FROM workspaces WHERE path = ? LIMIT 1`)
    .get(p);
  return row ? rowToWorkspace(row) : null;
}

/** Older adoptions stored the picked path, which can be a link. Only the
 * final adoption check needs to resolve the other saved checkout paths. */
export function adoptedPathOwner(folder: string): Workspace | null {
  const exact = getWorkspaceByPath(folder);
  if (exact) return exact;
  const root = canonicalRepoRoot(folder);
  const rows = open().prepare("SELECT id, path FROM workspaces WHERE placement = 'local' ORDER BY archived_at IS NOT NULL")
    .all() as { id: string; path: string }[];
  const match = rows.find(row => canonicalRepoRoot(row.path) === root);
  return match ? getWorkspaceById(match.id) : null;
}

/** The owner of the most specific registered Local workspace containing `p`,
 *  or null when `p` is not inside one (a main checkout or an unregistered folder). */
export function getLocalWorkspaceOwnerForPath(
  p: string,
): { organizationId: string | null } | null {
  const candidates = new Set<string>();
  for (const start of [path.resolve(p), canonicalizePath(p)]) {
    for (let cur = start; ; cur = path.dirname(cur)) {
      candidates.add(cur);
      if (path.dirname(cur) === cur) break;
    }
  }
  const list = [...candidates];
  const rows = open()
    .prepare<string[], { path: string; organization_id: string | null }>(
      `SELECT path, organization_id FROM workspaces
        WHERE placement = 'local' AND path IN (${list.map(() => "?").join(", ")})`,
    )
    .all(...list);
  let best: { path: string; organization_id: string | null } | undefined;
  for (const row of rows) {
    if (!best || row.path.length > best.path.length) best = row;
  }
  return best ? { organizationId: best.organization_id?.trim() || null } : null;
}

/** A moved project can contain an older archive of the same branch.
 * SQLite NOCASE follows the existing ASCII-only reservation rule. */
export function repositoryBranches(repoRoot: string, branch?: string, exceptId?: string): Workspace[] {
  const root = canonicalRepoRoot(repoRoot);
  const rows = open().prepare(`SELECT * FROM workspaces WHERE placement = 'local'
    ${branch === undefined ? "" : "AND branch = ? COLLATE NOCASE"}
    ORDER BY archived_at IS NOT NULL, created_at, id`)
    .all(...(branch === undefined ? [] : [branch])) as WorkspaceRow[];
  const matches = new Map<string, boolean>();
  return rows.filter(row => {
    if (!matches.has(row.repo_root)) matches.set(row.repo_root, canonicalRepoRoot(row.repo_root) === root);
    return row.id !== exceptId && matches.get(row.repo_root);
  }).map(rowToWorkspace);
}

export function getWorkspaceByBranch(repoRoot: string, branch: string, exceptId?: string): Workspace | null {
  return repositoryBranches(repoRoot, branch, exceptId)[0] ?? null;
}

/** Every branch name claimed in a repo, archived rows included.
 *
 *  Deliberately unfiltered: an archived workspace still OWNS its name. Its
 *  branch ref and worktree folder usually still exist, and restoring it must
 *  not find a second workspace squatting the name. Deleted workspaces are the
 *  other case — deleteWorkspaceRow removes the row, so the name returns to the
 *  pool, which is intended.
 *
 *  One query rather than 350 point lookups: the name allocator tests the whole
 *  dictionary at once. */
export function listWorkspaceBranches(repoRoot: string): string[] {
  return repositoryBranches(repoRoot).map(row => row.branch);
}

export function listWorkspaces(filter?: {
  repoSlug?: string;
  status?: WorkspaceStatus;
  /** true → only archived rows (History); false → only non-archived rows
   *  (sidebar + Dashboard); undefined → all rows. Archived is identified by
   *  `archived_at`, orthogonal to `status`. */
  archived?: boolean;
}): Workspace[] {
  const handle = open();
  // A colliding archive keeps a private index reservation. List it with its
  // project, including in the unfiltered snapshot used by the renderer.
  const listSlug = filter?.archived === false ? "repo_slug" : `CASE WHEN archived_at IS NOT NULL AND placement = 'local'
    THEN COALESCE((SELECT NULLIF(repos.repo_slug, '') FROM repos WHERE root_path = workspaces.repo_root AND hidden = 0), repo_slug)
    ELSE repo_slug END`;
  let sql = `SELECT *, ${listSlug} AS list_slug FROM workspaces`;
  // A create journal is a durable reservation, not a usable workspace yet.
  // Keep it out of every renderer/remote list until the checkout and required
  // provisioning have completed and the journal commits. Recovery still reads
  // the row directly by id.
  const wheres: string[] = [
    `NOT EXISTS (
       SELECT 1 FROM workspace_lifecycle_journal lifecycle
        WHERE lifecycle.workspace_id = workspaces.id
          AND lifecycle.operation = 'create'
     )`,
  ];
  const params: Array<string> = [];
  if (filter?.repoSlug) {
    wheres.push(`list_slug = ?`);
    params.push(filter.repoSlug);
  }
  if (filter?.status) {
    wheres.push(`status = ?`);
    params.push(filter.status);
  }
  if (filter?.archived === true) {
    wheres.push(`archived_at IS NOT NULL`);
  } else if (filter?.archived === false) {
    wheres.push(`archived_at IS NULL`);
  }
  if (wheres.length > 0) {
    sql += ` WHERE ${wheres.join(" AND ")}`;
  }
  sql += ` ORDER BY created_at DESC`;
  const rows = handle.prepare<typeof params, WorkspaceRow & { list_slug: string }>(sql).all(...params);
  return rows.map(row => rowToWorkspace({ ...row, repo_slug: row.list_slug }));
}

export type WorkspacePatch = Partial<{
  repoSlug: string;
  title: string;
  kind: WorkspaceKind;
  viewMode: WorkspaceViewMode;
  status: WorkspaceStatus;
  archivedAt: number | null;
  stashRef: string | null;
  archivedHead: string | null;
  archiveSnapshot: string | null;
  prNumber: number | null;
  prState: PrState | null;
  prUrl: string | null;
  prTitle: string | null;
  agentId: string | null;
  lastActiveAt: number | null;
  branch: string;
  baseBranch: string;
  path: string;
  setupState: Workspace["setupState"];
}>;

const PATCH_COLUMN_MAP: Record<keyof WorkspacePatch, string> = {
  repoSlug: "repo_slug",
  title: "title",
  kind: "kind",
  viewMode: "view_mode",
  status: "status",
  archivedAt: "archived_at",
  stashRef: "stash_ref",
  archivedHead: "archived_head",
  archiveSnapshot: "archive_snapshot",
  prNumber: "pr_number",
  prState: "pr_state",
  prUrl: "pr_url",
  prTitle: "pr_title",
  agentId: "agent_id",
  lastActiveAt: "last_active_at",
  branch: "branch",
  baseBranch: "base_branch",
  path: "path",
  setupState: "setup_state",
};

export function updateWorkspace(id: string, patch: WorkspacePatch): void {
  // `view_mode` is the canonical presentation field, while `kind` remains a
  // rolling-upgrade projection. Normalize either spelling into one atomic
  // update so callers and SQLite recovery tools never observe a split value.
  const normalized: WorkspacePatch = { ...patch };
  // A title describes one pull request: recording another number (or none)
  // without its title forgets the old one until the next PR read fills it.
  if (patch.prNumber !== undefined && patch.prTitle === undefined) normalized.prTitle = null;
  if (patch.viewMode !== undefined || patch.kind !== undefined) {
    const mode = patch.viewMode ?? patch.kind!;
    normalized.viewMode = mode;
    normalized.kind = mode;
  }
  const keys = Object.keys(normalized) as Array<keyof WorkspacePatch>;
  if (keys.length === 0) return;
  const handle = open();
  const setClause = keys.map((k) => `${PATCH_COLUMN_MAP[k]} = ?`).join(", ");
  const values = keys.map((k) => normalized[k] ?? null);
  const write = () => handle.prepare(`UPDATE workspaces SET ${setClause} WHERE id = ?`).run(...values, id);
  const branch = patch.branch ?? (patch.repoSlug !== undefined ? getWorkspaceById(id)?.branch : undefined);
  if (branch !== undefined) writeWorkspaceBranch(branch, write);
  else write();
}

/** Repair only device-local ownership. Null detaches a legacy Personal/account
 * or retired-organization ID into device Personal. Cloud rows remain under
 * their server tenant, never silently adopted locally. */
export function reassignLocalWorkspaceOrganization(
  fromOrganizationId: string,
  toOrganizationId: string | null,
): { changes: number; repoSlugs: string[] } {
  if (
    !fromOrganizationId ||
    (toOrganizationId !== null && !toOrganizationId) ||
    fromOrganizationId === toOrganizationId
  ) {
    return { changes: 0, repoSlugs: [] };
  }
  const handle = open();
  const result = handle.transaction(() => {
    const affected = handle
      .prepare<[string], WorkspaceRow>(
        `SELECT * FROM workspaces
         WHERE organization_id = ? AND placement = 'local'
         ORDER BY repo_slug, id`,
      )
      .all(fromOrganizationId);
    const repoSlugs = Array.from(new Set(affected.map((row) => row.repo_slug)));
    // A number belongs to one owner's sequence. Release the old numbers before
    // the move (the target may already use them), then number the moved rows
    // after the target's own, keeping their relative order.
    handle
      .prepare(
        `UPDATE workspaces SET number = NULL
         WHERE organization_id = ? AND placement = 'local'`,
      )
      .run(fromOrganizationId);
    const result = handle
      .prepare(
        `UPDATE workspaces SET organization_id = ?
         WHERE organization_id = ? AND placement = 'local'`,
      )
      .run(toOrganizationId, fromOrganizationId);
    renumberWorkspaces(
      handle,
      [...affected]
        .sort(
          (a, b) =>
            (a.number ?? Number.MAX_SAFE_INTEGER) -
              (b.number ?? Number.MAX_SAFE_INTEGER) ||
            a.created_at - b.created_at ||
            a.id.localeCompare(b.id),
        )
        .map((row) => row.id),
      toOrganizationId,
    );
    const read = handle.prepare<[string], WorkspaceRow>(
      `SELECT * FROM workspaces WHERE id = ?`,
    );
    const moved = affected.flatMap((row) => read.get(row.id) ?? []);
    return { changes: result.changes, repoSlugs, affected: moved };
  })();
  saveWorkspaceNumberFloor();

  // Keep the best-effort database-loss recovery copy semantically aligned.
  // Do not create seeds that lifecycle operations deliberately removed (for
  // example, archived workspaces); only rewrite an existing recovery record.
  for (const row of result.affected) {
    const workspace = rowToWorkspace(row);
    if (!existsSync(worktreeSeedPath(workspace.path))) continue;
    writeWorktreeSeed(workspace);
  }
  return { changes: result.changes, repoSlugs: result.repoSlugs };
}

export function deleteWorkspaceRow(id: string): void {
  const handle = open();
  handle.prepare(`DELETE FROM workspaces WHERE id = ?`).run(id);
}

// ──────────────────────────────────────────────────────────
// Durable workspace lifecycle journal
// ──────────────────────────────────────────────────────────

export type WorkspaceLifecycleOperation =
  | "create"
  | "archive"
  | "restore"
  | "delete";
export type WorkspaceLifecyclePhase =
  | "prepared"
  | "branch-created"
  | "archive-script-started"
  | "archive-script-finished"
  | "worktree-removed"
  | "worktree-created"
  | "work-applied";

export interface WorkspaceLifecycleJournal {
  workspaceId: string;
  operation: WorkspaceLifecycleOperation;
  phase: WorkspaceLifecyclePhase;
  sourcePath: string;
  targetPath: string | null;
  sourceBranch: string;
  targetBranch: string | null;
  createFrom: string | null;
  archiveSnapshot: string | null;
  archivedHead: string | null;
  adaptations: string[];
  payload: Record<string, unknown>;
  includeBranch: boolean;
  startedAt: number;
}

interface WorkspaceLifecycleJournalRow {
  workspace_id: string;
  operation: WorkspaceLifecycleOperation;
  phase: WorkspaceLifecyclePhase;
  source_path: string;
  target_path: string | null;
  source_branch: string;
  target_branch: string | null;
  create_from: string | null;
  archive_snapshot: string | null;
  archived_head: string | null;
  adaptations_json: string;
  payload_json: string;
  include_branch: number;
  started_at: number;
}

function rowToWorkspaceLifecycle(
  row: WorkspaceLifecycleJournalRow,
): WorkspaceLifecycleJournal {
  let adaptations: string[] = [];
  let payload: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(row.adaptations_json) as unknown;
    if (
      Array.isArray(parsed) &&
      parsed.every((entry) => typeof entry === "string")
    ) {
      adaptations = parsed;
    }
  } catch {
    /* A damaged user-facing note must not block lifecycle recovery. */
  }
  try {
    const parsed = JSON.parse(row.payload_json) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      payload = parsed as Record<string, unknown>;
    }
  } catch {
    /* Recovery uses conservative defaults when optional payload is damaged. */
  }
  return {
    workspaceId: row.workspace_id,
    operation: row.operation,
    phase: row.phase,
    sourcePath: row.source_path,
    targetPath: row.target_path,
    sourceBranch: row.source_branch,
    targetBranch: row.target_branch,
    createFrom: row.create_from,
    archiveSnapshot: row.archive_snapshot,
    archivedHead: row.archived_head,
    adaptations,
    payload,
    includeBranch: row.include_branch === 1,
    startedAt: row.started_at,
  };
}

/** Persist intent before the first destructive Git/filesystem step.  The
 * optional workspace patch and journal insert share one SQLite transaction, so
 * an archive snapshot is either discoverable from both records or neither. */
export function beginWorkspaceLifecycle(
  entry: WorkspaceLifecycleJournal,
  patch: WorkspacePatch = {},
): void {
  const handle = open();
  const tx = handle.transaction(() => {
    updateWorkspace(entry.workspaceId, patch);
    handle
      .prepare(
        `INSERT INTO workspace_lifecycle_journal
          (workspace_id, operation, phase, source_path, target_path,
           source_branch, target_branch, create_from, archive_snapshot,
           archived_head, adaptations_json, payload_json, include_branch,
           started_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.workspaceId,
        entry.operation,
        entry.phase,
        entry.sourcePath,
        entry.targetPath,
        entry.sourceBranch,
        entry.targetBranch,
        entry.createFrom,
        entry.archiveSnapshot,
        entry.archivedHead,
        JSON.stringify(entry.adaptations),
        JSON.stringify(entry.payload),
        entry.includeBranch ? 1 : 0,
        entry.startedAt,
      );
  });
  tx();
}

/** Create's row and recovery intent must appear together: a crash can then
 * either finish a valid checkout or remove the incomplete reservation, without
 * ever exposing a half-created workspace to list consumers. */
export function insertWorkspaceWithLifecycle(
  workspace: Workspace,
  entry: WorkspaceLifecycleJournal,
  metadata: Record<string, string> = {},
): void {
  const handle = open();
  const tx = handle.transaction(() => {
    insertWorkspace(workspace);
    if (entry.operation === "create" && !isManagedWorktreePath(workspace.path)) {
      setWorkspaceMeta(workspace.id, LOCATED_WORKSPACE_PATH, workspace.path);
    }
    beginWorkspaceLifecycle(entry);
    const setMeta = handle.prepare(
      `INSERT INTO workspace_meta (workspace_id, key, value)
       VALUES (?, ?, ?)
       ON CONFLICT(workspace_id, key) DO UPDATE SET value = excluded.value`,
    );
    for (const [key, value] of Object.entries(metadata)) {
      setMeta.run(workspace.id, key, value);
    }
  });
  tx();
}

export function getWorkspaceLifecycle(
  workspaceId: string,
): WorkspaceLifecycleJournal | null {
  const row = open()
    .prepare<
      [string],
      WorkspaceLifecycleJournalRow
    >(`SELECT * FROM workspace_lifecycle_journal WHERE workspace_id = ?`)
    .get(workspaceId);
  return row ? rowToWorkspaceLifecycle(row) : null;
}

export function listWorkspaceLifecycles(): WorkspaceLifecycleJournal[] {
  return open()
    .prepare<[], WorkspaceLifecycleJournalRow>(
      `SELECT * FROM workspace_lifecycle_journal
       ORDER BY started_at ASC, workspace_id ASC`,
    )
    .all()
    .map(rowToWorkspaceLifecycle);
}

export function updateWorkspaceLifecyclePhase(
  workspaceId: string,
  phase: WorkspaceLifecyclePhase,
): void {
  open()
    .prepare(
      `UPDATE workspace_lifecycle_journal SET phase = ? WHERE workspace_id = ?`,
    )
    .run(phase, workspaceId);
}

export function updateWorkspaceLifecycleDetails(
  workspaceId: string,
  details: {
    phase: WorkspaceLifecyclePhase;
    adaptations: string[];
    payload: Record<string, unknown>;
    /** Optional target updates let restore adapt again if an unrelated folder
     * occupies its journaled destination before `git worktree add`. Presence
     * (rather than truthiness) distinguishes "leave unchanged" from null. */
    targetPath?: string | null;
    targetBranch?: string | null;
    createFrom?: string | null;
  },
): void {
  const replaceTargetPath = Object.hasOwn(details, "targetPath");
  const replaceTargetBranch = Object.hasOwn(details, "targetBranch");
  const replaceCreateFrom = Object.hasOwn(details, "createFrom");
  open()
    .prepare(
      `UPDATE workspace_lifecycle_journal
          SET phase = ?,
              adaptations_json = ?,
              payload_json = ?,
              target_path = CASE WHEN ? = 1 THEN ? ELSE target_path END,
              target_branch = CASE WHEN ? = 1 THEN ? ELSE target_branch END,
              create_from = CASE WHEN ? = 1 THEN ? ELSE create_from END
        WHERE workspace_id = ?`,
    )
    .run(
      details.phase,
      JSON.stringify(details.adaptations),
      JSON.stringify(details.payload),
      replaceTargetPath ? 1 : 0,
      details.targetPath ?? null,
      replaceTargetBranch ? 1 : 0,
      details.targetBranch ?? null,
      replaceCreateFrom ? 1 : 0,
      details.createFrom ?? null,
      workspaceId,
    );
}

/** Seal the exact post-hook tree before archive removes the checkout. The row
 * and journal advance together so recovery never observes a "safe to remove"
 * phase with stale checkpoint metadata. */
export function sealWorkspaceArchiveCheckpoint(
  workspaceId: string,
  checkpoint: {
    archiveSnapshot: string | null;
    archivedHead: string | null;
  },
): void {
  const handle = open();
  const tx = handle.transaction(() => {
    updateWorkspace(workspaceId, {
      archiveSnapshot: checkpoint.archiveSnapshot,
      archivedHead: checkpoint.archivedHead,
    });
    handle
      .prepare(
        `UPDATE workspace_lifecycle_journal
            SET phase = 'archive-script-finished',
                archive_snapshot = ?,
                archived_head = ?
          WHERE workspace_id = ?
            AND operation = 'archive'`,
      )
      .run(checkpoint.archiveSnapshot, checkpoint.archivedHead, workspaceId);
  });
  tx();
}

/** Commit the externally-visible state and clear its recovery intent in one
 * SQLite transaction.  If the process dies before this commits, startup still
 * sees the journal and rolls forward; if it dies after, readers see only the
 * final state. */
export function finishWorkspaceLifecycle(
  workspaceId: string,
  patch: WorkspacePatch,
  beforeCommit?: () => void,
): void {
  const handle = open();
  const tx = handle.transaction(() => {
    beforeCommit?.();
    updateWorkspace(workspaceId, patch);
    handle
      .prepare(`DELETE FROM workspace_lifecycle_journal WHERE workspace_id = ?`)
      .run(workspaceId);
  });
  tx();
}

/** Used only when no destructive step occurred and abandoning the intent is
 * therefore safe (for example, snapshot creation succeeded but journaling did
 * not). */
export function clearWorkspaceLifecycle(workspaceId: string): void {
  open()
    .prepare(`DELETE FROM workspace_lifecycle_journal WHERE workspace_id = ?`)
    .run(workspaceId);
}

/** Apply an AUTOMATIC lifecycle transition (create → in-progress, PR opened →
 *  in-review, PR merged → done). Two guardrails keep automation from fighting
 *  the user's explicit choices:
 *    - archived rows (archivedAt != null) are FROZEN — never auto-advanced;
 *    - a manually "cancelled" workspace is STICKY — auto-events won't revive it.
 *  Manual sets (the "workspace.setStatus" op / right-click → Set status) write
 *  `status` directly via updateWorkspace and intentionally bypass these guards.
 *  Idempotent: a no-op when the target already matches (avoids DB_CHANGED churn). */
export function advanceLifecycle(id: string, target: WorkspaceStatus): void {
  const ws = getWorkspaceById(id);
  if (!ws) return;
  if (ws.archivedAt != null) return; // frozen while archived
  if (ws.status === "cancelled") return; // respect an explicit manual cancel
  if (ws.status === target) return; // already there — skip the write
  updateWorkspace(id, { status: target });
}

/** Normalize a status string read off a recovery seed file to a valid v18
 *  lifecycle value. Seeds written before v18 carry the old vocabulary
 *  (draft/active/merged/in-review); archived rows never have a seed (the seed is
 *  dropped at archive time), so "archived" shouldn't appear here. Anything
 *  unrecognized falls back to "in-progress". */
export function coerceLifecycleStatus(raw: unknown): WorkspaceStatus {
  switch (raw) {
    case "backlog":
    case "in-progress":
    case "in-review":
    case "done":
    case "cancelled":
      return raw;
    case "merged":
      return "done";
    default:
      return "in-progress"; // draft / active / archived / unknown
  }
}

// ──────────────────────────────────────────────────────────
// workspace_meta — opaque key/value bag per workspace. Used for things
// that don't deserve their own column (e.g. setup-script paths, last
// known model id, list of recently-touched paths).
// ──────────────────────────────────────────────────────────

export function setWorkspaceMeta(
  workspaceId: string,
  key: string,
  value: string,
): void {
  const handle = open();
  handle
    .prepare(
      `INSERT INTO workspace_meta (workspace_id, key, value)
       VALUES (?, ?, ?)
       ON CONFLICT(workspace_id, key) DO UPDATE SET value = excluded.value`,
    )
    .run(workspaceId, key, value);
}

export function getWorkspaceMeta(
  workspaceId: string,
  key: string,
): string | null {
  const handle = open();
  const row = handle
    .prepare<
      [string, string],
      { value: string }
    >(`SELECT value FROM workspace_meta WHERE workspace_id = ? AND key = ?`)
    .get(workspaceId, key);
  return row ? row.value : null;
}

/** Aggregate metadata selection for list visibility; avoids a query per row. */
export function listWorkspaceIdsWithMeta(key: string, value: string): Set<string> {
  const rows = open().prepare<[string, string], { workspace_id: string }>(
    "SELECT workspace_id FROM workspace_meta WHERE key = ? AND value = ?",
  ).all(key, value);
  return new Set(rows.map((row) => row.workspace_id));
}

// ──────────────────────────────────────────────────────────
// Remote-access restriction (per-workspace opt-out)
// ──────────────────────────────────────────────────────────
// Default is SHARE-ALL: a paired device sees every workspace, so remote == local.
// The desktop owner can opt a specific workspace OUT in repo settings; a
// restricted workspace is hidden from every remote relay client — withheld
// from the remote workspace list and its chats withheld too. Backed by its own
// `remote_restricted_workspaces` table (NOT workspace_meta — it must also hold
// the synthetic 'local-main' id, which has no workspaces row and would trip the
// meta FK). Enforced engine-side in WorkspaceService for relay clients only —
// the local desktop is never restricted, and a relay client can never SET this
// (the setter op is off the remote allowlist), so a remote device can neither
// learn nor change what's hidden from it.

export function setWorkspaceRemoteRestricted(
  workspaceId: string,
  restricted: boolean,
): void {
  if (!workspaceId) return;
  const handle = open();
  if (restricted) {
    handle
      .prepare(
        `INSERT INTO remote_restricted_workspaces (workspace_id) VALUES (?)
         ON CONFLICT(workspace_id) DO NOTHING`,
      )
      .run(workspaceId);
  } else {
    handle
      .prepare(
        `DELETE FROM remote_restricted_workspaces WHERE workspace_id = ?`,
      )
      .run(workspaceId);
  }
}

/** The set of workspace ids the owner has hidden from remote (relay) clients.
 *  Design workspaces use a trusted desktop-local API and remain local-only;
 *  they join the owner's explicit opt-outs in the same set so discovery,
 *  chats, PTYs, and agent starts share one boundary. One query keeps the
 *  remote list filter O(1) per row. An attested cloud worker may exempt its
 *  primary from the legacy Design-view restriction. Explicit owner opt-outs
 *  still win; client parameters never select this deployment policy. */
export function listRemoteRestrictedWorkspaceIds(): Set<string> {
  const rows = open()
    .prepare<[], { workspace_id: string }>(
      `SELECT workspace_id FROM remote_restricted_workspaces
       UNION
       SELECT id AS workspace_id FROM workspaces WHERE kind = 'design'`,
    )
    .all();
  return new Set(rows.map((r) => r.workspace_id));
}

// ──────────────────────────────────────────────────────────
// detach_state — singleton row (id = 1), used by detach mode.
// ──────────────────────────────────────────────────────────

export interface DetachStateRow {
  workspaceId: string;
  preRootHead: string;
  checkpointSha: string | null;
  startedAt: number;
  lockfilePid: number;
}

export function getDetachState(): DetachStateRow | null {
  const handle = open();
  const row = handle
    .prepare<
      [],
      {
        workspace_id: string;
        pre_root_head: string;
        checkpoint_sha: string | null;
        started_at: number;
        lockfile_pid: number;
      }
    >(`SELECT * FROM detach_state WHERE id = 1`)
    .get();
  if (!row) return null;
  return {
    workspaceId: row.workspace_id,
    preRootHead: row.pre_root_head,
    checkpointSha: row.checkpoint_sha,
    startedAt: row.started_at,
    lockfilePid: row.lockfile_pid,
  };
}

export function setDetachState(s: DetachStateRow): void {
  const handle = open();
  handle
    .prepare(
      `INSERT INTO detach_state (id, workspace_id, pre_root_head,
                                  checkpoint_sha, started_at, lockfile_pid)
       VALUES (1, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         workspace_id   = excluded.workspace_id,
         pre_root_head  = excluded.pre_root_head,
         checkpoint_sha = excluded.checkpoint_sha,
         started_at     = excluded.started_at,
         lockfile_pid   = excluded.lockfile_pid`,
    )
    .run(
      s.workspaceId,
      s.preRootHead,
      s.checkpointSha,
      s.startedAt,
      s.lockfilePid,
    );
}

export function clearDetachState(): void {
  const handle = open();
  handle.prepare(`DELETE FROM detach_state WHERE id = 1`).run();
}

// ──────────────────────────────────────────────────────────
// Crash recovery — rebuild the registry by walking worktrees/<slug>/<id>/.zeros/workspace.json
// ──────────────────────────────────────────────────────────

/** Write a workspace's crash-recovery seed to app-data (`worktreeSeedPath`,
 *  keyed by the worktree path) — NOT into the worktree working tree. Best-effort;
 *  zeros.db is the primary registry, this is the disk recovery net. */
export function writeWorktreeSeed(ws: Workspace): void {
  try {
    // A row the database numbered (adoption, a trigger-filled insert) was
    // built without its number; the seed must carry the stored one.
    const stored = ws.number == null ? getWorkspaceById(ws.id) : null;
    const seed = stored
      ? { ...ws, number: stored.number ?? null, title: ws.title ?? stored.title ?? null }
      : ws;
    const seedPath = worktreeSeedPath(ws.path);
    mkdirSync(path.dirname(seedPath), { recursive: true });
    writeFileSync(seedPath, JSON.stringify(seed, null, 2), "utf8");
  } catch {
    /* best-effort recovery net */
  }
}

/** Rewrite an existing seed from its row, so a later recovery keeps what the
 * row learned (its adopted title). Never creates a seed lifecycle removed. */
export function refreshWorktreeSeed(workspaceId: string): void {
  const workspace = getWorkspaceById(workspaceId);
  if (!workspace || !existsSync(worktreeSeedPath(workspace.path))) return;
  writeWorktreeSeed(workspace);
}

/** Remove a workspace's app-data crash-recovery seed (on delete/archive), so
 *  app-data seeds don't outlive their worktree. */
export function removeWorktreeSeed(worktreePath: string): void {
  try {
    const seedPath = worktreeSeedPath(worktreePath);
    rmSync(seedPath, { force: true });
    rmdirSync(path.dirname(seedPath)); // removes the per-worktree dir if empty
  } catch {
    /* not present / non-empty — ignore */
  }
}

function recoveredWorkspaceOwnership(seed: Partial<Workspace>): {
  organizationId: string | null;
  placement: "local" | "cloud";
} {
  const organizationId =
    typeof seed.organizationId === "string" && seed.organizationId.trim()
      ? seed.organizationId.trim()
      : null;
  return {
    organizationId,
    // Recovery is best-effort. A cloud marker without an owner cannot satisfy
    // the durable placement invariant, so retain the checkout as local.
    placement: seed.placement === "cloud" && organizationId ? "cloud" : "local",
  };
}

/** Scan the app-data seed dir for `workspace.json` seeds and re-insert any
 *  missing workspace whose worktree still exists. The current home for seeds
 *  (the in-worktree `.zeros/workspace.json` was retired). Uses each seed's own
 *  `path`; idempotent — existing ids skipped, vanished worktrees not resurrected. */
function recoveredRepositorySlug(value: unknown): string | null {
  return typeof value === "string" && value.length <= 255 && /^[a-z0-9][a-z0-9-]*$/.test(value) ? value : null;
}

/** A seed keeps its number unless another row of its owner already has it;
 * the database then numbers the recovered row. */
function recoveredNumbering(
  seed: Partial<Workspace>,
  organizationId: string | null,
): Pick<Workspace, "number" | "title"> {
  const number =
    typeof seed.number === "number" &&
    Number.isSafeInteger(seed.number) &&
    seed.number > 0 &&
    seed.number <= 2_147_483_647 &&
    !workspaceNumberTaken(open(), organizationId, seed.number)
      ? seed.number
      : null;
  const title =
    typeof seed.title === "string" && seed.title.trim()
      ? Array.from(seed.title.trim()).slice(0, 200).join("")
      : null;
  return { number, title };
}

function seedFromAppData(): { inserted: number; skipped: number } {
  let inserted = 0;
  let skipped = 0;
  const root = worktreeSeedsRoot();
  let keyDirs: string[];
  try {
    keyDirs = readdirSync(root);
  } catch {
    return { inserted: 0, skipped: 0 };
  }
  for (const keyDir of keyDirs) {
    let seed: Partial<Workspace>;
    try {
      seed = JSON.parse(
        readFileSync(path.join(root, keyDir, "workspace.json"), "utf8"),
      );
    } catch {
      continue;
    }
    // Never reconstruct without a real repoRoot, branch, and path.
    if (!seed.id || !seed.repoRoot || !seed.branch || !seed.path) {
      if (seed.id) skipped++;
      continue;
    }
    // Folder-is-truth: don't resurrect a workspace whose worktree is gone.
    if (!existsSync(seed.path)) {
      skipped++;
      continue;
    }
    if (getWorkspaceById(seed.id)) {
      skipped++;
      continue;
    }
    const repoSlug = recoveredRepositorySlug(seed.repoSlug ?? path.basename(path.dirname(seed.path)));
    if (!repoSlug) { skipped++; continue; }
    const ownership = recoveredWorkspaceOwnership(seed);
    insertWorkspace({
      id: seed.id,
      kind: seed.kind === "design" ? "design" : "code",
      ...ownership,
      ...recoveredNumbering(seed, ownership.organizationId),
      repoSlug: ownership.placement === "local" ? projectForRoot(seed.repoRoot)?.repoSlug || repoSlug : repoSlug,
      repoRoot: seed.repoRoot,
      branch: seed.branch,
      baseBranch: seed.baseBranch ?? "main",
      path: seed.path,
      status: coerceLifecycleStatus(seed.status),
      createdAt: seed.createdAt ?? Date.now(),
      archivedAt: seed.archivedAt ?? null,
      stashRef: seed.stashRef ?? null,
      prNumber: seed.prNumber ?? null,
      prState: seed.prState ?? null,
      prUrl: seed.prUrl ?? null,
      agentId: seed.agentId ?? null,
      lastActiveAt: seed.lastActiveAt ?? null,
    });
    inserted++;
  }
  return { inserted, skipped };
}

/** Scan ONE worktrees root for `.zeros/workspace.json` seeds and re-insert any
 *  missing workspace. Idempotent — existing ids are skipped. */
function seedFromRoot(root: string): { inserted: number; skipped: number } {
  let inserted = 0;
  let skipped = 0;
  let repoDirs: string[];
  try {
    repoDirs = readdirSync(root);
  } catch {
    return { inserted: 0, skipped: 0 };
  }
  for (const repoSlug of repoDirs) {
    let workspaceDirs: string[];
    try {
      workspaceDirs = readdirSync(path.join(root, repoSlug));
    } catch {
      continue;
    }
    for (const wsDir of workspaceDirs) {
      const wsPath = path.join(root, repoSlug, wsDir);
      const seedPath = path.join(wsPath, ".zeros", "workspace.json");
      let raw: string;
      try {
        raw = readFileSync(seedPath, "utf8");
      } catch {
        continue;
      }
      let seed: Partial<Workspace>;
      try {
        seed = JSON.parse(raw);
      } catch {
        continue;
      }
      if (!seed.id) continue;
      // Never reconstruct a workspace without a real repoRoot and branch.
      // A row with repoRoot:"" makes every later git op fall back to the
      // engine's cwd (the main repo), so `worktree remove` / `branch -D`
      // could hit the WRONG repository. Skip rather than insert junk.
      if (!seed.repoRoot || !seed.branch) {
        skipped++;
        continue;
      }
      const existing = getWorkspaceById(seed.id);
      if (existing) {
        skipped++;
        continue;
      }
      const recoveredSlug = recoveredRepositorySlug(seed.repoSlug ?? repoSlug);
      if (!recoveredSlug) { skipped++; continue; }
      const ownership = recoveredWorkspaceOwnership(seed);
      const ws: Workspace = {
        id: seed.id,
        kind: seed.kind === "design" ? "design" : "code",
        ...ownership,
        ...recoveredNumbering(seed, ownership.organizationId),
        repoSlug: ownership.placement === "local" ? projectForRoot(seed.repoRoot)?.repoSlug || recoveredSlug : recoveredSlug,
        repoRoot: seed.repoRoot,
        branch: seed.branch,
        baseBranch: seed.baseBranch ?? "main",
        path: wsPath,
        status: coerceLifecycleStatus(seed.status),
        createdAt: seed.createdAt ?? Date.now(),
        archivedAt: seed.archivedAt ?? null,
        stashRef: seed.stashRef ?? null,
        prNumber: seed.prNumber ?? null,
        prState: seed.prState ?? null,
        prUrl: seed.prUrl ?? null,
        agentId: seed.agentId ?? null,
        lastActiveAt: seed.lastActiveAt ?? null,
      };
      insertWorkspace(ws);
      inserted++;
    }
  }
  return { inserted, skipped };
}

/** Crash recovery: rebuild the registry from `.zeros/workspace.json` seeds.
 *  Scans BOTH the visible worktrees root AND the legacy hidden root (deduped if
 *  equal, e.g. under the test override), so a worktree the Phase-0 relocation
 *  couldn't move is still recovered. Idempotent — existing ids are skipped. */
export function seedFromDisk(): { inserted: number; skipped: number } {
  open(); // ensure DB exists
  // Primary: the app-data seeds (the current home). Then the legacy in-worktree
  // `.zeros/workspace.json` seeds (older worktrees, pre-retirement) so nothing
  // created before the move is lost.
  const fromApp = seedFromAppData();
  let inserted = fromApp.inserted;
  let skipped = fromApp.skipped;
  const roots = [
    worktreesRoot(),
    designWorktreesRoot(),
    legacyWorktreesRoot(),
  ].filter((r, i, a) => a.indexOf(r) === i);
  for (const root of roots) {
    const r = seedFromRoot(root);
    inserted += r.inserted;
    skipped += r.skipped;
  }
  return { inserted, skipped };
}

/** One-time migration: move any existing in-worktree `<path>/.zeros/workspace.json`
 *  seed to app-data and delete the in-tree `.zeros/`, so Zeros leaves no `.zeros`
 *  in any worktree. Runs at boot AFTER `seedFromDisk` (registry populated).
 *  Best-effort + idempotent (no-ops once a worktree is clean). */
export function migrateLegacyWorktreeSeeds(): { migrated: number } {
  let migrated = 0;
  let workspaces: Workspace[];
  try {
    workspaces = listWorkspaces();
  } catch {
    return { migrated: 0 };
  }
  for (const ws of workspaces) {
    const legacyDir = path.join(ws.path, ".zeros");
    if (!existsSync(path.join(legacyDir, "workspace.json"))) continue;
    writeWorktreeSeed(ws); // app-data copy from the authoritative DB row
    try {
      rmSync(path.join(legacyDir, "workspace.json"), { force: true });
      rmdirSync(legacyDir); // only if empty
    } catch {
      /* non-empty / gone — leave it */
    }
    migrated++;
  }
  return { migrated };
}
