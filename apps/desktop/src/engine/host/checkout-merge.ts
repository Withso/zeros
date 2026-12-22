import { lstatSync, type Stats } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { checkoutPath, CheckoutRefused, CheckoutUncertain, MAX_ENTRIES, type CheckoutWrite } from "../../../shared/remote-checkout-contract";
import { assertDesignCommitMetadata } from "../git/design-checkpoint";
import { GitError } from "../git/errors";
import { runGit, runGitRead } from "../git/git-exec";
import { gitIndexFingerprint } from "../git/index-fingerprint";
import { createCommitIndexSnapshot } from "../git/ops";
import { getInProgressState } from "../git/repo";
import { pathspecBatches } from "./checkout-pathspecs";

type Params<K extends CheckoutWrite["operation"]> = Extract<CheckoutWrite, { operation: K }>["params"];
type Env = { GIT_INDEX_FILE: string };

export const PSEUDO_REFS = { merge: "MERGE_HEAD", rebase: "REBASE_HEAD", "cherry-pick": "CHERRY_PICK_HEAD", revert: "REVERT_HEAD" } as const;

const read = async (root: string, args: string[], env?: Env) =>
  (await runGitRead(root, args, { timeoutMs: 15_000, maxBufferBytes: 16 * 1024 * 1024, env })).stdout;

export async function resolve(root: string, name: string): Promise<string | null> {
  try { return (await read(root, ["rev-parse", "--verify", "--quiet", name + "^{commit}"])).trim() || null; }
  catch { return null; }
}

export async function ancestor(root: string, older: string, newer: string): Promise<boolean> {
  try {
    await read(root, ["merge-base", "--is-ancestor", older, newer]);
    return true;
  } catch (error) {
    if (error instanceof GitError && error.context?.exitCode === 1) return false;
    throw error;
  }
}

/** Unmerged paths, each once. A name the contract cannot carry is counted, not listed. */
export async function unmergedPaths(root: string, env?: Env) {
  const records = (await read(root, ["ls-files", "--unmerged", "-z"], env)).split("\0").filter(Boolean);
  const all = [...new Set(records.map(record => record.slice(record.indexOf("\t") + 1)))];
  const conflicts = all.filter(name => checkoutPath.safeParse(name).success).slice(0, MAX_ENTRIES);
  return { total: all.length, conflicts, truncated: conflicts.length < all.length };
}

export async function operationInProgress(root: string) {
  const kind = await getInProgressState(root);
  return kind ? { kind, target: await resolve(root, PSEUDO_REFS[kind]) } : null;
}

/** `ls-files` of exactly `names`, in as many calls as their length needs. */
export async function listFiles(root: string, options: string[], names: string[], icase: boolean) {
  const magic = icase ? ":(icase,literal)" : ":(literal)";
  const listed: string[] = [];
  for (const specs of pathspecBatches(names.map(name => magic + name))) {
    listed.push(...(await read(root, ["ls-files", "-z", ...options, "--", ...specs])).split("\0").filter(Boolean));
  }
  return listed;
}

// Every file Git does not track that the merge would overwrite, ignored ones included: a true merge writes each file the
// target adds even with --no-overwrite-ignore (Git 2.50 ort). Tracked changes were refused first. On a case-insensitive
// checkout (core.ignorecase) an added path can find a tracked file or folder under another case, as a case-only rename
// does, so names compare case-insensitively.
export async function untrackedInTheWay(root: string, target: string, options: { replayRange?: string; resetIndex?: boolean } = {}) {
  const additions = ["--name-only", "-z", "--no-renames", "--diff-filter=A"];
  const direct = options.resetIndex
    ? await read(root, ["diff", "--cached", "--name-only", "-z", "--no-renames", "--diff-filter=D", target, "--"])
    : await read(root, ["diff-tree", "-r", ...additions, "HEAD", target, "--"]);
  // A replay can create and then delete a file absent at both endpoints.
  const replay = options.replayRange ? await read(root, ["log", "--format=", "--no-show-signature", "--no-notes", ...additions, options.replayRange, "--"]) : "";
  const added = new Set((direct + replay).split("\0").filter(Boolean));
  const icase = await read(root, ["config", "--bool", "core.ignorecase"]).then(value => value.trim() === "true", () => false);
  const fold = (name: string) => icase ? name.toLowerCase() : name;
  // Each prefix is examined once, however many added files share it: this runs on the host's event loop.
  const stats = new Map<string, Stats | undefined>();
  const stat = (prefix: string) => {
    if (!stats.has(prefix)) stats.set(prefix, lstatSync(path.join(root, prefix), { throwIfNoEntry: false }));
    return stats.get(prefix);
  };
  const found = new Set<string>(), files = new Set<string>(), folders = new Set<string>();
  for (const name of added) {
    const parts = name.split("/");
    for (let depth = 1; depth <= parts.length; depth++) {
      const prefix = parts.slice(0, depth).join("/");
      const existing = stat(prefix);
      if (!existing) break;
      if (depth === parts.length) (existing.isDirectory() ? folders : files).add(prefix);
      else if (!existing.isDirectory()) { files.add(prefix); break; }
    }
  }
  if (!files.size && !folders.size) return { total: 0, paths: [], truncated: false };
  // A tracked file in the target's way is an ordinary change or conflict.
  const tracked = new Set((await listFiles(root, [], [...files], icase)).map(fold));
  for (const name of files) if (!tracked.has(fold(name))) found.add(name);
  // Git clears a folder in the target's way of its tracked files and empty folders, and refuses to lose anything else in it.
  const inside = await listFiles(root, ["--others", "--directory", "--no-empty-directory"], [...folders].map(name => name + "/"), icase);
  for (const name of inside) found.add(name.replace(/\/$/, ""));
  const all = [...found].sort();
  const paths = all.filter(name => checkoutPath.safeParse(name).success).slice(0, MAX_ENTRIES);
  return { total: all.length, paths, truncated: paths.length < all.length };
}

