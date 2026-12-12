import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { zerosDataDir } from "../src/engine/db/paths";
import { readBoundedUtf8FileSync } from "../src/engine/files/bounded-read-sync";
import {
  managedSettingsPath,
  readSettingsFile,
  seedUserSettingsFromLegacyRoot,
  userSettingsPath,
} from "../src/engine/settings/files";
import { resolveSettings } from "../src/engine/settings/resolve";

/**
 * This Mac's GitHub choices (`github.auth_method`, `disconnected_at`, `agent_credentials`). Only the main process
 * uses them, before the engine starts and while it is down, and it never opens zeros.db; so they live in a file it
 * owns. They are copied once from settings.toml, which is only read. Managed policy still overrides them.
 */

export const GITHUB_SETTINGS_FILE = "github-settings.json";
const KEYS = ["auth_method", "disconnected_at", "agent_credentials"] as const;
type GithubSettingKey = (typeof KEYS)[number];
export type GithubSettings = Partial<Record<GithubSettingKey, string>>;

interface StoredFile {
  version: 1;
  /** Set once settings.toml was copied in; later reads never look at it again. */
  imported: boolean;
  github: GithubSettings;
  /** Choices removed while the copy was still waiting (a malformed settings.toml); the copy leaves them out. */
  cleared?: GithubSettingKey[];
}

