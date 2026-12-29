// ──────────────────────────────────────────────────────────
// Projects — the `repos` table in the unified Zeros DB
// ──────────────────────────────────────────────────────────
//
// A "project" in the UI = a Git repository the user has added (a top-level
// row). The renderer keeps a localStorage boot cache, and every mutation is
// written through here so the engine-owned `repos` table remains authoritative.
//
// Source of truth = the `repos` table. It is SEEDED from the engine's known
// workspaces (every repo that has a worktree becomes a project). Desktop
// write-through also populates repositories that have no worktree yet.
// `listProjects()` is the read served by the `project.list` bridge operation.
//
// Shape matches the renderer's Project (apps/desktop/src/renderer/state/projects-store.ts) so
// the repository-navigation components consume it unchanged.
// ──────────────────────────────────────────────────────────

import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import * as path from "node:path";
import { readBoundedUtf8FileSync } from "../files/bounded-read-sync";
import { openZerosDb, zerosWorkspacesRoot } from "./index";
import { zerosStateRoot } from "./paths";

/** Mirror of the renderer's Project (projects-store.ts). originUrl maps to the
 *  repos.remote_url column; addedAt to repos.added_at. */
export interface EngineProject {
  id: string;
  /** Immutable cross-placement UUID. `id` remains the path-derived local
   * compatibility alias. */
  canonicalId: string;
  name: string;
  repoRoot: string;
  repoSlug: string;
  originUrl: string | null;
  /** Native revision: a stale renderer cache cannot undo a verified move. */
  originRevision: number;
  addedAt: number;
}

/** Minimal slice of a workspace needed to seed a repo row. */
interface WorkspaceSeed {
  placement?: string;
  repoSlug: string;
  repoRoot: string;
}

/** Resolve a repo root to the identity path stored in the DB.
 *
 *  `path.resolve` removes lexical duplicates (`.` / `..` / trailing slash).
 *  `realpathSync.native` folds symlinks when the folder exists. Missing paths
 *  are tolerated for tests and stale DB rows, which still need stable handling.
 */
export function canonicalRepoRoot(repoRoot: string, requirePresent = false): string {
  const resolved = path.resolve(repoRoot);
  try {
    return realpathSync.native(resolved);
  } catch {
    return requirePresent ? "" : resolved;
  }
}

/** Stable, deterministic project id from the repo root (one repo per path).
 *  Stable across restarts so every caller agrees on the same id for the same
 *  canonical repo root. */
export function projectIdForRoot(repoRoot: string): string {
  return `proj_${createHash("sha1").update(canonicalRepoRoot(repoRoot)).digest("hex").slice(0, 12)}`;
}

/** Leaf folder name from a repo root (matches the renderer's deriveProjectName). */
function deriveName(repoRoot: string): string {
  const trimmed = repoRoot.replace(/\/+$/, "");
  const idx = trimmed.lastIndexOf("/");
  const name = idx === -1 ? trimmed : trimmed.slice(idx + 1);
  return name || repoRoot;
}

interface RepoRow {
  id: string;
  canonical_id: string;
  name: string | null;
  remote_url: string | null;
  origin_revision: number;
  root_path: string | null;
  repo_slug: string | null;
  added_at: number | null;
}

function toProject(r: RepoRow): EngineProject {
  const repoRoot = r.root_path ?? "";
  return {
    id: r.id,
    canonicalId: r.canonical_id,
    name: r.name ?? deriveName(repoRoot),
    repoRoot,
    repoSlug: r.repo_slug ?? "",
    originUrl: r.remote_url ?? null,
    originRevision: r.origin_revision,
    addedAt: r.added_at ?? 0,
  };
}

/** Ensure a `repos` row exists for every distinct repo among the given
 *  workspaces. Idempotent (keyed on root_path) — never overwrites a row that
 *  desktop write-through may have enriched with an origin URL / custom name. */
