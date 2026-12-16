import { randomUUID } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { openZerosDb } from "../db/database";
import { freeMcpServerName, getMcpServer } from "../db/mcp-servers";
import { readSetAsideSettingsChange, updateSettingsFile, type SetAsideSettingsChange } from "./files";
import type { McpImportReport } from "./mcp-import";
import type { RawSettingsDoc } from "./schema";

/**
 * Things Zeros did to a person's settings files that it tells them about once: a change it could not apply because
 * the file was edited first (D66), keys the MCP import moved to secure storage (D68), the servers it moved into
 * This computer (D11), worktree-only choices that now apply to their repository (D60), and a moved folder's server
 * removed because the folder already had one by that name (D63). Each waits in zeros.db (device-local rows) until a
 * window shows it, so one recorded at boot or while no window is open is not lost.
 */

export type SettingsNoticeKind =
  | "change-not-applied"
  | "mcp-keys-moved"
  | "mcp-servers-moved"
  | "mcp-worktree-choices"
  | "mcp-server-removed";

const KINDS: ReadonlySet<string> = new Set<SettingsNoticeKind>([
  "change-not-applied",
  "mcp-keys-moved",
  "mcp-servers-moved",
  "mcp-worktree-choices",
  "mcp-server-removed",
]);

/** What a window shows. Values are never included: only setting names and the file they belong to. */
export interface SettingsNotice {
  id: string;
  kind: SettingsNoticeKind;
  /** The settings file, absolute. mcp-worktree-choices and mcp-server-removed: the repository's main checkout. */
  file: string;
  /** The file for display, with the home folder as `~`. */
  fileLabel: string;
  /** change-not-applied: the first setting Zeros changed, as written in the file (`scripts.setup`, `env.API_KEY`). */
  setting?: string;
  /** change-not-applied: how many other settings the change held. */
  more?: number;
  /** mcp-servers-moved: how many servers moved to This computer. */
  count?: number;
  /** mcp-worktree-choices: the servers whose worktree-only choice now applies to the repository, sorted. */
  servers?: string[];
  /** mcp-server-removed: the removed server, its name, and a free name Undo restores it under. */
  serverId?: string;
  server?: string;
  restoreAs?: string;
}

interface StoredNotice {
  kind: SettingsNoticeKind;
  file: string;
  /** change-not-applied: the set-aside copy in the Zeros data folder, which holds the change itself. */
  copy?: string;
  setting?: string;
  more?: number;
  count?: number;
  servers?: string[];
  serverId?: string;
  server?: string;
  createdAt: string;
  shownAt?: string;
}

const KEY_PREFIX = "settings_notice:";
/** Shown notices are kept so their action still works; the oldest go once there are more than this. */
const MAX_NOTICES = 20;

const listeners = new Set<() => void>();

/** The engine broadcasts each change so open windows show new notices without polling. */
export function onSettingsNoticesChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function notifyChanged(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // A window that cannot be told reads the notices when it next connects.
    }
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Top-level keys that are bookkeeping, not a setting a person chose. */
const NOT_SETTINGS = new Set(["$schema", "settings_version"]);

/** The settings a change holds, as their dotted names in the file: a table's own keys, one level down. */
export function settingsChangeNames(change: RawSettingsDoc): string[] {
  const names: string[] = [];
  for (const [key, value] of Object.entries(change)) {
    if (NOT_SETTINGS.has(key)) continue;
    if (isPlainObject(value) && Object.keys(value).length > 0) for (const sub of Object.keys(value)) names.push(`${key}.${sub}`);
    else names.push(key);
  }
  return names;
}

function fileLabel(file: string): string {
  const home = homedir();
  return home && file.startsWith(`${home}${path.sep}`) ? `~${file.slice(home.length)}` : file;
}

function parseStored(value: string): StoredNotice | null {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!isPlainObject(parsed)) return null;
    if (typeof parsed.kind !== "string" || !KINDS.has(parsed.kind)) return null;
    if (typeof parsed.file !== "string" || typeof parsed.createdAt !== "string") return null;
    return parsed as unknown as StoredNotice;
  } catch {
    return null;
  }
}

