import { randomUUID } from "node:crypto";
import { lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import { isZerosDbSealedForRuntimeHandoff, openZerosDb } from "../db/database";
import { moveMcpRepository } from "../db/mcp-servers";
import { canonicalRepoRoot, projectIdForRoot } from "../db/projects";
import { applySettingsPatch, type ReadSettingsResult } from "./files";
import {
  cloneSettingsDoc,
  docToRows,
  INTERNAL_ROW_PREFIX,
  isManagedRowKey,
  rowsToDoc,
} from "./registry";
import { repositoryIdentityForRoot } from "./repo-identity";

const MIGRATION_NOTES_KEY = "settings_migration_notes";
import type { RawSettingsDoc } from "./schema";

export type SettingsLayerRef =
  | { layer: "user" }
  /** `repoRoot` is the main checkout (personalRepoRoot), so linked worktrees share it. */
  | { layer: "repo-local"; repoRoot: string }
  | { layer: "workspace-local"; checkout: string; workspaceKey?: string };

export interface StoredSettingsRead extends ReadSettingsResult {
  warnings?: string[];
}

export class SettingsStoreError extends Error {
  readonly code = "SETTINGS_UNAVAILABLE";
}

/** User-layer rows share the settings table with internal flags (scope 'local'); only these rows belong to the layer. */
const USER_SCOPE = "mac";
/** Stands in for a value held in a credential vault; the only value an `env` row may carry. */
export const SECRET_VALUE_MARKER = "${zeros.secret}";

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof Date);
}

/** Secrets never enter zeros.db: MCP servers carry literal env and header values, and env values belong in the vault. */
function assertNoSecretSettings(doc: RawSettingsDoc): void {
  const servers = isPlainObject(doc.mcp) ? doc.mcp.servers : undefined;
  if (servers !== undefined && servers !== null) throw new Error("MCP servers are not stored in settings rows");
  if (doc.env === undefined || doc.env === null) return;
  const literal = !isPlainObject(doc.env) || Object.values(doc.env).some((value) => value !== null && value !== undefined && value !== SECRET_VALUE_MARKER);
  if (literal) throw new Error("environment values are stored in the vault, not in settings rows");
}

interface Scope {
  table: "settings" | "repo_settings" | "workspace_settings";
  id: string;
  rootPath: string;
  cacheKey: string;
  /** Workspace rows: the folder-path key rows had before the checkout was registered. */
  pathId?: string;
}

let workspaceKeyLookup: (checkout: string) => string | null = () => null;

/** The folder's remote identity, stored beside its rows only to recognise the folder after a move. */
function repoIdentity(root: string): string | null {
  try {
    return repositoryIdentityForRoot(root);
  } catch {
    return null;
  }
}

/** Injected so settings code does not import workspace state; unregistered checkouts fall back to their path. */
export function configureWorkspaceSettingsKeyLookup(lookup: ((checkout: string) => string | null) | null): void {
  workspaceKeyLookup = lookup ?? (() => null);
  relinked.clear();
  cache.clear();
}

export function workspaceSettingsKeyForPath(checkout: string): string {
  return `path:${canonicalRepoRoot(checkout)}`;
}

/** The key a checkout's workspace rows use: its workspace id once registered, else its path. */
export function resolveWorkspaceSettingsKey(checkout: string): { key: string; registered: boolean } {
  const root = canonicalRepoRoot(checkout);
  const id = workspaceKeyLookup(root);
  return id ? { key: id, registered: true } : { key: workspaceSettingsKeyForPath(root), registered: false };
}

function scopeFor(ref: SettingsLayerRef): Scope {
  switch (ref.layer) {
    case "user":
      return { table: "settings", id: "", rootPath: "", cacheKey: "user" };
    case "repo-local": {
      // Settings belong to the folder: each clone keeps its own, keyed like repos.id.
      const root = canonicalRepoRoot(ref.repoRoot);
      const id = projectIdForRoot(root);
      return { table: "repo_settings", id, rootPath: root, cacheKey: `repo:${id}` };
    }
    case "workspace-local": {
      const root = canonicalRepoRoot(ref.checkout);
      const pathId = workspaceSettingsKeyForPath(root);
      const id = ref.workspaceKey ?? workspaceKeyLookup(root) ?? pathId;
      return { table: "workspace_settings", id, rootPath: root, cacheKey: `workspace:${id}`, pathId };
    }
  }
}