export function ensureReposFromWorkspaces(workspaces: WorkspaceSeed[]): void {
  const db = openZerosDb();
  const seen = new Set<string>();
  const added = new Set<string>();
  const exists = db.prepare("SELECT 1 FROM repos WHERE root_path = ?");
  const insert = db.prepare(
    `INSERT INTO repos
       (id, canonical_id, name, repo_slug, root_path, added_at)
     VALUES (@id, @canonical_id, @name, @repo_slug, @root_path, @added_at)`,
  );
  const now = Date.now();
  const tx = db.transaction((rows: WorkspaceSeed[]) => {
    for (const w of rows) {
      if ((w.placement && w.placement !== "local") || !path.isAbsolute(w.repoRoot)) continue;
      const root = canonicalRepoRoot(w.repoRoot);
      if (!root || seen.has(root)) continue;
      seen.add(root);
      if (exists.get(root)) continue;
      added.add(root);
      insert.run({
        id: projectIdForRoot(root),
        canonical_id: randomUUID(),
        name: deriveName(root),
        repo_slug: w.repoSlug || "",
        root_path: root,
        added_at: now,
      });
    }
    return separateRepoSlugs(added);
  });
  const offline = tx.immediate(workspaces);
  if (offline && !db.inTransaction) checkedSlugs.set(db, offline);
}

const checkedSlugs = new WeakMap<ReturnType<typeof openZerosDb>, string[]>();

function slugTaken(slug: string): boolean {
  return !!openZerosDb().prepare(`SELECT 1 FROM repos WHERE repo_slug = ?
    UNION ALL SELECT 1 FROM workspaces WHERE repo_slug = ? LIMIT 1`).get(slug, slug);
}

export function freeRepoSlug(base: string): string {
  for (let i = 2; ; i++) {
    const slug = base.slice(0, 254 - String(i).length) + "-" + i;
    if (!slugTaken(slug)) return slug;
  }
}

// A backlink can contradict a stale pointer, and a checkout can outlive
// its pruned registry entry. Both directions must rule out an alias.
function distinctRegistry(present: string, missing: string, scanned: Map<string, Set<string> | null>): string | undefined {
  const git = path.join(present, ".git"), entries = path.join(git, "worktrees");
  const read = (file: string) => readBoundedUtf8FileSync(file, 65536, { noFollow: true }).trim();
  try {
    const rows = openZerosDb().prepare(`SELECT path FROM workspaces WHERE repo_root = ?
      AND placement = 'local' AND archived_at IS NULL`).pluck().all(missing) as string[];
    let owned = scanned.get(present);
    if (!rows.length || owned === null) return;
    if (!owned) {
      scanned.set(present, null);
      if (!lstatSync(git).isDirectory()) return;
      owned = new Set<string>();
      let names: string[] = [];
      try { names = readdirSync(entries); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
      }
      for (const name of names) {
        const admin = path.join(entries, name);
        const back = read(path.join(admin, "gitdir"));
        if (!back) return;
        owned.add(canonicalRepoRoot(path.resolve(admin, back)));
      }
      scanned.set(present, owned);
    }
    let registry: string | undefined;
    for (const folder of rows) {
      const checkout = canonicalRepoRoot(folder, true);
      if (!checkout) return;
      const file = path.join(checkout, ".git");
      const pointer = read(file).match(/^gitdir: (.+)$/)?.[1];
      if (!pointer || owned.has(file)) return;
      const parent = path.dirname(path.resolve(checkout, pointer));
      const common = canonicalRepoRoot(path.dirname(parent));
      if (path.basename(parent) !== "worktrees" || path.basename(common) !== ".git" ||
          common === git || common.startsWith(git + path.sep) || (registry && registry !== common)) return;
      registry = common;
    }
    return registry;
  } catch {
    return;
  }
}

