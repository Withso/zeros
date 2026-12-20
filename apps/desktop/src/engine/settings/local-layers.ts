import { lstatSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import path from "node:path";
import type Database from "better-sqlite3";
import { isZerosDbSealedForRuntimeHandoff, openZerosDb, zerosDbFile } from "../db/database";
import {
  applySettingsPatch,
  enablePendingSettingsReplay,
  readSettingsFile,
  repoLocalSettingsPath,
  repoSettingsPath,
  seedUserSettingsFromLegacyRoot,
  setPendingSettingsSetAsideListener,
  stageSettingsFileUpdate,
  userSettingsPath,
  type ReadSettingsResult,
} from "./files";
import {
  importAllRepoLocalSettings,
  importRepoLocalSettingsForRoot,
  importUserSettingsToml,
  importWorkspaceLocalSettings,
  withoutSecretSettings,
  type SettingsImportOutcome,
} from "./import";
import {
  ensureLocalSettingsIgnored,
  migrateWorkspaceSettings,
  PERSONAL_SETTINGS_VERSION,
  personalRepoRoot,
  personalWorkspaceRoot,
  readPersonalRepoSettings,
  readPersonalWorkspaceSettings,
  type PersonalSettingsPath,
} from "./personal-repo";
import {
  cloneSettingsDoc,
  settingsHeldUntilScreen,
  settingsHeldUntilScreenPatch,
  withSettingsHeldUntilScreen,
  type StoredSettingsLayer,
} from "./registry";
import { recordChangeNotApplied } from "./notices";
import { settingsSnapshotFrom, writeSettingsSnapshot, writeUnavailableSettingsSnapshot } from "./snapshot";
import { SCHEMA_URL_REPO, SCHEMA_URL_USER, SCHEMA_URL_WORKSPACE, type RawSettingsDoc } from "./schema";
import {
  readSettingsLayer,
  resolveWorkspaceSettingsKey,
  SECRET_VALUE_MARKER,
  withSettingsTransaction,
  type SettingsLayerRef,
} from "./store";

/**
 * This Mac, repository and workspace settings live in zeros.db. The TOML files are imported once and never
 * rewritten, except for the values zeros.db does not hold: MCP servers (`mcp.servers`, still read by the MCP
 * registry from these files) and literal `env` values, until they get their own stores, and settings that have no
 * screen in that layer yet (FILE_HELD_UNTIL_SCREEN in registry.ts, such as `design.style_builds`, or `scripts.setup`
 * in settings.toml), until they get one. Those stay in the file they were in, read live and written as before.
 */

export type LocalLayerName = "user" | "repo" | "repo-local" | "workspace-local";

/** The workspace layer of a main checkout is its repository layer, as it was when both were the same file. */
export function settingsLayerRef(layer: LocalLayerName, root?: string): SettingsLayerRef {
  if (layer === "user" || !root) return { layer: "user" };
  if (layer === "workspace-local") {
    const checkout = personalWorkspaceRoot(root);
    if (checkout !== personalRepoRoot(checkout)) return { layer: "workspace-local", checkout };
    return { layer: "repo-local", repoRoot: checkout };
  }
  return { layer: "repo-local", repoRoot: personalRepoRoot(root) };
}

/** Where a layer lives, reported as `settings.read`/`settings.write` `path`; unique per layer and scope. */
export function settingsLayerPath(ref: SettingsLayerRef): string {
  const db = zerosDbFile();
  switch (ref.layer) {
    case "user":
      return `${db}#user`;
    case "repo-local":
      return `${db}#repo-local:${ref.repoRoot}`;
    case "workspace-local":
      return `${db}#workspace-local:${ref.checkout}`;
  }
}

/** The folder a repository or workspace layer belongs to, for path-bearing validation. */
export function settingsLayerRoot(ref: SettingsLayerRef): string | undefined {
  return ref.layer === "repo-local" ? ref.repoRoot : ref.layer === "workspace-local" ? ref.checkout : undefined;
}

// ── One-time import, lazily per database and per repository or workspace ──

let importedDb: Database.Database | null = null;
/**
 * Scopes tried this process, with why a file was left out (tracked by Git, a symbolic link). An import that did not
 * complete (a malformed file, a missing folder, an error) keeps the signature of its inputs and is tried again once
 * they change; one that completed is not tried again until the next launch.
 */
const attempted = new Map<string, { ignored: string | null; retryUnless?: string }>();
/** settings.toml did not import (malformed, or the import failed): its signature then, tried again once it changes. */
let userImportRetry: string | null = null;

export function resetLocalSettingsLayersForTesting(): void {
  importedDb = null;
  attempted.clear();
  userImportRetry = null;
  publishedSnapshot = null;
  snapshotStale = false;
}

function logImportFailure(what: string, error: unknown): void {
  console.warn(`[Zeros] settings import (${what}) failed; it will retry when its file changes or at next launch:`, error instanceof Error ? error.message : String(error));
}

/**
 * Cheap identity of what an import reads; any change to a settings file (created, edited, replaced, removed) gives
 * another value. For `.git` only its kind counts: every Git command touches that folder.
 */
function inputsSignature(files: readonly string[]): string {
  return files
    .map((file) => {
      try {
        const info = lstatSync(file);
        if (path.basename(file) === ".git") return info.isDirectory() ? "dir" : info.isFile() ? "file" : "other";
        return `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code ?? "error";
      }
    })
    .join("|");
}

/** True when settings.toml is in zeros.db (or there was none to import). */
function importUserFile(): boolean {
  try {
    const outcome = importUserSettingsToml();
    if (outcome.status === "imported") console.log("[Zeros] imported settings.toml into the local database (one-time)");
    return outcome.status !== "malformed";
  } catch (error) {
    logImportFailure("user", error);
    return false;
  }
}

/** The first read of each database imports settings.toml (after the legacy-root seed); a sealed database imports nothing. */
function ensureUserImported(): boolean {
  if (isZerosDbSealedForRuntimeHandoff()) return false;
  let db: Database.Database;
  try {
    db = openZerosDb();
  } catch {
    return false;
  }
  if (db === importedDb) {
    const signature = userImportRetry === null ? null : inputsSignature([userSettingsPath()]);
    if (signature !== null && signature !== userImportRetry) {
      if (importUserFile()) {
        userImportRetry = null;
        // Electron was told settings are unavailable; give it the imported values now.
        publishSettingsSnapshot();
      } else userImportRetry = signature;
    } else if (snapshotStale && !publishing) publishSettingsSnapshot();
    return true;
  }
  importedDb = db;
  attempted.clear();
  // This is the engine: a save's pending file copy (the file was held) goes in place on the file's next read.
  enablePendingSettingsReplay();
  // A copy set aside because its file was edited first is offered back to the person once (D66).
  setPendingSettingsSetAsideListener(recordChangeNotApplied);
  seedUserSettingsFromLegacyRoot();
  const signature = inputsSignature([userSettingsPath()]);
  userImportRetry = importUserFile() ? null : signature;
  return true;
}

/** What a repository or checkout import reads: its Git metadata and both settings file names. */
function scopeInputs(folder: string): string[] {
  return [path.join(folder, ".git"), repoSettingsPath(folder), repoLocalSettingsPath(folder)];
}

/** A repository or checkout first read after the boot sweep imports its own file once (its marker row records it). */
function ensureScopeImported(ref: SettingsLayerRef): string | null {
  if (!ensureUserImported() || ref.layer === "user") return null;
  const folder = ref.layer === "repo-local" ? ref.repoRoot : ref.checkout;
  const key = ref.layer === "repo-local" ? `repo:${folder}` : `workspace:${folder}`;
  const previous = attempted.get(key);
  if (previous && (previous.retryUnless === undefined || previous.retryUnless === inputsSignature(scopeInputs(folder))))
    return previous.ignored;
  const signature = inputsSignature(scopeInputs(folder));
  let ignored: string | null = null;
  let complete = false;
  try {
    let outcome: SettingsImportOutcome;
    if (ref.layer === "repo-local") outcome = importRepoLocalSettingsForRoot(ref.repoRoot);
    else {
      const { key: workspaceKey, registered } = resolveWorkspaceSettingsKey(ref.checkout);
      outcome = importWorkspaceLocalSettings({
        workspaceKey,
        checkout: ref.checkout,
        ...(registered ? { workspaceId: workspaceKey } : {}),
      });
    }
    if (outcome.status === "adopted") {
      console.log(`[Zeros] repository settings moved from ${outcome.from} to ${folder}`);
      // The folder the rows left has none now: if it comes back, it must look for them again.
      attempted.delete(`repo:${outcome.from}`);
    }
    // A missing folder or Git metadata is not a problem with the file; anything else is reported as before.
    if (outcome.status === "deferred" && !/missing|has no \.git/.test(outcome.reason)) ignored = outcome.reason;
    complete = outcome.status !== "malformed" && outcome.status !== "deferred";
  } catch (error) {
    logImportFailure(ref.layer, error);
  }
  attempted.set(key, complete ? { ignored } : { ignored, retryUnless: signature });
  return ignored;
}

/** Boot: settings.toml, then every known repository and workspace, so archived ones keep their overrides. */
export function importLocalSettingsAtBoot(): void {
  if (!ensureUserImported()) return;
  try {
    const sweep = importAllRepoLocalSettings();
    if (sweep.status !== "already") {
      const imported = [...sweep.repositories, ...sweep.workspaces].filter(({ outcome }) => outcome.status === "imported").length;
      console.log(`[Zeros] imported ${imported} repository and workspace settings file(s) into the local database (${sweep.status})`);
    }
  } catch (error) {
    logImportFailure("repositories", error);
  }
}

// ── Values that stay in the TOML file ──

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof Date);
}

/** The part of a `layer` document zeros.db does not hold: `mcp.servers`, literal `env` values and settings without a screen there. */
export function fileHeldSettings(doc: RawSettingsDoc, layer: StoredSettingsLayer): RawSettingsDoc {
  const out: RawSettingsDoc = settingsHeldUntilScreen(doc, layer);
  if (isPlainObject(doc.mcp) && Object.hasOwn(doc.mcp, "servers") && doc.mcp.servers !== undefined && doc.mcp.servers !== null)
    out.mcp = { servers: cloneSettingsDoc({ v: doc.mcp.servers }).v };
  if (isPlainObject(doc.env)) {
    const literal = Object.entries(doc.env).filter(([, value]) => value !== null && value !== undefined && value !== SECRET_VALUE_MARKER);
    if (literal.length > 0) out.env = cloneSettingsDoc(Object.fromEntries(literal));
  }
  return out;
}

/**
 * Stored values win over a file's literal for the same env name. Settings without a screen come from the file alone;
 * a copy an earlier import put in zeros.db is ignored (the file it came from still has the value).
 */
function mergeFileHeld(stored: RawSettingsDoc, held: RawSettingsDoc, layer: StoredSettingsLayer): RawSettingsDoc {
  const out = withSettingsHeldUntilScreen(stored, held, layer);
  if (held.mcp) out.mcp = { ...(isPlainObject(out.mcp) ? out.mcp : {}), servers: (held.mcp as { servers: unknown }).servers };
  if (held.env) out.env = { ...(held.env as Record<string, unknown>), ...(isPlainObject(out.env) ? out.env : {}) };
  return out;
}

function readLayerFile(ref: SettingsLayerRef): ReadSettingsResult {
  switch (ref.layer) {
    case "user":
      return readSettingsFile(userSettingsPath());
    case "repo-local":
      return readPersonalRepoSettings(ref.repoRoot, false);
    case "workspace-local":
      return readPersonalWorkspaceSettings(ref.checkout, false);
  }
}

export interface LocalLayerRead extends ReadSettingsResult {
  /** The file still holding MCP servers, literal env values or settings without a screen could not be read. */
  fileError?: string;
  warnings?: string[];
}

export function readLocalLayer(ref: SettingsLayerRef): LocalLayerRead {
  const ignored = ensureScopeImported(ref);
  const stored = readSettingsLayer(ref);
  const read = readLayerFile(ref);
  const file = ignored && !read.error ? { ...read, error: ignored } : read;
  const held = file.error ? {} : fileHeldSettings(file.doc, ref.layer);
  const doc = mergeFileHeld(stored.doc, held, ref.layer);
  return {
    doc,
    exists: stored.exists || Object.keys(held).length > 0,
    ...(stored.error ? { error: stored.error } : {}),
    ...(file.error ? { fileError: file.error } : {}),
    ...(stored.warnings?.length ? { warnings: stored.warnings } : {}),
  };
}

/** The file a layer's file-held values are written to, created ignored and versioned like before. */
function prepareLayerFile(ref: SettingsLayerRef): { file: string; schemaUrl: string; marker?: RawSettingsDoc } {
  switch (ref.layer) {
    case "user":
      return { file: userSettingsPath(), schemaUrl: SCHEMA_URL_USER };
    case "repo-local": {
      ensureLocalSettingsIgnored(ref.repoRoot);
      // Only checked: the retired committed file's values are in zeros.db, not written back into this file, except the
      // settings without a screen it still supplies (see layerFileOwnDoc).
      const read = readPersonalRepoSettings(ref.repoRoot, false);
      if (read.error) throw new Error(read.error);
      return { file: repoLocalSettingsPath(ref.repoRoot), schemaUrl: SCHEMA_URL_REPO, marker: { settings_version: PERSONAL_SETTINGS_VERSION } };
    }
    case "workspace-local": {
      const file = migrateWorkspaceSettings(ref.checkout);
      ensureLocalSettingsIgnored(ref.checkout, `.zeros/${path.basename(file)}` as PersonalSettingsPath);
      return { file, schemaUrl: SCHEMA_URL_WORKSPACE, marker: { settings_version: PERSONAL_SETTINGS_VERSION } };
    }
  }
}

/**
 * What the file a write patches holds itself. An unversioned repository file is read with the retired committed
 * file's values beneath it; writing the version marker stops that, so the settings without a screen that committed
 * file supplies are compared against the file alone and written into it.
 */
function layerFileOwnDoc(ref: SettingsLayerRef, read: ReadSettingsResult): RawSettingsDoc {
  if (read.error) return {};
  if (ref.layer !== "repo-local") return read.doc;
  const own = readSettingsFile(repoLocalSettingsPath(ref.repoRoot));
  return own.error ? read.doc : own.doc;
}

/** Patch only what changed in the file's own MCP servers, literal env values and settings without a screen. */
function fileHeldPatch(currentFile: RawSettingsDoc, next: RawSettingsDoc, layer: StoredSettingsLayer): RawSettingsDoc | null {
  const before = fileHeldSettings(currentFile, layer);
  const after = fileHeldSettings(next, layer);
  const patch: RawSettingsDoc = settingsHeldUntilScreenPatch(before, after, layer) ?? {};
  const beforeServers = (before.mcp as { servers?: unknown } | undefined)?.servers;
  const afterServers = (after.mcp as { servers?: unknown } | undefined)?.servers;
  if (!isDeepStrictEqual(beforeServers, afterServers)) patch.mcp = { servers: afterServers ?? null };
  const beforeEnv = (before.env ?? {}) as Record<string, unknown>;
  const afterEnv = (after.env ?? {}) as Record<string, unknown>;
  const env: Record<string, unknown> = {};
  for (const name of Object.keys(beforeEnv)) if (!Object.hasOwn(afterEnv, name)) env[name] = null;
  for (const [name, value] of Object.entries(afterEnv)) if (!isDeepStrictEqual(beforeEnv[name], value)) env[name] = value;
  if (Object.keys(env).length > 0) patch.env = env;
  return Object.keys(patch).length > 0 ? patch : null;
}

/**
 * Replace a layer with `next`: zeros.db receives everything it holds, in one transaction; MCP servers, literal env
 * values and settings without a screen go to their file only when they changed. The file is written beside its target
 * inside the transaction (a failed write rolls the rows back) and renamed into place only after the commit, so a failed
 * commit leaves it as it was.
 */
export function replaceLocalLayer(ref: SettingsLayerRef, next: RawSettingsDoc): RawSettingsDoc {
  ensureScopeImported(ref);
  const file = readLayerFile(ref);
  const patch = fileHeldPatch(layerFileOwnDoc(ref, file), next, ref.layer);
  if (patch && file.error) throw new Error(`refusing to overwrite malformed settings file: ${file.error}`);
  const stored = withoutSecretSettings(next, ref.layer);
  withSettingsTransaction((tx) => {
    tx.writeLayer(ref, stored);
    if (!patch) return;
    const target = prepareLayerFile(ref);
    const staged = stageSettingsFileUpdate(target.file, { ...patch, ...(target.marker ?? {}) }, { schemaUrl: target.schemaUrl });
    tx.onRollback(staged.discard);
    tx.afterCommit(staged.commit);
  });
  // Electron reads this Mac's executable paths from the snapshot: the save is not done until it says what was saved.
  if (ref.layer === "user" && !openZerosDb().inTransaction && !publishSettingsSnapshot())
    throw new Error(
      "Settings were saved, but the copy of them Zeros uses to start sign-in could not be updated, so it may still use the previous program. Check that Zeros can write its data folder; it will retry.",
    );
  return readLocalLayer(ref).doc;
}

export function patchLocalLayer(ref: SettingsLayerRef, patch: RawSettingsDoc): RawSettingsDoc {
  const current = readLocalLayer(ref);
  if (current.error) throw new Error(current.error);
  return replaceLocalLayer(ref, applySettingsPatch(current.doc, patch));
}

/** What this process last wrote to the snapshot, so a commit that leaves it unchanged does not rewrite it. */
let publishedSnapshot: string | null = null;
/** The last publication failed: reads retry it, so recovery does not wait for another settings change. */
let snapshotStale = false;
let publishing = false;

function failSnapshotPublication(reason: string): false {
  if (!snapshotStale) console.warn(`[Zeros] could not publish the settings snapshot (${reason}); retrying on the next settings read`);
  snapshotStale = true;
  return false;
}

/** Publish what Electron's main process reads without opening zeros.db; false when it could not be published. */
export function publishSettingsSnapshot(): boolean {
  if (publishing) return !snapshotStale;
  publishing = true;
  try {
    const user = readLocalLayer({ layer: "user" });
    if (user.error) return failSnapshotPublication("settings are unavailable");
    // Before settings.toml is imported, zeros.db does not hold this Mac's choices: an empty snapshot would let
    // Electron pick the bundled executable instead of reporting the settings problem.
    const unavailable = userImportRetry !== null;
    const doc = unavailable ? null : settingsSnapshotFrom(user.doc);
    const content = JSON.stringify(doc);
    if (content !== publishedSnapshot) {
      if (doc === null) writeUnavailableSettingsSnapshot();
      else writeSettingsSnapshot(doc);
      publishedSnapshot = content;
    }
    if (snapshotStale) console.log("[Zeros] published the settings snapshot");
    snapshotStale = false;
    return true;
  } catch (error) {
    return failSnapshotPublication((error as NodeJS.ErrnoException | null)?.code ?? "error");
  } finally {
    publishing = false;
  }
}
