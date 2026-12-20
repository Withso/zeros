import { readPreferenceCache, writePreferenceCache } from "../../platform/personal-preferences";

export const OPEN_CODE_MODEL_SELECTION_PREFIX = "zeros-opencode-model-selection:v1:";
export const OPEN_CODE_MODEL_SELECTION_OWNER_LIMIT = 64;

function storedSelectionKeys(): string[] {
  try {
    const keys: string[] = [];
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index);
      if (key?.startsWith(OPEN_CODE_MODEL_SELECTION_PREFIX)) keys.push(key);
    }
    return keys;
  } catch {
    return [];
  }
}

export function trimOpenCodeModelSelections(savedKey: string): void {
  const keys = storedSelectionKeys();
  const overflow = keys.length - OPEN_CODE_MODEL_SELECTION_OWNER_LIMIT;
  if (overflow <= 0) return;
  const localKey = OPEN_CODE_MODEL_SELECTION_PREFIX + "local";
  const stale = keys.filter(key => key !== savedKey && key !== localKey).slice(0, overflow);
  for (const key of stale) writePreferenceCache(key, null);
}

/** The device owner's OpenCode models become `owner`'s, unless it has its own. */
export function adoptLocalOpenCodeModelSelection(owner: string): void {
  const target = OPEN_CODE_MODEL_SELECTION_PREFIX + owner;
  if (owner === "local" || readPreferenceCache(target) !== null) return;
  const raw = readPreferenceCache(OPEN_CODE_MODEL_SELECTION_PREFIX + "local");
  if (raw === null || !writePreferenceCache(target, raw)) return;
  trimOpenCodeModelSelections(target);
}

export function pruneOpenCodeModelSelections(userId: string, organizationIds: readonly string[]): void {
  const active = new Set(organizationIds);
  for (const key of storedSelectionKeys()) {
    const owner = key.slice(OPEN_CODE_MODEL_SELECTION_PREFIX.length);
    if (owner === "local") continue;
    try {
      const scope: unknown = JSON.parse(owner);
      if (Array.isArray(scope) && scope.length === 2 && scope[0] === userId && !active.has(scope[1])) {
        writePreferenceCache(key, null);
      }
    } catch {
      continue;
    }
  }
}
