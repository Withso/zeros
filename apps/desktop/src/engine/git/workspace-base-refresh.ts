import { randomUUID } from "node:crypto";
import { resolveRepoGit } from "../settings/repo-git";
import { type BaseDownload, claimBaseWarning, detectRemoteDefaultBranch, fetchBaseBranch, remoteAddress, waitForBase } from "./default-branch";
import { prepareDesignSafeIntegration } from "./design-draft-guard";
import { GitError } from "./errors";
import { runGit } from "./git-exec";
import { fetchLfsFiles } from "./lfs-files";
import { withWorkspaceGitMutation } from "./mutation-lock";
import { branchDisplayName } from "./branch-naming";
import { getInProgressState } from "./repo";
import { getWorkspaceById, getWorkspaceLifecycle, updateWorkspace } from "./state";
import type { Workspace } from "./types";

import type { BaseRefreshResult as Outcome } from "../../../shared/workspace-base-refresh";

interface Receipt {
  workspace: Workspace;
  remote: string;
  address: string;
  start: string;
  age: Promise<number>;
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
  const age = Date.now() - seconds * 1000;
  return seconds > 0 && age > 86_400_000 ? Math.floor(age / 86_400_000) : 0;
}

export function rememberBaseRefresh(workspace: Workspace, download: BaseDownload & { address: string }, ref: string, start: string): string {
  const id = randomUUID();
  const { repoRoot, baseBranch } = workspace;
  const age = download.result.then(({ branch, refreshed }) =>
    refreshed || branch !== baseBranch ? 0 : baseAgeDays(repoRoot, ref, start)).catch(() => 0);
  receipts.set(id, { workspace, remote: download.remote, address: download.address, start, age, since: download.since });
  if (receipts.size > 128) receipts.delete(receipts.keys().next().value!);
  return id;
}

function current({ workspace, remote }: Receipt) {
  const ws = getWorkspaceById(workspace.id);
  return ws && !ws.organizationId && ws.placement === "local" && ws.archivedAt === null &&
    ws.createdAt === workspace.createdAt && ws.canonicalId === workspace.canonicalId &&
    ws.repoRoot === workspace.repoRoot && ws.path === workspace.path && ws.baseBranch === workspace.baseBranch &&
    !getWorkspaceLifecycle(ws.id) && resolveRepoGit(ws.repoRoot, ws).remote === remote && ws;
}

async function retryBase(receipt: Receipt, failure: Outcome): Promise<Outcome> {
  const { workspace: ws, remote, start } = receipt;
  const { repoRoot, baseBranch, path } = ws;
  if (await remoteAddress(repoRoot, remote) !== receipt.address) return failure;
  const { baseBranchExplicit } = resolveRepoGit(repoRoot, ws);
  const branchName = baseBranchExplicit ? baseBranch : await detectRemoteDefaultBranch(repoRoot, remote) ?? baseBranch;
  const result = await fetchBaseBranch(repoRoot, remote, branchName, baseBranchExplicit, true);
  if (!result.refreshed) return failure;
  return withWorkspaceGitMutation(path, async (): Promise<Outcome> => {
    if (!current(receipt)) return quiet;
    if (await remoteAddress(repoRoot, remote) !== receipt.address) return failure;
    const { workspaceOwnsManagedCheckout } = await import("./worktree");
    if (!await workspaceOwnsManagedCheckout(ws.id, ws.branch)) return { state: "has-work" };
    const target = await prepareDesignSafeIntegration({
      workspaceId: ws.id, path, repoRoot, target: `refs/remotes/${remote}/${result.branch}`,
      operation: "Merge", comparison: "merge-side", rejectAnyDirtyDesign: true,
    });
    const finish = (state: "updated" | "has-work"): Outcome => {
      if (baseBranch !== result.branch && current(receipt)) updateWorkspace(ws.id, { baseBranch: result.branch });
      return { state };
    };
    const [head, branch, dirty, operation] = await Promise.all([
      read(path, "rev-parse", "HEAD"), read(path, "symbolic-ref", "HEAD"),
      read(path, "status", "--porcelain", "-z", "--untracked-files=all", "--ignore-submodules=none"),
      getInProgressState(path),
    ]);
    if (head !== start || branch !== "refs/heads/" + ws.branch || dirty || operation ||
        await read(path, "merge-base", start, target) !== start) return finish("has-work");
    if (!current(receipt)) return quiet;
    if (target === start) return finish("updated");
    const since = Date.now();
    await runGit(path, ["merge", "--ff-only", "--no-squash", "--no-autostash", "--no-overwrite-ignore", target], { retryLock: false });
    fetchLfsFiles(path, { since });
    return await read(path, "rev-parse", branch) === target ? finish("updated") : failure;
  }).catch((error): Outcome => error instanceof GitError && error.code === "VALIDATION_FAILED"
    ? { state: "has-work" } : failure);
}

/** Only the creating Local client gets the receipt. A pending transfer may
 * outlive a bridge request, so subsequent reads join the same operation. */
export async function workspaceBaseRefresh(workspaceId: string, id: string, retry: boolean, shown = false): Promise<Outcome> {
  const receipt = receipts.get(id);
  if (!receipt || receipt.workspace.id !== workspaceId || !current(receipt)) return quiet;
  const days = await waitForBase(receipt.age, 5_000);
  if (days === undefined) return { state: "pending" };
  const ws = current(receipt);
  if (!ws || !days) return quiet;
  const result: Outcome = { state: "failed", days, branch: ws.baseBranch, name: ws.title || branchDisplayName(ws.branch) };
  if (!retry && !receipt.retry)
    return claimBaseWarning(ws.repoRoot, receipt.remote, ws.baseBranch, receipt.since, id, shown) ? result : quiet;
  receipt.retry ??= retryBase(receipt, result).catch(() => result);
  const outcome = await waitForBase(receipt.retry, 5_000);
  if (!outcome) return { state: "pending" };
  if (outcome.state === "failed") receipt.retry = undefined;
  else receipts.delete(id);
  return outcome;
}
