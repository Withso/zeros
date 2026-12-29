import { AsyncLocalStorage } from "node:async_hooks";
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";

const mutationFlights = new Map<string, Promise<void>>();

interface WorkspaceMutationAdmission {
  active: boolean;
}

const workspaceMutationAdmissions = new AsyncLocalStorage<
  ReadonlyMap<string, WorkspaceMutationAdmission>
>();

async function workspaceMutationKey(workspacePath: string): Promise<string> {
  const resolved = path.resolve(workspacePath);
  try {
    return `worktree:${await realpath(resolved)}`;
  } catch {
    return `worktree:${resolved}`;
  }
}

async function canonicalPath(candidate: string): Promise<string> {
  try {
    return await realpath(candidate);
  } catch {
    return path.resolve(candidate);
  }
}

/** Resolve the repository-global ref/stash namespace without invoking Git while
 * an app mutation is already admitted. */
async function repositoryMutationKey(
  workspacePath: string,
): Promise<string | null> {
  const common = await commonGitDirectory(workspacePath);
  return common && `repository:${common}`;
}

/** Linked worktrees point at a per-worktree gitdir whose `commondir` resolves to
 * the shared repository `.git` directory. */
export async function commonGitDirectory(
  workspacePath: string,
): Promise<string | null> {
  const workspace = path.resolve(workspacePath);
  const dotGit = path.join(workspace, ".git");
  let gitDir: string;
  try {
    const dotGitStat = await lstat(dotGit);
    if (dotGitStat.isDirectory()) {
      gitDir = dotGit;
    } else if (dotGitStat.isFile()) {
      const pointer = await readFile(dotGit, "utf8");
      const match = /^gitdir:\s*(.+?)\s*$/im.exec(pointer);
      if (!match?.[1]) return null;
      gitDir = path.resolve(workspace, match[1]);
    } else {
      return null;
    }
  } catch {
    return null;
  }

  let commonDir = gitDir;
  try {
    const relativeCommonDir = (await readFile(
      path.join(gitDir, "commondir"),
      "utf8",
    )).trim();
    if (relativeCommonDir) commonDir = path.resolve(gitDir, relativeCommonDir);
  } catch {
    // A primary worktree's .git directory is already the common directory.
  }
  return canonicalPath(commonDir);
}

async function withMutationKey<T>(
  key: string,
  run: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  const inherited = workspaceMutationAdmissions.getStore();
  if (inherited?.get(key)?.active) return run();

  const previous = mutationFlights.get(key) ?? Promise.resolve();
  let release!: () => void;
  const turn = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queued = previous.then(() => turn);
  mutationFlights.set(key, queued);
  const admission: WorkspaceMutationAdmission = { active: false };
  const admissions = new Map(inherited);
  admissions.set(key, admission);
  try {
    if (signal) await waitForMutationAdmission(previous, signal);
    else await previous;
    signal?.throwIfAborted();
    admission.active = true;
    return await workspaceMutationAdmissions.run(admissions, run);
  } finally {
    admission.active = false;
    release();
    // A cancelled waiter must keep forwarding the previous owner's gate.
    // Deleting it before that owner exits would let a successor bypass it.
    void queued.then(() => {
      if (mutationFlights.get(key) === queued) mutationFlights.delete(key);
    });
  }
}

async function waitForMutationAdmission(
  previous: Promise<void>,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    await Promise.race([previous, cancelled]);
    signal.throwIfAborted();
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

/** Serialize app-owned mutations that can change either a live Design draft or
 * the same worktree's Git checkout/index/refs. A single re-entrant lane avoids
 * the former Git→Design / Design→Git lock inversion. Different worktrees stay
 * independent, and ordinary Code editing/building/testing stays outside it.
 *
 * The active bit matters for detached async work: AsyncLocalStorage context can
 * outlive the callback that created it, but an operation spawned and forgotten
 * must not retain authority after its admitted parent has released the lane.
 * An optional signal cancels queued admission; an admitted mutation is always
 * joined and owns cancellation of its own work. */
export async function withWorkspaceMutation<T>(
  workspacePath: string,
  run: () => Promise<T>,
  options: { signal?: AbortSignal } = {},
): Promise<T> {
  options.signal?.throwIfAborted();
  const key = await workspaceMutationKey(workspacePath);
  return withMutationKey(key, run, options.signal);
}

/** `repository` covers steps that can move refs, tags or stashes shared by
 * linked worktrees. `worktree` is only for steps that touch this checkout's
 * own index and files, so they never queue behind another workspace's push. */
export type WorkspaceGitMutationScope = "repository" | "worktree";

/** Git-facing name retained at call sites to make the mutation authority
 * obvious. It first owns the exact worktree, then (for repository scope) the
 * repository-global ref and stash namespace shared by linked worktrees. This
 * fixed order keeps separate checkouts independently editable while preventing
 * two app-owned history mutations from racing the same branch tip. */
export async function withWorkspaceGitMutation<T>(
  workspacePath: string,
  run: () => Promise<T>,
  options: { scope?: WorkspaceGitMutationScope } = {},
): Promise<T> {
  const scope = options.scope ?? "repository";
  const [worktreeKey, repositoryKey] = await Promise.all([
    workspaceMutationKey(workspacePath),
    scope === "repository" ? repositoryMutationKey(workspacePath) : null,
  ]);
  const inherited = workspaceMutationAdmissions.getStore();
  const activeWorktreeKey = inherited
    ? [...inherited].find(
        ([key, admission]) => key.startsWith("worktree:") && admission.active,
      )?.[0]
    : undefined;
  if (activeWorktreeKey && activeWorktreeKey !== worktreeKey) {
    throw new Error(
      "A nested Git mutation cannot target a different worktree; finish the current workspace mutation first.",
    );
  }
  return withMutationKey(worktreeKey, () =>
    repositoryKey ? withMutationKey(repositoryKey, run) : run(),
  );
}
