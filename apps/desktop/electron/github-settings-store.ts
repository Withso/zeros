import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { zerosDataDir } from "../src/engine/db/paths";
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

function readStored(file: string): StoredFile | null {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const parsed = JSON.parse(text) as unknown;
  if (!isPlainObject(parsed) || parsed.version !== 1) throw new Error("unrecognized GitHub settings file");
  return { version: 1, imported: parsed.imported === true, github: pick(parsed.github) };
}

function writeStored(file: string, stored: StoredFile): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(stored)}\n`, { mode: 0o600 });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

/** settings.toml is copied once; a malformed file is retried at the next launch rather than recorded as empty. */
let importAttempted = false;

export function resetGithubSettingsStoreForTesting(): void {
  importAttempted = false;
}

function loadStored(file = githubSettingsPath()): StoredFile {
  let stored: StoredFile;
  try {
    stored = readStored(file) ?? { version: 1, imported: false, github: {} };
  } catch (error) {
    // A damaged file of ours reads as no choices; it must not bring back the older file's.
    console.warn("[github] GitHub settings are unreadable; using defaults:", error instanceof Error ? error.message : String(error));
    return { version: 1, imported: true, github: {} };
  }
  if (stored.imported || importAttempted) return stored;
  importAttempted = true;
  seedUserSettingsFromLegacyRoot();
  const user = readSettingsFile(userSettingsPath());
  if (user.error) return stored;
  // Choices made in this file before the copy win over the older file's.
  const next: StoredFile = { version: 1, imported: true, github: { ...pick(user.doc.github), ...stored.github } };
  try {
    writeStored(file, next);
  } catch (error) {
    console.warn("[github] could not save GitHub settings:", error instanceof Error ? error.message : String(error));
  }
  return next;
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

/** A null value removes the choice. */
export function writeGithubSettings(patch: Partial<Record<GithubSettingKey, string | null>>): void {
  const file = githubSettingsPath();
  const stored = loadStored(file);
  const github: GithubSettings = { ...stored.github };
  for (const key of KEYS) {
    if (!Object.hasOwn(patch, key)) continue;
    const value = patch[key];
    if (value === null || value === undefined) delete github[key];
    else github[key] = value;
  }
  writeStored(file, { version: 1, imported: stored.imported, github });
}
