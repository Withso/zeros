// When each cloud PR route (a workspace, or one repository of several, by its key) last had a confirmed access
// refusal. Automatic loads wait one cadence interval after it rather than retry at once: Conductor issues one command
// per interval while a repository is unavailable. An explicit refresh is unaffected.

/** How long automatic PR loads pause after a confirmed refusal. */
export const CLOUD_PR_REFUSAL_PAUSE_MS = 5_000;
const refusedAt = new Map<string, number>();

export function noteCloudPrRefusal(key: string): void {
  refusedAt.delete(key);
  refusedAt.set(key, Date.now());
  while (refusedAt.size > 256) refusedAt.delete(refusedAt.keys().next().value!);
}

export function cloudPrRecentlyRefused(key: string): boolean {
  const at = refusedAt.get(key);
  return at !== undefined && Date.now() - at < CLOUD_PR_REFUSAL_PAUSE_MS;
}

/** How long automatic loads still wait after this route's last refusal (0 when not paused). */
export function cloudPrRefusalRemainingMs(key: string): number {
  const at = refusedAt.get(key);
  return at === undefined ? 0 : Math.max(0, CLOUD_PR_REFUSAL_PAUSE_MS - (Date.now() - at));
}
