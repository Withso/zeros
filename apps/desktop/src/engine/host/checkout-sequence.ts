import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CheckoutRefused, CheckoutUncertain, type CheckoutWrite } from "../../../shared/remote-checkout-contract";
import { runGitRead } from "../git/git-exec";
import { gitIndexFingerprint } from "../git/index-fingerprint";
import { abortOperation, cherryPick, continueOperation, rebase, revert } from "../git/ops";
import { hasGitAuthor } from "./git-author";
import { ancestor, hasConflictMarkers, operationInProgress, resolve, unmergedPaths, untrackedInTheWay } from "./checkout-merge";

type Finish = Extract<CheckoutWrite, { operation: "git.abort" | "git.continue" }>;
type Checkout = { nativeWorkspaceId: string; path: string; admin: string; rebasingFrom?: string };

// A host replays commits only. A custom sequencer plan can execute commands or update other branches.
function simpleRebase(admin: string) {
  const dir = join(admin, "rebase-merge");
  if (["update-refs", "autostash", "strategy", "strategy_opts"].some(name => lstatSync(join(dir, name), { throwIfNoEntry: false }))) return false;
  let file: number;
  // What is checked is what is read. Windows has neither flag.
  try { file = openSync(join(dir, "git-rebase-todo"), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)); } catch { return false; }
  try {
    const stat = fstatSync(file);
    return stat.isFile() && stat.size <= 1024 * 1024 && readFileSync(file, "utf8").split("\n")
      .every(line => !line.trim() || /^pick (?:[0-9a-f]{40}|[0-9a-f]{64})(?: |$)/.test(line));
  } finally { closeSync(file); }
}

export async function unpublished(root: string, range: string, publisher: boolean) {
  const count = async (...args: string[]) =>
    (await runGitRead(root, ["rev-list", "--count", range, ...args], { timeoutMs: 15_000 })).stdout.trim();
  const commits = await count();
  // The existing publisher pushes from a separate bare repository without advancing tracking refs.
  return commits === "0" || (!publisher && commits === await count("--not", "--remotes"));
}