interface StoredRow {
  key: string;
  value: string;
  updated_at: string;
}

function selectRows(db: Database.Database, scope: Scope): StoredRow[] {
  if (scope.table === "settings")
    return db
      .prepare("SELECT key, value, updated_at FROM settings WHERE scope = ? AND user_id IS NULL AND deprecated_at IS NULL")
      .all(USER_SCOPE) as StoredRow[];
  const column = scope.table === "repo_settings" ? "repo_id" : "workspace_key";
  return db
    .prepare(`SELECT key, value, updated_at FROM ${scope.table} WHERE ${column} = ? AND deprecated_at IS NULL`)
    .all(scope.id) as StoredRow[];
}

function upsertRow(db: Database.Database, scope: Scope, key: string, value: string): void {
  if (scope.table === "settings") {
    const { changes } = db.prepare(
      `INSERT INTO settings (key, value, scope, version, created_at, updated_at)
       VALUES (?, ?, ?, 1, datetime('now'), datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, version = settings.version + 1,
         updated_at = excluded.updated_at, deprecated_at = NULL
       WHERE settings.scope = excluded.scope AND settings.user_id IS NULL`,
    ).run(key, value, USER_SCOPE);
    // The conflict guard skips a row owned by an internal flag or another user; never drop the write silently.
    if (changes === 0) throw new Error(`settings key ${key} is held by another row`);
    return;
  }
  if (scope.table === "repo_settings") {
    db.prepare(
      `INSERT INTO repo_settings (repo_id, identity_key, root_path, key, value)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(repo_id, key) DO UPDATE SET value = excluded.value, root_path = excluded.root_path,
         identity_key = excluded.identity_key, version = repo_settings.version + 1, updated_at = datetime('now'),
         deprecated_at = NULL`,
    ).run(scope.id, repoIdentity(scope.rootPath), scope.rootPath, key, value);
    return;
  }
  db.prepare(
    `INSERT INTO workspace_settings (workspace_key, root_path, key, value)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(workspace_key, key) DO UPDATE SET value = excluded.value, root_path = excluded.root_path,
       version = workspace_settings.version + 1, updated_at = datetime('now'), deprecated_at = NULL`,
  ).run(scope.id, scope.rootPath, key, value);
}

/** A checkout's rows keyed by its folder path move to its workspace id once it is registered. */
function relinkRows(db: Database.Database, scope: Scope): boolean {
  if (scope.table !== "workspace_settings" || !scope.pathId || scope.pathId === scope.id) return false;
  const rows = db
    .prepare("SELECT key FROM workspace_settings WHERE workspace_key = ? AND deprecated_at IS NULL")
    .all(scope.pathId) as Array<{ key: string }>;
  if (rows.length === 0) return false;
  const taken = db.prepare("SELECT 1 FROM workspace_settings WHERE workspace_key = ? AND key = ?");
  for (const { key } of rows) {
    if (taken.get(scope.id, key)) {
      // The workspace id already has a value; keep this folder's copy, unread, rather than delete it.
      db.prepare("UPDATE workspace_settings SET deprecated_at = datetime('now') WHERE workspace_key = ? AND key = ?").run(
        scope.pathId,
        key,
      );
      continue;
    }
    db.prepare(
      `UPDATE workspace_settings SET workspace_key = ?, root_path = ?, updated_at = datetime('now')
       WHERE workspace_key = ? AND key = ?`,
    ).run(scope.id, scope.rootPath, scope.pathId, key);
  }
  // The checkout's path-keyed read is stale now; it would come back if the workspace is deleted and the folder kept.
  cache.delete(`workspace:${scope.pathId}`);
  return true;
}

export interface RepoSettingsAdoption {
  /** The folder the settings belonged to, which no longer exists. */
  from: string;
  /** The repository ids (repos.id derivation) the rows moved from and to. */
  fromId: string;
  toId: string;
}

function appendMigrationNote(db: Database.Database, scope: Scope, note: string): void {
  const row = db.prepare("SELECT value FROM repo_settings WHERE repo_id = ? AND key = ?").get(scope.id, MIGRATION_NOTES_KEY) as
    | { value: string }
    | undefined;
  let notes: unknown[] = [];
  try {
    const parsed: unknown = row ? JSON.parse(row.value) : [];
    if (Array.isArray(parsed)) notes = parsed;
  } catch {
    notes = [];
  }
  upsertRow(db, scope, MIGRATION_NOTES_KEY, JSON.stringify([...notes, note]));
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code;
}

