import { randomUUID } from "node:crypto";
import { resolveRepoGit } from "../settings/repo-git";
import { type BaseDownload, claimBaseWarning, fetchBaseBranch, waitForBase } from "./default-branch";
import { prepareDesignSafeIntegration } from "./design-draft-guard";
import { GitError } from "./errors";
import { runGit } from "./git-exec";
import { withWorkspaceGitMutation } from "./mutation-lock";
import { branchDisplayName } from "./branch-naming";
import { getInProgressState } from "./repo";
import { getWorkspaceById, getWorkspaceLifecycle } from "./state";
import type { Workspace } from "./types";

import type { BaseRefreshResult as Outcome } from "../../../shared/workspace-base-refresh";

interface Receipt {
  workspace: Workspace;
  remote: string;
  start: string;
  result: Promise<Outcome>;
  since: number;
  retry?: Promise<Outcome>;
}

const receipts = new Map<string, Receipt>();
const quiet: Outcome = { state: "quiet" };

async function read(root: string, ...args: string[]) {
  return (await runGit(root, args, { readOnly: true, timeoutMs: 5_000 })).stdout.trim();
}

export async function baseAgeDays(root: string, ref: string, start: string): Promise<number> {
  // %ct dates the commit. Only the reflog selector dates the update on this computer.
  const entry = await read(root, "reflog", "show", "-1", "--date=unix", "--format=%H %gD", ref).catch(() => "");
  const timestamp = entry.startsWith(start + " ") && entry.match(/@\{(\d+)\}$/)?.[1];
  const seconds = Number(timestamp || await read(root, "show", "-s", "--format=%ct", start));
  return seconds > 0 ? Math.floor((Date.now() - seconds * 1000) / 86_400_000) : 0;
}

export function rememberBaseRefresh(workspace: Workspace, download: BaseDownload, ref: string, start: string): string {
  const id = randomUUID();
  const { repoRoot, baseBranch } = workspace;
  const result = download.result.then(async ({ branch, refreshed }): Promise<Outcome> => {
    if (refreshed || branch !== baseBranch) return quiet;
    const days = await baseAgeDays(repoRoot, ref, start);
    if (days < 1) return quiet;
    return { state: "failed", days, branch, name: workspace.title || branchDisplayName(workspace.branch) };
  }).catch(() => quiet);
  receipts.set(id, { workspace, remote: download.remote, start, result, since: download.since });
  if (receipts.size > 128) receipts.delete(receipts.keys().next().value!);
  return id;
}

function current({ workspace, remote }: Receipt) {
  const ws = getWorkspaceById(workspace.id);
  return ws && !ws.organizationId && ws.placement === "local" && ws.archivedAt === null &&
    ws.createdAt === workspace.createdAt && ws.canonicalId === workspace.canonicalId &&
    ws.repoRoot === workspace.repoRoot && ws.path === workspace.path && ws.baseBranch === workspace.baseBranch &&
    !getWorkspaceLifecycle(ws.id) && resolveRepoGit(ws.repoRoot, ws).remote === remote;
}

async function retryBase(receipt: Receipt, failure: Outcome): Promise<Outcome> {
  const { workspace: ws, remote, start } = receipt;
  const { repoRoot, baseBranch, path } = ws;
  const result = await fetchBaseBranch(repoRoot, remote, baseBranch, true, true);
  if (!result.refreshed) return failure;
  return withWorkspaceGitMutation(path, async (): Promise<Outcome> => {
    if (!current(receipt)) return quiet;
    const { workspaceOwnsManagedCheckout } = await import("./worktree");
    if (!await workspaceOwnsManagedCheckout(ws.id, ws.branch)) return { state: "has-work" };
    const target = await prepareDesignSafeIntegration({
      workspaceId: ws.id, path, repoRoot, target: `refs/remotes/${remote}/${baseBranch}`,
      operation: "Merge", comparison: "merge-side", rejectAnyDirtyDesign: true,
    });
    if (target === start) return { state: "updated" };
    const [head, branch, dirty, operation] = await Promise.all([
      read(path, "rev-parse", "HEAD"), read(path, "symbolic-ref", "HEAD"),
      read(path, "status", "--porcelain", "-z", "--untracked-files=all", "--ignore-submodules=none"),
      getInProgressState(path),
    ]);
    if (head !== start || branch !== "refs/heads/" + ws.branch || dirty || operation || !current(receipt))
      return { state: "has-work" };
    if (await read(path, "merge-base", start, target) !== start) return { state: "has-work" };
    if (!current(receipt)) return quiet;
    await runGit(path, ["merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", target]);
    return { state: "updated" };
  }).catch((error): Outcome => error instanceof GitError && error.code === "VALIDATION_FAILED"
    ? { state: "has-work" } : failure);
}

/** Only the creating Local client gets the receipt. A pending transfer may
 * outlive a bridge request, so subsequent reads join the same operation. */
export async function workspaceBaseRefresh(workspaceId: string, id: string, retry: boolean): Promise<Outcome> {
  const receipt = receipts.get(id);
  if (!receipt || receipt.workspace.id !== workspaceId || !current(receipt)) return quiet;
  const result = await waitForBase(receipt.result, 5_000);
  if (!result) return { state: "pending" };
  if (!current(receipt)) return quiet;
  if (receipt.retry || retry && result.state === "failed") {
    receipt.retry ??= retryBase(receipt, result).catch(() => result);
    const outcome = await waitForBase(receipt.retry, 5_000);
    if (!outcome) return { state: "pending" };
    if (outcome.state === "failed") receipt.retry = undefined;
    else receipts.delete(id);
    return outcome;
  }
  if (result.state === "failed" && claimBaseWarning(receipt.workspace.repoRoot, receipt.remote, result.branch, receipt.since)) return result;
  receipts.delete(id);
  return quiet;
}