export async function finishSequence(checkout: Checkout, request: Finish, beforeSpawn: () => void, publisher: boolean) {
  const { path: root, nativeWorkspaceId, admin, rebasingFrom } = checkout;
  const { expectedTarget, expectedIndexFingerprint } = request.params;
  const progress = await operationInProgress(root);
  if (!progress || progress.kind !== request.params.kind || progress.target !== expectedTarget) return null;
  const { kind } = progress;
  const head = await resolve(root, "HEAD");
  if (!head || await gitIndexFingerprint(root, undefined, head) !== expectedIndexFingerprint) return null;
  if (kind === "rebase" && !rebasingFrom) return null;
  const allowed = () => {
    if (kind === "rebase") return request.operation === "git.abort" || simpleRebase(admin);
    return kind === "merge" || !lstatSync(join(admin, "sequencer"), { throwIfNoEntry: false });
  };
  if (!allowed()) return null;
  const checked = (actual: string) => {
    if (actual !== kind || !allowed()) throw new Error("Operation changed");
    beforeSpawn();
  };
  if (request.operation === "git.abort") {
    if (rebasingFrom) {
      const { stdout } = await runGitRead(root, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=no"]);
      if (stdout.split("\0").some(row => row && row[1] !== " " && !/^(?:[ADU]U|U[AD]|AA|DD)/.test(row))) return null;
      if ((await untrackedInTheWay(root, rebasingFrom, { resetIndex: true })).total) return null;
    }
    await abortOperation(nativeWorkspaceId, checked);
    const sha = await resolve(root, "HEAD");
    if (!sha || (rebasingFrom && sha !== rebasingFrom) || await operationInProgress(root)) throw new CheckoutUncertain();
    return { state: "aborted", kind, sha };
  }
  const unmerged = await unmergedPaths(root);
  if (unmerged.total) return { state: "conflicted", sha: head, conflicts: unmerged.conflicts, truncated: unmerged.truncated };
  if (await hasConflictMarkers(root)) return null;
  if (rebasingFrom) {
    if (!await unpublished(root, head + ".." + rebasingFrom, publisher)) return null;
    if ((await untrackedInTheWay(root, head, { replayRange: expectedTarget + ".." + rebasingFrom })).total) return null;
  }
  if (!await hasGitAuthor(root)) throw new CheckoutRefused("git-identity-missing");
  await continueOperation(nativeWorkspaceId, checked);
  const sha = await resolve(root, "HEAD");
  if (!sha) throw new CheckoutUncertain();
  const next = await operationInProgress(root);
  if (!next) return { state: "continued", sha };
  const paths = await unmergedPaths(root);
  if (next.kind !== kind || !next.target || !paths.total) throw new CheckoutUncertain();
  return { state: "conflicted", sha, conflicts: paths.conflicts, truncated: paths.truncated };
}

type SequenceStart = Extract<CheckoutWrite, { operation: "git.rebase" | "git.revert" | "git.cherryPick" }>;

export async function startSequence(checkout: Checkout, request: SequenceStart, beforeSpawn: () => void, publisher: boolean) {
  const { path: root, nativeWorkspaceId: workspaceId } = checkout;
  const { expectedHead: head, expectedTarget: target, expectedIndexFingerprint } = request.params;
  const read = async (...args: string[]) => (await runGitRead(root, args, { timeoutMs: 15_000 })).stdout;
  if (await operationInProgress(root) || await resolve(root, "HEAD") !== head ||
      await gitIndexFingerprint(root, undefined, head) !== expectedIndexFingerprint || await resolve(root, target) !== target) return null;
  const dirty = { state: "dirty", sha: head };
  if (await read("status", "--porcelain=v1", "-z", "--untracked-files=normal")) return dirty;
  const kind = request.operation === "git.rebase" ? "rebase" : request.operation === "git.revert" ? "revert" : "cherry-pick";
  if (kind === "revert") {
    if (!await ancestor(root, target, head)) return null;
  } else if (!await read("for-each-ref", "--count=1", "--format=%(objectname)", "--contains=" + target, "refs/heads", "refs/remotes", "refs/tags")) {
    return null;
  }
  const replayRange = kind === "rebase" ? target + ".." + head : undefined;
  if (replayRange ? !await unpublished(root, replayRange, publisher) : await resolve(root, target + "^2")) return null;
  const incoming = kind === "revert" ? await resolve(root, target + "^") : target;
  if (incoming && (await untrackedInTheWay(root, incoming, { replayRange })).total) return dirty;
  if (!await hasGitAuthor(root)) throw new CheckoutRefused("git-identity-missing");
  if (kind === "rebase") await rebase({ workspaceId, ontoBranch: target }, beforeSpawn);
  else if (kind === "revert") await revert({ workspaceId, sha: target }, beforeSpawn);
  else await cherryPick({ workspaceId, sha: target }, beforeSpawn);
  const sha = await resolve(root, "HEAD");
  if (!sha) throw new CheckoutUncertain();
  const progress = await operationInProgress(root);
  if (progress) {
    const paths = await unmergedPaths(root);
    if (progress.kind !== kind || !progress.target || !paths.total ||
        (kind !== "rebase" && (progress.target !== target || sha !== head))) throw new CheckoutUncertain();
    return { state: "conflicted", sha, conflicts: paths.conflicts, truncated: paths.truncated };
  }
  if (kind === "rebase") {
    if (!await ancestor(root, target, sha)) throw new CheckoutUncertain();
    return { state: "rebased", sha };
  }
  if (await resolve(root, sha + "^") !== head) throw new CheckoutUncertain();
  return { state: kind === "revert" ? "reverted" : "picked", sha };
}