/**
 * Whether the folder rows were saved under is now `newRoot` (already canonical). Any doubt answers no:
 * - A case-only rename on a case-insensitive volume: the old spelling still resolves, to exactly the new folder.
 * - Otherwise only a definite ENOENT counts as gone; EACCES, ESTALE (NFS) or any other error is not a move.
 * - The old parent must still exist on the new folder's device. On Linux it must also not be empty: an
 *   unmounted fstab volume leaves its empty mount-point directory behind on the root volume. macOS and
 *   Windows remove an unmounted volume's folder, so a real move that empties its old parent still counts.
 */
export function repoFolderMovedTo(oldRoot: string, newRoot: string): boolean {
  if (oldRoot === newRoot) return false;
  if (oldRoot.toLowerCase() === newRoot.toLowerCase()) {
    try {
      if (realpathSync.native(oldRoot) === newRoot) return true;
    } catch {
      // Not this volume's other spelling of the folder; the checks below decide.
    }
  }
  try {
    lstatSync(oldRoot);
    return false;
  } catch (error) {
    if (errorCode(error) !== "ENOENT") return false;
  }
  try {
    const parent = path.dirname(oldRoot);
    if (statSync(parent).dev !== statSync(newRoot).dev) return false;
    return process.platform !== "linux" || readdirSync(parent).length > 0;
  } catch {
    return false;
  }
}

/**
 * A folder seen for the first time takes over the settings of a moved or renamed folder. The remote identity is
 * read from a file anyone can write, so it only ever moves rows away from a folder that is gone: exactly one other
 * folder with this identity holds live rows, and that folder no longer exists (see repoFolderMovedTo). A second
 * clone, or any doubt, adopts nothing.
 */
function adoptMovedRepoRows(
  db: Database.Database,
  scope: Scope,
  accept?: (from: SettingsLayerRef) => boolean,
): { from: string; fromId: string } | null {
  if (scope.table !== "repo_settings") return null;
  const identity = repoIdentity(scope.rootPath);
  if (!identity) return null;
  if (db.prepare("SELECT 1 FROM repo_settings WHERE repo_id = ? LIMIT 1").get(scope.id)) return null;
  // Deprecated rows are kept unread; a folder holding only those has no settings to hand over.
  const candidates = db
    .prepare(
      `SELECT repo_id, MIN(root_path) AS root_path FROM repo_settings
       WHERE identity_key = ? AND repo_id <> ? AND deprecated_at IS NULL GROUP BY repo_id`,
    )
    .all(identity, scope.id) as Array<{ repo_id: string; root_path: string }>;
  const [candidate] = candidates;
  if (candidates.length !== 1 || !candidate || !repoFolderMovedTo(candidate.root_path, scope.rootPath)) return null;
  if (accept && !accept({ layer: "repo-local", repoRoot: candidate.root_path })) return null;
  db.prepare(
    "UPDATE repo_settings SET repo_id = ?, root_path = ?, updated_at = datetime('now') WHERE repo_id = ?",
  ).run(scope.id, scope.rootPath, candidate.repo_id);
  db.prepare("UPDATE repo_settings SET identity_key = ? WHERE repo_id = ?").run(identity, scope.id);
  appendMigrationNote(db, scope, `Repository settings moved here from ${candidate.root_path}, which no longer exists.`);
  return { from: candidate.root_path, fromId: candidate.repo_id };
}

/** Checkouts this process already checked for path-keyed rows; one SELECT per checkout and database. */
const relinked = new Map<string, Database.Database>();

function deleteRow(db: Database.Database, scope: Scope, key: string): void {
  if (scope.table === "settings") {
    db.prepare("DELETE FROM settings WHERE key = ? AND scope = ? AND user_id IS NULL").run(key, USER_SCOPE);
    return;
  }
  const column = scope.table === "repo_settings" ? "repo_id" : "workspace_key";
  db.prepare(`DELETE FROM ${scope.table} WHERE ${column} = ? AND key = ?`).run(scope.id, key);
}

interface LayerRows {
  values: Map<string, string>;
  updatedAt: Map<string, string>;
}

function layerRows(db: Database.Database, scope: Scope): LayerRows {
  const rows: LayerRows = { values: new Map(), updatedAt: new Map() };
  for (const row of selectRows(db, scope)) {
    if (row.key.startsWith(INTERNAL_ROW_PREFIX) && !isManagedRowKey(row.key)) continue;
    rows.values.set(row.key, row.value);
    rows.updatedAt.set(row.key, row.updated_at);
  }
  return rows;
}