// Older windows can send the original slug again. Resolve collisions in
// registration order, keeping the existing index readable by those windows.
function separateRepoSlugs(added: Set<string>): string[] | undefined {
  const db = openZerosDb();
  const missing = added.size ? undefined : checkedSlugs.get(db);
  if (missing && !missing.some(root => canonicalRepoRoot(root, true))) return;
  // Publish the cache only after the enclosing transaction commits.
  checkedSlugs.delete(db);
  try {
    return db.transaction(() => {
      const unavailable = new Set<string>();
      const roots = new Map<string, string>();
      const rootOf = (saved: string) => {
        if (!roots.has(saved)) {
          const real = canonicalRepoRoot(saved, true);
          if (!real) unavailable.add(saved);
          roots.set(saved, real || saved);
        }
        return roots.get(saved)!;
      };
      const registrations = db.prepare(`SELECT id, COALESCE(root_path, '') AS root_path, repo_slug FROM repos
        WHERE repo_slug <> '' ORDER BY added_at, id`)
        .all() as { id: string; root_path: string; repo_slug: string }[];
      const projects = registrations.filter(p => path.isAbsolute(p.root_path));
      const workspaces = db.prepare("SELECT DISTINCT repo_root, repo_slug, placement FROM workspaces")
        .all() as { repo_root: string; repo_slug: string; placement: string }[];
      const registered = new Set(registrations.map(p => p.repo_slug));
      const owner = (w: typeof workspaces[number]) => w.placement === "local" && path.isAbsolute(w.repo_root)
        ? rootOf(w.repo_root) : null;
      // Only local registrations compete on restart, including hidden and
      // offline folders. Other reservations affect newly assigned slugs only.
      const first = new Map<string, string>();
      const reserved = new Set<string>();
      if (added.size) {
        for (const p of registrations) if (!path.isAbsolute(p.root_path)) reserved.add(p.repo_slug);
        for (const row of workspaces) {
          const root = owner(row);
          if (!projects.some(p => p.repo_slug === row.repo_slug && rootOf(p.root_path) === root))
            reserved.add(row.repo_slug);
        }
      }
      const assigned = new Map<string, string>();
      const overlaps = db.prepare(`SELECT 1 FROM workspaces a JOIN workspaces b ON lower(a.branch) = lower(b.branch)
        WHERE a.repo_root = ? AND a.repo_slug = ? AND b.repo_slug = ? LIMIT 1`);
      const byRegistry = new Map<string, string>();
      const scanned = new Map<string, Set<string> | null>();
      const projectPaths = new Set(projects.map(p => p.root_path));
      const retry: (() => number)[] = [];
      for (const project of projects) {
        const slug = project.repo_slug;
        const root = rootOf(project.root_path);
        if (!first.has(slug)) first.set(slug, root);
        const earlier = first.get(slug)!;
        const offline = unavailable.has(project.root_path);
        if (offline && unavailable.has(earlier)) continue;
        // An unregistered missing path could be another spelling of this project.
        if (offline && workspaces.some(w => w.repo_slug === slug && !projectPaths.has(w.repo_root) &&
          owner(w) && unavailable.has(w.repo_root))) continue;
        const registry = offline ? distinctRegistry(earlier, root, scanned) : undefined;
        if (offline && !registry) continue;
        const taken = earlier !== root || (added.has(project.root_path) && reserved.has(slug));
        const preferred = assigned.get(root) ?? (registry && byRegistry.get(registry)) ?? (taken ? null : slug);
        if (preferred === slug) { assigned.set(root, slug); continue; }
        const rows = workspaces.filter(w => owner(w) === root && w.repo_slug === slug);
        const collides = (candidate: string) => rows.some(row => overlaps.get(row.repo_root, slug, candidate));
        const previous = workspaces.find(w => owner(w) === root && !registered.has(w.repo_slug) &&
          !workspaces.some(other => other.repo_slug === w.repo_slug && owner(other) !== root) &&
          !collides(w.repo_slug));
        const next = preferred || previous?.repo_slug || freeRepoSlug(slug);
        assigned.set(root, next);
        if (registry) byRegistry.set(registry, next);
        db.prepare("UPDATE repos SET repo_slug = ? WHERE id = ?").run(next, project.id);
        for (const row of rows) {
          // A returning alias can already hold the same branch under both
          // slugs. Retain that reservation instead of dropping either row.
          const move = () => db.prepare(`UPDATE workspaces SET repo_slug = ?
            WHERE repo_root = ? AND repo_slug = ? AND placement = 'local'
            AND NOT EXISTS (SELECT 1 FROM workspaces b WHERE b.repo_slug = ?
              AND lower(b.branch) = lower(workspaces.branch))`).run(next, row.repo_root, slug, next).changes;
          move();
          retry.push(move);
        }
      }
      while (retry.reduce((changes, move) => changes + move(), 0) > 0) {
        // A later move can release a branch needed earlier in the next round.
      }
      return [...unavailable];
    })();
  } catch {
    console.warn("[projects] Could not separate duplicate repository names");
  }
}