export function githubSettingsPath(dataDir = zerosDataDir()): string {
  return path.join(dataDir, GITHUB_SETTINGS_FILE);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function pick(table: unknown): GithubSettings {
  const out: GithubSettings = {};
  if (!isPlainObject(table)) return out;
  for (const key of KEYS) if (typeof table[key] === "string") out[key] = table[key];
  return out;
}

class UnrecognizedGithubSettingsError extends Error {}
class OversizedGithubSettingsError extends Error {}

/** The most this file may hold. Writes keep to it too, so nothing is saved that a later read would refuse. */
const MAX_FILE_BYTES = 64 * 1024;

/** The choices could not be read and none were read before: callers must not treat that as "nothing chosen". */
export class GithubSettingsUnreadableError extends Error {
  constructor(category: string) {
    super(`This Mac's GitHub settings could not be read (${category})`);
    this.name = "GithubSettingsUnreadableError";
  }
}

function readStored(file: string): StoredFile | null {
  let text: string;
  try {
    text = readBoundedUtf8FileSync(file, MAX_FILE_BYTES, { noFollow: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
  const parsed = JSON.parse(text) as unknown;
  // A wrong shape is unreadable, not "no choices": reading it as none would drop a `disconnected_at`.
  const github = isPlainObject(parsed) ? parsed.github : undefined;
  if (
    !isPlainObject(parsed) ||
    parsed.version !== 1 ||
    typeof parsed.imported !== "boolean" ||
    !isPlainObject(github) ||
    KEYS.some((key) => github[key] !== undefined && typeof github[key] !== "string") ||
    (parsed.cleared !== undefined && !Array.isArray(parsed.cleared))
  ) {
    throw new UnrecognizedGithubSettingsError();
  }
  const cleared = Array.isArray(parsed.cleared)
    ? KEYS.filter((key) => (parsed.cleared as unknown[]).includes(key))
    : [];
  return {
    version: 1,
    imported: parsed.imported,
    github: pick(github),
    ...(cleared.length > 0 ? { cleared } : {}),
  };
}

function writeStored(file: string, stored: StoredFile): void {
  const text = `${JSON.stringify(stored)}\n`;
  if (Buffer.byteLength(text, "utf8") > MAX_FILE_BYTES) throw new OversizedGithubSettingsError();
  mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, text, { mode: 0o600 });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
  lastConfirmed = stored;
}

const LOGGED_ERROR_CODES = new Set(["EACCES", "EPERM", "ELOOP", "EISDIR", "EINVAL", "EIO", "EBUSY", "EMFILE", "ENFILE", "ENOSPC", "EROFS"]);

/** A closed category for logs: parser and file errors can carry the file's own text. */
function failureCategory(error: unknown): string {
  if (error instanceof SyntaxError) return "not valid JSON";
  if (error instanceof UnrecognizedGithubSettingsError) return "unrecognized format";
  if (error instanceof OversizedGithubSettingsError) return "too large";
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" && LOGGED_ERROR_CODES.has(code) ? code : "unreadable";
}

/** settings.toml is copied once; a malformed file is retried at the next launch rather than recorded as empty. */
let importAttempted = false;
/** The choices copied from settings.toml when saving the copy failed: reads keep them, and each read saves again. */
let unsavedImport: GithubSettings | null = null;
/** The choices this process last read or wrote: a later unreadable file falls back to them, not to no choices. */
let lastConfirmed: StoredFile | null = null;
/** Failures already logged; each is logged once until it recovers. */
const loggedFailures = new Set<"save" | "read">();

export function resetGithubSettingsStoreForTesting(): void {
  importAttempted = false;
  unsavedImport = null;
  lastConfirmed = null;
  loggedFailures.clear();
}

function logFailureOnce(kind: "save" | "read", line: string): void {
  if (loggedFailures.has(kind)) return;
  loggedFailures.add(kind);
  console.warn(line);
}

/** Choices made in this file before the copy win over the older file's, and choices removed meanwhile stay removed. */
function completeImport(file: string, stored: StoredFile, copied: GithubSettings): StoredFile {
  const cleared = new Set(stored.cleared ?? []);
  const kept: GithubSettings = {};
  for (const key of KEYS) if (copied[key] !== undefined && !cleared.has(key)) kept[key] = copied[key];
  const next: StoredFile = { version: 1, imported: true, github: { ...kept, ...stored.github } };
  try {
    writeStored(file, next);
    unsavedImport = null;
    loggedFailures.delete("save");
  } catch (error) {
    unsavedImport = copied;
    const category = failureCategory(error);
    logFailureOnce(
      "save",
      `[github] could not save GitHub settings (${category}); using them and retrying on the next read. If this repeats at each launch, ${
        category === "too large" ? "shorten the [github] values in settings.toml" : "check that Zeros can write its data folder"
      }`,
    );
  }
  return next;
}

function loadStored(file = githubSettingsPath()): StoredFile {
  let stored: StoredFile;
  try {
    stored = readStored(file) ?? { version: 1, imported: false, github: {} };
  } catch (error) {
    // A disconnected gh CLI login must stay disconnected: never fall back to no choices, nor to the older file's.
    const category = failureCategory(error);
    if (lastConfirmed) {
      logFailureOnce("read", `[github] GitHub settings are unreadable (${category}); using the ones read before`);
      return lastConfirmed;
    }
    // Removing the file is no remedy: Zeros would copy settings.toml's older choices, which can lack the disconnection.
    const repaired = JSON.stringify({ version: 1, imported: true, github: { disconnected_at: new Date().toISOString() } });
    logFailureOnce(
      "read",
      `[github] GitHub settings are unreadable (${category}); GitHub sign-in stays paused until they can be read or are reset in Settings → Git & GitHub, which keeps a copy of the damaged file. If this repeats at each launch, check that Zeros can read ${GITHUB_SETTINGS_FILE} in its data folder, or replace that file with one containing ${repaired}, which keeps the gh CLI disconnected until it is chosen again in Settings. Do not delete it: Zeros would then copy older GitHub choices from settings.toml`,
    );
    throw new GithubSettingsUnreadableError(category);
  }
  loggedFailures.delete("read");
  lastConfirmed = stored;
  if (stored.imported) {
    unsavedImport = null;
    return stored;
  }
  if (unsavedImport) return completeImport(file, stored, unsavedImport);
  if (importAttempted) return stored;
  importAttempted = true;
  seedUserSettingsFromLegacyRoot();
  const user = readSettingsFile(userSettingsPath());
  if (user.error) return stored;
  return completeImport(file, stored, pick(user.doc.github));
}

/** Effective values: this Mac's choices with managed policy on top, as the settings resolver merges them. */
export function readGithubSettings(): GithubSettings {
  const stored = loadStored();
  const managed = readSettingsFile(managedSettingsPath());
  const { effective } = resolveSettings({
    user: { github: stored.github },
    managed: managed.error ? null : managed.doc,
  });
  return pick(effective.github);
}

export type GithubSettingsResetResult = "reset" | "readable";

/**
 * Settings → Git & GitHub → Reset, for a file that cannot be read: GitHub settings start fresh and the person chooses
 * the connection again. The damaged file is kept beside it as `<name>.damaged-<time>`, never deleted. The fresh file
 * records the import as done, so settings.toml's older choices are not copied back, and keeps the gh CLI
 * disconnected until it is chosen again. A file that reads again is left alone.
 */
export function resetGithubSettings(file = githubSettingsPath(), now = new Date()): GithubSettingsResetResult {
  try {
    readStored(file);
    return "readable";
  } catch {
    // Unreadable: reset below.
  }
  const backup = `${file}.damaged-${now.toISOString().replace(/[:.]/g, "-")}`;
  try {
    renameSync(file, backup);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code !== "ENOENT") throw error;
  }
  writeStored(file, { version: 1, imported: true, github: { disconnected_at: now.toISOString() } });
  unsavedImport = null;
  loggedFailures.delete("read");
  console.warn(`[github] GitHub settings were unreadable and were reset; the old file was kept as ${path.basename(backup)}`);
  return "reset";
}

/** A null value removes the choice. */
export function writeGithubSettings(patch: Partial<Record<GithubSettingKey, string | null>>): void {
  const file = githubSettingsPath();
  const stored = loadStored(file);
  const github: GithubSettings = { ...stored.github };
  // Until settings.toml is copied, a removal is recorded so that copy cannot bring the choice back.
  const cleared = new Set(stored.imported ? [] : (stored.cleared ?? []));
  for (const key of KEYS) {
    if (!Object.hasOwn(patch, key)) continue;
    const value = patch[key];
    if (value === null || value === undefined) {
      delete github[key];
      if (!stored.imported) cleared.add(key);
    } else github[key] = value;
  }
  writeStored(file, {
    version: 1,
    imported: stored.imported,
    github,
    ...(cleared.size > 0 ? { cleared: KEYS.filter((key) => cleared.has(key)) } : {}),
  });
}