function assemble(rows: LayerRows): StoredSettingsRead {
  const { doc, warnings } = rowsToDoc(rows.values, rows.updatedAt);
  return { doc, exists: rows.values.size > 0, ...(warnings.length ? { warnings } : {}) };
}

function copyRead(read: StoredSettingsRead): StoredSettingsRead {
  return { ...read, doc: cloneSettingsDoc(read.doc), ...(read.warnings ? { warnings: [...read.warnings] } : {}) };
}

interface CacheEntry {
  db: Database.Database;
  read: StoredSettingsRead;
}

const cache = new Map<string, CacheEntry>();
/** Layers the innermost open transaction changed; nested transactions hand theirs to the outer one on success. */
let openChanges: Map<string, SettingsLayerRef> | null = null;
/** Work that must wait for the outermost commit, or undo itself on rollback (a staged file write). */
let openTasks: { commit: Array<() => void>; rollback: Array<() => void> } | null = null;
let generation = 0;
const listeners = new Set<(refs: SettingsLayerRef[]) => void>();

/** Advances on every committed change, so derived caches can key on it. */
export function settingsStoreGeneration(): number {
  return generation;
}

/** This engine run. The generation restarts with each run, so answers are ordered only within one. */
const STORE_BOOT = randomUUID();

/** Where an answer read now stands among this run's commits; windows drop answers older than one they applied. */
export function settingsStoreRevision(): { boot: string; seq: number } {
  return { boot: STORE_BOOT, seq: generation };
}

