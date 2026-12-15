import { useSyncExternalStore } from "react";

export const GITHUB_REVIEW_KEY = "github:github.com";
export const GITHUB_MERGE_METHODS = ["squash", "rebase", "merge"] as const;
export type GithubMergeMethod = (typeof GITHUB_MERGE_METHODS)[number];

/** GitHub's own names for its three methods. */
export const GITHUB_MERGE_METHOD_LABELS: Record<GithubMergeMethod, string> = {
  squash: "Squash and merge",
  merge: "Create a merge commit",
  rebase: "Rebase and merge",
};

const storageKey = (providerKey: string) => `zeros.review.merge-method.${providerKey}`;

export function readPreferredMergeMethod(providerKey: string): string | null {
  try {
    return window.localStorage.getItem(storageKey(providerKey));
  } catch {
    return null;
  }
}

const preferenceListeners = new Set<() => void>();

export function savePreferredMergeMethod(providerKey: string, method: string): void {
  try {
    window.localStorage.setItem(storageKey(providerKey), method);
  } catch {
    // Method selection still works when storage is unavailable.
  }
  for (const listener of preferenceListeners) listener();
}

function subscribePreferredMergeMethod(listener: () => void) {
  preferenceListeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === storageKey(GITHUB_REVIEW_KEY)) listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    preferenceListeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

/** The method one-click Merge prefers when the repository allows it; Review's merge menu and Settings both set it. */
export function usePreferredGithubMergeMethod(): GithubMergeMethod {
  return useSyncExternalStore(
    subscribePreferredMergeMethod,
    () => selectMergeMethod(GITHUB_MERGE_METHODS, readPreferredMergeMethod(GITHUB_REVIEW_KEY))!,
    () => GITHUB_MERGE_METHODS[0],
  );
}

export function selectMergeMethod<Method extends string>(
  methods: readonly Method[],
  preferred: string | null,
): Method | undefined {
  return methods.find((method) => method === preferred) ?? methods[0];
}

/** The method a one-click Merge uses: the remembered pick when the repository allows it, else the first allowed. */
export function defaultGithubMergeMethod(
  allowed: readonly GithubMergeMethod[] | undefined,
): GithubMergeMethod | undefined {
  return selectMergeMethod(
    GITHUB_MERGE_METHODS.filter((method) => allowed?.includes(method) ?? true),
    readPreferredMergeMethod(GITHUB_REVIEW_KEY),
  );
}

/** Tooltip for a one-click Merge button, naming the method it will use. */
export function mergeButtonTooltip(allowed: readonly GithubMergeMethod[] | undefined): string {
  const method = defaultGithubMergeMethod(allowed);
  return method ? GITHUB_MERGE_METHOD_LABELS[method] : "Merge";
}

const ALLOWED_LIMIT = 200;
const allowedByPr = new Map<string, readonly GithubMergeMethod[]>();
const listeners = new Set<() => void>();
const allowedKey = (workspaceId: string, prNumber: number) => `${workspaceId}#${prNumber}`;

/** Remembers a read PR's allowed methods so surfaces without the PR (Home) name the same method. */
export function rememberPrMergeMethods(
  workspaceId: string,
  prNumber: number,
  allowed: readonly GithubMergeMethod[] | undefined,
): void {
  if (!allowed) return;
  const key = allowedKey(workspaceId, prNumber);
  const previous = allowedByPr.get(key);
  const changed = previous?.join() !== allowed.join();
  allowedByPr.delete(key);
  allowedByPr.set(key, changed ? [...allowed] : previous!);
  if (allowedByPr.size > ALLOWED_LIMIT) allowedByPr.delete(allowedByPr.keys().next().value!);
  if (changed) for (const listener of listeners) listener();
}

function subscribeMergeMethods(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function usePrMergeMethods(
  workspaceId: string,
  prNumber: number | null,
): readonly GithubMergeMethod[] | undefined {
  return useSyncExternalStore(
    subscribeMergeMethods,
    () => (prNumber === null ? undefined : allowedByPr.get(allowedKey(workspaceId, prNumber))),
    () => undefined,
  );
}
