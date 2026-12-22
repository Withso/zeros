import { realpathSync } from "node:fs";
import path from "node:path";
import type { CheckoutRead } from "../../../shared/remote-checkout-contract";
import { allChangesFloor } from "../git/diff";
import type { Workspace } from "../git/types";
import { workspaceOwnsManagedCheckout } from "../git/worktree";
import { openedAt, readCheckout, readDiff, regularPath } from "./checkout";
import { directoryIdentity, gitFileIdentity, managedGitIdentity } from "./checkout-identity";

function identity(ws: Workspace) {
  if (realpathSync(ws.path) !== ws.path || realpathSync(ws.repoRoot) !== ws.repoRoot) return null;
  const folder = directoryIdentity(ws.path);
  const git = managedGitIdentity(ws.path, ws.repoRoot, ws.branch, false);
  if (!folder || !git || ("branch" in git && git.branch !== ws.branch)) return null;
  const index = gitFileIdentity(path.join(git.admin, "index"));
  if (!index) return null;
  return {
    stamp: JSON.stringify([ws.canonicalId, ws.path, ws.repoRoot, ws.branch, ws.baseBranch, folder, git.git, index]),
    detached: "rebasingFrom" in git ? { rebasingFrom: git.rebasingFrom } : "detached" in git ? { detached: true as const } : undefined,
  };
}

type Selected = () => Workspace | null;

/** Git verifies the registration, then the synchronous checks pin it and
 * the tracked set across each read. The Mac never repairs a checkout here. */
async function withCheckout<T>(selected: Selected, read: (ws: Workspace, current: () => boolean) => Promise<T>) {
  const ws = selected();
  if (!ws) return null;
  try {
    const proof = identity(ws);
    if (!proof || !await workspaceOwnsManagedCheckout(ws.id, proof.detached)) return null;
    const current = () => {
      const next = selected();
      return !!next && identity(next)?.stamp === proof.stamp;
    };
    if (!current()) return null;
    const value = await read(ws, current);
    return current() ? value : null;
  } catch {
    return null;
  }
}

export function readMacDiff(selected: Selected, limits: { maxBytes: number; maxFiles: number }, file?: string) {
  return withCheckout(selected, async ws => {
    const diff = await readDiff(ws.path, limits, file);
    return diff.files.every(entry => regularPath(ws.path, entry.path, true)) ? diff : null;
  });
}

export async function readMacCheckout(selected: Selected, request: CheckoutRead) {
  switch (request.operation) {
    case "checkout.list":
    case "checkout.read":
    case "git.status":
    case "git.hasChanges":
    case "git.changeCounts":
    case "git.changeLineCounts":
      return withCheckout(selected, (ws, current) =>
        readCheckout(ws.path, request, current, openedAt, () => allChangesFloor(ws), () => new Set()));
    default: return null;
  }
}
