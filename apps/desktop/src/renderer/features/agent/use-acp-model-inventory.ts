import { useCallback, useLayoutEffect, useRef } from "react";
import type { AdvertisedModel } from "@zeros/protocol/agent-events";
import { KeyedAsyncCache } from "../../shared/lib/keyed-async-cache";
import { useLatestCallback } from "../../shared/lib/use-latest-callback";
import { useCachedRead } from "../../state/use-cached-read";

interface InventoryRequest {
  agentId: string;
  owner: string;
  workspaceId?: string;
  force?: boolean;
}

interface Inventory {
  models: AdvertisedModel[];
  selectedModelIds?: string[];
}

interface InventoryScope {
  active: boolean;
  agentId: string | null;
  owner: string | null;
  workspaceId?: string | null;
  placement: "local" | "cloud";
  selectionRevision?: string | number | null;
  load(request: InventoryRequest): Promise<Inventory>;
}

type InventoryKey = [agentId: string, owner: string, workspaceId: string | null, selectionRevision: string | number | null];

const INVENTORY_MAX_AGE_MS = 60_000;
const cache = new KeyedAsyncCache<Inventory>(64);

function requestForKey(key: string, force?: true): InventoryRequest {
  const [agentId, owner, workspaceId] = JSON.parse(key) as InventoryKey;
  return { agentId, owner, ...(workspaceId !== null ? { workspaceId } : {}), ...(force ? { force } : {}) };
}

export function useAcpModelInventory({ active, agentId, owner, workspaceId, placement, selectionRevision, load }: InventoryScope) {
  const key = active && placement === "local" && agentId && owner
    ? JSON.stringify([agentId, owner, workspaceId ?? null, selectionRevision ?? null] satisfies InventoryKey)
    : null;
  const currentKey = useRef<string | null>(null);
  useLayoutEffect(() => {
    currentKey.current = key;
    return () => { currentKey.current = null; };
  }, [key]);

  const loadCurrent = useLatestCallback(load);
  const { data, loading, error } = useCachedRead(cache, key, readKey => loadCurrent(requestForKey(readKey)), {
    maxAgeMs: INVENTORY_MAX_AGE_MS,
  });

  const retry = useCallback(async () => {
    if (key === null || currentKey.current !== key) return;
    await cache.load(key, () => loadCurrent(requestForKey(key, true)), { force: true }).catch(() => {
      // The cache publishes the error alongside the confirmed models.
    });
  }, [key, loadCurrent]);

  return { models: data?.models, selectedModelIds: data?.selectedModelIds, loading, error, retry };
}
