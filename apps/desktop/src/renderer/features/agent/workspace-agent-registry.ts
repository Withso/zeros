import { useMemo, useSyncExternalStore } from "react";
import { agentProviderHas } from "@zeros/protocol/agent-providers";
import { getActiveBridge } from "../../platform/bridge/active-bridge";
import type {
  AgentAgentsListMessage,
  BridgeRegistryAgent,
} from "../../platform/bridge/messages";
import {
  cloudWorkspaceKey,
  parseCloudWorkspaceKey,
  type CloudWorkspaceTarget,
} from "../../platform/bridge/cloud-workspace-key";
import { KeyedAsyncCache } from "../../shared/lib/keyed-async-cache";
import {
  accountPresentationGeneration,
  CLOUD_AGENT_REGISTRY_PRESENTATION_KEY,
  getAccountPresentationOwner,
  readAccountPresentation,
  writeAccountPresentation,
} from "../../platform/account-presentation-cache";
import { useCachedRead } from "../../state/use-cached-read";
import {
  cloudWorkspaceDocument,
  subscribeCloudWorkspaceRefresh,
  subscribeCloudWorkspaces,
} from "../../state/cloud-workspace-catalog";
import {
  getAgentsSnapshot,
  hasConfirmedAgents,
  useAgentsSnapshot,
} from "./agents-cache";

const MAX_SAVED_WORKSPACES = 32;
const MAX_SAVED_BYTES = 64 * 1024;

