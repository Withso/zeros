import {
  isNewerPersonalPreference,
  personalPreferencesSchema,
  readPersonalPreferences,
  type PersonalPreferenceKey,
} from "@zeros/protocol/personal-preferences";
import { isZerosDbSealedForRuntimeHandoff } from "../db/database";
import { opSettingsRead, opSettingsWrite } from "./ops";
import { SettingsStoreError, withSettingsTransaction, type SettingsTransaction } from "./store";

/** Preferences added after `preferences_version` 1. Each is imported from this Mac's browser storage once, under its own flag. */
export const LATER_PERSONAL_PREFERENCES: readonly PersonalPreferenceKey[] = ["color_theme", "model_favorites"];

export function personalPreferenceImportFlag(key: PersonalPreferenceKey): string {
  return `personal_preference_${key}_imported`;
}

const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
/** Replacing one preference must delete omitted TOML fields without touching other preferences. */
function replacementPatch(previous: unknown, value: unknown): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return value;
  const old = object(previous),
    next = object(value);
  return Object.fromEntries(
    [...new Set([...Object.keys(old), ...Object.keys(next)])].map((key) => [
      key,
      key in next ? replacementPatch(old[key], next[key]) : null,
    ]),
  );
}

/** Legacy values arrive from browser storage, which may hold anything; unreadable ones are skipped. */
export function syncPersonalPreferences(
  legacy: unknown,
  changes: unknown = {},
): Record<string, unknown> {
  // While the database is handed off nothing can be written, nor can an import flag be read.
  if (isZerosDbSealedForRuntimeHandoff()) return sync(null, legacy, changes);
  return withSettingsTransaction((tx) => sync(tx, legacy, changes));
}

function sync(
  tx: SettingsTransaction | null,
  legacy: unknown,
  changes: unknown,
): Record<string, unknown> {
  const read = opSettingsRead("user");
  if (read.error) throw new Error(read.error);
  const current = object(read.doc.preferences);
  const imported = readPersonalPreferences(legacy).preferences as Record<string, unknown>;
  const patch: Record<string, unknown> = {};
  const fresh = read.doc.preferences_version !== 1;
  const later = LATER_PERSONAL_PREFERENCES.filter((key) => {
    if (fresh) return true;
    if (tx) return tx.getFlag(personalPreferenceImportFlag(key)) === null;
    // Answering without this value would make the window drop its only copy; it retries.
    if (!(key in current) && key in imported)
      throw new SettingsStoreError("settings cannot change while the engine hands off its database");
    return false;
  });
  const importing = fresh ? Object.keys(personalPreferencesSchema.shape) : later;
  for (const key of importing)
    if (!(key in current) && key in imported) patch[key] = imported[key];
  for (const [key, value] of Object.entries(object(changes))) {
    if (!Object.hasOwn(personalPreferencesSchema.shape, key))
      throw new Error(`Unknown personal preference: ${key}`);
    // A newer build's value is kept; this build reads it as unset.
    if (isNewerPersonalPreference(key, current[key])) continue;
    if (value === null) patch[key] = null;
    else {
      const parsed = personalPreferencesSchema.parse({ [key]: value });
      patch[key] = replacementPatch(current[key], object(parsed)[key]);
    }
  }
  const result =
    fresh || Object.keys(patch).length
      ? opSettingsWrite("user", { preferences_version: 1, preferences: patch })
      : read;
  if (tx) for (const key of later) tx.setFlag(personalPreferenceImportFlag(key), "1");
  return readPersonalPreferences(result.doc.preferences).preferences;
}
