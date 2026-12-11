import type Database from "better-sqlite3";
import { isZerosDbSealedForRuntimeHandoff, openZerosDb } from "../db/database";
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
  /** Repository rows keyed by their Git remote; null keeps the folder-path key. */
  identity?: string | null;
  /** The folder-path key rows had before the repository had a remote. */
  pathId?: string;
}

let workspaceKeyLookup: (checkout: string) => string | null = () => null;
let repoIdentityLookup: (root: string) => string | null = repositoryIdentityForRoot;

/** Tests may pin identities; production reads the checkout's Git config. */
export function configureRepoSettingsIdentityLookup(lookup: ((root: string) => string | null) | null): void {
  repoIdentityLookup = lookup ?? repositoryIdentityForRoot;
  cache.clear();
  relinked.clear();
}

/** Rows of a repository with a remote follow the remote, so a moved or renamed folder keeps them. */
export function repoSettingsIdForIdentity(identity: string): string {
  return `remote:${identity}`;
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
      const root = canonicalRepoRoot(ref.repoRoot);
      const pathId = projectIdForRoot(root);
      let identity: string | null = null;
      try {
        identity = repoIdentityLookup(root);
      } catch {
        identity = null;
      }
      const id = identity ? repoSettingsIdForIdentity(identity) : pathId;
      return { table: "repo_settings", id, rootPath: root, cacheKey: `repo:${id}`, identity, pathId };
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
    ).run(scope.id, scope.identity ?? null, scope.rootPath, key, value);
    return;
  }
  db.prepare(
    `INSERT INTO workspace_settings (workspace_key, root_path, key, value)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(workspace_key, key) DO UPDATE SET value = excluded.value, root_path = excluded.root_path,
       version = workspace_settings.version + 1, updated_at = datetime('now'), deprecated_at = NULL`,
  ).run(scope.id, scope.rootPath, key, value);
}

/**
 * Rows keyed by folder path move to the stable key once there is one: a repository's remote identity, or a
 * checkout's workspace id once it is registered.
 */
function relinkRows(db: Database.Database, scope: Scope): boolean {
  if (scope.table === "settings" || !scope.pathId || scope.pathId === scope.id) return false;
  const column = scope.table === "repo_settings" ? "repo_id" : "workspace_key";
  const rows = db
    .prepare(`SELECT key FROM ${scope.table} WHERE ${column} = ? AND deprecated_at IS NULL`)
    .all(scope.pathId) as Array<{ key: string }>;
  if (rows.length === 0) return false;
  const taken = db.prepare(`SELECT 1 FROM ${scope.table} WHERE ${column} = ? AND key = ?`);
  for (const { key } of rows) {
    if (taken.get(scope.id, key)) {
      // The stable key already has a value; keep this folder's copy, unread, rather than delete it.
      db.prepare(`UPDATE ${scope.table} SET deprecated_at = datetime('now') WHERE ${column} = ? AND key = ?`).run(
        scope.pathId,
        key,
      );
      continue;
    }
    if (scope.table === "repo_settings")
      db.prepare(
        `UPDATE repo_settings SET repo_id = ?, identity_key = ?, root_path = ?, updated_at = datetime('now')
         WHERE repo_id = ? AND key = ?`,
      ).run(scope.id, scope.identity ?? null, scope.rootPath, scope.pathId, key);
    else
      db.prepare(
        `UPDATE workspace_settings SET workspace_key = ?, root_path = ?, updated_at = datetime('now')
         WHERE workspace_key = ? AND key = ?`,
      ).run(scope.id, scope.rootPath, scope.pathId, key);
  }
  return true;
}

/** Repositories this process already checked for path-keyed rows; one SELECT per repository and database. */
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

export function onSettingsCommit(listener: (refs: SettingsLayerRef[]) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function resetSettingsStoreForTesting(): void {
  cache.clear();
  listeners.clear();
  relinked.clear();
  workspaceKeyLookup = () => null;
  repoIdentityLookup = repositoryIdentityForRoot;
}

function needsRelink(db: Database.Database, scope: Scope): boolean {
  if (scope.table === "settings" || !scope.pathId || scope.pathId === scope.id) return false;
  const column = scope.table === "repo_settings" ? "repo_id" : "workspace_key";
  const memo = `${scope.pathId}>${scope.id}`;
  if (relinked.get(memo) === db) return false;
  relinked.set(memo, db);
  return (
    db.prepare(`SELECT 1 FROM ${scope.table} WHERE ${column} = ? AND deprecated_at IS NULL LIMIT 1`).get(scope.pathId) !==
    undefined
  );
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
  if (needsRelink(db, scope)) withSettingsTransaction((tx) => tx.relink(ref));
  if (cached && cached.db === db) return copyRead(cached.read);
  const read = assemble(layerRows(db, scope));
  cache.set(scope.cacheKey, { db, read });
  return copyRead(read);
}

/** One write session: every change commits atomically, then caches and listeners see it. */
export interface SettingsTransaction {
  /** Move path-keyed repository rows under the repository's remote identity; true when rows moved. */
  relink(ref: SettingsLayerRef): boolean;
  readLayer(ref: SettingsLayerRef): StoredSettingsRead;
  writeLayer(ref: SettingsLayerRef, doc: RawSettingsDoc): RawSettingsDoc;
  getMarker(ref: SettingsLayerRef, key: string): string | null;
  setMarker(ref: SettingsLayerRef, key: string, value: string): void;
  getFlag(key: string): string | null;
  setFlag(key: string, value: string): void;
  /** Runs once the outermost transaction commits, before listeners; a failure is thrown to the caller. */
  afterCommit(task: () => void): void;
  /** Runs if the outermost transaction rolls back. */
  onRollback(task: () => void): void;
}

export function withSettingsTransaction<T>(work: (tx: SettingsTransaction) => T): T {
  if (isZerosDbSealedForRuntimeHandoff())
    throw new SettingsStoreError("settings cannot change while the engine hands off its database");
  const db = openZerosDb();
  const changed = new Map<string, SettingsLayerRef>();
  const commitTasks: Array<() => void> = [];
  const rollbackTasks: Array<() => void> = [];
  const tx: SettingsTransaction = {
    afterCommit(task) {
      commitTasks.push(task);
    },
    onRollback(task) {
      rollbackTasks.push(task);
    },
    relink(ref) {
      const scope = scopeFor(ref);
      const moved = relinkRows(db, scope);
      if (moved) changed.set(scope.cacheKey, ref);
      return moved;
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
