import { isWorkspaceNumber, workspaceNumberLabel } from "@zeros/protocol/local-orchestration";
import type { PtyProcessWorkspace } from "@zeros/protocol/messages";

const MAX_REPOSITORY_LABEL = 40;

/** `w-310 · zeros`: the workspace number and repository name only, never a
 *  title or path, so a copied Resources report stays safe to paste. */
export function workspaceResourceLabel(
  workspace: { number?: number | null; repoSlug?: string | null } | null | undefined,
): string | null {
  if (!workspace || !isWorkspaceNumber(workspace.number)) return null;
  const number = workspaceNumberLabel(workspace.number);
  const repository = (workspace.repoSlug ?? "").split("/").pop()?.replace(/[^\w.-]/g, "").slice(0, MAX_REPOSITORY_LABEL);
  return repository ? `${number} · ${repository}` : number;
}

/** One label per live root PID; roots with no numbered workspace are left out. */
export function processWorkspaces(
  roots: Iterable<{ pid: number; workspace: Parameters<typeof workspaceResourceLabel>[0] }>,
): PtyProcessWorkspace[] {
  const byPid = new Map<number, string>();
  for (const root of roots) {
    if (!Number.isSafeInteger(root.pid) || root.pid <= 0 || byPid.has(root.pid)) continue;
    const workspace = workspaceResourceLabel(root.workspace);
    if (workspace) byPid.set(root.pid, workspace);
  }
  return [...byPid].map(([pid, workspace]) => ({ pid, workspace }));
}
