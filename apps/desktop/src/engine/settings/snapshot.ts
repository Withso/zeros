import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { zerosDataDir } from "../db/paths";
import { readBoundedUtf8FileSync } from "../files/bounded-read-sync";
import type { RawSettingsDoc } from "./schema";

/**
 * Electron's main process never opens zeros.db (the engine is its only writer), yet it launches provider sign-in
 * with a person's own executable. The engine publishes those paths here, read-only, after every settings commit.
 */
export const SETTINGS_SNAPSHOT_FILE = "settings-snapshot.json";
const SNAPSHOT_VERSION = 1;

export function settingsSnapshotPath(dataDir = zerosDataDir()): string {
  return path.join(dataDir, SETTINGS_SNAPSHOT_FILE);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Only `providers.<agent>.executable_path`: what Electron needs, and nothing a reader of this file should learn. */
export function settingsSnapshotFrom(userDoc: RawSettingsDoc): RawSettingsDoc {
  const providers: Record<string, { executable_path: string }> = {};
  if (isPlainObject(userDoc.providers))
    for (const [agent, config] of Object.entries(userDoc.providers))
      if (isPlainObject(config) && typeof config.executable_path === "string")
        providers[agent] = { executable_path: config.executable_path };
  return Object.keys(providers).length > 0 ? { providers } : {};
}

function writeSnapshotFile(content: Record<string, unknown>, file: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify({ version: SNAPSHOT_VERSION, ...content })}\n`, { mode: 0o600 });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

export function writeSettingsSnapshot(doc: RawSettingsDoc, file = settingsSnapshotPath()): void {
  writeSnapshotFile({ settings: doc }, file);
}

/** This Mac's settings are not known yet (settings.toml could not be imported): readers report an error, not defaults. */
export const SETTINGS_SNAPSHOT_UNAVAILABLE = "This Mac's settings file could not be read.";

export function writeUnavailableSettingsSnapshot(file = settingsSnapshotPath()): void {
  writeSnapshotFile({ unavailable: true }, file);
}

export interface SettingsSnapshotRead {
  doc: RawSettingsDoc;
  exists: boolean;
  error?: string;
}

/** Missing before the engine's first launch on this build; callers then use their bundled defaults. */
export function readSettingsSnapshot(file = settingsSnapshotPath()): SettingsSnapshotRead {
  let text: string;
  try {
    text = readBoundedUtf8FileSync(file, 1024 * 1024, { noFollow: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { doc: {}, exists: false };
    return { doc: {}, exists: true, error: String((error as Error).message ?? error) };
  }
  try {
    const parsed = JSON.parse(text) as { version?: unknown; settings?: unknown; unavailable?: unknown };
    if (parsed.version === SNAPSHOT_VERSION && parsed.unavailable === true)
      return { doc: {}, exists: true, error: SETTINGS_SNAPSHOT_UNAVAILABLE };
    if (parsed.version !== SNAPSHOT_VERSION || !isPlainObject(parsed.settings))
      return { doc: {}, exists: true, error: "unrecognized settings snapshot" };
    return { doc: settingsSnapshotFrom(parsed.settings), exists: true };
  } catch (error) {
    return { doc: {}, exists: true, error: (error as Error).message };
  }
}