/** A branch can be opened before the renderer registers the second clone. */
export function workspaceRepoSlug(root: string, proposed: string): string {
  const project = projectForRoot(root);
  if (project?.repoSlug) return project.repoSlug;
  const db = openZerosDb();
  const real = canonicalRepoRoot(root);
  const rows = db.prepare("SELECT repo_root, repo_slug FROM workspaces WHERE placement = 'local' ORDER BY archived_at IS NOT NULL")
    .all() as { repo_root: string; repo_slug: string }[];
  const own = rows.find(row => canonicalRepoRoot(row.repo_root) === real);
  if (own) return own.repo_slug;
  return slugTaken(proposed) ? freeRepoSlug(proposed) : proposed;
}

/** All projects, seeded from the given workspaces first. The shape the
 *  `project.list` bridge op returns. */
export function listProjects(seedWorkspaces: WorkspaceSeed[]): EngineProject[] {
  ensureReposFromWorkspaces(seedWorkspaces);
  const db = openZerosDb();
  const rows = db
    .prepare(
      "SELECT id, canonical_id, name, remote_url, origin_revision, root_path, repo_slug, added_at FROM repos WHERE hidden = 0 ORDER BY added_at ASC, name ASC",
    )
    .all() as RepoRow[];
  return rows.map(toProject);
}

// ── Write-through (desktop pushes its curated projects here) ──
//
// Keyed on root_path (one repo per path; id is derived from it). "Remove" HIDES
// the row (hidden = 1) instead of deleting it, so a repo that still has a
// worktree isn't re-seeded back into view by listProjects() on the next call —
// the removal sticks until the folder is explicitly re-added (which un-hides
// it). This is the fix for "a project I removed keeps coming back" (e.g. the
// parent repo of a worktree, or the engine's own dev source tree, which the
// user never explicitly added).

interface ProjectInput {
  repoRoot: string;
  repoSlug?: string;
  name?: string | null;
  originUrl?: string | null;
  originRevision?: number;
}

/** Insert or update a repo by root. Preserves the existing id + added_at on
 *  update; refreshes the name and origin while retaining the registered slug. New rows retain
 *  the cached Origin revision so rebuilding the registry does not reset CAS. */
export function upsertRepoByRoot(p: ProjectInput): void {
  bulkUpsertRepos([p]);
}

function writeProject(p: ProjectInput, added: Set<string>): void {
  if (!p.repoRoot) return;
  const root = canonicalRepoRoot(p.repoRoot);
  if (!openZerosDb().prepare("SELECT repo_slug FROM repos WHERE root_path = ?").pluck().get(root)) added.add(root);
  openZerosDb()
    .prepare(
      `INSERT INTO repos
         (id, canonical_id, name, repo_slug, remote_url, origin_revision, root_path, added_at)
       VALUES (@id, @canonical_id, @name, @repo_slug, @remote_url, @origin_revision, @root_path, @added_at)
       ON CONFLICT(root_path) DO UPDATE SET
         name       = excluded.name,
         repo_slug  = COALESCE(NULLIF(repos.repo_slug, ''), excluded.repo_slug),
         remote_url = CASE WHEN @origin_provided = 1 AND (repos.hidden = 1 OR repos.origin_revision = @origin_revision)
           THEN excluded.remote_url ELSE repos.remote_url END,
         origin_revision = repos.origin_revision + CASE
           WHEN repos.hidden = 1 OR (repos.origin_revision = @origin_revision
             AND @origin_provided = 1 AND excluded.remote_url IS NOT repos.remote_url)
           THEN 1 ELSE 0 END,
         hidden     = 0,
         updated_at = datetime('now')`,
    )
    .run({
      id: projectIdForRoot(root),
      canonical_id: randomUUID(),
      name: p.name || deriveName(root),
      repo_slug: p.repoSlug ?? "",
      remote_url: p.originUrl ?? null,
      origin_provided: p.originUrl === undefined ? 0 : 1,
      origin_revision: p.originRevision ?? 0,
      root_path: root,
      added_at: Date.now(),
    });
}

/** A literal registration wins if its folder subsequently became a link.
 * A link used at add time has only its real folder in the registry. */
export function registeredRemovalRoot(repoRoot: string): string {
  const saved = path.resolve(repoRoot);
  const literal = process.platform === "darwin" && /^\/(var|tmp|etc)\//.test(saved)
    ? "/private" + saved : saved;
  return openZerosDb().prepare("SELECT 1 FROM repos WHERE root_path = ?").get(literal)
    ? literal : canonicalRepoRoot(saved);
}

