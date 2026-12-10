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

interface Scope {
  table: "settings" | "repo_settings" | "workspace_settings";
  id: string;
  rootPath: string;
  cacheKey: string;
}

let workspaceKeyLookup: (checkout: string) => string | null = () => null;

/** Injected so settings code does not import workspace state; unregistered checkouts fall back to their path. */
export function configureWorkspaceSettingsKeyLookup(lookup: ((checkout: string) => string | null) | null): void {
  workspaceKeyLookup = lookup ?? (() => null);
  cache.clear();
}

export function workspaceSettingsKeyForPath(checkout: string): string {
  return `path:${canonicalRepoRoot(checkout)}`;
}

function scopeFor(ref: SettingsLayerRef): Scope {
  switch (ref.layer) {
    case "user":
      return { table: "settings", id: "", rootPath: "", cacheKey: "user" };
    case "repo-local": {
      const root = canonicalRepoRoot(ref.repoRoot);
      const id = projectIdForRoot(root);
      return { table: "repo_settings", id, rootPath: root, cacheKey: `repo:${id}` };
    }
    case "workspace-local": {
      const root = canonicalRepoRoot(ref.checkout);
      const id = ref.workspaceKey ?? workspaceKeyLookup(root) ?? workspaceSettingsKeyForPath(root);
      return { table: "workspace_settings", id, rootPath: root, cacheKey: `workspace:${id}` };
    }
  }
}

function selectRows(db: Database.Database, scope: Scope): Array<{ key: string; value: string }> {
  if (scope.table === "settings")
    return db
      .prepare("SELECT key, value FROM settings WHERE scope = ? AND user_id IS NULL AND deprecated_at IS NULL")
      .all(USER_SCOPE) as Array<{ key: string; value: string }>;
  const column = scope.table === "repo_settings" ? "repo_id" : "workspace_key";
  return db
    .prepare(`SELECT key, value FROM ${scope.table} WHERE ${column} = ? AND deprecated_at IS NULL`)
    .all(scope.id) as Array<{ key: string; value: string }>;
}

function upsertRow(db: Database.Database, scope: Scope, key: string, value: string): void {
  if (scope.table === "settings") {
    db.prepare(
      `INSERT INTO settings (key, value, scope, version, created_at, updated_at)
       VALUES (?, ?, ?, 1, datetime('now'), datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, version = settings.version + 1,
         updated_at = excluded.updated_at, deprecated_at = NULL
       WHERE settings.scope = excluded.scope AND settings.user_id IS NULL`,
    ).run(key, value, USER_SCOPE);
    return;
  }
  const column = scope.table === "repo_settings" ? "repo_id" : "workspace_key";
  db.prepare(
    `INSERT INTO ${scope.table} (${column}, root_path, key, value)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(${column}, key) DO UPDATE SET value = excluded.value, root_path = excluded.root_path,
       version = ${scope.table}.version + 1, updated_at = datetime('now'), deprecated_at = NULL`,
  ).run(scope.id, scope.rootPath, key, value);
}

function deleteRow(db: Database.Database, scope: Scope, key: string): void {
  if (scope.table === "settings") {
    db.prepare("DELETE FROM settings WHERE key = ? AND scope = ? AND user_id IS NULL").run(key, USER_SCOPE);
    return;
  }
  const column = scope.table === "repo_settings" ? "repo_id" : "workspace_key";
  db.prepare(`DELETE FROM ${scope.table} WHERE ${column} = ? AND key = ?`).run(scope.id, key);
}

function layerRows(db: Database.Database, scope: Scope): Map<string, string> {
  const rows = new Map<string, string>();
  for (const row of selectRows(db, scope)) {
    if (row.key.startsWith(INTERNAL_ROW_PREFIX) && !isManagedRowKey(row.key)) continue;
    rows.set(row.key, row.value);
  }
  return rows;
}

function assemble(rows: Map<string, string>): StoredSettingsRead {
  const { doc, warnings } = rowsToDoc(rows);
  return { doc, exists: rows.size > 0, ...(warnings.length ? { warnings } : {}) };
}

function copyRead(read: StoredSettingsRead): StoredSettingsRead {
  return { ...read, doc: cloneSettingsDoc(read.doc), ...(read.warnings ? { warnings: [...read.warnings] } : {}) };
}

interface CacheEntry {
  db: Database.Database;
  read: StoredSettingsRead;
}

const cache = new Map<string, CacheEntry>();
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
  workspaceKeyLookup = () => null;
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
  if (cached && cached.db === db) return copyRead(cached.read);
  const read = assemble(layerRows(db, scope));
  cache.set(scope.cacheKey, { db, read });
  return copyRead(read);
}

/** One write session: every change commits atomically, then caches and listeners see it. */
export interface SettingsTransaction {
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
  const tx: SettingsTransaction = {
    readLayer: (ref) => assemble(layerRows(db, scopeFor(ref))),
    writeLayer(ref, doc) {
      const scope = scopeFor(ref);
      const current = layerRows(db, scope);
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
    },
  };
  const result = db.transaction(() => work(tx))();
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
  return result;
}

/** Replace a layer; null and undefined values delete their keys. */
export function writeSettingsLayer(ref: SettingsLayerRef, doc: RawSettingsDoc): RawSettingsDoc {
  return withSettingsTransaction((tx) => tx.writeLayer(ref, doc));
}

/** Bridge patch semantics: tables merge, arrays and scalars replace, null deletes. */
export function patchSettingsLayer(ref: SettingsLayerRef, patch: RawSettingsDoc): RawSettingsDoc {
  return withSettingsTransaction((tx) => tx.writeLayer(ref, applySettingsPatch(tx.readLayer(ref).doc, patch)));
}
