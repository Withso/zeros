// Models an agent lists per signed-in account (Antigravity), kept on this Mac.
// Settings and the model picker always show the saved list, so opening either
// never loads or flickers. The list is read again quietly in the background:
// once per app run, and whenever a provider sign-in or account changes. A new
// list replaces the saved one only when it differs and only once it is read.

import { useEffect, useSyncExternalStore } from "react";
import type { AdvertisedModel } from "@zeros/protocol/agent-events";
import { getSetting, setSetting } from "../../platform/settings";
import { providerAuthRevision, subscribeProviderAuth } from "../../platform/provider-auth-state";
import { loadAcpModelInventory } from "./acp-model-inventory-client";

const CACHE_KEY = "account-models.v1";

export interface AccountModels {
  models: AdvertisedModel[];
  selectedModelIds?: string[];
}

type Cache = Record<string, AccountModels>;

const listeners = new Set<() => void>();
let snapshot: Cache | null = null;

function valid(value: unknown): value is AccountModels {
  if (!value || typeof value !== "object") return false;
  const { models, selectedModelIds } = value as AccountModels;
  return Array.isArray(models) && models.every((m) => m && typeof m.value === "string" && typeof m.label === "string") &&
    (selectedModelIds === undefined || (Array.isArray(selectedModelIds) && selectedModelIds.every((id) => typeof id === "string")));
}

function read(): Cache {
  if (snapshot) return snapshot;
  const raw = getSetting<unknown>(CACHE_KEY, null);
  const next: Cache = {};
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) if (valid(value)) next[key] = value;
  }
  snapshot = next;
  return next;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const cacheKey = (agentId: string, owner: string) => `${owner}/${agentId}`;

/** Saves a freshly read list; keeps the old object when nothing changed so
 *  readers don't re-render. */
export function saveAccountModels(agentId: string, owner: string, list: AccountModels): void {
  const key = cacheKey(agentId, owner);
  const current = read();
  if (JSON.stringify(current[key]) === JSON.stringify(list)) return;
  snapshot = { ...current, [key]: list };
  setSetting(CACHE_KEY, snapshot);
  for (const listener of listeners) listener();
}

/** Lists saved for `from` become `to`'s, each unless `to` has its own. */
export function adoptAccountModelsOwner(from: string, to: string): void {
  const current = read();
  let next: Cache | null = null;
  for (const [key, value] of Object.entries(current)) {
    if (!key.startsWith(`${from}/`)) continue;
    const target = cacheKey(key.slice(from.length + 1), to);
    if (!Object.hasOwn(current, target)) (next ??= { ...current })[target] = value;
  }
  if (!next) return;
  snapshot = next;
  setSetting(CACHE_KEY, next);
  for (const listener of listeners) listener();
}

export function getAccountModels(agentId: string, owner: string): AccountModels | null {
  return read()[cacheKey(agentId, owner)] ?? null;
}

/** The last list read for this account, or null before the first read. */
export function useAccountModels(agentId: string | null, owner: string): AccountModels | null {
  const get = () => (agentId ? read()[cacheKey(agentId, owner)] ?? null : null);
  return useSyncExternalStore(subscribe, get, get);
}

// One background read per agent, owner and sign-in revision.
const readRevisions = new Map<string, number>();
const inFlight = new Set<string>();

export function refreshAccountModels(agentId: string, owner: string, revision = providerAuthRevision()): void {
  const key = cacheKey(agentId, owner);
  if (readRevisions.get(key) === revision || inFlight.has(key)) return;
  inFlight.add(key);
  loadAcpModelInventory({ agentId, owner })
    .then((list) => {
      readRevisions.set(key, revision);
      saveAccountModels(agentId, owner, list);
    })
    .catch(() => {
      // Keep the saved list; the next sign-in change or app run reads again.
    })
    .finally(() => inFlight.delete(key));
}

/** App-level: keeps the saved list current without anyone waiting on it. */
export function useAccountModelsRefresh(agentId: string | null, owner: string): void {
  const revision = useSyncExternalStore(subscribeProviderAuth, providerAuthRevision, providerAuthRevision);
  useEffect(() => {
    if (agentId) refreshAccountModels(agentId, owner, revision);
  }, [agentId, owner, revision]);
}

/** Test seam. */
export function resetAccountModelsForTests(): void {
  snapshot = null;
  readRevisions.clear();
  inFlight.clear();
}