export async function identity(root: string): Promise<boolean> {
  try {
    await runGit(root, ["var", "GIT_AUTHOR_IDENT"], { timeoutMs: 5_000 });
    await runGit(root, ["var", "GIT_COMMITTER_IDENT"], { timeoutMs: 5_000 });
    return true;
  } catch { return false; }
}

/**
 * Merges the fetched published branch into HEAD. Null when an expectation no
 * longer holds or nothing changed. Untracked files block it only where it
 * would overwrite them. Once Git started, a state that is neither the merge
 * nor its conflict stop is uncertain.
 */
export async function mergeIncoming(root: string, incoming: string, params: Params<"git.merge">, message: string,
  beforeSpawn: () => void) {
  const { mode, expectedHead, expectedTarget } = params;
  if (await resolve(root, "HEAD") !== expectedHead || await resolve(root, incoming) !== expectedTarget) return null;
  if (await getInProgressState(root)) return null;
  if (await read(root, ["status", "--porcelain=v1", "--untracked-files=no"])) return { state: "dirty" as const, sha: expectedHead };
  const fastForward = await ancestor(root, expectedHead, expectedTarget);
  if (!fastForward) {
    if (mode === "ff-only") return { state: "diverged" as const, sha: expectedHead };
    if (await ancestor(root, expectedTarget, expectedHead)) return { state: "merged" as const, sha: expectedHead };
  }
  const untracked = await untrackedInTheWay(root, expectedTarget);
  if (untracked.total) return params.includeUntracked
    ? { state: "untracked" as const, sha: expectedHead, paths: untracked.paths, truncated: untracked.truncated }
    : { state: "dirty" as const, sha: expectedHead };
  if (!fastForward && !await identity(root)) throw new CheckoutRefused("git-identity-missing");
  const before = await gitIndexFingerprint(root);
  const worktree = await read(root, ["status", "--porcelain=v1", "-z", "--untracked-files=normal"]);
  const args = fastForward ? ["merge", "--ff-only", "--no-edit", "--no-autostash", "--no-overwrite-ignore", expectedTarget]
    : ["merge", "--no-ff", "--no-edit", "--no-autostash", "--no-overwrite-ignore", "--no-rerere-autoupdate", "-m", message, expectedTarget];
  let spawned = false, failed = false;
  try {
    await runGit(root, args, { beforeSpawn: () => { beforeSpawn(); spawned = true; }, timeoutMs: 60_000 });
  } catch (error) {
    if (!spawned) throw error;
    failed = true;
  }
  const head = await resolve(root, "HEAD");
  if (!failed) {
    const merged = fastForward ? head === expectedTarget
      : head !== null && await resolve(root, head + "^1") === expectedHead && await resolve(root, head + "^2") === expectedTarget &&
        await resolve(root, head + "^3") === null;
    if (!merged || await getInProgressState(root)) throw new CheckoutUncertain();
    return { state: "merged" as const, sha: head! };
  }
  if (head !== expectedHead) throw new CheckoutUncertain();
  const progress = await operationInProgress(root);
  if (!progress) {
    // Refused before changing anything, for a reason found only by Git itself.
    if (await gitIndexFingerprint(root) === before && await read(root, ["status", "--porcelain=v1", "-z", "--untracked-files=normal"]) === worktree)
      return null;
    throw new CheckoutUncertain();
  }
  const unmerged = await unmergedPaths(root);
  if (progress.kind !== "merge" || progress.target !== expectedTarget || !unmerged.total) throw new CheckoutUncertain();
  return { state: "conflicted" as const, sha: expectedHead, conflicts: unmerged.conflicts, truncated: unmerged.truncated };
}

