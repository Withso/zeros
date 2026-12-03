import { useSyncExternalStore } from "react";
import { openCodeModelIds } from "@zeros/protocol/opencode-providers";
import { readPreferenceCache, writePreferenceCache } from "../../platform/personal-preferences";
import { openCodeSettingsOwner } from "../settings/settings-navigation";
import { subscribeActiveTeam } from "../team/active-team";
import { subscribeOrganizationSnapshots } from "../team/team-store";
import {
  OPEN_CODE_MODEL_SELECTION_OWNER_LIMIT,
  OPEN_CODE_MODEL_SELECTION_PREFIX,
  trimOpenCodeModelSelections,
} from "./opencode-model-selection-storage";

export type OpenCodeModel = { value: string; label: string };
const initial: readonly OpenCodeModel[] = [{ value: "opencode/big-pickle", label: "OpenCode / Big Pickle" }];
const empty: readonly OpenCodeModel[] = [];
const emptySnapshot = () => empty;
const unsubscribe = () => {};
const subscribeEmpty = () => unsubscribe;
const listeners = new Set<() => void>();

function isModel(row: unknown): row is OpenCodeModel {
  return typeof row === "object" && row !== null && "value" in row && "label" in row &&
    typeof row.value === "string" && row.value.length > 0 && typeof row.label === "string";
}

// Keep the reference stable for useSyncExternalStore. Owner and serialized value
// both participate so a switch or an out-of-window write invalidates the read.
const snapshots = new Map<string, { raw: string | null; models: readonly OpenCodeModel[]; ids: readonly string[] }>();
function read(owner: string) {
  const raw = readPreferenceCache(OPEN_CODE_MODEL_SELECTION_PREFIX + owner);
  const cached = snapshots.get(owner);
  if (cached && cached.raw === raw) return cached;
  let models = initial;
  if (raw !== null) {
    try {
      const data: unknown = JSON.parse(raw);
      if (Array.isArray(data) && data.every(isModel) && openCodeModelIds.safeParse(data.map(model => model.value)).success) {
        models = data;
      }
    } catch { /* Restore the initial selection for a malformed preference. */ }
  }
  const snapshot = { raw, models, ids: models.map(model => model.value) };
  if (!cached && snapshots.size >= OPEN_CODE_MODEL_SELECTION_OWNER_LIMIT) snapshots.delete(snapshots.keys().next().value!);
  snapshots.set(owner, snapshot);
  return snapshot;
}

export function getOpenCodeModelSelection(owner = openCodeSettingsOwner()): readonly string[] {
  return read(owner).ids;
}

export function getOpenCodeSelectedModels(owner = openCodeSettingsOwner()): readonly OpenCodeModel[] {
  return read(owner).models;
}

export function setOpenCodeModelSelection(owner: string, ids: readonly string[], models: readonly OpenCodeModel[] = []): boolean {
  const selected = [...new Set(ids)];
  if (!openCodeModelIds.safeParse(selected).success) return false;
  const labels = new Map([...read(owner).models, ...models].map(model => [model.value, model.label]));
  const next = selected.map(value => ({ value, label: labels.get(value) ?? value }));
  const key = OPEN_CODE_MODEL_SELECTION_PREFIX + owner;
  if (!writePreferenceCache(key, JSON.stringify(next))) return false;
  trimOpenCodeModelSelections(key);
  for (const listener of listeners) listener();
  return true;
}

export function subscribeOpenCodeModelSelection(listener: () => void): () => void {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key.startsWith(OPEN_CODE_MODEL_SELECTION_PREFIX)) listener();
  };
  globalThis.window?.addEventListener("storage", onStorage);
  const stopAccount = subscribeOrganizationSnapshots(listener);
  const stopOwner = subscribeActiveTeam(listener);
  return () => {
    listeners.delete(listener);
    globalThis.window?.removeEventListener("storage", onStorage);
    stopAccount();
    stopOwner();
  };
}

export function useSelectedOpenCodeModels(enabled = true): readonly OpenCodeModel[] {
  const getSnapshot = enabled ? getOpenCodeSelectedModels : emptySnapshot;
  return useSyncExternalStore(enabled ? subscribeOpenCodeModelSelection : subscribeEmpty, getSnapshot, getSnapshot);
}