export function onSettingsCommit(listener: (refs: SettingsLayerRef[]) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function resetSettingsStoreForTesting(): void {
  cache.clear();
  listeners.clear();
  relinked.clear();
  workspaceKeyLookup = () => null;
}

/** The memo to record once the checkout's path-keyed rows are known to be moved, or null when there is nothing to move. */
function pendingRelink(db: Database.Database, scope: Scope): string | null {
  if (scope.table !== "workspace_settings" || !scope.pathId || scope.pathId === scope.id) return null;
  const memo = `${scope.pathId}>${scope.id}`;
  if (relinked.get(memo) === db) return null;
  const rows =
    db.prepare("SELECT 1 FROM workspace_settings WHERE workspace_key = ? AND deprecated_at IS NULL LIMIT 1").get(scope.pathId) !==
    undefined;
  if (rows) return memo;
  relinked.set(memo, db);
  return null;
}

/** Resolve runs on every Git operation and agent spawn, and must keep answering while the database is sealed for a runtime handoff. */
export function readSettingsLayer(ref: SettingsLayerRef): StoredSettingsRead {
  const scope = scopeFor(ref);
  const cached = cache.get(scope.cacheKey);
  if (isZerosDbSealedForRuntimeHandoff()) {
    if (cached) return copyRead(cached.read);
    return { doc: {}, exists: false, error: "settings are unavailable while the engine hands off its database" };
  }
  const db = openZerosDb();
  // Inside a transaction the rows may still roll back, and the cache would hide its own writes.
  if (openChanges || db.inTransaction) {
    relinkRows(db, scope);
    return assemble(layerRows(db, scope));
  }
  const relinkMemo = pendingRelink(db, scope);
  if (relinkMemo !== null) {
    // Recorded only after the commit: a failed attempt (a busy database) is retried by the next read.
    withSettingsTransaction((tx) => tx.relink(ref));
    relinked.set(relinkMemo, db);
  }
  if (cached && cached.db === db) return copyRead(cached.read);
  const read = assemble(layerRows(db, scope));
  cache.set(scope.cacheKey, { db, read });
  return copyRead(read);
}

/** One write session: every change commits atomically, then caches and listeners see it. */
export interface SettingsTransaction {
  /** Move a registered checkout's path-keyed rows under its workspace id; true when rows moved. */
  relink(ref: SettingsLayerRef): boolean;
  /** The caller proved the move using the checkout registrations. Leave existing settings alone. */
  moveRepository(from: string, to: string): void;
  /**
   * A repository folder with no rows takes over those of the moved folder it replaces (see adoptMovedRepoRows);
   * `accept`, when given, must also agree to the folder the rows would come from.
   */
  adoptMovedRepoSettings(ref: SettingsLayerRef, accept?: (from: SettingsLayerRef) => boolean): RepoSettingsAdoption | null;
  /** Record the folder's current remote identity on its rows; metadata only, so nothing is announced. */
  refreshRepoIdentity(ref: SettingsLayerRef): void;
  /** Runs once the outermost transaction commits, before listeners; a failure is thrown to the caller. */
  afterCommit(task: () => void): void;
  /** Runs if the outermost transaction rolls back. */
  onRollback(task: () => void): void;
  readLayer(ref: SettingsLayerRef): StoredSettingsRead;
  writeLayer(ref: SettingsLayerRef, doc: RawSettingsDoc): RawSettingsDoc;
  getMarker(ref: SettingsLayerRef, key: string): string | null;
  setMarker(ref: SettingsLayerRef, key: string, value: string): void;
  getFlag(key: string): string | null;
  setFlag(key: string, value: string): void;
}

export function withSettingsTransaction<T>(work: (tx: SettingsTransaction) => T): T {
  if (isZerosDbSealedForRuntimeHandoff())
    throw new SettingsStoreError("settings cannot change while the engine hands off its database");
  const db = openZerosDb();
  const changed = new Map<string, SettingsLayerRef>();
  const commitTasks: Array<() => void> = [];
  const rollbackTasks: Array<() => void> = [];
  const tx: SettingsTransaction = {
    relink(ref) {
      const scope = scopeFor(ref);
      const moved = relinkRows(db, scope);
      if (moved) changed.set(scope.cacheKey, ref);
      return moved;
    },
    moveRepository(from, to) {
      // Explicit worktree proof also covers repositories without a remote.
      const before = projectIdForRoot(from), after = projectIdForRoot(to);
      if (!db.prepare("SELECT 1 FROM repo_settings WHERE repo_id = ?").get(after)) {
        db.prepare("UPDATE repo_settings SET repo_id = ?, root_path = ? WHERE repo_id = ?").run(after, to, before);
        moveMcpRepository(before, after);
        changed.set(`repo:${before}`, { layer: "repo-local", repoRoot: from });
        changed.set(`repo:${after}`, { layer: "repo-local", repoRoot: to });
      }
      const oldPath = workspaceSettingsKeyForPath(from), newPath = workspaceSettingsKeyForPath(to);
      if (db.prepare("SELECT 1 FROM workspace_settings WHERE workspace_key = ?").get(newPath)) return;
      db.prepare("UPDATE workspace_settings SET workspace_key = ?, root_path = ? WHERE workspace_key = ?").run(newPath, to, oldPath);
      for (const checkout of [from, to])
        changed.set(`workspace:${workspaceSettingsKeyForPath(checkout)}`, { layer: "workspace-local", checkout });
    },
    adoptMovedRepoSettings(ref, accept) {
      const scope = scopeFor(ref);
      const adopted = adoptMovedRepoRows(db, scope, accept);
      if (!adopted) return null;
      changed.set(scope.cacheKey, ref);
      changed.set(`repo:${adopted.fromId}`, { layer: "repo-local", repoRoot: adopted.from });
      return { ...adopted, toId: scope.id };
    },
    refreshRepoIdentity(ref) {
      const scope = scopeFor(ref);
      if (scope.table !== "repo_settings") return;
      const identity = repoIdentity(scope.rootPath);
      db.prepare("UPDATE repo_settings SET identity_key = ? WHERE repo_id = ? AND identity_key IS NOT ?").run(identity, scope.id, identity);
    },
    afterCommit(task) {
      commitTasks.push(task);
    },
    onRollback(task) {
      rollbackTasks.push(task);
    },
    readLayer(ref) {
      const scope = scopeFor(ref);
      if (relinkRows(db, scope)) changed.set(scope.cacheKey, ref);
      return assemble(layerRows(db, scope));
    },
    writeLayer(ref, doc) {
      assertNoSecretSettings(doc);
      const scope = scopeFor(ref);
      if (relinkRows(db, scope)) changed.set(scope.cacheKey, ref);
      const current = layerRows(db, scope).values;
      const next = docToRows(ref.layer, doc);
      let dirty = false;
      for (const [key, value] of next) {
        if (current.get(key) === value) continue;
        upsertRow(db, scope, key, value);
        dirty = true;
      }
      for (const key of current.keys()) {
        if (next.has(key) || !isManagedRowKey(key)) continue;
        deleteRow(db, scope, key);
        dirty = true;
      }
      if (dirty) changed.set(scope.cacheKey, ref);
      return rowsToDoc(next).doc;
    },
    getMarker(ref, key) {
      const scope = scopeFor(ref);
      if (scope.table === "settings") return tx.getFlag(key);
      if (relinkRows(db, scope)) changed.set(scope.cacheKey, ref);
      const column = scope.table === "repo_settings" ? "repo_id" : "workspace_key";
      const row = db.prepare(`SELECT value FROM ${scope.table} WHERE ${column} = ? AND key = ?`).get(scope.id, key) as
        | { value: string }
        | undefined;
      return row?.value ?? null;
    },
    setMarker(ref, key, value) {
      if (!key.startsWith(INTERNAL_ROW_PREFIX) || isManagedRowKey(key)) throw new Error(`not a marker key: ${key}`);
      const scope = scopeFor(ref);
      if (scope.table === "settings") return tx.setFlag(key, value);
      upsertRow(db, scope, key, value);
    },
    getFlag(key) {
      const row = db.prepare("SELECT value FROM settings WHERE key = ? AND scope = 'local'").get(key) as
        | { value: string }
        | undefined;
      return row?.value ?? null;
    },
    setFlag(key, value) {
      db.prepare(
        `INSERT INTO settings (key, value, scope, version, created_at, updated_at)
         VALUES (?, ?, 'local', 1, datetime('now'), datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, version = settings.version + 1,
           updated_at = excluded.updated_at
         WHERE settings.scope = 'local' AND settings.value IS NOT excluded.value`,
      ).run(key, value);
      if (tx.getFlag(key) !== value) throw new Error(`flag ${key} is held by a settings row`);
    },
  };
  const outer = openChanges;
  const outerTasks = openTasks;
  openChanges = changed;
  openTasks = { commit: commitTasks, rollback: rollbackTasks };
  let result: T;
  try {
    result = db.transaction(() => work(tx))();
  } catch (error) {
    for (const key of changed.keys()) cache.delete(key);
    runRollbackTasks(rollbackTasks);
    throw error;
  } finally {
    openChanges = outer;
    openTasks = outerTasks;
  }
  // A nested transaction is a savepoint: nothing is committed or announced until the outermost one commits.
  if (outer) {
    for (const [key, ref] of changed) outer.set(key, ref);
    outerTasks?.commit.push(...commitTasks);
    outerTasks?.rollback.push(...rollbackTasks);
    return result;
  }
  let commitError: unknown = null;
  for (const task of commitTasks) {
    try {
      task();
    } catch (error) {
      commitError ??= error;
    }
  }
  if (changed.size > 0) {
    generation += 1;
    for (const key of changed.keys()) cache.delete(key);
    const refs = [...changed.values()];
    for (const listener of listeners) {
      try {
        listener(refs);
      } catch (error) {
        console.error("[Zeros] settings commit listener failed", error);
      }
    }
  }
  // The rows are committed and announced; report what could not follow them.
  if (commitError) throw commitError;
  return result;
}

function runRollbackTasks(tasks: ReadonlyArray<() => void>): void {
  for (const task of tasks) {
    try {
      task();
    } catch (error) {
      console.warn("[Zeros] settings rollback cleanup failed:", error instanceof Error ? error.message : String(error));
    }
  }
}

/** A permanently deleted workspace takes its overrides with it. */
export function deleteWorkspaceSettings(workspaceKey: string): void {
  if (isZerosDbSealedForRuntimeHandoff()) throw new SettingsStoreError("settings cannot change while the engine hands off its database");
  const db = openZerosDb();
  const { changes } = db.prepare("DELETE FROM workspace_settings WHERE workspace_key = ?").run(workspaceKey);
  if (changes === 0) return;
  generation += 1;
  cache.delete(`workspace:${workspaceKey}`);
}

/** Replace a layer; null and undefined values delete their keys. */
export function writeSettingsLayer(ref: SettingsLayerRef, doc: RawSettingsDoc): RawSettingsDoc {
  return withSettingsTransaction((tx) => tx.writeLayer(ref, doc));
}

/** Bridge patch semantics: tables merge, arrays and scalars replace, null deletes. */
export function patchSettingsLayer(ref: SettingsLayerRef, patch: RawSettingsDoc): RawSettingsDoc {
  return withSettingsTransaction((tx) => tx.writeLayer(ref, applySettingsPatch(tx.readLayer(ref).doc, patch)));
}
