export const GITHUB_REVIEW_KEY = "github:github.com";
export const GITHUB_MERGE_METHODS = ["squash", "rebase", "merge"] as const;

const storageKey = (providerKey: string) => `zeros.review.merge-method.${providerKey}`;

export function readPreferredMergeMethod(providerKey: string): string | null {
  try {
    return window.localStorage.getItem(storageKey(providerKey));
  } catch {
    return null;
  }
}

export function savePreferredMergeMethod(providerKey: string, method: string): void {
  try {
    window.localStorage.setItem(storageKey(providerKey), method);
  } catch {
    // Method selection still works when storage is unavailable.
  }
}

export function selectMergeMethod<Method extends string>(
  methods: readonly Method[],
  preferred: string | null,
): Method | undefined {
  return methods.find((method) => method === preferred) ?? methods[0];
}
