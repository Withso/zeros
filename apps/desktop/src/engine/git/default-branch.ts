// ──────────────────────────────────────────────────────────
// Remote-aware base-branch helpers
// ──────────────────────────────────────────────────────────
//
// Small, best-effort git probes used when basing a new worktree on the remote
// (createWorkspace) and when resolving a Local-main "changes vs origin" diff.
// Every probe is non-fatal: a failure (offline, no remote, unset symref) returns
// false/null so the caller can fall back to a local ref. Network probes go
// through runGit so HTTPS remotes use the same scoped credential broker as
// push/clone instead of falling through to an ambient system helper.
// ──────────────────────────────────────────────────────────

import { RemoteGithubBranchSchema } from "@zeros/protocol/remote-github";
import { assertSafeGitRef, runGit } from "./git-exec";

async function git(
  cwd: string,
  args: string[],
  timeoutMs?: number,
): Promise<string> {
  const { stdout } = await runGit(cwd, args, {
    maxBufferBytes: 4 * 1024 * 1024,
    // Network probes (ls-remote) must be bounded — they sit on the
    // create-workspace reply path. A local probe (symbolic-ref) passes no
    // timeout (it can't hang). 0/undefined = no timeout (Node default).
    timeoutMs,
  });
  return stdout.trim();
}

/** True when the repo has a remote with the given name (default "origin"). */
export async function repoHasRemote(repoRoot: string, remote = "origin"): Promise<boolean> {
  return !!await remoteAddress(repoRoot, remote);
}

export async function remoteAddress(repoRoot: string, remote: string) {
  // `remote` is sourced from layered TOML (`git.remote`), which a paired relay
  // device can write — refuse a leading-"-" value before it reaches git as a
  // positional (flag injection). Throws VALIDATION_FAILED; fails the create loud.
  assertSafeGitRef(remote, "remote");
  return git(repoRoot, ["remote", "get-url", remote], 5_000).catch(() => null);
}

/** True when a git ref resolves locally (e.g. `refs/remotes/origin/main`,
 *  `refs/heads/main`). `--verify --quiet` exits non-zero (→ false) when absent. */
export async function refExists(
  repoRoot: string,
  ref: string,
): Promise<boolean> {
  try {
    await git(repoRoot, ["rev-parse", "--verify", "--quiet", ref]);
    return true;
  } catch {
    return false;
  }
}

const FETCH_FRESH_MS = 60_000;
const lastFetchAt = new Map<string, number>();
const inFlightFetches = new Map<string, Promise<boolean>>();
const reported = new Map<string, string>();
const baseFlights = new Map<string, Promise<BaseResult>>();
/** ls-remote HEAD memo — see detectRemoteDefaultBranch. A remote's default
 *  branch changes ~never; re-probing it over the network on every create was
 *  up to 5s of the create reply path for repos without a local origin/HEAD. */
const DETECT_HEAD_TTL_MS = 10 * 60_000;
const lsRemoteHeadMemo = new Map<string, { branch: string; at: number; stale?: string }>();

/** Test seam: forget fetch/default-branch freshness (all repos, or one
 *  repo+remote). */
export function resetFetchFreshness(
  repoRoot?: string,
  remote = "origin",
): void {
  if (repoRoot === undefined) {
    lastFetchAt.clear();
    reported.clear();
    baseFlights.clear();
    inFlightFetches.clear();
    lsRemoteHeadMemo.clear();
  } else {
    const key = `${repoRoot}\0${remote}`;
    for (const cache of [lastFetchAt, reported, baseFlights]) {
      for (const entry of cache.keys()) if (entry === key || entry.startsWith(key + "\0")) cache.delete(entry);
    }
    inFlightFetches.delete(key);
    lsRemoteHeadMemo.delete(key);
  }
}

