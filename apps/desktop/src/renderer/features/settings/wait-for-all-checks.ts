import { useSyncExternalStore } from "react";
import { PERSONAL_PREFERENCE_STORAGE } from "@zeros/protocol/personal-preferences";
import { ghPrChecks, ghPrGet, type PR, type PrChecksResult } from "../../platform/git";
import { checkCounts, gitHubSaysChecksPassed } from "../../shell/workbench/tabs/review-model";
import {
  readPreferenceCache,
  subscribePreferenceCache,
  writePreferenceCache,
} from "../../platform/personal-preferences";

const storageKey = PERSONAL_PREFERENCE_STORAGE.wait_for_all_checks;
const listeners = new Set<() => void>();

/** Off unless explicitly turned on, including for older settings files. */
export function getWaitForAllChecks(): boolean {
  return readPreferenceCache(storageKey) === "true";
}

function emit(): void {
  for (const listener of listeners) listener();
}

export function setWaitForAllChecks(value: boolean): void {
  if (value === getWaitForAllChecks()) return;
  writePreferenceCache(storageKey, JSON.stringify(value));
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useWaitForAllChecks(): boolean {
  return useSyncExternalStore(subscribe, getWaitForAllChecks, getWaitForAllChecks);
}

subscribePreferenceCache(storageKey, emit);
if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key === storageKey || event.key === null) emit();
  });
}

/** Why Merge waits when every check must pass, or null when none fails, runs or waits. A partial list needs GitHub's
 *  `mergeableState` to say the same. */
export function allChecksHoldReason(
  checks: Pick<PrChecksResult, "total" | "failed" | "pending" | "checks" | "partial">,
  mergeableState?: string,
): string | null {
  const { failed, pending, waiting } = checkCounts(checks);
  const plural = (count: number) => `${count} ${count === 1 ? "check" : "checks"}`;
  if (failed > 0) return `${plural(failed)} failed. Wait for every check is on in Settings › Git & PR.`;
  if (pending + waiting > 0) return `${plural(pending + waiting)} still running. Wait for every check is on in Settings › Git & PR.`;
  if (checks.partial && !gitHubSaysChecksPassed(mergeableState))
    return "GitHub hasn't confirmed that every check passed. Wait for every check is on in Settings › Git & PR.";
  return null;
}

/** Throws why Merge must wait. Returns the pull request when it had to be read, so the merge applies to that revision. */
export async function requireEveryCheck(target: { workspaceId: string; prNumber: number }): Promise<PR | undefined> {
  const checks = await ghPrChecks(target);
  const pr = checks.partial ? await ghPrGet(target) : undefined;
  const hold = allChecksHoldReason(checks, pr?.mergeableState);
  if (hold) throw new Error(hold);
  return pr;
}
