import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { openZerosDb } from "../db/database";
import { moveMcpRepository } from "../db/mcp-servers";
import { readSettingsFile, repoLocalSettingsPath, userSettingsPath } from "./files";
import { recordMcpServerRemoved } from "./notices";
import {
  assertRegularSettingsPath,
  isPersonalSettingsFileTracked,
  personalRepoRoot,
  personalWorkspaceRoot,
  readPersonalRepoSettings,
  readPersonalWorkspaceSettings,
  workspaceSettingsPath,
  type PersonalSettingsPath,
} from "./personal-repo";
import { cloneSettingsDoc, NOT_STORED_TOP_LEVEL_KEYS, withoutSettingsHeldUntilScreen, type StoredSettingsLayer } from "./registry";
import type { RawSettingsDoc } from "./schema";
import { SECRET_VALUE_MARKER, withSettingsTransaction, type SettingsLayerRef, type SettingsTransaction } from "./store";
import { workspaceSettingsBackupPath } from "./workspace-settings-backup";

export const USER_SETTINGS_IMPORT_FLAG = "settings_toml_import_complete";
export const REPO_LOCAL_SETTINGS_IMPORT_FLAG = "repo_local_settings_import_complete";
/** Per repository or workspace: once set, this import never reads its file again, so a key deleted in the app is not refilled. */
export const SCOPE_IMPORTED_MARKER = "_imported";

export type SettingsImportOutcome =
  | { status: "imported"; source: string }
  /** The settings of the moved folder this one replaces were taken over instead of importing. */
  | { status: "adopted"; from: string }
  | { status: "empty" }
  | { status: "already" }
  | { status: "malformed"; source: string; error: string }
  | { status: "deferred"; reason: string };

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof Date);
}

/** Fill only what the database lacks; tables merge, every existing value wins. */
export function fillMissingSettings(current: RawSettingsDoc, incoming: RawSettingsDoc, basePath = ""): RawSettingsDoc {
  const out = cloneSettingsDoc(current);
  const source = cloneSettingsDoc(incoming);
  if (basePath === "design" && (Object.hasOwn(out, "directory") || Object.hasOwn(out, "directory_id"))) {
    // Path and stable ID are one selection; mixing them would select a different folder.
    delete source.directory;
    delete source.directory_id;
  }
  for (const [key, value] of Object.entries(source)) {
    if (!Object.hasOwn(out, key)) {
      out[key] = value;
      continue;
    }
    if (isPlainObject(out[key]) && isPlainObject(value))
      out[key] = fillMissingSettings(out[key], value, basePath ? `${basePath}.${key}` : key);
  }
  return out;
}

/**
 * Secrets never enter zeros.db. MCP servers carry literal env and header values and move to their own tables later,
 * and the env vault lives in the app's Keychain, which the engine cannot write; so this import leaves `mcp.servers`
 * and literal `env` values in their files (read-only here) for that later import, and copies only vault markers.
 * Settings that have no screen in `layer` yet (FILE_HELD_UNTIL_SCREEN) stay in its file too, edited there until they get one.
 */
export function withoutSecretSettings(doc: RawSettingsDoc, layer: StoredSettingsLayer): RawSettingsDoc {
  const out = withoutSettingsHeldUntilScreen(doc, layer);
  if (isPlainObject(out.mcp) && Object.hasOwn(out.mcp, "servers")) {
    delete out.mcp.servers;
    if (Object.keys(out.mcp).length === 0) delete out.mcp;
  }
  if (Object.hasOwn(out, "env")) {
    const markers = isPlainObject(out.env)
      ? Object.fromEntries(Object.entries(out.env).filter(([, value]) => value === SECRET_VALUE_MARKER))
      : {};
    if (Object.keys(markers).length > 0) out.env = markers;
    else delete out.env;
  }
  return out;
}

interface PreparedImport {
  ref: SettingsLayerRef;
  outcome: SettingsImportOutcome;
  doc?: RawSettingsDoc;
  /** Repository files: what the import would store, hashed, recorded in the marker to recognise the file after a move. */
  digest?: string;
}

/** Hash of the values a repository import stores (never the MCP servers, literal env values or settings without a screen a file keeps,
 *  nor file bookkeeping such as `$schema`, which a later file save adds without changing a stored value). */