/** Best-effort `git fetch <remote>`. Non-fatal — returns false on any failure
 *  (offline, auth, no remote) so the caller falls back to a local base. Bounded
 *  by a hard 8s timeout for the full catalog and default rename fallback.
 *
 *  Freshness memo: skipped (→ true) when this repo+remote was successfully
 *  fetched < 60s ago — pass `force: true` for an explicit user-driven freshen
 *  that must really hit the network (the branch-picker refresh looking for a
 *  just-pushed branch).
 *
 *  Wait cap: with `maxWaitMs`, the CALLER stops waiting after that long (→
 *  false, fall back to local refs) but the fetch keeps running detached and
 *  still lands in the ref store + freshness memo — so a slow network costs one
 *  create a short wait instead of a stall, and the next create is fresh AND
 *  instant. Concurrent calls for the same repo+remote share one in-flight
 *  fetch. */
export async function fetchRemote(
  repoRoot: string,
  remote = "origin",
  opts: { force?: boolean; maxWaitMs?: number } = {},
): Promise<boolean> {
  assertSafeGitRef(remote, "remote"); // see repoHasRemote — flag-injection guard
  const key = `${repoRoot}\0${remote}`;
  const last = lastFetchAt.get(key);
  if (!opts.force && last !== undefined && Date.now() - last < FETCH_FRESH_MS) {
    return true; // refs are fresh enough for a best-effort base resolve
  }
  let flight = inFlightFetches.get(key);
  if (!flight) {
    const started: Promise<boolean> = runGit(repoRoot, ["fetch", remote], {
      maxBufferBytes: 16 * 1024 * 1024,
      // Hard bound so a hung network can't pin the process — the fetch is
      // best-effort and callers fall back to the local base on failure.
      timeoutMs: 8_000,
    })
      .then(() => {
        lastFetchAt.set(key, Date.now());
        for (const entry of reported.keys()) if (entry.startsWith(key + "\0")) reported.delete(entry);
        return true;
      })
      .catch(() => false)
      .finally(() => {
        if (inFlightFetches.get(key) === started) inFlightFetches.delete(key);
      });
    flight = started;
    inFlightFetches.set(key, started);
  }
  const waitMs = opts.maxWaitMs;
  if (waitMs === undefined || waitMs <= 0) return flight;
  return await waitForBase(flight, waitMs) ?? false;
}

/** Resolve a remote's default branch name (e.g. "main"), or null if it can't be
 *  determined. Order:
 *    1. local `refs/remotes/<remote>/HEAD` symref — fast, no network (set by
 *       clone, or `git remote set-head`).
 *    2. `git ls-remote --symref <remote> HEAD` — authoritative; one round-trip.
 *    3. null → caller falls back to a settings value / "main".
 *  Both probes are non-fatal. */
export async function detectRemoteDefaultBranch(
  repoRoot: string,
  remote = "origin",
  options: { offline?: boolean; stale?: string } = {},
): Promise<string | null> {
  assertSafeGitRef(remote, "remote"); // see repoHasRemote — flag-injection guard
  const key = `${repoRoot}\0${remote}`;
  if (options.stale) {
    lsRemoteHeadMemo.delete(key);
  } else {
    const memo = lsRemoteHeadMemo.get(key);
    const recent = !options.offline && memo && Date.now() - memo.at < DETECT_HEAD_TTL_MS ? memo : null;
    try {
      const out = await git(repoRoot, [
        "symbolic-ref", "--quiet", "--short", `refs/remotes/${remote}/HEAD`,
      ]);
      const prefix = `${remote}/`;
      const branch = out.startsWith(prefix) ? out.slice(prefix.length) : out;
      if (branch) return branch === recent?.stale ? recent.branch : branch;
    } catch {
      /* origin/HEAD not set — fall through to ls-remote */
    }
    if (recent) return recent.branch;
  }
  if (options.offline) return null;
  // 2. ls-remote --symref → "ref: refs/heads/main\tHEAD". Network round-trip —
  // bounded (5s) so an unreachable remote can't hang the create reply path,
  // and memoized (10 min) so repos WITHOUT a local origin/HEAD symref don't
  // pay it on every single create. Only successes are memoized: an offline
  // blip retries on the next call.
  try {
    const out = await git(
      repoRoot,
      ["ls-remote", "--symref", remote, "HEAD"],
      5_000,
    );
    const m = out.match(/ref:\s+refs\/heads\/(\S+)\s+HEAD/);
    if (m) {
      lsRemoteHeadMemo.set(key, { branch: m[1], at: Date.now(), stale: options.stale });
      return m[1];
    }
  } catch {
    /* offline / no remote — give up, caller uses a local default */
  }
  return null;
}