const MOVED = "moved-repository:";
const repositoryMoves = () => new Map((openZerosDb().prepare("SELECT key, value FROM janitor_state WHERE key >= 'moved-repository:' AND key < 'moved-repository;'")
  .all() as { key: string; value: string }[]).map(({ key, value }) => [key.slice(MOVED.length), value]));

/** Where a folder is now, when its repository was moved. Turns, undo records and review comments keep the old one. */
export function movedFolder(folder: string): string {
  const moves = repositoryMoves();
  for (let at = folder; ;) {
    const to = moves.get(at);
    if (to) {
      // Each move counts once, so that records cannot lead in a circle.
      moves.delete(at);
      at = folder = path.join(to, path.relative(at, folder));
    } else if (at === path.dirname(at)) return folder;
    else at = path.dirname(at);
  }
}

/** The folders where this repository was before, unless another one is there now. */
export const formerRepoRoots = (root: string): string[] =>
  [...repositoryMoves().keys()].filter((from) => movedFolder(from) === root && !isKnownRepoRoot(from));

/** Inside the caller's transaction. Keep the project UUID used by paired
 * computers while changing its path-derived alias and the remote mappings. */
export function moveRepoRoot(from: string, to: string, repoSlug: string): EngineProject {
  const db = openZerosDb();
  const prior = projectForRoot(from);
  if (prior && !projectForRoot(to) && !isRemovedRepoRoot(to)) {
    const id = projectIdForRoot(to);
    db.pragma("defer_foreign_keys = ON");
    db.prepare("UPDATE repos SET root_path = ?, id = ?, updated_at = datetime('now') WHERE id = ?")
      .run(to, id, prior.id);
    db.prepare("UPDATE github_repository_remotes SET repo_id = ? WHERE repo_id = ?").run(id, prior.id);
  } else {
    if (!projectForRoot(to)) upsertRepoByRoot({ ...prior, repoRoot: to, repoSlug: prior?.repoSlug || repoSlug });
    removeRepoByRoot(from);
  }
  db.prepare("DELETE FROM janitor_state WHERE key = ?").run(MOVED + to);
  db.prepare("INSERT OR REPLACE INTO janitor_state (key, value) VALUES (?, ?)").run(MOVED + from, to);
  return projectForRoot(to)!;
}

/** "Remove" a repo by root — HIDES it (hidden = 1) rather than deleting the row.
 *  Deleting didn't stick: ensureReposFromWorkspaces() re-seeds any repo that
 *  still has a worktree on the next listProjects(), so a removed parent-repo (or
 *  the engine's own worktree root) reappeared every time. Hiding survives the
 *  re-seed (the row already exists, so it's skipped) and listProjects() filters
 *  hidden = 0, so the removal sticks. Re-adding the folder un-hides it. */
export function removeRepoByRoot(repoRoot: string): void {
  if (!repoRoot) return;
  const db = openZerosDb(), root = registeredRemovalRoot(repoRoot);
  db.transaction(() => {
    // Explicit re-adds may point at a replacement checkout at the same path.
    db.prepare("DELETE FROM github_repository_remotes WHERE repo_id IN (SELECT id FROM repos WHERE root_path = ?)").run(root);
    db.prepare(
      "UPDATE repos SET hidden = 1, origin_revision = origin_revision + 1, updated_at = datetime('now') WHERE root_path = ?",
    ).run(root);
  })();
}

/** Explicit re-adds reconcile old workspace history before unhiding the repo. */
export function isRemovedRepoRoot(repoRoot: string): boolean {
  return openZerosDb()
    .prepare("SELECT 1 FROM repos WHERE root_path = ? AND hidden = 1")
    .get(canonicalRepoRoot(repoRoot)) != null;
}

export function listRemovedRepoRoots(): Set<string> {
  const rows = openZerosDb().prepare<[], { root_path: string }>(
    "SELECT root_path FROM repos WHERE hidden = 1 AND root_path IS NOT NULL",
  ).all();
  return new Set(rows.map((row) => row.root_path));
}

/** Root paths of every open (non-hidden) project. Read-only, no seeding side
 *  effect (unlike `listProjects`) — cheap enough to call on hot paths like the
 *  PTY cwd allowlist, which must trust a freshly-added repo's root even before
 *  any worktree exists for it. */