function readAll(): Array<{ id: string; notice: StoredNotice }> {
  const rows = openZerosDb()
    .prepare("SELECT key, value FROM settings WHERE scope = 'local' AND key GLOB ?")
    .all(`${KEY_PREFIX}*`) as Array<{ key: string; value: string }>;
  const out: Array<{ id: string; notice: StoredNotice }> = [];
  for (const row of rows) {
    const notice = parseStored(row.value);
    if (notice) out.push({ id: row.key.slice(KEY_PREFIX.length), notice });
  }
  return out.sort((a, b) => (a.notice.createdAt < b.notice.createdAt ? -1 : a.notice.createdAt > b.notice.createdAt ? 1 : 0));
}

function readOne(id: string): StoredNotice | null {
  const row = openZerosDb().prepare("SELECT value FROM settings WHERE key = ? AND scope = 'local'").get(`${KEY_PREFIX}${id}`) as
    | { value: string }
    | undefined;
  return row ? parseStored(row.value) : null;
}

function writeOne(id: string, notice: StoredNotice): void {
  openZerosDb()
    .prepare(
      `INSERT INTO settings (key, value, scope, version, created_at, updated_at)
       VALUES (?, ?, 'local', 1, datetime('now'), datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, version = settings.version + 1, updated_at = excluded.updated_at
       WHERE settings.scope = 'local'`,
    )
    .run(`${KEY_PREFIX}${id}`, JSON.stringify(notice));
}

function deleteOne(id: string): void {
  openZerosDb().prepare("DELETE FROM settings WHERE key = ? AND scope = 'local'").run(`${KEY_PREFIX}${id}`);
}

function record(notice: Omit<StoredNotice, "createdAt">): string {
  const id = randomUUID();
  writeOne(id, { ...notice, createdAt: new Date().toISOString() });
  const all = readAll();
  // Shown ones go first, oldest first; one not yet shown goes only when nothing else can.
  const removable = [...all.filter(({ notice: n }) => n.shownAt), ...all.filter(({ notice: n }) => !n.shownAt)];
  for (const { id: old } of removable.slice(0, Math.max(0, all.length - MAX_NOTICES))) deleteOne(old);
  notifyChanged();
  return id;
}

/** Records outside any open database transaction, so the notice neither rolls back with it nor waits on it. */
function recordOutsideTransaction(write: () => void, what: string): void {
  const run = () => {
    try {
      write();
    } catch (error) {
      console.warn(`[Zeros] could not record ${what}:`, error instanceof Error ? error.message : String(error));
    }
  };
  if (openZerosDb().inTransaction) setImmediate(run);
  else run();
}

/** A save's copy was set aside because the file was edited first: tell the person once, and offer the change. */
export function recordChangeNotApplied(setAside: SetAsideSettingsChange): void {
  const names = settingsChangeNames(setAside.change);
  if (names.length === 0) return;
  // A read inside a settings transaction sets the copy aside; the notice must not roll back with that transaction.
  recordOutsideTransaction(
    () => record({ kind: "change-not-applied", file: setAside.file, copy: setAside.copy, setting: names[0]!, more: names.length - 1 }),
    "a settings change that was not applied",
  );
}

/** The MCP import moved keys typed into `file` to secure storage. The import commits once, so this is recorded once. */
export function recordMcpKeysMoved(file: string): void {
  record({ kind: "mcp-keys-moved", file });
}

/**
 * What the one-time MCP import tells the person, recorded once (the import commits once, and only that run reports
 * these): the servers it moved to This computer (D11), the keys it moved out of a settings file (D68), and per
 * repository the worktree-only choices that now apply to the whole repository (D60). Names only, never values.
 */