type BaseResult = { branch: string; refreshed: boolean };
export type BaseDownload = { since: number; remote: string; branch: string; result: Promise<BaseResult>; refreshed: boolean };

export function claimBaseWarning(root: string, remote: string, branch: string, since = Infinity, id?: string, shown = true): boolean {
  const key = [root, remote, branch].join("\0");
  if ((lastFetchAt.get(key) ?? 0) > since ||
      (lastFetchAt.get([root, remote].join("\0")) ?? 0) > since) return false;
  if (reported.has(key)) return reported.get(key) === id;
  if (shown) reported.set(key, id ?? "");
  return true;
}

export function fetchBaseBranch(root: string, remote: string, branch: string, explicit: boolean, force = false): Promise<BaseResult> {
  const key = [root, remote, branch].join("\0");
  const flight = baseFlights.get(key);
  if (flight) return flight;
  const last = lastFetchAt.get(key);
  if (!force && last !== undefined && Date.now() - last < FETCH_FRESH_MS) {
    return Promise.resolve({ branch, refreshed: true });
  }
  const start = async (): Promise<BaseResult> => {
    if (!RemoteGithubBranchSchema.safeParse(branch).success || !RemoteGithubBranchSchema.safeParse(remote).success)
      return { branch, refreshed: false };
    let missing = false;
    try {
      await runGit(root, [
        "fetch", "--no-progress", "--no-auto-maintenance", "--no-tags", "--no-prune",
        "--no-recurse-submodules", "--no-write-fetch-head", "--refmap=", "--", remote,
        `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`,
      ], {
        backgroundFetch: true, signal: AbortSignal.timeout(30 * 60_000), retryLock: false,
        mapErrorCode(stderr) { missing = /couldn't find remote ref/i.test(stderr); return undefined; },
      });
      lastFetchAt.set(key, Date.now());
      reported.delete(key);
      return { branch, refreshed: true };
    } catch {
      // An ordinary fetch can leave both the old symref and the old tracking ref in place.
      if (missing && !explicit) {
        const [next, fetched] = await Promise.all([
          detectRemoteDefaultBranch(root, remote, { stale: branch }),
          fetchRemote(root, remote, { force: true }),
        ]);
        if (next && next !== branch) {
          const refreshed = fetched && await refExists(root, `refs/remotes/${remote}/${next}`);
          return refreshed ? { branch: next, refreshed } : fetchBaseBranch(root, remote, next, true, force);
        }
      }
      return { branch, refreshed: false };
    }
  };
  const result = start().finally(() => baseFlights.delete(key));
  baseFlights.set(key, result);
  return result;
}

/** Discovery, transfer and a possible rename share one foreground deadline. */
export async function downloadDefaultBase(root: string, remote: string, setting: string, explicit: boolean,
  until: number): Promise<BaseDownload> {
  const since = Date.now();
  let branch = setting;
  const result = (async () => {
    if (!explicit) branch = await detectRemoteDefaultBranch(root, remote) ?? setting;
    return fetchBaseBranch(root, remote, branch, explicit);
  })();
  const settled = await waitForBase(result, Math.max(0, until - Date.now()));
  return { since, branch: settled?.branch ?? branch, remote, result, refreshed: settled?.refreshed ?? false };
}

export async function waitForBase<T>(result: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([result, new Promise<undefined>(resolve => {
      timer = setTimeout(() => resolve(undefined), ms);
      timer.unref?.();
    })]);
  } finally {
    clearTimeout(timer);
  }
}