// MERGE_MSG as `git commit` would clean it: comment lines and surrounding blank lines removed.
async function mergeMessage(root: string, target: string) {
  const fallback = `Merge commit '${target}'`;
  try {
    const file = path.resolve(root, (await read(root, ["rev-parse", "--git-path", "MERGE_MSG"])).trim());
    const text = (await readFile(file, "utf8")).split("\n").filter(line => !line.startsWith("#")).join("\n").trim();
    return text && text.length <= 4096 && !text.includes("\0") ? text : fallback;
  } catch { return fallback; }
}

export async function hasConflictMarkers(root: string, env?: Env) {
  try {
    await runGitRead(root, ["diff", "--cached", "--check", "--no-color", "--no-ext-diff", "--no-textconv", "--"],
      { env: { ...env, LC_ALL: "C" }, timeoutMs: 15_000 });
    return false;
  } catch (error) {
    // Git honors conflict-marker-size. Exit 2 also covers unrelated whitespace warnings.
    if (!(error instanceof GitError) || error.context?.exitCode !== 2) throw error;
    const output = (error.cause as { stdout?: string })?.stdout;
    if (!output) throw error;
    return output.includes("leftover conflict marker");
  }
}

/**
 * Records the merge from a copy of the index, so the commit holds exactly the
 * index the controller reviewed. HEAD moves only from the commit it was on.
 */
export async function concludeMerge(root: string, params: Params<"git.continue">, beforeSpawn: () => void) {
  const progress = await operationInProgress(root);
  if (progress?.kind !== "merge" || progress.target !== params.expectedTarget) return null;
  const head = await resolve(root, "HEAD");
  const pending = (await readFile(path.resolve(root, (await read(root, ["rev-parse", "--git-path", "MERGE_HEAD"])).trim()), "utf8"))
    .split("\n").filter(Boolean);
  // One incoming commit only: an octopus merge is concluded with Git itself.
  if (!head || pending.length !== 1 || pending[0] !== params.expectedTarget) return null;
  const snapshot = await createCommitIndexSnapshot(root, head);
  try {
    if (await gitIndexFingerprint(root, snapshot.env, head) !== params.expectedIndexFingerprint) return null;
    const unmerged = await unmergedPaths(root, snapshot.env);
    if (unmerged.total) return { state: "conflicted" as const, sha: head, conflicts: unmerged.conflicts, truncated: unmerged.truncated };
    // As a Local continue: a merge commits Code and Design together, so its Design registrations must stay consistent.
    const staged = (await read(root, ["diff-index", "--cached", "--name-only", "-z", "--no-renames", head, "--"], snapshot.env))
      .split("\0").filter(Boolean);
    if (await hasConflictMarkers(root, snapshot.env)) return null;
    await assertDesignCommitMetadata(root, snapshot.env, staged);
    if (!await identity(root)) throw new CheckoutRefused("git-identity-missing");
    const tree = (await runGit(root, ["write-tree"], { env: snapshot.env, timeoutMs: 30_000 })).stdout.trim();
    const message = await mergeMessage(root, params.expectedTarget);
    const commit = (await runGit(root, ["commit-tree", tree, "-p", head, "-p", params.expectedTarget, "-m", message],
      { timeoutMs: 15_000 })).stdout.trim();
    await runGit(root, ["update-ref", "-m", "commit (merge): " + message.split("\n", 1)[0]!.slice(0, 200), "HEAD", commit, head],
      { beforeSpawn, timeoutMs: 15_000 });
    // The branch moved: from here any failure leaves the outcome uncertain.
    await runGit(root, ["merge", "--quit"], { timeoutMs: 15_000 }).catch(() => { throw new CheckoutUncertain(); });
    if (await resolve(root, "HEAD") !== commit || await getInProgressState(root)) throw new CheckoutUncertain();
    return { state: "merged" as const, sha: commit };
  } finally {
    await rm(snapshot.directory, { recursive: true, force: true }).catch(() => {});
  }
}