export function recordMcpImportNotices(
  report: Pick<McpImportReport, "servers" | "movedKeyFiles" | "repositoryNotices">,
  settingsFile: string,
): void {
  const notices: Array<Omit<StoredNotice, "createdAt">> = [];
  if (report.servers > 0) notices.push({ kind: "mcp-servers-moved", file: settingsFile, count: report.servers });
  // D68: the keys stay typed in the person's file, which Zeros never edits; tell them once that they may delete them.
  const movedFrom = report.movedKeyFiles[0];
  if (movedFrom) notices.push({ kind: "mcp-keys-moved", file: movedFrom });
  for (const { root, servers } of report.repositoryNotices)
    if (servers.length > 0) notices.push({ kind: "mcp-worktree-choices", file: root, servers: [...servers] });
  for (const notice of notices) recordOutsideTransaction(() => record(notice), `the MCP import notice ${notice.kind}`);
}

/**
 * D63: a moved repository folder brought a server the folder already had by name; the moved one was removed (kept
 * removed for the restore window). Recorded once the move commits, so a rolled-back move tells nothing.
 */
export function recordMcpServerRemoved(repoRoot: string, server: { id: string; name: string }): void {
  recordOutsideTransaction(
    () => record({ kind: "mcp-server-removed", file: repoRoot, serverId: server.id, server: server.name }),
    "a moved MCP server that was removed",
  );
}

function listed(id: string, notice: StoredNotice): SettingsNotice | null {
  const base = { id, kind: notice.kind, file: notice.file, fileLabel: fileLabel(notice.file) };
  switch (notice.kind) {
    case "change-not-applied":
      return { ...base, setting: notice.setting ?? "", more: notice.more ?? 0 };
    case "mcp-servers-moved":
      return typeof notice.count === "number" && notice.count > 0 ? { ...base, count: notice.count } : null;
    case "mcp-worktree-choices":
      return Array.isArray(notice.servers) && notice.servers.length > 0 ? { ...base, servers: notice.servers } : null;
    case "mcp-server-removed": {
      // Undo needs the server still removed; one restored or gone meanwhile has nothing left to tell.
      const row = notice.serverId ? getMcpServer(notice.serverId, { includeDeleted: true }) : null;
      if (!row || row.deletedAt === null) return null;
      return {
        ...base,
        serverId: row.id,
        server: notice.server ?? row.name,
        restoreAs: freeMcpServerName(row.name, row.repoId, row.id),
      };
    }
    default:
      return base;
  }
}

/** Notices no window has shown yet, oldest first. */
export function listSettingsNotices(): SettingsNotice[] {
  const out: SettingsNotice[] = [];
  for (const { id, notice } of readAll()) {
    if (notice.shownAt) continue;
    const item = listed(id, notice);
    if (item) out.push(item);
    else deleteOne(id);
  }
  return out;
}

/** A window showed the notice: it is not shown again. Its action keeps working until it is used or pruned. */
export function markSettingsNoticeShown(id: string): void {
  const notice = readOne(id);
  if (!notice || notice.shownAt) return;
  writeOne(id, { ...notice, shownAt: new Date().toISOString() });
  notifyChanged();
}

export class SettingsNoticeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SettingsNoticeError";
  }
}

/**
 * "Use Zeros' change": apply the set-aside change on top of the file as it is now, so edits to other settings stay.
 * The copy is removed once the change is in the file.
 */
export function applySettingsNoticeChange(id: string): void {
  const notice = readOne(id);
  if (!notice || notice.kind !== "change-not-applied" || !notice.copy)
    throw new SettingsNoticeError("This change is no longer available.");
  const change = readSetAsideSettingsChange(notice.copy);
  if (!change) {
    deleteOne(id);
    notifyChanged();
    throw new SettingsNoticeError("This change is no longer available.");
  }
  // A removed checkout is not recreated for its settings.
  if (!existsSync(path.dirname(notice.file))) throw new SettingsNoticeError("The settings file’s folder no longer exists.");
  try {
    updateSettingsFile(notice.file, change);
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    throw new SettingsNoticeError(
      message.startsWith("refusing to overwrite malformed")
        ? "The settings file isn’t valid TOML. Fix it, then try again."
        : "Couldn’t write the settings file. Close any program using it, then try again.",
    );
  }
  try {
    rmSync(notice.copy, { force: true });
  } catch {
    // The change is in the file; a copy left behind is never applied on its own.
  }
  deleteOne(id);
  notifyChanged();
}
