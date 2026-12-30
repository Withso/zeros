import { useSyncExternalStore } from "react";
import type { PrIslandActionBehavior } from "./pr-status";

export interface WorkspaceGitActionClaim {
  readonly workspaceId: string;
  readonly kind: string;
  readonly behavior: PrIslandActionBehavior | "create";
}

const claims = new Map<string, WorkspaceGitActionClaim>();
const pausedPrompts = new WeakMap<WorkspaceGitActionClaim, WorkspaceGitActionClaim>();
const listeners = new Set<() => void>();
const emit = () => {
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** Summary, Create PR and the workbench row own the same mutation lifetime,
 * including across remounts. PR metadata writes pause a prompt, while Archive replaces it. */
export function claimWorkspaceGitAction(
  workspaceId: string,
  action: Pick<WorkspaceGitActionClaim, "kind" | "behavior">,
): WorkspaceGitActionClaim | null {
  const current = claims.get(workspaceId);
  const pausesPrompt = action.behavior === "ready" || action.behavior === "cancel-auto-merge";
  if (current && (current.behavior !== "prompt" || (!pausesPrompt && action.behavior !== "archive"))) return null;
  const owner = { workspaceId, ...action };
  if (current && pausesPrompt) pausedPrompts.set(owner, current);
  claims.set(workspaceId, owner);
  emit();
  return owner;
}

export function releaseWorkspaceGitAction(
  owner: WorkspaceGitActionClaim,
): void {
  const current = claims.get(owner.workspaceId);
  if (!current) return;
  if (current !== owner) {
    if (pausedPrompts.get(current) === owner) pausedPrompts.delete(current);
    return;
  }
  const prompt = pausedPrompts.get(owner);
  if (prompt) {
    pausedPrompts.delete(owner);
    claims.set(owner.workspaceId, prompt);
  } else {
    claims.delete(owner.workspaceId);
  }
  emit();
}

export const workspaceGitActionClaim = (workspaceId: string) =>
  claims.get(workspaceId) ?? null;
export function useWorkspaceGitActionClaim(
  workspaceId: string,
): WorkspaceGitActionClaim | null {
  return useSyncExternalStore(
    subscribe,
    () => workspaceGitActionClaim(workspaceId),
    () => null,
  );
}

export function resetWorkspaceGitActionClaimsForTesting(): void {
  claims.clear();
  emit();
}
