// The checkpoint rail's index of a chat's prompts that are not loaded yet.
// A long chat loads its newest messages; the index (id, time and opening text of
// every prompt, from Local history or the cloud control plane's mirror) lets the
// rail list the older prompts too. Clicking one pages history in up to it.
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { accountPresentationGeneration, getAccountPresentationOwner } from "../../platform/account-presentation-cache";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import { KeyedAsyncCache, type AsyncCacheSnapshot } from "../../shared/lib/keyed-async-cache";
import { listChatPrompts, type ChatPromptIndexEntry } from "./agent-history-client";
import type { Checkpoint } from "./checkpoint-rail";

type PromptIndex = readonly ChatPromptIndexEntry[];

const cache = new KeyedAsyncCache<PromptIndex>({ maxEntries: 16 });

/** A cloud index belongs to the account that read it; another account never sees it. */
function indexKey(chatId: string): string {
  return isCloudWorkspace(chatId)
    ? JSON.stringify([chatId, getAccountPresentationOwner(), accountPresentationGeneration()])
    : chatId;
}

/** The index's prompts older than the loaded window, as unloaded checkpoints,
 *  followed by the loaded ones. The loaded window's first prompt places the
 *  index; when the index does not hold it (a lagging mirror, an edit since the
 *  read) only the loaded prompts are listed. */
export function mergePromptIndex(index: PromptIndex | undefined, loaded: Checkpoint[]): Checkpoint[] {
  if (!index?.length || loaded.length === 0) return loaded;
  const position = index.findIndex((entry) => entry.msgId === loaded[0].id);
  if (position <= 0) return loaded;
  const present = new Set(loaded.map((checkpoint) => checkpoint.id));
  const older: Checkpoint[] = [];
  for (const entry of index.slice(0, position))
    if (!present.has(entry.msgId)) older.push({ id: entry.msgId, text: entry.text, unloaded: true });
  return older.length > 0 ? [...older, ...loaded] : loaded;
}

const EMPTY = cache.peekSnapshot("");

/** The chat's prompt index while it has history older than its loaded window.
 *  A cached index is reused until invalidated, and re-read once when the
 *  loaded window's first prompt is missing from it. A failed read leaves the
 *  rail on the loaded prompts. */
export function useChatPromptIndex(chatId: string | null, enabled: boolean, firstLoadedId: string | undefined): PromptIndex | undefined {
  const key = chatId ? indexKey(chatId) : null;
  const subscribe = useCallback((listener: () => void) => (key ? cache.subscribe(key, listener) : () => {}), [key]);
  const getSnapshot = useCallback(() => (key ? cache.getSnapshot(key) : EMPTY), [key]);
  const snapshot: AsyncCacheSnapshot<PromptIndex> = useSyncExternalStore(subscribe, getSnapshot);
  const requestedRef = useRef<string | null>(null);
  const { data, invalidationVersion } = snapshot;
  useEffect(() => {
    if (!enabled || !chatId || !key || !firstLoadedId) return;
    const request = JSON.stringify([key, firstLoadedId, invalidationVersion]);
    if (requestedRef.current === request) return;
    requestedRef.current = request;
    const missing = data !== undefined && !data.some((entry) => entry.msgId === firstLoadedId);
    cache.load(key, () => listChatPrompts(chatId), { force: missing, maxAgeMs: Number.POSITIVE_INFINITY }).catch(() => {});
  }, [enabled, chatId, key, firstLoadedId, data, invalidationVersion]);
  return data;
}

/** Re-read a chat's index that listed a prompt history no longer holds. */
export function invalidateChatPromptIndex(chatId: string): void {
  cache.invalidate(indexKey(chatId));
}