export function listKnownRepoRoots(): string[] {
  const rows = openZerosDb()
    .prepare(
      "SELECT root_path FROM repos WHERE hidden = 0 AND root_path IS NOT NULL",
    )
    .all() as Array<{ root_path: string | null }>;
  return rows
    .map((r) => r.root_path ?? "")
    .filter((p): p is string => p.length > 0);
}

/** True when `repoRoot` is an already-open, non-hidden project. Used to FAIL
 *  CLOSED on a remote `workspace.create`: a remote device may only create a
 *  worktree in a repo the owner already opened — never an arbitrary host path
 *  through the remote-code-execution gate. */
export function isKnownRepoRoot(repoRoot: string): boolean {
  if (!repoRoot) return false;
  const root = canonicalRepoRoot(repoRoot);
  return (
    openZerosDb()
      .prepare("SELECT 1 FROM repos WHERE root_path = ? AND hidden = 0")
      .get(root) != null
  );
}

/** Read without seeding/unhiding a removed project. */
export function projectForRoot(repoRoot: string): EngineProject | null {
  const row = openZerosDb().prepare(
    "SELECT id, canonical_id, name, remote_url, origin_revision, root_path, repo_slug, added_at FROM repos WHERE root_path = ? AND hidden = 0",
  ).get(canonicalRepoRoot(repoRoot)) as RepoRow | undefined;
  return row ? toProject(row) : null;
}

export interface GithubRemoteIdentity {
  remote: string;
  url: string;
  repositoryId: string;
  nodeId: string;
  owner: string;
  repo: string;
  /** Verified pre-rename URLs retained until native metadata commits. */
  pendingUrls?: string[];
}

/** A manual change retires the binding unless it is a verified pending move.
 * Both sides of that move must resolve by ID if a process exits mid-commit. */
export function githubRemoteIdentity(repoRoot: string, remote: string, url: string): GithubRemoteIdentity | null {
  const row = openZerosDb().prepare(`SELECT r.remote_name AS remote, r.remote_url AS url,
    r.github_repository_id AS repositoryId, r.github_node_id AS nodeId, r.owner, r.name AS repo,
    r.pending_urls AS pendingUrls
    FROM github_repository_remotes r JOIN repos p ON p.id = r.repo_id
    WHERE p.root_path = ? AND p.hidden = 0 AND r.remote_name = ? AND
      (r.remote_url = ? OR EXISTS (SELECT 1 FROM json_each(r.pending_urls) WHERE value = ?))`)
    .get(canonicalRepoRoot(repoRoot), remote, url, url) as (Omit<GithubRemoteIdentity, "pendingUrls"> & { pendingUrls: string }) | undefined;
  return row ? { ...row, pendingUrls: JSON.parse(row.pendingUrls) as string[] } : null;
}

function putGithubRemoteIdentities(db: ReturnType<typeof openZerosDb>, repoId: string, identities: GithubRemoteIdentity[]): void {
  const put = db.prepare(`INSERT INTO github_repository_remotes
    (repo_id, remote_name, remote_url, github_repository_id, github_node_id, owner, name, pending_urls)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(repo_id, remote_name) DO UPDATE SET
    remote_url = excluded.remote_url, github_repository_id = excluded.github_repository_id,
    github_node_id = excluded.github_node_id, owner = excluded.owner, name = excluded.name, pending_urls = excluded.pending_urls`);
  for (const identity of identities) put.run(repoId, identity.remote, identity.url, identity.repositoryId,
    identity.nodeId, identity.owner, identity.repo, JSON.stringify(identity.pendingUrls ?? []));
}

/** Write the verified move sources before renaming Git config. A failed final
 * commit leaves this record available for a later ID-verified retry. */
export function prepareGithubRemoteIdentities(owner: EngineProject, identities: GithubRemoteIdentity[]): boolean {
  const db = openZerosDb();
  return db.transaction(() => {
    const current = projectForRoot(owner.repoRoot);
    if (!current || current.canonicalId !== owner.canonicalId || current.originRevision !== owner.originRevision) return false;
    putGithubRemoteIdentities(db, owner.id, identities);
    return true;
  })();
}

/** Called at the admitted Git-config commit, with no asynchronous work between
 * the final owner check, filesystem rename and this native metadata commit. */
