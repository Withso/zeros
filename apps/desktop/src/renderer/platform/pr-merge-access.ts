import { useSyncExternalStore } from "react";
import { cloudGithubPrScope } from "./cloud-github-pr-scope";

const ACCESS_TTL_MS = 60_000;
const subscribers = new Set<() => void>();
const access = new Map<string, ReturnType<typeof setTimeout>>();
const keyFor = (workspaceId: string, prNumber: number) =>
  JSON.stringify([workspaceId, prNumber, cloudGithubPrScope(workspaceId)]);

function notify() {
  for (const listener of subscribers) listener();
}

function subscribe(listener: () => void) {
  subscribers.add(listener);
  return () => subscribers.delete(listener);
}

export function rememberPrMergeAccess(workspaceId: string, prNumber: number, canMerge: boolean | undefined) {
  const key = keyFor(workspaceId, prNumber);
  const previous = access.get(key);
  if (previous) clearTimeout(previous);
  access.delete(key);
  if (canMerge === false) {
    access.set(key, setTimeout(() => {
      access.delete(key);
      notify();
    }, ACCESS_TTL_MS));
  }
  if ((previous !== undefined) !== (canMerge === false)) notify();
}

export function usePrMergeDenied(workspaceId: string, prNumber: number | null): boolean {
  return useSyncExternalStore(
    subscribe,
    () => prNumber !== null && access.has(keyFor(workspaceId, prNumber)),
    () => false,
  );
}