function savedRegistries(owner: string): Record<string, unknown> {
  const value = readAccountPresentation(CLOUD_AGENT_REGISTRY_PRESENTATION_KEY, owner, MAX_SAVED_BYTES);
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

const savedAgent = (agent: unknown): agent is BridgeRegistryAgent => {
  const row = agent as Partial<BridgeRegistryAgent> | null;
  return !!row && typeof row === "object" && typeof row.id === "string" && typeof row.name === "string" &&
    typeof row.version === "string" && typeof row.description === "string" && agentProviderHas(row.id, "cloud");
};

/** Paint-only: the last registry this account's worker confirmed for the workspace, so the picker is not empty
 * while the workspace wakes after a relaunch. It is never fresh, so the first ready read still asks the worker. */
function restoreRegistry(key: string): { data: BridgeRegistryAgent[]; updatedAt: number } | undefined {
  const owner = getAccountPresentationOwner();
  if (!owner || !registryTarget(key)) return undefined;
  const saved = savedRegistries(owner)[key];
  return Array.isArray(saved) ? { data: saved.filter(savedAgent), updatedAt: 0 } : undefined;
}

function saveRegistry(key: string, agents: BridgeRegistryAgent[], owner: string): void {
  const saved = savedRegistries(owner);
  delete saved[key];
  saved[key] = agents;
  writeAccountPresentation(CLOUD_AGENT_REGISTRY_PRESENTATION_KEY, owner,
    Object.fromEntries(Object.entries(saved).slice(-MAX_SAVED_WORKSPACES)), MAX_SAVED_BYTES);
}

const cache = new KeyedAsyncCache<BridgeRegistryAgent[]>({ maxEntries: 32, initialSnapshot: restoreRegistry });
/** One entry per workspace: its worker reports which agents have credentials. */
function registryKey(target: CloudWorkspaceTarget): string {
  return `${cloudWorkspaceKey(target)}#v2`;
}
function registryTarget(key: string) {
  const separator = key.indexOf("#");
  return separator < 0 ? null : parseCloudWorkspaceKey(key.slice(0, separator));
}
// Catalog reads or the dormant stream fallback cover resource revisions that
// have no dedicated event. Only active hook subscribers initiate revalidation.
subscribeCloudWorkspaceRefresh(organizations => {
  for (const key of cache.keys()) {
    const target = registryTarget(key);
    if (!organizations || target && organizations.has(target.organizationId)) cache.invalidate(key);
  }
});
/** 3B (Creator pays): a workspace's agents are its current Creator's, so a changed Creator revision re-lists them.
 * The first sight of a revision only records it. Returns the keys to invalidate. */
export function creatorRevisionInvalidations(seen: Map<string, string>, keys: Iterable<string>, revisionOf: (key: string) => string | undefined): string[] {
  const changed: string[] = [];
  for (const key of keys) {
    const revision = revisionOf(key);
    if (revision === undefined) continue;
    const prior = seen.get(key);
    seen.set(key, revision);
    if (prior !== undefined && prior !== revision) changed.push(key);
  }
  return changed;
}
const seenCreatorRevisions = new Map<string, string>();
subscribeCloudWorkspaces(() => {
  const revisionOf = (key: string) => { const target = registryTarget(key); return target ? cloudWorkspaceDocument(target)?.sharing?.ownership?.creatorRevision : undefined; };
  for (const key of creatorRevisionInvalidations(seenCreatorRevisions, cache.keys(), revisionOf)) cache.invalidate(key);
});
export const clearCloudAgentRegistry = () => {
  for (const key of cache.keys()) cache.forget(key);
};
export function invalidateCloudOrganizationAgentRegistry(organizationId: string): void {
  for (const key of cache.keys()) {
    if (registryTarget(key)?.organizationId === organizationId) cache.invalidate(key);
  }
}
export function invalidateCloudAgentRegistry(folder: string): void {
  const target = parseCloudWorkspaceKey(folder);
  if (!target) return;
  const workspace = cloudWorkspaceKey(target);
  for (const key of cache.keys()) if (key.startsWith(`${workspace}#`)) cache.invalidate(key);
}
export function workspaceAgentsSnapshot(
  folder?: string | null,
): BridgeRegistryAgent[] | null {
  const target = parseCloudWorkspaceKey(folder);
  return target
    ? (cache.getSnapshot(registryKey(target)).data ?? null)
    : getAgentsSnapshot();
}
/** A restored registry only paints; a chat bound from it stays provisional until the worker answers. */
export function hasConfirmedWorkspaceAgents(folder?: string | null): boolean {
  const target = parseCloudWorkspaceKey(folder);
  if (!target) return hasConfirmedAgents();
  const snapshot = cache.getSnapshot(registryKey(target));
  return snapshot.data !== undefined && snapshot.updatedAt > 0;
}
async function readCloudAgentRegistry(
  value: string,
): Promise<BridgeRegistryAgent[]> {
  const bridge = getActiveBridge();
  if (!bridge) throw new Error("Workspace is disconnected");
  const target = registryTarget(value);
  if (!target) throw new Error("Cloud workspace identity is required");
  const owner = getAccountPresentationOwner(), generation = accountPresentationGeneration();
  // The cwd routes this read to the workspace's own worker.
  const registryRequest = { type: "AGENT_LIST_AGENTS" as const, cwd: cloudWorkspaceKey(target) };
  const response = await bridge.request<AgentAgentsListMessage>(registryRequest, 30_000);
  if (response.type !== "AGENT_AGENTS_LIST" || !Array.isArray(response.agents))
    throw new Error("Cloud agent registry is unavailable");
  const agents = response.agents.filter(agent => agentProviderHas(agent?.id, "cloud"));
  // A reply that lands after a sign-out or account switch belongs to the previous account.
  if (owner && owner === getAccountPresentationOwner() && generation === accountPresentationGeneration())
    saveRegistry(value, agents, owner);
  return agents;
}
export function warmCloudAgentRegistry(
  folder: string,
): Promise<BridgeRegistryAgent[]> {
  const target = parseCloudWorkspaceKey(folder);
  if (!target)
    return Promise.reject(new Error("Cloud workspace identity is required"));
  const key = registryKey(target);
  return cache.load(key, () => readCloudAgentRegistry(key), {
    maxAgeMs: 30_000,
  });
}
export function useWorkspaceAgents(
  folder?: string | null,
  active = true,
): BridgeRegistryAgent[] | null {
  return useWorkspaceAgentsRead(folder, active).agents;
}
/** The agents, and for a cloud workspace why there are none yet: it isn't ready (`waking`), or its worker's list
 * couldn't be read (`failed`). Neither: the list is on its way. */
export function useWorkspaceAgentsRead(folder?: string | null, active = true) {
  const local = useAgentsSnapshot();
  const target = parseCloudWorkspaceKey(folder);
  // Follows catalog detail publication too, which changes the authority key.
  const key = useSyncExternalStore(subscribeCloudWorkspaces, () => target ? registryKey(target) : null, () => null);
  const ready = useSyncExternalStore(
    subscribeCloudWorkspaces,
    () =>
      target
        ? ["ready", "busy"].includes(
            cloudWorkspaceDocument(target)?.status ?? "",
          )
        : false,
    () => false,
  );
  const snapshot = useCachedRead(cache, key, readCloudAgentRegistry, {
    enabled: active && ready,
    maxAgeMs: 30_000,
  });
  // A retry clears the cache's error before it has an answer; the failure stands until then.
  const last = useMemo(() => ({ key, failed: false }), [key]);
  if (snapshot.error || !snapshot.loading) last.failed = !!snapshot.error;
  const unknown = key !== null && snapshot.data === undefined;
  return {
    agents: key ? (snapshot.data ?? null) : local,
    waking: unknown && !ready,
    failed: unknown && ready && last.failed,
    retry: snapshot.refresh,
  };
}
