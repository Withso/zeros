import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CheckoutRefused, CheckoutUncertain, type CheckoutWrite } from "../../../shared/remote-checkout-contract";
import { runGitRead } from "../git/git-exec";
import { gitIndexFingerprint } from "../git/index-fingerprint";
import { abortOperation, continueOperation } from "../git/ops";
import { hasConflictMarkers, identity, operationInProgress, resolve, unmergedPaths, untrackedInTheWay } from "./checkout-merge";

type Finish = Extract<CheckoutWrite, { operation: "git.abort" | "git.continue" }>;
type Checkout = { nativeWorkspaceId: string; path: string; admin: string; rebasingFrom?: string };

// A host replays commits only. A custom sequencer plan can execute commands or update other branches.
function simpleRebase(admin: string) {
  const dir = join(admin, "rebase-merge");
  if (["update-refs", "autostash", "strategy", "strategy_opts"].some(name => lstatSync(join(dir, name), { throwIfNoEntry: false }))) return false;
  const file = join(dir, "git-rebase-todo");
  const stat = lstatSync(file, { throwIfNoEntry: false });
  return stat?.isFile() && stat.size <= 1024 * 1024 && readFileSync(file, "utf8").split("\n")
    .every(line => !line.trim() || /^pick (?:[0-9a-f]{40}|[0-9a-f]{64})(?: |$)/.test(line));
}

export async function finishSequence(checkout: Checkout, request: Finish, beforeSpawn: () => void) {
  const { path: root, nativeWorkspaceId, admin, rebasingFrom } = checkout;
  const { expectedTarget, expectedIndexFingerprint } = request.params;
  const progress = await operationInProgress(root);
  const expectedKind: string = request.params.kind;
  if (!progress || progress.kind !== expectedKind || progress.target !== expectedTarget) return null;
  const { kind } = progress;
  const head = await resolve(root, "HEAD");
  if (!head || await gitIndexFingerprint(root, undefined, head) !== expectedIndexFingerprint) return null;
  if (kind === "rebase" && !rebasingFrom) return null;
  const checked = (actual: string) => {
    if (actual !== kind || (kind === "rebase" && request.operation === "git.continue" && !simpleRebase(admin)))
      throw new Error("Operation changed");
    beforeSpawn();
  };
  if (request.operation === "git.abort") {
    if (rebasingFrom) {
      const { stdout } = await runGitRead(root, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=no"]);
      if (stdout.split("\0").some(row => row && row[1] !== " " && !/^(?:[ADU]U|U[AD]|AA|DD)/.test(row))) return null;
      if ((await untrackedInTheWay(root, rebasingFrom)).total) return null;
    }
    await abortOperation(nativeWorkspaceId, checked);
    const sha = await resolve(root, "HEAD");
    if (!sha || (rebasingFrom && sha !== rebasingFrom) || await operationInProgress(root)) throw new CheckoutUncertain();
    return { state: "aborted", kind, sha };
  }
  const unmerged = await unmergedPaths(root);
  if (unmerged.total) return { state: "conflicted", sha: head, conflicts: unmerged.conflicts, truncated: unmerged.truncated };
  if (await hasConflictMarkers(root) || (kind === "rebase" && !simpleRebase(admin))) return null;
  if (!await identity(root)) throw new CheckoutRefused("git-identity-missing");
  await continueOperation(nativeWorkspaceId, checked);
  const sha = await resolve(root, "HEAD");
  if (!sha) throw new CheckoutUncertain();
  const next = await operationInProgress(root);
  if (!next) return { state: "continued", sha };
  const paths = await unmergedPaths(root);
  if (next.kind !== kind || !next.target || !paths.total) throw new CheckoutUncertain();
  return { state: "conflicted", sha, conflicts: paths.conflicts, truncated: paths.truncated };
}