function importDigest(doc: RawSettingsDoc): string {
  const stored = withoutSecretSettings(doc, "repo-local");
  for (const key of NOT_STORED_TOP_LEVEL_KEYS) delete stored[key];
  return createHash("sha256").update(JSON.stringify(stored)).digest("hex");
}

function markerDigest(marker: string | null): string | null {
  if (marker === null) return null;
  try {
    const parsed = JSON.parse(marker) as { digest?: unknown } | null;
    return typeof parsed?.digest === "string" ? parsed.digest : null;
  } catch {
    return null;
  }
}

function applyPrepared(tx: SettingsTransaction, prepared: PreparedImport): SettingsImportOutcome {
  const { ref, outcome } = prepared;
  if (outcome.status !== "imported" && outcome.status !== "empty") return outcome;
  if (tx.getMarker(ref, SCOPE_IMPORTED_MARKER) !== null) return { status: "already" };
  // A moved folder's settings are taken over only when its own file has nothing to import, or is the very file the
  // old folder imported (carried along unchanged); a file with other values is a new override and imports instead.
  const { digest } = prepared;
  if (ref.layer === "repo-local" && (outcome.status === "empty" || digest !== undefined)) {
    const adopted = tx.adoptMovedRepoSettings(
      ref,
      outcome.status === "empty" ? undefined : (from) => markerDigest(tx.getMarker(from, SCOPE_IMPORTED_MARKER)) === digest,
    );
    if (adopted) {
      // Same transaction: the folder's This computer MCP servers move with its settings, or neither does.
      const { removed } = moveMcpRepository(adopted.fromId, adopted.toId);
      if (removed.length > 0) {
        console.log(
          `[Zeros] removed ${removed.length} moved MCP server(s) whose name the folder already used (kept as removed; mcp.restoreServer brings one back under another name): ${removed.map((row) => row.name).join(", ")}`,
        );
        // D63: told once, with Undo, only after the move commits.
        const folder = ref.repoRoot;
        tx.afterCommit(() => {
          for (const row of removed) recordMcpServerRemoved(folder, row);
        });
      }
      return { status: "adopted", from: adopted.from };
    }
  }
  const doc = prepared.doc ? withoutSecretSettings(prepared.doc, ref.layer) : {};
  if (Object.keys(doc).length > 0) tx.writeLayer(ref, fillMissingSettings(tx.readLayer(ref).doc, doc));
  tx.setMarker(
    ref,
    SCOPE_IMPORTED_MARKER,
    JSON.stringify(outcome.status === "imported" ? { source: outcome.source, ...(prepared.digest ? { digest: prepared.digest } : {}) } : {}),
  );
  return outcome;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Electron's main process owns these and copies them itself (electron/github-settings-store.ts). */
function withoutElectronOwnedSettings(doc: RawSettingsDoc): RawSettingsDoc {
  if (!Object.hasOwn(doc, "github")) return doc;
  const out = cloneSettingsDoc(doc);
  delete out.github;
  return out;
}

/** One-time fill of the user layer from settings.toml. The file is only read; a malformed file leaves the flag unset so a fixed file imports later. */
export function importUserSettingsToml(file = userSettingsPath()): SettingsImportOutcome {
  const read = readSettingsFile(file);
  return withSettingsTransaction((tx) => {
    if (tx.getFlag(USER_SETTINGS_IMPORT_FLAG) !== null) return { status: "already" };
    if (read.error) return { status: "malformed", source: file, error: read.error };
    if (read.exists)
      tx.writeLayer(
        { layer: "user" },
        fillMissingSettings(tx.readLayer({ layer: "user" }).doc, withoutSecretSettings(withoutElectronOwnedSettings(read.doc), "user")),
      );
    tx.setFlag(USER_SETTINGS_IMPORT_FLAG, "1");
    return read.exists ? { status: "imported", source: file } : { status: "empty" };
  });
}

function hasMarker(ref: SettingsLayerRef): boolean {
  return withSettingsTransaction((tx) => tx.getMarker(ref, SCOPE_IMPORTED_MARKER) !== null);
}

/** Reads the same inputs the resolver reads today, including the retired committed file it folds in, without writing anything back. */
function prepareRepoLocal(root: string): PreparedImport {
  const main = personalRepoRoot(root);
  const ref: SettingsLayerRef = { layer: "repo-local", repoRoot: main };
  if (!existsSync(main)) return { ref, outcome: { status: "deferred", reason: "folder is missing" } };
  const file = repoLocalSettingsPath(main);
  try {
    assertRegularSettingsPath(main);
  } catch (error) {
    return { ref, outcome: { status: "deferred", reason: errorText(error) } };
  }
  try {
    // Today a tracked personal file makes the resolver ignore the layer; it is not personal state to import.
    if (existsSync(file) && isPersonalSettingsFileTracked(main))
      return { ref, outcome: { status: "deferred", reason: ".zeros/settings.local.toml is tracked by Git" } };
  } catch (error) {
    return { ref, outcome: { status: "deferred", reason: errorText(error) } };
  }
  const read = readPersonalRepoSettings(main, false);
  if (read.error) return { ref, outcome: { status: "malformed", source: file, error: read.error } };
  if (Object.keys(read.doc).length === 0) return { ref, outcome: { status: "empty" } };
  return { ref, doc: read.doc, digest: importDigest(read.doc), outcome: { status: "imported", source: file } };
}

export interface WorkspaceImportTarget {
  /** workspaces.id, or the store's path key for an unregistered checkout. */
  workspaceKey: string;
  checkout: string;
  /** Archived workspaces keep their overrides only in the archive backup. */
  archived?: boolean;
  /** Registered workspaces whose checkout is gone may have an archive backup. */
  workspaceId?: string;
}

function prepareBackup(ref: SettingsLayerRef, backup: string): PreparedImport {
  const read = readSettingsFile(backup);
  if (read.error) return { ref, outcome: { status: "malformed", source: backup, error: read.error } };
  if (Object.keys(read.doc).length === 0) return { ref, outcome: { status: "empty" } };
  return { ref, doc: read.doc, outcome: { status: "imported", source: backup } };
}

function prepareWorkspace(target: WorkspaceImportTarget): PreparedImport {
  const backupPath = target.workspaceId ? workspaceSettingsBackupPath(target.workspaceId) : null;
  const backup = backupPath && existsSync(backupPath) ? backupPath : null;
  // A folder left behind without its own .git would resolve to an enclosing checkout, often the main one.
  const ownCheckout = existsSync(path.join(target.checkout, ".git"));
  const checkout = ownCheckout ? personalWorkspaceRoot(target.checkout) : target.checkout;
  const ref: SettingsLayerRef = { layer: "workspace-local", checkout, workspaceKey: target.workspaceKey };
  // Archiving copies the overrides into the backup, which stays authoritative until a restore republishes it.
  if (target.archived && backup) return prepareBackup(ref, backup);
  if (ownCheckout) {
    // The main checkout's personal file is the repository layer, imported separately.
    if (checkout === personalRepoRoot(checkout)) return { ref, outcome: { status: "empty" } };
    let file: string;
    try {
      for (const relative of [".zeros/settings.toml", ".zeros/settings.local.toml"] as const)
        assertRegularSettingsPath(checkout, relative);
      file = workspaceSettingsPath(checkout);
      if (existsSync(file) && isPersonalSettingsFileTracked(checkout, path.relative(checkout, file) as PersonalSettingsPath))
        return { ref, outcome: { status: "deferred", reason: `${path.relative(checkout, file)} is tracked by Git` } };
    } catch (error) {
      return { ref, outcome: { status: "deferred", reason: errorText(error) } };
    }
    const read = readPersonalWorkspaceSettings(checkout, false);
    if (read.error) return { ref, outcome: { status: "malformed", source: file, error: read.error } };
    if (Object.keys(read.doc).length === 0) return { ref, outcome: { status: "empty" } };
    return { ref, doc: read.doc, outcome: { status: "imported", source: file } };
  }
  if (backup) return prepareBackup(ref, backup);
  if (target.archived) return { ref, outcome: { status: "empty" } };
  return { ref, outcome: { status: "deferred", reason: existsSync(target.checkout) ? "checkout has no .git" : "checkout is missing" } };
}

/**
 * Lazy entry point for a repository first opened after the sweep: imports its personal file once, or takes over a
 * moved folder's settings. Once imported, it records the folder's current remote identity for a later move.
 */
export function importRepoLocalSettingsForRoot(root: string): SettingsImportOutcome {
  const main = personalRepoRoot(root);
  const ref: SettingsLayerRef = { layer: "repo-local", repoRoot: main };
  if (hasMarker(ref)) {
    if (existsSync(main)) withSettingsTransaction((tx) => tx.refreshRepoIdentity(ref));
    return { status: "already" };
  }
  const prepared = prepareRepoLocal(main);
  return withSettingsTransaction((tx) => applyPrepared(tx, prepared));
}

/** Lazy entry point for one workspace checkout. */
export function importWorkspaceLocalSettings(target: WorkspaceImportTarget): SettingsImportOutcome {
  const ref: SettingsLayerRef = { layer: "workspace-local", checkout: target.checkout, workspaceKey: target.workspaceKey };
  if (hasMarker(ref)) return { status: "already" };
  const prepared = prepareWorkspace(target);
  return withSettingsTransaction((tx) => applyPrepared(tx, prepared));
}

export interface SettingsImportSweep {
  status: "complete" | "incomplete" | "already";
  repositories: Array<{ root: string; outcome: SettingsImportOutcome }>;
  workspaces: Array<{ workspaceKey: string; outcome: SettingsImportOutcome }>;
}

interface WorkspaceRow {
  id: string;
  repo_root: string | null;
  path: string | null;
  placement: string | null;
  archived_at: number | null;
}

/** Every repository and workspace this Mac knows, including hidden repositories and archived workspaces, so no override is left behind. */
function knownTargets(): { roots: string[]; workspaces: WorkspaceImportTarget[] } {
  const db = openZerosDb();
  const repoRoots = (db.prepare("SELECT root_path FROM repos WHERE root_path IS NOT NULL AND root_path <> ''").all() as Array<{
    root_path: string;
  }>).map((row) => row.root_path);
  const rows = db
    .prepare("SELECT id, repo_root, path, placement, archived_at FROM workspaces")
    .all() as WorkspaceRow[];
  // Cloud checkouts live in a VM; their settings never came from this Mac's files.
  const local = rows.filter((row) => row.placement !== "cloud");
  const roots = new Set<string>();
  // After an interrupted repository move, Git may already point at the new
  // folder. Importing it through the worktree would claim its settings before
  // the project transaction can move them. Explicitly added roots still count.
  const checkouts = local.flatMap(row => row.repo_root && !existsSync(row.repo_root)
    ? [row.repo_root] : [row.repo_root, row.path]);
  for (const root of [...repoRoots, ...checkouts]) {
    if (root) roots.add(personalRepoRoot(root));
  }
  const workspaces = local
    .filter((row): row is WorkspaceRow & { path: string } => Boolean(row.path))
    .map((row) => ({
      workspaceKey: row.id,
      checkout: row.path,
      workspaceId: row.id,
      archived: row.archived_at !== null,
    }));
  return { roots: [...roots], workspaces };
}

/** One-time import of every known repository and workspace file. Files are read before the transaction (Git probes); rows, markers and the flag commit together. A malformed file leaves the flag unset; deferred ones import lazily when opened. */
export function importAllRepoLocalSettings(): SettingsImportSweep {
  const done = withSettingsTransaction((tx) => tx.getFlag(REPO_LOCAL_SETTINGS_IMPORT_FLAG) !== null);
  if (done) return { status: "already", repositories: [], workspaces: [] };
  const targets = knownTargets();
  const repositories = targets.roots
    .filter((root) => !hasMarker({ layer: "repo-local", repoRoot: root }))
    .map((root) => ({ root, prepared: prepareRepoLocal(root) }));
  const workspaces = targets.workspaces
    .filter((target) => !hasMarker({ layer: "workspace-local", checkout: target.checkout, workspaceKey: target.workspaceKey }))
    .map((target) => ({ workspaceKey: target.workspaceKey, prepared: prepareWorkspace(target) }));
  return withSettingsTransaction((tx) => {
    const repoOutcomes = repositories.map(({ root, prepared }) => ({ root, outcome: applyPrepared(tx, prepared) }));
    const workspaceOutcomes = workspaces.map(({ workspaceKey, prepared }) => ({
      workspaceKey,
      outcome: applyPrepared(tx, prepared),
    }));
    const complete = [...repoOutcomes, ...workspaceOutcomes].every(({ outcome }) => outcome.status !== "malformed");
    if (complete) tx.setFlag(REPO_LOCAL_SETTINGS_IMPORT_FLAG, "1");
    return { status: complete ? "complete" : "incomplete", repositories: repoOutcomes, workspaces: workspaceOutcomes };
  });
}
