import { useSyncExternalStore } from "react";
import { ControlPlaneError } from "../../features/team/control-plane";

/** Projects on: the repository Create's last access check for a project could
 * not read, by organization and project. Absent means unknown or readable. */
const denied = new Map<string, string>();
const listeners = new Set<() => void>();
let version = 0;
const MAX_KEYS = 64;
const keyOf = (organizationId: string, projectId: string) => JSON.stringify([organizationId, projectId]);

const REASON_PREFIX = "Your GitHub access doesn't include ";
export const noRepositoryAccessReason = (repository: string) => `${REASON_PREFIX}${repository}.`;
export const isNoRepositoryAccessReason = (reason: string | null) => !!reason?.startsWith(REASON_PREFIX);

/** The repository a named GitHub denial (403/404 with `details.repository`) refers to. */
export function deniedRepositoryOf(error: unknown): string | null {
  if (!(error instanceof ControlPlaneError) || (error.status !== 403 && error.status !== 404)) return null;
  const repository = (error as ControlPlaneError & { details?: Record<string, unknown> }).details?.repository;
  return typeof repository === "string" && /^[^/\s]{1,100}\/[^/\s]{1,100}$/.test(repository) ? repository : null;
}

function publish(key: string, repository: string | null) {
  if ((denied.get(key) ?? null) === repository) return;
  denied.delete(key);
  if (repository) {
    denied.set(key, repository);
    if (denied.size > MAX_KEYS) denied.delete(denied.keys().next().value!);
  }
  version++;
  for (const listener of listeners) listener();
}

/** A passed check clears the warning; a named denial sets it; any other failure leaves what was known. */
export function recordCloudProjectAccess(organizationId: string, projectId: string, outcome: { ok: true } | { error: unknown }): void {
  if ("ok" in outcome) return publish(keyOf(organizationId, projectId), null);
  const repository = deniedRepositoryOf(outcome.error);
  if (repository) publish(keyOf(organizationId, projectId), repository);
}

export function cloudProjectDeniedRepository(organizationId: string | null | undefined, projectId: string | null | undefined): string | null {
  return organizationId && projectId ? denied.get(keyOf(organizationId, projectId)) ?? null : null;
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const snapshot = () => version;

/** Re-renders when any recorded access result changes. */
export function useCloudProjectAccessVersion(): number {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

export function forgetCloudProjectAccess(): void {
  if (!denied.size) return;
  denied.clear();
  version++;
  for (const listener of listeners) listener();
}