export function saveGithubRemoteIdentities(owner: EngineProject, identities: GithubRemoteIdentity[], originUrl: string | null,
  moves: { from: string; to: string }[] = []): EngineProject | null {
  const db = openZerosDb();
  return db.transaction(() => {
    const current = projectForRoot(owner.repoRoot);
    if (!current || current.canonicalId !== owner.canonicalId || current.originRevision !== owner.originRevision) return null;
    putGithubRemoteIdentities(db, owner.id, identities);
    if (current.originUrl !== originUrl) db.prepare(`UPDATE repos SET remote_url = ?, origin_revision = origin_revision + 1,
      updated_at = datetime('now') WHERE id = ?`).run(originUrl, owner.id);
    // PR numbers are repository-scoped. Only rewrite a link that names this
    // verified source; an adopted PR from an unrelated upstream stays intact.
    for (const move of moves) db.prepare(`UPDATE workspaces SET pr_url = ? || pr_number
      WHERE repo_root = ? AND pr_number IS NOT NULL AND lower(pr_url) = lower(? || pr_number)`)
      .run(`https://github.com/${move.to}/pull/`, owner.repoRoot, `https://github.com/${move.from}/pull/`);
    return projectForRoot(owner.repoRoot);
  })();
}

/** The user-visible project name of an open (non-hidden) repo, or null when
 *  the root isn't registered. Read-only — never seeds a row — so callers that
 *  only need a display name (first-use Design folder naming) cannot create
 *  project state as a side effect. */
export function projectNameForRoot(repoRoot: string): string | null {
  if (!repoRoot) return null;
  const row = openZerosDb()
    .prepare("SELECT name FROM repos WHERE root_path = ? AND hidden = 0")
    .get(canonicalRepoRoot(repoRoot)) as { name: string | null } | undefined;
  const name = row?.name?.trim();
  return name ? name : null;
}

/** Rename a repo by root. */
export function renameRepoByRoot(repoRoot: string, name: string): void {
  if (!repoRoot) return;
  openZerosDb()
    .prepare(
      "UPDATE repos SET name = ?, updated_at = datetime('now') WHERE root_path = ?",
    )
    .run(name, canonicalRepoRoot(repoRoot));
}

/** Bulk upsert (the desktop boot sync of its localStorage projects). Atomic. */
export function bulkUpsertRepos(projects: ProjectInput[]): void {
  const db = openZerosDb();
  const tx = db.transaction((rows: ProjectInput[]) => {
    const added = new Set<string>();
    for (const p of rows) writeProject(p, added);
    return separateRepoSlugs(added);
  });
  const offline = tx(projects);
  if (offline && !db.inTransaction) checkedSlugs.set(db, offline);
}

/** One-time cleanup of phantom worktree "projects". A worktree path must never
 *  be a top-level repo, but a stale renderer regex — it only knew the legacy
 *  `~/.zeros/worktrees` root, not the relocated `~/zeros/workspaces` root —
 *  wrote worktrees through to this table as phantom projects (the
 *  `ws_*` workspace rows in repository navigation). Delete any repos row whose root_path sits
 *  under a worktree root. Idempotent + best-effort; a real repo lives outside
 *  the worktree roots, so this can never touch one. Returns the count removed.
 *  Runs at engine boot so the DB self-heals regardless of bridge/renderer timing. */
export function pruneWorktreeRepos(): number {
  const roots = Array.from(
    new Set([
      zerosWorkspacesRoot(),
      // Legacy hidden root (pre Phase-0 relocation), CHANNEL-aware.
      path.join(zerosStateRoot(), "worktrees"),
    ]),
  ).map((r) => canonicalRepoRoot(r).replace(/\/+$/, "") + "/");
  const db = openZerosDb();
  const rows = db.prepare("SELECT root_path FROM repos").all() as {
    root_path: string | null;
  }[];
  const victims = rows
    .map((r) => r.root_path)
    .filter(
      (p): p is string =>
        typeof p === "string" && roots.some((root) => p.startsWith(root)),
    );
  if (victims.length === 0) return 0;
  const del = db.prepare("DELETE FROM repos WHERE root_path = ?");
  const tx = db.transaction((paths: string[]) => {
    for (const p of paths) del.run(p);
  });
  tx(victims);
  return victims.length;
}
