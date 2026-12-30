import { realpathSync } from "node:fs";
import path from "node:path";
import type { CheckoutRead } from "../../../shared/remote-checkout-contract";
import { allChangesFloor } from "../git/diff";
import { commonGitDirectory } from "../git/mutation-lock";
import type { Workspace } from "../git/types";
import { workspaceOwnsManagedCheckout } from "../git/worktree";
import type { CheckoutLists } from "./checkout-lists";
import { openedAt, readCheckout, readDiff } from "./checkout";
import type { ProvenCheckout } from "./checkout-attachments";
import { directoryIdentity, gitFileIdentity, managedGitIdentity, smallFile } from "./checkout-identity";

function identity(ws: Workspace) {
  if (realpathSync(ws.path) !== ws.path || realpathSync(ws.repoRoot) !== ws.repoRoot) return null;
  const folder = directoryIdentity(ws.path);
  const git = managedGitIdentity(ws.path, ws.repoRoot, ws.branch, false);
  if (!folder || !git) return null;
  const index = gitFileIdentity(path.join(git.admin, "index"));
  if (!index) return null;
  return {
    stamp: JSON.stringify([ws.canonicalId, ws.path, ws.repoRoot, ws.branch, ws.baseBranch, folder, git.git]),
    index,
    // Git may have switched branches before the Mac refreshed its workspace row.
    checkedOut: "branch" in git ? git.branch : "rebasingFrom" in git ? { rebasingFrom: git.rebasingFrom }
      : "detached" in git ? { detached: true as const } : undefined,
  };
}

type Selected = () => Workspace | null;

/** Git verifies the registration, then the synchronous checks pin it and
 * the tracked set across each read. The Mac never repairs a checkout here. */
async function withCheckout<T>(selected: Selected, read: (ws: Workspace, current: () => boolean, index: string) => Promise<T>) {
  try {
    const ws = selected();
    const proof = ws && identity(ws);
    if (!ws || !proof) return null;
    const index = () => {
      const next = selected();
      const check = next && identity(next);
      return check?.stamp === proof.stamp ? check.index : null;
    };
    // A concurrent Git command can replace the index without changing the
    // checkout. Only that change is retryable, never a replacement workspace.
    let expected: string | null = proof.index;
    for (let attempt = 0; attempt < 3 && expected; attempt++) {
      if (!await workspaceOwnsManagedCheckout(ws.id, proof.checkedOut)) return null;
      const current = () => index() === expected;
      if (current()) {
        try {
          const value = await read(ws, current, expected);
          if (current()) return value;
        } catch {
          if (current()) return null;
        }
      }
      expected = index();
    }
  } catch {
    return null;
  }
  return null;
}

/** The very folder a workspace has, whoever made it and whatever is checked out in it, with what ties it to its repository. */
function placeOf(ws: Workspace) {
  const root = realpathSync(ws.path), folder = directoryIdentity(root), link = path.join(root, ".git");
  const file = smallFile(link), named = file && /^gitdir:\s*(.+?)\s*$/im.exec(file.text)?.[1];
  const git = file ? named && directoryIdentity(realpathSync(path.resolve(root, named))) : directoryIdentity(link);
  return folder && git ? { root, stamp: JSON.stringify([ws.canonicalId, root, ws.repoRoot, folder, file, git]) } : null;
}

/** For a file beside the tracked ones, in every workspace whose own chat attaches files here: also a worktree that Zeros only opened,
 * and one that is reached through a link. An agent may commit and switch branches while it arrives. */
export async function provenMacCheckout(selected: Selected): Promise<ProvenCheckout | null> {
  try {
    const ws = selected(), place = ws && placeOf(ws), repository = place && await commonGitDirectory(place.root);
    if (!repository || repository !== await commonGitDirectory(ws.repoRoot)) return null;
    const current = () => {
      try {
        const next = selected();
        return !!next && placeOf(next)?.stamp === place.stamp;
      } catch { return false; }
    };
    return current() ? { root: place.root, owned: current, current } : null;
  } catch {
    return null;
  }
}

export function readMacDiff(selected: Selected, limits: { maxBytes: number; maxFiles: number }, file?: string) {
  return withCheckout(selected, ws => readDiff(ws.path, limits, file));
}

export async function readMacCheckout(selected: Selected, request: CheckoutRead, cache: CheckoutLists) {
  switch (request.operation) {
    case "checkout.list":
    case "checkout.read":
    case "git.status":
    case "git.hasChanges":
    case "git.changeCounts":
    case "git.changeLineCounts":
      return withCheckout(selected, (ws, current, version) =>
        readCheckout(ws.path, request, current, openedAt, () => allChangesFloor(ws), () => new Set(), { cache, version }));
    default: return null;
  }
}
