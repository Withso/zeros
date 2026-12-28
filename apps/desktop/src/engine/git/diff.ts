// Read-path git: status, diff, log.
//
// `status` shells out to `git status --porcelain` (byte-exact paths,
// conflict + untracked handling that matches system git). `diff` shells out
// to `git diff` because system git produces well-formed unified diffs and we
// just need to parse hunk headers. `log` uses isomorphic-git's log (no
// subprocess) for fast, structured commit history.

import { hasIndependentHeadRoots } from "@zeros/protocol/git-review-actions";
import { isContextFolderPath } from "@zeros/protocol/attachment-policy";
import { changedSubmodules } from "./git-programs";
import { workspacePushTarget } from "./push-target";
import * as git from "isomorphic-git";
import nodeFs from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { resolveRepoForGitOp } from "./worktree";
import { runGit, runGitRead, assertSafeGitRef } from "./git-exec";
import { probePushDestination } from "./first-push";
import { resolveRepoGit } from "../settings/repo-git";
import { isConflictEntry, parsePorcelainZ, type PorcelainEntry } from "./porcelain";
import { getInProgressState } from "./repo";
import { GitError, isGitError } from "./errors";
import { mapBounded } from "./bounded-parallel";
import { createWorkspaceChangeSnapshot, shareWorkspaceChangeProbe } from "./workspace-change-probe";
import { readLocalGitGraph } from "./local-git-graph";
import { GitReadLane, isBackgroundGitRead, withBackgroundGitReads, withGitReadLane } from "./git-read-lane";
import type {
  Commit,
  FileChange,
  FileChangeStatus,
  Hunk,
  Workspace,
} from "./types";

const fs = nodeFs;

/** Stdout cap for the multi-file `git diff` read (runGit's default is 16 MB).
 *  A branch's whole contribution can legitimately exceed that (lockfiles,
 *  generated code); when even this cap is hit, diff() throws a named
 *  "too big to display" error instead of a bare "git … failed". */
const DIFF_MAX_BUFFER_BYTES = 64 * 1024 * 1024;

// Note on worktree support: isomorphic-git's per-worktree index lives
// at `<repo>/.git/worktrees/<id>/index` and the shared ref store is at
// `<repo>/.git/`. There's no way to ask isomorphic-git to use both at
// once — and the worktree's `commondir` pointer isn't reliably followed.
//
//   - `status` shells out to system git (porcelain v1). System git
//     follows commondir natively, so it sees the right index + refs.
//   - `log` uses isomorphic-git against the shared `.git` directly,
//     passing the workspace's branch as `ref`. The shared ref store is
//     where every branch lives anyway, so this works correctly.
//   - `diff` shells out to system git for the same reason as status.

// ── status ───────────────────────────────────────────────

/** In-progress multi-step git operation, surfaced so the UI can show a
 *  conflict banner with Continue/Abort. */
export type ConflictState =
  | "merge"
  | "rebase"
  | "cherry-pick"
  | "revert"
  | null;

export interface StatusResult {
  firstPush?: { branch: string; committed: boolean } | null;
  firstPushRequired?: boolean;
  firstPushProbeUnavailable?: boolean;
  /** Local eligibility for committed work on an unpublished branch; push still validates the destination. */
  unpublishedBranch?: { remote: string; branch: string } | null;
  staged: FileChange[];
  unstaged: FileChange[];
  untracked: string[];
  /** Unmerged files (conflict markers present). D.2. */
  conflicted: FileChange[];
  /** Non-null when a merge/rebase/cherry-pick/revert is mid-flight. */
  conflictState: ConflictState;
  /** Local commits ahead of the upstream tracking branch (unpushed). Null when
   *  the branch has no upstream yet — powers the PR island's "Ahead / Push". */
  ahead: number | null;
  /** Commits the upstream has that the local branch doesn't (unpulled). Null
   *  when there's no upstream — powers the PR island's "Behind / Pull". */
  behind: number | null;
  /** The upstream tracking ref (e.g. `origin/zeros/foo`), or null when unset. */
  upstream: string | null;
  /** The remote branch a workspace continuing a branch or PR publishes to,
   *  when it differs from the local branch name. Local only. */
  pushBranch?: string;
  /** The remote `pushBranch` lives on. */
  pushRemote?: string;
  /** The upstream a continued branch tracks as its own source. */
  sourceUpstream?: string;
  /** A fork pull request this workspace continues; Zeros can't push to it. */
  forkSource?: { repository: string; branch: string };
  /** Cloud setup can fall back to bounded history; probe the current Git state. */
  shallow?: boolean;
  /** Opt-in Local Summary facts. Absent on older engines and cloud workers. */
  summary?: {
    branch: string | null;
    base: { ref: string; ahead: number; behind: number } | null;
  };
}

export interface StatusOptions {
  includeFirstPush?: boolean;
  /** Limit porcelain discovery to exact repo-relative paths. Used by per-file
   *  discard so a generated tree with tens of thousands of changes is not
   *  serialized merely to classify one selected path. */
  paths?: string[];
  /** Skip the unrelated upstream ahead/behind probe for targeted callers. */
  includeTracking?: boolean;
  /** Compare the selected base for the Local conversation Summary. */
  includeSummary?: boolean;
}

/** File totals for the four live Changes scopes. Each total is computed from
 * the same Git comparison that renders that scope, rather than by unioning the
 * two porcelain columns. That distinction matters for an `AD` entry (a newly
 * staged file subsequently removed from disk): it is one staged addition and
 * one unstaged deletion, but it is no net change versus HEAD/base. */
export interface ChangeCounts {
  all: number;
  uncommitted: number;
  staged: number;
  unstaged: number;
}

/** Net LINE totals for the SAME All Changes comparison `ChangeCounts.all`
 * describes: everything this branch contributed versus its fork point,
 * committed and uncommitted together, plus untracked content. Binary files
 * contribute nothing (Git reports them as "-" in `--numstat`), and conflicted
 * paths are excluded because they need resolving rather than measuring — the
 * same rule the Changes list renders by. */
export interface ChangeLineCounts {
  additions: number;
  deletions: number;
}

export type ChangePathFilter = (path: string, oldPath?: string) => boolean;

const letterToStatus = (letter: string): FileChangeStatus | null => {
  switch (letter) {
    case "M":
      return "modified";
    case "A":
      return "added";
    case "D":
      return "deleted";
    case "R":
      return "renamed";
    case "C":
      return "added";
    default:
      return null;
  }
};

/** Bucket porcelain entries into staged / unstaged / untracked /
 *  conflicted. The `-z` records carry byte-exact paths (parsePorcelainZ). */
function parsePorcelain(out: string): {
  staged: FileChange[];
  unstaged: FileChange[];
  untracked: string[];
  conflicted: FileChange[];
} {
  return bucketPorcelain(parsePorcelainZ(out));
}

function bucketPorcelain(entries: PorcelainEntry[]): {
  staged: FileChange[];
  unstaged: FileChange[];
  untracked: string[];
  conflicted: FileChange[];
} {
  const staged: FileChange[] = [];
  const unstaged: FileChange[] = [];
  const untracked: string[] = [];
  const conflicted: FileChange[] = [];

  for (const e of entries) {
    if (e.x === "?" && e.y === "?") {
      if (!isContextFolderPath(e.path)) untracked.push(e.path);
      continue;
    }
    if (isConflictEntry(e)) {
      conflicted.push({ path: e.path, status: "conflicted" });
      continue;
    }
    const stagedStatus = letterToStatus(e.x);
    const unstagedStatus = letterToStatus(e.y);
    if (stagedStatus) {
      // oldPath only belongs on the side that is actually a rename/copy.
      // A staged rename then a working-tree edit (RM) must NOT label the
      // unstaged-modified side with the rename source.
      const isRename = e.x === "R" || e.x === "C";
      staged.push({
        path: e.path,
        status: stagedStatus,
        ...(isRename && e.oldPath ? { oldPath: e.oldPath } : {}),
      });
    }
    if (unstagedStatus) {
      const isRename = e.y === "R" || e.y === "C";
      unstaged.push({
        path: e.path,
        status: unstagedStatus,
        ...(isRename && e.oldPath ? { oldPath: e.oldPath } : {}),
      });
    }
  }
  return { staged, unstaged, untracked, conflicted };
}

/** Filter the legacy in-tree `.zeros/` seed (pre-relocation worktrees only;
 *  the crash-recovery seed now lives in app-data) from the untracked list —
 *  it's an implementation detail, not user content. */
export function isInternal(p: string): boolean {
  return p === ".zeros" || p.startsWith(".zeros/");
}

interface ChangeSummaryInputs {
  parsed: ReturnType<typeof parsePorcelain>;
  resolvedFloor: string | null;
}

function changeSummaryInputs(ws: Workspace, remote: string): Promise<ChangeSummaryInputs> {
  const read = async (): Promise<ChangeSummaryInputs> => {
    const [{ stdout }, resolvedFloor] = await Promise.all([
      runGitRead(ws.path, ["status", "--porcelain=v1", "-z", "-uall"]),
      forkPoint(ws.path, ws.baseBranch, remote).then(point => worktreeFloor(ws.path, point)),
    ]);
    return { parsed: parsePorcelain(stdout), resolvedFloor };
  };
  return read();
}

interface LocalStatus {
  parsed: ReturnType<typeof parsePorcelain>;
  head: string | null;
  branch: string | null;
  tracking: { ahead: number | null; behind: number | null; upstream: string | null };
  trackingMeasured: boolean;
  /** The configured upstream, even when its remote ref doesn't exist yet. */
  configuredUpstream: string | null;
}

/** Porcelain v2 includes branch identity and upstream counts in the same
 * process as file discovery. Paths remain NUL-delimited, including renames. */
function parseLocalStatus(output: string, trackingMeasured: boolean): LocalStatus {
  const result: LocalStatus = { parsed: bucketPorcelain([]), head: null, branch: null,
    tracking: { ahead: null, behind: null, upstream: null }, trackingMeasured, configuredUpstream: null };
  const entries: PorcelainEntry[] = [];
  const records = output.split("\0");
  let sawAheadBehind = false;
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]!;
    if (record.startsWith("# branch.oid ")) {
      const oid = record.slice(13);
      result.head = oid === "(initial)" ? null : oid;
    } else if (record.startsWith("# branch.head ")) {
      const branch = record.slice(14);
      result.branch = branch === "(detached)" ? null : branch;
    } else if (record.startsWith("# branch.upstream ")) {
      result.tracking.upstream = record.slice(18);
      result.configuredUpstream = result.tracking.upstream;
    } else if (record.startsWith("# branch.ab ")) {
      sawAheadBehind = true;
      const counts = /^# branch\.ab \+(\d+) -(\d+)$/.exec(record);
      if (counts) {
        result.tracking.ahead = Number(counts[1]);
        result.tracking.behind = Number(counts[2]);
      }
    } else if (record.startsWith("? ")) {
      entries.push({ x: "?", y: "?", path: record.slice(2) });
    } else if (/^[12u] /.test(record)) {
      const fields = record.split(" ");
      const xy = fields[1]!;
      const prefix = fields[0] === "1" ? 8 : fields[0] === "2" ? 9 : 10;
      entries.push({ x: xy[0] === "." ? " " : xy[0]!, y: xy[1] === "." ? " " : xy[1]!,
        path: fields.slice(prefix).join(" "),
        ...(fields[0] === "2" ? { oldPath: records[++index] ?? "" } : {}) });
    }
  }
  // Git names a configured upstream even after its ref is gone (a merged PR
  // branch deleted and pruned) and then omits the counts line. Report it the
  // way `@{upstream}` resolution does: no upstream.
  if (trackingMeasured && !sawAheadBehind) result.tracking.upstream = null;
  result.parsed = bucketPorcelain(entries);
  return result;
}

function parseRawNumstat(output: string): { files: FileChange[]; numstat: string } {
  const records = output.split("\0");
  const names: string[] = [];
  let index = 0;
  while (records[index]?.startsWith(":")) {
    const code = records[index]!.split(" ").at(-1)!;
    names.push(code, records[index + 1] ?? "");
    index += 2;
    if (code[0] === "R" || code[0] === "C") names.push(records[index++] ?? "");
  }
  return { files: parseNameStatusZ(names.join("\0")), numstat: records.slice(index).join("\0") };
}

/** Lazy fields keep badge-only reads cheap. Consumers in the same generation
 * share each exact comparison, and a combined raw/numstat read is requested
 * only when a line-total consumer has joined before that comparison starts. */
class LocalChangeSnapshot {
  readonly readLane = new GitReadLane(isBackgroundGitRead());
  private statusFlight?: Promise<LocalStatus>;
  private statusSettledAt?: number;
  private floorFlight?: Promise<string | null>;
  private trackingRequested = false;
  private linesRequested = false;
  private readonly comparisons = new Map<string, Promise<{ files: FileChange[]; numstat?: string }>>();
  private readonly numstats = new Map<string, Promise<string>>();

  constructor(private readonly workspace: Workspace, private readonly remote: string) {}

  requestLines() { this.linesRequested = true; }

  canJoin() {
    if (this.statusSettledAt === undefined) return true;
    const age = Date.now() - this.statusSettledAt;
    return age >= 0 && age <= 250;
  }

  readStatus(tracking = false): Promise<LocalStatus> {
    if (tracking) this.trackingRequested = true;
    return this.statusFlight ??= Promise.resolve().then(async () => {
      const trackingMeasured = this.trackingRequested;
      const { stdout } = await runGitRead(this.workspace.path, ["status", "--porcelain=v2", "-z", "-uall", "--branch",
        ...(!trackingMeasured ? ["--no-ahead-behind"] : [])]);
      this.statusSettledAt = Date.now();
      return parseLocalStatus(stdout, trackingMeasured);
    });
  }

  async head(): Promise<string> {
    return (await this.readStatus()).head ?? await headOrEmptyTree(this.workspace.path);
  }

  async inputs(): Promise<ChangeSummaryInputs> {
    const observed = await this.readStatus();
    this.floorFlight ??= workspaceForkPoint(this.workspace, this.workspace.baseBranch, this.remote, observed)
      .then(point => worktreeFloor(this.workspace.path, point));
    return { parsed: observed.parsed, resolvedFloor: await this.floorFlight };
  }

  comparison(range: readonly string[], all = false): Promise<{ files: FileChange[]; numstat?: string }> {
    const key = JSON.stringify(range);
    let flight = this.comparisons.get(key);
    if (!flight) {
      flight = Promise.resolve().then(async () => {
        if (!all || !this.linesRequested) return { files: await diffNameStatus(this.workspace.path, range) };
        const { stdout } = await runGitRead(this.workspace.path, ["-c", "core.quotePath=false", "diff", "--no-color", "--raw", "--numstat", "-z", ...range]);
        return parseRawNumstat(stdout);
      });
      this.comparisons.set(key, flight);
    }
    return flight;
  }

  async numstat(range: readonly string[]): Promise<string> {
    const combined = await this.comparison(range, true);
    if (combined.numstat !== undefined) return combined.numstat;
    const key = JSON.stringify(range);
    let flight = this.numstats.get(key);
    if (!flight) {
      flight = runGitRead(this.workspace.path, ["-c", "core.quotePath=false", "diff", "--no-color", "--numstat", "-z", ...range]).then(({ stdout }) => stdout);
      this.numstats.set(key, flight);
    }
    return flight;
  }
}

const leaseLocalChangeSnapshot = createWorkspaceChangeSnapshot(
  (workspace, remote) => new LocalChangeSnapshot(workspace, remote),
  (snapshot) => snapshot.canJoin(),
);

function withLocalChangeSnapshot<T>(workspace: Workspace, remote: string, read: (snapshot: LocalChangeSnapshot) => Promise<T>): Promise<T> {
  const foreground = !isBackgroundGitRead();
  return leaseLocalChangeSnapshot(workspace, remote, (snapshot) => {
    if (foreground) snapshot.readLane.promote();
    return withGitReadLane(snapshot.readLane, () => read(snapshot));
  });
}

export async function status(
  workspaceId: string,
  options: StatusOptions = {},
): Promise<StatusResult> {
  const ws = await resolveRepoForGitOp(workspaceId);
  if (ws.placement !== "cloud" && options.paths === undefined) {
    // A status answers "what is on disk now": the Changes list and the
    // destructive Reset/Clean guards read it. Never join a shared summary
    // snapshot that may predate a file the caller can already see; run one
    // fresh porcelain v2 read, in the foreground lane.
    const { remote } = resolveRepoGit(ws.repoRoot, ws);
    const snapshot = new LocalChangeSnapshot(ws, remote);
    return withGitReadLane(new GitReadLane(false), async () => {
      const observed = await snapshot.readStatus(options.includeTracking !== false);
      const tracking = options.includeTracking === false ? { ahead: null, behind: null, upstream: null }
        : observed.trackingMeasured ? observed.tracking : await upstreamAheadBehind(ws.path);
      const conflictState = await getInProgressState(ws.path).catch(() => null);
      const summary = options.includeSummary
        ? { branch: observed.branch, base: await summaryBaseComparison(ws, remote, observed.head) }
        : undefined;
      const destination = options.includeFirstPush
        ? await probePushDestination(ws.path, remote, { localRefsFirst: Boolean(observed.head), allowMultiple: true })
        : undefined;
      const committed = destination?.empty && destination.branch && observed.head
        ? Boolean((await runGitRead(ws.path, ["ls-tree", "--name-only", observed.head])).stdout.trim()) : false;
      // Only an upstream named differently from the branch can be a continued
      // source. Its destination counts before the source is first published.
      const configured = observed.configuredUpstream ?? tracking.upstream;
      const pushTarget = configured && observed.branch && configured !== `${remote}/${observed.branch}`
        ? await workspacePushTarget(ws.path, observed.branch).catch(() => null) : null;
      let unpublishedBranch: StatusResult["unpublishedBranch"];
      const branch = observed.branch;
      if (options.includeSummary && options.includeTracking !== false &&
        branch && branch !== ws.baseBranch && !configured && tracking.upstream === null &&
        summary?.base && summary.base.ahead > 0 && summary.base.ref.startsWith(`${remote}/`)) {
        try {
          const [target, remoteBranch] = await Promise.all([
            workspacePushTarget(ws.path, branch),
            runGitRead(ws.path, ["for-each-ref", "--format=%(refname)", `refs/remotes/${remote}/${branch}`]),
          ]);
          const hasSameNameRemoteBranch = remoteBranch.stdout.split("\n").some((ref) =>
            ref.trim() === `refs/remotes/${remote}/${branch}`);
          unpublishedBranch = target || hasSameNameRemoteBranch ? null : { remote, branch };
        } catch {
          unpublishedBranch = null;
        }
      }
      return {
        staged: observed.parsed.staged.filter((entry) => !isInternal(entry.path)),
        unstaged: observed.parsed.unstaged.filter((entry) => !isInternal(entry.path)),
        untracked: observed.parsed.untracked.filter((entry) => !isInternal(entry)),
        conflicted: observed.parsed.conflicted.filter((entry) => !isInternal(entry.path)),
        conflictState, ...tracking,
        ...(pushTarget && !pushTarget.fork
          ? { pushBranch: pushTarget.branch, ...(pushTarget.remote ? { pushRemote: pushTarget.remote } : {}) } : {}),
        // The branch's own source: its push branch, or a fork PR's read-only ref.
        ...(pushTarget && configured ? { sourceUpstream: configured } : {}),
        ...(pushTarget?.fork ? { forkSource: { repository: pushTarget.fork, branch: pushTarget.branch } } : {}),
        ...(summary === undefined ? {} : { summary }),
        ...(options.includeSummary
          ? { unpublishedBranch: unpublishedBranch ?? null }
          : {}),
        ...(destination === undefined ? {} : {
          firstPush: destination?.branch ? { branch: destination.branch, committed } : null,
          firstPushRequired: destination?.empty === true,
          firstPushProbeUnavailable: destination === null,
        }),
      };
    });
  }
  // `-z` means NUL-delimited, byte-exact paths. `-uall` lists every
  // untracked file individually (not collapsed to the dir) so the
  // Changes tab can stage them one by one.
  const args = ["status", "--porcelain=v1", "-z", "-uall"];
  if (options.paths !== undefined) {
    if (
      !Array.isArray(options.paths) ||
      options.paths.length === 0 ||
      options.paths.length > 256 ||
      options.paths.some(
        (candidate) =>
          typeof candidate !== "string" ||
          candidate.length === 0 ||
          candidate.includes("\0"),
      )
    ) {
      throw new GitError({
        code: "VALIDATION_FAILED",
        message: "status.paths must contain 1 to 256 non-empty paths",
      });
    }
    args.push(
      "--",
      ...options.paths.map((candidate) => `:(literal)${candidate}`),
    );
  }
  const { stdout } = await runGitRead(ws.path, args);
  const parsed = parsePorcelain(stdout);
  // Conflict state (merge/rebase/cherry-pick/revert mid-flight) so the UI
  // can show a banner; never let the probe fail the status read.
  let conflictState: ConflictState = null;
  try {
    conflictState = await getInProgressState(ws.path);
  } catch {
    conflictState = null;
  }
  // Ahead/behind vs the upstream tracking branch — best-effort so the PR island
  // can offer "Push" (unpushed local commits) / "Pull" (unpulled remote work).
  // A branch with no upstream (never pushed) yields null counts, which the UI
  // reads as "unknown" and skips those states.
  const [tracking, shallow] = await Promise.all([
    options.includeTracking === false
      ? Promise.resolve({ ahead: null, behind: null, upstream: null })
      : upstreamAheadBehind(ws.path),
    ws.placement === "cloud"
      ? runGitRead(ws.path, ["rev-parse", "--is-shallow-repository"]).then(result => result.stdout.trim() === "true")
      : undefined,
  ]);
  return {
    staged: parsed.staged.filter((f) => !isInternal(f.path)),
    unstaged: parsed.unstaged.filter((f) => !isInternal(f.path)),
    untracked: parsed.untracked.filter((p) => !isInternal(p)),
    conflicted: parsed.conflicted.filter((f) => !isInternal(f.path)),
    conflictState,
    ahead: tracking.ahead,
    behind: tracking.behind,
    upstream: tracking.upstream,
    ...(shallow === undefined ? {} : { shallow }),
  };
}

/** Summary compares the selected base's latest known tip, even for a draft or
 * an unpublished branch. Unlike the All Changes fork point, this prefers the
 * configured remote and never substitutes a different base. Reads stay offline. */
async function summaryBaseComparison(
  workspace: Workspace,
  remote: string,
  head: string | null,
): Promise<{ ref: string; ahead: number; behind: number } | null> {
  if (!head) return null;
  const base = workspace.baseBranch;
  if (!base || base.startsWith("-") || base.includes("\0")) return null;
  if (!remote || remote.startsWith("-") || remote.includes("\0")) return null;
  for (const ref of [`refs/remotes/${remote}/${base}`, `refs/heads/${base}`]) {
    let tip: string;
    try {
      tip = (await runGitRead(workspace.path, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])).stdout.trim();
    } catch {
      continue;
    }
    try {
      const { stdout } = await runGitRead(workspace.path, ["rev-list", "--left-right", "--count", `${tip}...${head}`]);
      const [behind, ahead] = stdout.trim().split(/\s+/).map(Number);
      return Number.isSafeInteger(ahead) && ahead >= 0 && Number.isSafeInteger(behind) && behind >= 0
        ? { ref: ref.replace(/^refs\/(remotes|heads)\//, ""), ahead, behind }
        : null;
    } catch {
      // A missing/corrupt history is unknown, never a confirmed zero.
      return null;
    }
  }
  return null;
}

function addVisibleChanges(
  paths: Set<string>,
  changes: readonly FileChange[],
  includePath: ChangePathFilter,
): void {
  for (const change of changes) {
    if (!isInternal(change.path) && includePath(change.path, change.oldPath)) {
      paths.add(change.path);
    }
  }
}

function addVisiblePaths(
  paths: Set<string>,
  additions: readonly string[],
  includePath: ChangePathFilter,
): void {
  for (const addition of additions) {
    if (!isInternal(addition) && includePath(addition)) paths.add(addition);
  }
}

async function diffNameStatus(
  worktreePath: string,
  rangeArgs: readonly string[],
): Promise<FileChange[]> {
  const { stdout } = await runGitRead(worktreePath, [
    "-c",
    "core.quotePath=false",
    "diff",
    "--no-color",
    "--name-status",
    "-z",
    ...rangeArgs,
  ]);
  return parseNameStatusZ(stdout);
}

export async function removalChangeCount(ws: Workspace): Promise<number> {
  if (ws.archivedAt == null) {
    if (ws.present === false) throw new Error("Workspace unavailable");
    // Take a fresh reading, outside the badge's short-lived snapshot. A new
    // file inside a submodule appears in status but not in the HEAD diff.
    const { stdout } = await runGitRead(ws.path, ["status", "--porcelain=v2", "-z", "-uall",
      "--no-renames", "--ignore-submodules=none", "--branch", "--no-ahead-behind"]);
    const { parsed, head } = parseLocalStatus(stdout, false);
    const paths = new Set<string>();
    addVisibleChanges(paths, parsed.conflicted, () => true);
    addVisibleChanges(paths, await diffNameStatus(ws.path, [head ?? await emptyTree(ws.path)]), () => true);
    addVisiblePaths(paths, [...parsed.untracked, ...changedSubmodules(stdout)], () => true);
    return paths.size;
  }
  // Archive evicts the checkout. Only the saved tree relative to its original
  // HEAD measures work at risk, even if the branch has since advanced.
  if (!ws.archiveSnapshot) {
    if (ws.stashRef) throw new Error("Archive unavailable");
    return 0;
  }
  if (!ws.archivedHead || ![ws.archivedHead, ws.archiveSnapshot].every(sha => /^[0-9a-f]{40,64}$/.test(sha)))
    throw new Error("Archive unavailable");
  const paths = new Set<string>();
  addVisibleChanges(paths, await diffNameStatus(ws.repoRoot, [ws.archivedHead, ws.archiveSnapshot, "--"]), () => true);
  return paths.size;
}

/** Lightweight, path-free summary for the Changes badge and scope menu.
 *
 * `git status` remains the source for staged/unstaged/untracked/conflicted
 * membership. Net scopes use `git diff --name-status` against HEAD or the
 * branch fork point, exactly matching their full-patch list queries. The
 * optional filter is applied inside the engine before counting, allowing a
 * remote client to receive totals that match its secret-filtered lists without
 * exposing any host path. */
export async function changeCounts(
  workspaceId: string,
  includePath: ChangePathFilter = () => true,
): Promise<ChangeCounts> {
  const ws = await resolveRepoForGitOp(workspaceId);
  const { remote } = resolveRepoGit(ws.repoRoot, ws);
  const read = async (snapshot?: LocalChangeSnapshot): Promise<ChangeCounts> => {
    const { parsed, resolvedFloor } = await (snapshot ? snapshot.inputs() : changeSummaryInputs(ws, remote));
    const head = snapshot ? await snapshot.head() : await headOrEmptyTree(ws.path);
    const floor = resolvedFloor ?? head;
    const [allTracked, uncommittedTracked, stagedTracked, unstagedTracked] =
      await Promise.all([
        snapshot ? snapshot.comparison([floor], true).then(result => result.files) : diffNameStatus(ws.path, [floor]),
        snapshot ? snapshot.comparison([head]).then(result => result.files) : diffNameStatus(ws.path, [head]),
        snapshot ? snapshot.comparison(["--cached"]).then(result => result.files) : diffNameStatus(ws.path, ["--cached"]),
        snapshot ? snapshot.comparison([]).then(result => result.files) : diffNameStatus(ws.path, []),
      ]);

    const conflicts = new Set<string>();
    addVisibleChanges(conflicts, parsed.conflicted, includePath);

    const all = new Set(conflicts);
    addVisibleChanges(all, allTracked, includePath);
    addVisiblePaths(all, parsed.untracked, includePath);

    const uncommitted = new Set(conflicts);
    addVisibleChanges(uncommitted, uncommittedTracked, includePath);
    addVisiblePaths(uncommitted, parsed.untracked, includePath);

    const staged = new Set(conflicts);
    addVisibleChanges(staged, stagedTracked, includePath);

    const unstaged = new Set(conflicts);
    addVisibleChanges(unstaged, unstagedTracked, includePath);
    addVisiblePaths(unstaged, parsed.untracked, includePath);

    return {
      all: all.size,
      uncommitted: uncommitted.size,
      staged: staged.size,
      unstaged: unstaged.size,
    };
  };
  return ws.placement === "cloud" ? read() : withLocalChangeSnapshot(ws, remote, read);
}

// ── change line counts ───────────────────────────────────

/** Untracked content appears in no diff, so its "+N" has to be read off disk.
 *  These caps bound ONE probe on a worktree with a large untracked tree — the
 *  workspace tabs re-probe every visible workspace on each Git refresh, so an
 *  unbounded read here would be paid over and over. Files past the caps
 *  contribute nothing, matching how the Changes list already treats a file too
 *  large to read. */
const UNTRACKED_STAT_MAX_FILES = 256;
const UNTRACKED_STAT_MAX_FILE_BYTES = 1024 * 1024;
const UNTRACKED_STAT_MAX_TOTAL_BYTES = 16 * 1024 * 1024;
/** macOS defaults to a 256-descriptor limit; read in small batches so a probe
 *  can never be the thing that exhausts it. */
const UNTRACKED_STAT_BATCH = 8;

/** How much of a file decides whether it is binary. Git's own `buffer_is_binary`
 *  looks for a NUL in the first 8000 bytes (FIRST_FEW_BYTES) and no further, so
 *  a mostly-text file whose first NUL lands past that IS text to Git and gets a
 *  real "+N" in `--numstat`. Sniffing the whole buffer instead would score it 0
 *  here and disagree with the very number this mirrors. */
const BINARY_SNIFF_BYTES = 8000;

/** Added lines for one untracked file's bytes. Binary content contributes
 *  nothing, mirroring the "-" Git reports for it in `--numstat` — including
 *  Git's bounded definition of "binary". A final line without a trailing
 *  newline still counts, exactly as Git counts it. */
function countBufferLines(buffer: Buffer): number {
  if (buffer.subarray(0, BINARY_SNIFF_BYTES).includes(0)) return 0;
  let lines = 0;
  let index = buffer.indexOf(0x0a);
  while (index !== -1) {
    lines += 1;
    index = buffer.indexOf(0x0a, index + 1);
  }
  if (buffer.length > 0 && buffer[buffer.length - 1] !== 0x0a) lines += 1;
  return lines;
}

/** Total added lines across untracked paths, bounded by the caps above. */
async function untrackedAdditions(
  worktreePath: string,
  paths: readonly string[],
): Promise<number> {
  const targets = paths.slice(0, UNTRACKED_STAT_MAX_FILES);
  let additions = 0;
  let scannedBytes = 0;
  for (let start = 0; start < targets.length; start += UNTRACKED_STAT_BATCH) {
    if (scannedBytes >= UNTRACKED_STAT_MAX_TOTAL_BYTES) break;
    const batch = targets.slice(start, start + UNTRACKED_STAT_BATCH);
    const counted = await Promise.all(
      batch.map(async (relativePath) => {
        const absolutePath = path.join(worktreePath, relativePath);
        let handle: nodeFs.promises.FileHandle | undefined;
        try {
          // One HANDLE for both the size check and the read, rather than a
          // stat-then-readFile pair on the path. Between those two the path can
          // be swapped — for a file past the cap, or for a symlink pointing
          // outside the worktree — and the second call would resolve the NEW
          // target, so the cap that is supposed to bound this scan would not
          // actually bound the bytes read. Against one fd both refer to the
          // same inode no matter what happens to the name.
          //
          // O_NOFOLLOW is the other half of that: it refuses to open a symlink
          // (final component only) instead of following it, which both keeps
          // the read inside the worktree and gives us the symlink case to
          // handle below. Git stores a symlink's TARGET PATH as its content —
          // one line — so following the link would measure the wrong file.
          handle = await fs.promises.open(
            absolutePath,
            fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
          );
          const info = await handle.stat();
          if (!info.isFile() || info.size > UNTRACKED_STAT_MAX_FILE_BYTES) {
            return { lines: 0, bytes: 0 };
          }
          // Bounded by the size we just validated ON THIS HANDLE, so a file
          // that grows mid-scan still costs at most the capped allocation.
          const buffer = Buffer.alloc(info.size);
          const { bytesRead } = await handle.read(buffer, 0, info.size, 0);
          const content = buffer.subarray(0, bytesRead);
          return { lines: countBufferLines(content), bytes: content.length };
        } catch (error) {
          // ELOOP is O_NOFOLLOW refusing a symlink — count it the way Git does,
          // as the single line holding its target path. Everything else is the
          // path being removed between `git status` and this read.
          const code = (error as NodeJS.ErrnoException | null)?.code;
          if (code === "ELOOP") return { lines: 1, bytes: 0 };
          return { lines: 0, bytes: 0 };
        } finally {
          await handle?.close().catch(() => {});
        }
      }),
    );
    for (const entry of counted) {
      additions += entry.lines;
      scannedBytes += entry.bytes;
    }
  }
  return additions;
}

const NUMSTAT_RECORD_RE = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/;

/** Sum `git diff --numstat` over one range.
 *
 *  `-z` emits `adds\tdels\tpath\0` per file — except for a rename/copy, where
 *  the path field is EMPTY and the preimage and postimage follow as their own
 *  NUL-terminated tokens. Parsing that three-token form is what keeps a rename
 *  reported as its real edit instead of a whole-file delete plus add. */
async function numstatTotals(
  worktreePath: string,
  rangeArgs: readonly string[],
  includePath: ChangePathFilter,
  skipPaths: ReadonlySet<string>,
): Promise<ChangeLineCounts> {
  const { stdout } = await runGitRead(worktreePath, [
    "-c",
    "core.quotePath=false",
    "diff",
    "--no-color",
    "--numstat",
    "-z",
    ...rangeArgs,
  ]);
  return sumNumstat(stdout, includePath, skipPaths);
}

function sumNumstat(stdout: string, includePath: ChangePathFilter, skipPaths: ReadonlySet<string>): ChangeLineCounts {
  const tokens = stdout.split("\0");
  let additions = 0;
  let deletions = 0;
  for (let index = 0; index < tokens.length; ) {
    const match = NUMSTAT_RECORD_RE.exec(tokens[index] ?? "");
    if (!match) {
      index += 1;
      continue;
    }
    let filePath = match[3];
    let oldPath: string | undefined;
    if (filePath === "") {
      oldPath = tokens[index + 1] ?? "";
      filePath = tokens[index + 2] ?? "";
      index += 3;
    } else {
      index += 1;
    }
    if (!filePath || skipPaths.has(filePath)) continue;
    if (isInternal(filePath) || !includePath(filePath, oldPath)) continue;
    // "-" is Git's binary marker; it contributes no measurable lines.
    if (match[1] !== "-") additions += Number.parseInt(match[1], 10);
    if (match[2] !== "-") deletions += Number.parseInt(match[2], 10);
  }
  return { additions, deletions };
}

/** ± line totals for the All Changes scope — the pair the workspace tabs show.
 *
 * Deliberately a SEPARATE op from `changeCounts`: the file totals feed probes
 * that run for every workspace on the board (`hasWorkspaceChanges`), and they
 * must not start paying for a numstat plus untracked reads they never render.
 * The optional filter is applied inside the engine before summing, so a remote
 * client's totals describe exactly the files its own lists can show. */
export async function changeLineCounts(
  workspaceId: string,
  includePath: ChangePathFilter = () => true,
): Promise<ChangeLineCounts> {
  const ws = await resolveRepoForGitOp(workspaceId);
  const { remote } = resolveRepoGit(ws.repoRoot, ws);
  const read = async (snapshot?: LocalChangeSnapshot): Promise<ChangeLineCounts> => {
    snapshot?.requestLines();
    const { parsed, resolvedFloor } = await (snapshot ? snapshot.inputs() : changeSummaryInputs(ws, remote));
    const conflicted = new Set(parsed.conflicted.map((entry) => entry.path));
    const untracked = parsed.untracked.filter(
      (untrackedPath) => !isInternal(untrackedPath) && includePath(untrackedPath),
    );
    const [tracked, untrackedLines] = await Promise.all([
      snapshot ? snapshot.numstat([resolvedFloor ?? await snapshot.head()]).then(output => sumNumstat(output, includePath, conflicted)) : numstatTotals(
        ws.path,
        [resolvedFloor ?? (await headOrEmptyTree(ws.path))],
        includePath,
        conflicted,
      ),
      untrackedAdditions(ws.path, untracked),
    ]);
    return {
      additions: tracked.additions + untrackedLines,
      deletions: tracked.deletions,
    };
  };
  return ws.placement === "cloud" ? read() : withBackgroundGitReads(() => withLocalChangeSnapshot(ws, remote, read));
}

/** Exact "anything worth a PR?" probe — the single signal shared by the
 * Create-PR button and Dashboard cards. It uses the same base-vs-worktree net
 * comparison as the default All Changes scope, so index/worktree operations
 * that cancel out (notably `AD`) do not enable a PR for an empty diff.
 * Best-effort: any Git failure reads as "no changes" rather than throwing. */
export async function hasWorkspaceChanges(
  workspaceId: string,
): Promise<boolean> {
  try {
    const ws = await resolveRepoForGitOp(workspaceId);
    const { remote } = resolveRepoGit(ws.repoRoot, ws);
    const read = async (snapshot?: LocalChangeSnapshot) => {
      const { parsed, resolvedFloor } = await (snapshot ? snapshot.inputs() : changeSummaryInputs(ws, remote));
      const range = [resolvedFloor ?? (snapshot ? await snapshot.head() : await headOrEmptyTree(ws.path))];
      const tracked = snapshot ? (await snapshot.comparison(range, true)).files : await diffNameStatus(ws.path, range);
      return (
        tracked.some((change) => !isInternal(change.path)) ||
        parsed.conflicted.some((change) => !isInternal(change.path)) ||
        parsed.untracked.some((filePath) => !isInternal(filePath))
      );
    };
    return ws.placement === "cloud" ? await shareWorkspaceChangeProbe(ws, remote, read) : await withLocalChangeSnapshot(ws, remote, read);
  } catch {
    return false;
  }
}

const WORKSPACE_CHANGE_PROBE_CONCURRENCY = 4;

/** Stamp `hasChanges` on a workspace list with bounded best-effort git probes.
 *  Only live rows are probed — archived / missing / synthetic-trunk rows get
 *  `false` — so the cost is bounded to the board's real worktrees. Used by
 *  workspace.list when the caller asks for change state (the Dashboard). */
export async function stampChangeState(
  workspaces: Workspace[],
): Promise<Workspace[]> {
  return mapBounded(
    workspaces,
    WORKSPACE_CHANGE_PROBE_CONCURRENCY,
    async (w) => {
      if (w.archivedAt != null || w.present === false || w.repoSlug === "") {
        return { ...w, hasChanges: false };
      }
      return { ...w, hasChanges: await (w.placement === "cloud"
        ? hasWorkspaceChanges(w.id) : withBackgroundGitReads(() => hasWorkspaceChanges(w.id))) };
    },
  );
}

/** Read the branch's upstream ref + ahead/behind counts in one shot. Returns
 *  all-null when the branch has no `@{upstream}` (never pushed / detached), so
 *  callers treat it as "unknown" rather than "in sync". Never throws — a
 *  missing upstream is the common, expected case, not an error. */
async function upstreamAheadBehind(worktreePath: string): Promise<{
  ahead: number | null;
  behind: number | null;
  upstream: string | null;
}> {
  let upstream: string | null = null;
  try {
    const { stdout } = await runGitRead(worktreePath, [
      "rev-parse",
      "--abbrev-ref",
      "--symbolic-full-name",
      "@{upstream}",
    ]);
    upstream = stdout.trim() || null;
  } catch {
    return { ahead: null, behind: null, upstream: null };
  }
  if (!upstream) return { ahead: null, behind: null, upstream: null };
  try {
    const { stdout } = await runGitRead(worktreePath, [
      "rev-list",
      "--left-right",
      "--count",
      "@{upstream}...HEAD",
    ]);
    // `<behind> <ahead>` — left side is @{upstream}, right is HEAD.
    const [behind, ahead] = stdout
      .trim()
      .split(/\s+/)
      .map((n) => parseInt(n, 10) || 0);
    return { ahead: ahead ?? 0, behind: behind ?? 0, upstream };
  } catch {
    return { ahead: null, behind: null, upstream };
  }
}

// ── diff ─────────────────────────────────────────────────

/** Generalized diff comparison mode (D.1). Supersedes the legacy
 *  `against` selector; when `mode` is set it wins.
 *    'worktree-vs-index' → unstaged changes (default; `git diff`)
 *    'index-vs-head'     → staged changes (`git diff --cached`)
 *    'worktree-vs-head'  → all uncommitted tracked changes (`git diff HEAD`)
 *    'worktree-vs-base'  → this branch's COMMITTED *and* uncommitted tracked
 *                          changes in one net diff (`git diff <forkPoint>`;
 *                          fork point → working tree). Powers "All changes".
 *    'base'              → `base...HEAD` (3-dot; this branch's COMMITTED changes)
 *    'refs'              → arbitrary `base...head` (branch/commit compare)
 *
 *  Audit note (2026-06-19): the Changes view uses 'index-vs-head' +
 *  'worktree-vs-index' (uncommitted), 'worktree-vs-base' (All changes) and
 *  'refs' (compare); Review uses 'base'. 'worktree-vs-head' is exposed and
 *  tested but has NO current UI caller — it is reachable only via the legacy
 *  `against:'HEAD'` shim below, which is itself unused. Keep it (cheap, correct)
 *  or drop it with `against` if trimming. */
export type DiffMode =
  | "worktree-vs-index"
  | "index-vs-head"
  | "worktree-vs-head"
  | "worktree-vs-base"
  | "base"
  | "refs"
  | "range";

export interface DiffOptions {
  workspaceId: string;
  /** Restrict to a single file. */
  filePath?: string;
  /** Keep rename detection intact when restricting a comparison to one file. */
  oldFilePath?: string;
  /** Engine-owned authored path groups used by turn history comparisons. */
  filePaths?: string[];
  /** @deprecated Legacy selector, mapped onto `mode` via `againstToMode`. As of
   *  the 2026-06-19 audit it has NO caller — every call site (renderer
   *  `gitDiff`, `workspace-bridge`, `service.ts`) passes `mode`. Retained only
   *  for bridge back-compat (a stale remote peer could still send it); safe to
   *  remove together with `worktree-vs-head` once no old client remains. */
  against?: "index" | "HEAD" | "main";
  /** Generalized comparison mode (overrides `against`). The live selector. */
  mode?: DiffMode;
  /** For mode:'refs' — the base ref/commit (required for 'refs'). */
  base?: string;
  /** For mode:'refs' — the head ref/commit (defaults to HEAD). */
  head?: string;
  /** Also return the raw unified-diff text in `DiffResult.patch`.
   *  `@pierre/diffs` <PatchDiff> consumes this directly — no parse. */
  rawPatch?: boolean;
  /** Opt in alongside rawPatch. Older callers expect both representations. */
  patchOnly?: boolean;
  /** Complete context for a visible file's native hunk expansion controls. */
  fullContext?: boolean;
  /** Changes' Hide whitespace: the patch only, never the file list or line totals. */
  ignoreWhitespace?: boolean;
  /** Return a bounded metadata-only result once the comparison contains more
   *  than this many tracked files. A whole-tree patch can be tens or hundreds
   *  of megabytes for generated/vendor trees; the Changes list needs paths and
   *  line totals first, while the selected file can fetch its exact patch on
   *  demand. Omit to preserve the historical always-materialize behavior. */
  summaryLimit?: number;
  /** Internal bounded consumers (Design review) can use a smaller patch cap. */
  maxPatchBytes?: number;
  /** Internal limit for each metadata stream; ordinary Git callers retain the default. */
  maxMetadataBytes?: number;
}

export interface DiffFileSummary extends FileChange {
  additions: number;
  deletions: number;
  binary: boolean;
}

export interface DiffResult {
  hunks: Hunk[];
  /** Present when `rawPatch` was requested: the raw `git diff` stdout. */
  patch?: string;
  /** Present when `summary === true`: content-free rows for a comparison whose
   *  aggregate patch was deliberately not materialized. */
  files?: DiffFileSummary[];
  /** True when `files` replaces the aggregate patch. */
  summary?: boolean;
}

/** Map the legacy `against` selector onto a DiffMode. */
function againstToMode(against: DiffOptions["against"]): DiffMode {
  switch (against) {
    case "HEAD":
      return "worktree-vs-head";
    case "main":
      return "base";
    case "index":
    default:
      return "worktree-vs-index";
  }
}

/** Build the range/flag args that select what `git diff` compares. */
function diffRangeArgs(opts: DiffOptions, baseBranch: string): string[] {
  const mode = opts.mode ?? againstToMode(opts.against);
  switch (mode) {
    case "index-vs-head":
      return ["--cached"];
    case "worktree-vs-head":
      return [baseBranch];
    case "worktree-vs-base":
      // `baseBranch` has been resolved to the fork point (or "HEAD" for a fresh
      // branch) by diff() below — a SINGLE ref means "diff it against the WORKING
      // TREE", so this captures committed + uncommitted tracked changes at once.
      return [baseBranch];
    case "base":
      return [`${baseBranch}...HEAD`];
    case "refs":
    case "range": {
      if (!opts.base) {
        throw new GitError({
          code: "VALIDATION_FAILED",
          message: "diff: mode 'refs' requires a 'base' ref",
        });
      }
      // base/head are caller-supplied refs and are now reachable from a remote
      // client (WorkspaceService forwards mode/base/head). Reject a leading-`-`
      // (flag injection) before they reach the `git diff` argv.
      const base = assertSafeGitRef(opts.base, "diff.base");
      const head = assertSafeGitRef(opts.head ?? "HEAD", "diff.head");
      // Explicit history endpoints compare the two trees directly. The older
      // snapshot need not be an ancestor (concurrent turns are independent).
      return mode === "range" ? [base, head] : [`${base}...${head}`];
    }
    case "worktree-vs-index":
    default:
      return [];
  }
}

interface NumstatFile {
  path: string;
  oldPath?: string;
  additions: number;
  deletions: number;
  binary: boolean;
}

/** Parse `git diff --numstat -z` without ever splitting a path on whitespace.
 *  Renames/copies use the documented three-token form: the tab record has an
 *  empty path, followed by old and new paths as their own NUL records. */
function parseNumstatFiles(out: string): NumstatFile[] {
  const tokens = out.split("\0");
  const files: NumstatFile[] = [];
  for (let index = 0; index < tokens.length; ) {
    const match = NUMSTAT_RECORD_RE.exec(tokens[index] ?? "");
    if (!match) {
      index += 1;
      continue;
    }
    let filePath = match[3];
    let oldPath: string | undefined;
    if (filePath === "") {
      oldPath = tokens[index + 1] ?? "";
      filePath = tokens[index + 2] ?? "";
      index += 3;
    } else {
      index += 1;
    }
    if (!filePath || isInternal(filePath)) continue;
    const binary = match[1] === "-" || match[2] === "-";
    files.push({
      path: filePath,
      ...(oldPath ? { oldPath } : {}),
      additions: binary ? 0 : Number.parseInt(match[1], 10),
      deletions: binary ? 0 : Number.parseInt(match[2], 10),
      binary,
    });
  }
  return files;
}

export async function diffFileSummary(
  worktreePath: string,
  rangeArgs: readonly string[],
  filePaths: string[] = [],
  maxMetadataBytes = DIFF_MAX_BUFFER_BYTES,
): Promise<DiffFileSummary[]> {
  const suffix = filePaths.length ? ["--", ...filePaths] : [];
  const [{ stdout: numstat }, { stdout: names }] = await Promise.all([
    runGitRead(
      worktreePath,
      [
        "-c",
        "core.quotePath=false",
        "diff",
        "--no-color",
        "--numstat",
        "-z",
        ...rangeArgs,
        ...suffix,
      ],
      { maxBufferBytes: maxMetadataBytes },
    ),
    runGitRead(
      worktreePath,
      [
        "-c",
        "core.quotePath=false",
        "diff",
        "--no-color",
        "--name-status",
        "-z",
        ...rangeArgs,
        ...suffix,
      ],
      { maxBufferBytes: maxMetadataBytes },
    ),
  ]);
  const stats = new Map(
    parseNumstatFiles(numstat).map((file) => [file.path, file]),
  );
  return parseNameStatusZ(names)
    .filter((file) => !!file.path && !isInternal(file.path))
    .map((file) => {
      const stat = stats.get(file.path);
      return {
        ...file,
        oldPath: file.oldPath ?? stat?.oldPath,
        additions: stat?.additions ?? 0,
        deletions: stat?.deletions ?? 0,
        binary: stat?.binary ?? false,
      };
    });
}

/** Resolve a persisted base-branch NAME to a concrete, reachable ref.
 *
 *  The workspace row stores `baseBranch` as a PLAIN name ("main",
 *  "feature/mumbai") — never "origin/main" — yet at query time that name may
 *  not resolve locally: the worktree was forked from `origin/<base>` (no local
 *  branch), or the base was since deleted / renamed. Without this, the commit
 *  list (`base..HEAD`) and "All changes" (`base...HEAD`) silently come back
 *  empty for work that was genuinely committed (by an agent, the terminal, or
 *  by hand). Try, in order: the name as-is (local branch / tag / sha /
 *  already-qualified ref), its remote-tracking copy on the CONFIGURED remote
 *  (`git.remote`, default origin — worktrees fork from `<remote>/<base>`),
 *  then the repo's trunk (<remote>/HEAD → main → master). Returns the first
 *  that names a commit, or null when there's nothing to compare against
 *  (e.g. an unborn HEAD). */
async function resolveBaseRef(
  worktreePath: string,
  base: string,
  remote: string,
  failed?: () => void,
): Promise<string | null | undefined> {
  // Only trust `base` as a candidate if it's a safe, non-empty ref name (no
  // leading "-" = no flag injection into the argv); else lean on the trunk.
  const safe =
    base && !base.startsWith("-") && !base.includes("\0") ? base : null;
  // Same guard for the settings-sourced remote before it lands in a ref argv.
  const safeRemote =
    remote && !remote.startsWith("-") && !remote.includes("\0")
      ? remote
      : "origin";
  const seen = new Set<string>();
  let missing = true;
  for (const ref of [
    safe,
    safe ? `${safeRemote}/${safe}` : null,
    `${safeRemote}/HEAD`,
    "main",
    "master",
    `${safeRemote}/main`,
    `${safeRemote}/master`,
  ]) {
    if (!ref || seen.has(ref)) continue;
    seen.add(ref);
    try {
      await runGitRead(worktreePath, [
        "rev-parse",
        "--verify",
        "--quiet",
        `${ref}^{commit}`,
      ]);
      return ref;
    } catch (error) {
      failed?.();
      missing &&= isGitError(error) && error.context?.exitCode === 1 && !error.context.stderr;
    }
  }
  return missing ? undefined : null;
}

/** Run git, returning trimmed stdout or null on any failure (read-only probes). */
async function gitTry(
  worktreePath: string,
  args: string[],
  failed?: () => void,
): Promise<string | null> {
  try {
    const { stdout } = await runGitRead(worktreePath, args);
    return stdout.trim() || null;
  } catch {
    failed?.();
    return null;
  }
}

/** True when `ancestor` is an ancestor of (or equal to) `descendant`. */
async function isAncestor(
  worktreePath: string,
  ancestor: string,
  descendant: string,
  failed?: () => void,
): Promise<boolean> {
  try {
    await runGitRead(worktreePath, [
      "merge-base",
      "--is-ancestor",
      ancestor,
      descendant,
    ]);
    return true;
  } catch {
    failed?.();
    return false;
  }
}

/** The DEEPEST merge-base of HEAD across the base's local AND remote-tracking
 *  variants. resolveBaseRef prefers the bare local name, but worktrees are
 *  created from `origin/<base>` — so a local base branch that's BEHIND its
 *  remote (cloned/checked out long ago, never pulled) would anchor the fork
 *  point at the stale local tip, and every upstream commit the local branch is
 *  missing would show up as this workspace's own changes (a brand-new worktree
 *  "full of changes"). The symmetric case (local ahead, remote stale) exists
 *  too. Compute the merge-base against each resolvable variant and keep the
 *  one closest to HEAD — the true fork point. */
async function bestMergeBase(
  worktreePath: string,
  resolved: string,
  base: string,
  remote: string,
  failed?: () => void,
): Promise<string | null> {
  const variants = new Set<string>([resolved]);
  if (base && !base.startsWith("-") && !base.includes("\0")) {
    variants.add(base);
    if (remote && !remote.startsWith("-") && !remote.includes("\0")) {
      variants.add(`${remote}/${base}`);
    }
    variants.add(`origin/${base}`); // legacy worktrees forked pre-setting
  }
  let best: string | null = null;
  for (const ref of variants) {
    const mb = await gitTry(worktreePath, ["merge-base", ref, "HEAD"], failed);
    if (!mb || mb === best) continue;
    if (!best || (await isAncestor(worktreePath, best, mb, failed))) best = mb;
  }
  return best;
}

/** The commit this worktree FORKED from — the floor for "what this branch
 *  added". This is the durable anchor the persisted base *name* can't provide:
 *
 *   1. the merge-base with `base` (where HEAD diverged) — the normal case, and
 *      identical to `base..HEAD` whenever the base is behind HEAD;
 *   2. but if the base has ABSORBED this branch (merge-base == HEAD — e.g. the
 *      branch was merged into main, so main now contains every commit and
 *      `base..HEAD` is empty), recover the branch's CREATION commit from its
 *      reflog ("branch: Created from …"), so an already-merged worktree still
 *      shows the commits it contributed.
 *
 *  Returns a commit SHA, or null when HEAD has genuinely added nothing (unborn
 *  HEAD, or HEAD == its fork point). */
async function forkPoint(
  worktreePath: string,
  base: string,
  remote: string,
  observed?: Pick<LocalStatus, "head" | "branch">,
  failed?: () => void,
): Promise<string | null | undefined> {
  const resolved = await resolveBaseRef(worktreePath, base, remote, failed);
  if (!resolved) {
    if (resolved === null) return null;
    // This comparison depends on every tracking ref, outside the graph cache's fingerprint.
    failed?.();
    const trackingRefs = await runGitRead(worktreePath, ["for-each-ref", "--count=1", "--format=%(refname)", `refs/remotes/${remote}`])
      .then(({ stdout }) => stdout.trim(), () => null);
    return trackingRefs === "" ? undefined : null;
  }
  const head = observed ? observed.head : await gitTry(worktreePath, ["rev-parse", "HEAD"], failed);
  if (!head) return null;
  let floor = await bestMergeBase(worktreePath, resolved, base, remote, failed);
  if (!floor || floor === head) {
    const branch = observed ? observed.branch : await gitTry(worktreePath, [
      "rev-parse",
      "--abbrev-ref",
      "HEAD",
    ], failed);
    // The reflog fallback recovers an already-MERGED branch's contribution. It
    // must never fire when the checkout IS the base branch itself (the "Local
    // main" trunk workspace, or a worktree the user switched onto the base):
    // merge-base(base, HEAD) == HEAD there by construction, and the base
    // branch's oldest reflog entry is the CLONE/checkout point — anchoring
    // there diffs the entire history since clone (tens of MB on an active
    // repo: blows runGit's maxBuffer, wedges the engine parsing it, and shows
    // every upstream commit as workspace changes).
    const onBaseItself =
      !branch ||
      branch === "HEAD" ||
      branch === base ||
      branch === resolved ||
      `${remote}/${branch}` === resolved ||
      `origin/${branch}` === resolved;
    if (!onBaseItself) {
      // `reflog show` is newest-first; the OLDEST entry is the branch's creation
      // point (the commit it was forked at). Survives the base moving past it.
      // Only trust a genuine creation record: after partial reflog expiry the
      // oldest surviving entry is an arbitrary commit, and anchoring there
      // over-reports just like the clone point would.
      const rl = await gitTry(worktreePath, [
        "reflog",
        "show",
        "--format=%H%x09%gs",
        branch,
      ], failed);
      const oldest = rl?.split("\n").filter(Boolean).pop();
      const tab = oldest?.indexOf("\t") ?? -1;
      const created = tab > 0 ? oldest!.slice(0, tab) : undefined;
      const subject = tab > 0 ? oldest!.slice(tab + 1) : "";
      if (
        created &&
        created !== head &&
        /^branch: Created from/.test(subject)
      ) {
        floor = created;
      }
    }
  }
  return floor && floor !== head ? floor : null;
}

/** What the Changes view's All comparison diffs the working tree against:
 * the fork point, or HEAD (or the empty tree) when the branch added nothing. */
export async function allChangesFloor(ws: Workspace): Promise<string> {
  const { remote } = resolveRepoGit(ws.repoRoot, ws);
  return (await worktreeFloor(ws.path, await workspaceForkPoint(ws, ws.baseBranch, remote))) ??
    (await headOrEmptyTree(ws.path));
}

function workspaceForkPoint(workspace: Workspace, base: string, remote: string, observed?: Pick<LocalStatus, "head" | "branch">): Promise<string | null | undefined> {
  if (workspace.placement === "cloud") return forkPoint(workspace.path, base, remote);
  return readLocalGitGraph({ ...workspace, baseBranch: base }, remote,
    observed ?? { head: null, branch: workspace.branch }, async () => {
      let complete = true;
      const value = await forkPoint(workspace.path, base, remote, observed, () => { complete = false; });
      return { value, complete };
    });
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** Parse a unified diff into structured hunks. Each `@@ -A,B +C,D @@`
 *  header opens a new hunk; the body up to the next header (or the
 *  next "diff --git" or EOF) is the hunk's lines. */
export function parseUnifiedDiff(raw: string): Hunk[] {
  const out: Hunk[] = [];
  const lines = raw.split("\n");
  let currentFilePath = "";
  let currentOldFilePath = "";
  let currentHunk: Hunk | null = null;
  let buffer: string[] = [];

  const flush = () => {
    if (currentHunk) {
      currentHunk.body = buffer.join("\n");
      out.push(currentHunk);
    }
    currentHunk = null;
    buffer = [];
  };

  for (const line of lines) {
    if (line.startsWith("diff --git")) {
      flush();
      // Format: `diff --git a/<path> b/<path>` — capture BOTH sides (b is the
      // canonical path, a is the pre-image / rename source). If the header
      // can't be parsed (e.g. a path containing " b/", or quoting), set both to
      // "" so the hunk fails CLOSED in the remote secret filter rather than
      // inheriting a stale path. (We also run diff with core.quotePath=false so
      // non-ASCII paths parse cleanly.)
      const m = line.match(/^diff --git a\/(.+) b\/(.+)$/);
      currentOldFilePath = m ? m[1] : "";
      currentFilePath = m ? m[2] : "";
      continue;
    }
    if (line.startsWith("@@")) {
      flush();
      const m = line.match(HUNK_HEADER_RE);
      if (m) {
        currentHunk = {
          filePath: currentFilePath,
          oldFilePath: currentOldFilePath,
          oldStart: parseInt(m[1], 10),
          oldLines: m[2] ? parseInt(m[2], 10) : 1,
          newStart: parseInt(m[3], 10),
          newLines: m[4] ? parseInt(m[4], 10) : 1,
          body: "",
        };
        buffer = [line];
      }
      continue;
    }
    if (currentHunk) buffer.push(line);
  }
  flush();
  return out;
}

/** An unborn branch has no HEAD. Git recognizes its object-format-specific
 * empty tree without writing an object, so these remain read-only probes. */
async function headOrEmptyTree(worktreePath: string): Promise<string> {
  const head = await gitTry(worktreePath, ["rev-parse", "--verify", "HEAD"]);
  return head ?? emptyTree(worktreePath);
}

// No tracking refs can mean either a new repository or an established one before its first fetch.
async function worktreeFloor(worktreePath: string, point: string | null | undefined): Promise<string | null> {
  if (point !== undefined) return point;
  const independent = await hasIndependentHeadRoots(async args => (await runGitRead(worktreePath, args)).stdout);
  return independent ? emptyTree(worktreePath) : null;
}

async function emptyTree(worktreePath: string): Promise<string> {
  const { stdout } = await runGitRead(worktreePath, [
    "rev-parse",
    "--show-object-format",
  ]);
  return createHash(stdout.trim() === "sha256" ? "sha256" : "sha1")
    .update("tree 0\0")
    .digest("hex");
}

export async function diff(opts: DiffOptions): Promise<DiffResult> {
  if (opts.maxMetadataBytes !== undefined && (!Number.isSafeInteger(opts.maxMetadataBytes) || opts.maxMetadataBytes < 1024 || opts.maxMetadataBytes > DIFF_MAX_BUFFER_BYTES))
    throw new GitError({ code: "VALIDATION_FAILED", message: "Invalid diff metadata byte limit." });
  if (opts.maxPatchBytes !== undefined && (!Number.isSafeInteger(opts.maxPatchBytes) ||
    opts.maxPatchBytes < 1024 || opts.maxPatchBytes > DIFF_MAX_BUFFER_BYTES)) {
    throw new Error("Invalid Git patch byte limit.");
  }
  if (
    opts.fullContext &&
    !opts.filePath &&
    (!opts.filePaths || opts.filePaths.length === 0)
  ) {
    throw new GitError({
      code: "VALIDATION_FAILED",
      message: "diff.fullContext requires a file path filter",
    });
  }
  const ws = await resolveRepoForGitOp(opts.workspaceId);
  // Branch-relative diffs compare against the worktree's FORK POINT — the commit
  // it diverged from its base. Anchoring to the fork point (not the base's live
  // tip) keeps "All changes" correct when the base is remote-only, was
  // deleted/renamed, OR has since advanced to absorb this branch (merged into
  // main) — all of which would otherwise make the diff silently empty.
  const mode = opts.mode ?? againstToMode(opts.against);
  let rangeOpts = opts;
  let baseBranch = ws.baseBranch;
  const comparisonBase =
    opts.base !== undefined
      ? assertSafeGitRef(opts.base, "diff.base")
      : ws.baseBranch;
  const { remote } = resolveRepoGit(ws.repoRoot, ws);
  if (mode === "refs" && opts.base) {
    rangeOpts = {
      ...opts,
      base: (await workspaceForkPoint(ws, opts.base, remote)) ?? opts.base,
    };
  } else if (mode === "base") {
    if (!(await gitTry(ws.path, ["rev-parse", "--verify", "HEAD"]))) {
      return { hunks: [], ...(opts.rawPatch ? { patch: "" } : {}) };
    }
    baseBranch =
      (await workspaceForkPoint(ws, comparisonBase, remote)) ?? comparisonBase;
  } else if (mode === "worktree-vs-base") {
    // Anchor at the fork point and diff it against the WORKING TREE, so "All
    // changes" lists this branch's whole contribution — committed AND
    // uncommitted — in one pass. An empty remote has no fork commit.
    baseBranch =
      (await worktreeFloor(ws.path, await workspaceForkPoint(ws, comparisonBase, remote))) ??
      (await headOrEmptyTree(ws.path));
  } else if (mode === "worktree-vs-head") {
    baseBranch = await headOrEmptyTree(ws.path);
  }
  // core.quotePath=false so non-ASCII paths appear unquoted in the
  // `diff --git` header → parseUnifiedDiff captures them (the remote secret
  // filter keys on that path; a quoted/unparsed path fails closed).
  const rangeArgs = diffRangeArgs(rangeOpts, baseBranch);
  const filePaths =
    opts.filePaths ??
    (opts.filePath
      ? [
          ...new Set([
            opts.filePath,
            ...(opts.oldFilePath ? [opts.oldFilePath] : []),
          ]),
        ].map((path) => `:(literal)${path}`)
      : []);
  let summaryFiles: DiffFileSummary[] | undefined;
  if (opts.summaryLimit !== undefined) {
    if (
      !Number.isSafeInteger(opts.summaryLimit) ||
      opts.summaryLimit < 0 ||
      opts.summaryLimit > 100_000
    ) {
      throw new GitError({
        code: "VALIDATION_FAILED",
        message: "diff.summaryLimit must be an integer between 0 and 100000",
      });
    }
    // The metadata commands are path-only / numeric and remain small even when
    // a generated tree would make the unified patch exceed the RPC/buffer cap.
    // Preflight before materializing any file content so the fallback is fast,
    // deterministic, and identical under Node and the production Bun runtime.
    summaryFiles = await diffFileSummary(ws.path, rangeArgs, filePaths, opts.maxMetadataBytes);
    if (summaryFiles.length > opts.summaryLimit) {
      return { hunks: [], files: summaryFiles, summary: true };
    }
  }
  const args: string[] = [
    "-c",
    "core.quotePath=false",
    "diff",
    "--no-color",
    opts.fullContext ? "-U2147483647" : "-U3",
    ...(opts.ignoreWhitespace ? ["--ignore-all-space"] : []),
  ];
  args.push(...rangeArgs);
  if (filePaths.length) args.push("--", ...filePaths);
  let stdout: string;
  try {
    ({ stdout } = await runGitRead(ws.path, args, {
      maxBufferBytes: opts.maxPatchBytes ?? DIFF_MAX_BUFFER_BYTES,
    }));
  } catch (err) {
    // A patch bigger than the buffer used to surface as a bare
    // "git … diff … failed" banner. Name the actual problem instead.
    const cause = (err as { cause?: unknown }).cause as
      | { code?: unknown }
      | undefined;
    if (cause?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
      // A small number of individually huge files can cross the byte cap even
      // though it did not cross the row-count threshold. Adaptive callers have
      // already paid for exact metadata, so preserve the usable list and let
      // the selected file load independently instead of showing an error.
      if (summaryFiles) {
        return { hunks: [], files: summaryFiles, summary: true };
      }
      throw new GitError({
        code: "GIT_COMMAND_FAILED",
        message: `diff is larger than ${Math.round(DIFF_MAX_BUFFER_BYTES / (1024 * 1024))} MB — too big to display; view individual files or commits instead`,
        cause: err,
      });
    }
    throw err;
  }
  return {
    hunks: opts.rawPatch && opts.patchOnly ? [] : parseUnifiedDiff(stdout),
    ...(opts.rawPatch ? { patch: stdout } : {}),
  };
}

// ── show commit ──────────────────────────────────────────

export interface ShowCommitResult {
  files: FileChange[];
  /** Raw multi-file unified diff for the commit (no commit header). */
  patch: string;
}

/** Parse `git diff-tree --name-status -z` output into FileChanges. */
function parseNameStatusZ(out: string): FileChange[] {
  const f = out.split("\0").filter((s) => s.length > 0);
  const res: FileChange[] = [];
  let i = 0;
  const map = (c: string): FileChangeStatus => {
    if (c === "A") return "added";
    if (c === "D") return "deleted";
    if (c === "R") return "renamed";
    if (c === "C") return "added";
    return "modified"; // M, T (type change), and anything else
  };
  while (i < f.length) {
    const code = f[i][0]; // e.g. "R100" → "R"
    if (code === "R" || code === "C") {
      res.push({ path: f[i + 2] ?? "", status: map(code), oldPath: f[i + 1] });
      i += 3;
    } else {
      res.push({ path: f[i + 1] ?? "", status: map(code) });
      i += 2;
    }
  }
  return res;
}

/** Show a single commit: its changed files + the raw unified diff.
 *  Uses `diff-tree` (plumbing) so there's no commit-message header to
 *  strip. Merge commits render empty in v1 (no `-m`). Powers the Review
 *  tab's commit list and a future history pane. */
/** Is `sha` present in the worktree's local object store? `cat-file -e` exits
 *  non-zero (→ runGit throws) when the object is absent. */
async function commitObjectExists(
  worktreePath: string,
  sha: string,
): Promise<boolean> {
  try {
    await runGitRead(worktreePath, ["cat-file", "-e", `${sha}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

/** Ensure `sha` is in the local store before we diff it. A PR commit can be
 *  absent locally — force-push, or the worktree is behind / on another branch —
 *  in which case `diff-tree` fails with an opaque "bad object". GitHub serves
 *  any reachable SHA, so fetch the single object from the configured remote
 *  (`git.remote` — the one PRs target) and retry; if that fails, throw a CLEAR
 *  error instead of letting the diff pane error out raw. (Powers the Review →
 *  Commits sub-tab, which renders PR commit diffs from the local object store.) */
async function ensureCommitPresent(
  worktreePath: string,
  sha: string,
  remote: string,
): Promise<void> {
  if (await commitObjectExists(worktreePath, sha)) return;
  assertSafeGitRef(remote, "ensureCommitPresent.remote"); // settings-sourced
  try {
    // Reachable-SHA fetch (GitHub enables uploadpack.allowReachableSHA1InWant);
    // brings just this commit's objects into the shared store.
    await runGit(worktreePath, ["fetch", "--no-tags", remote, sha], {
      timeoutMs: 20_000,
    });
  } catch (err) {
    throw new GitError({
      code: "GIT_COMMAND_FAILED",
      message: `Commit ${sha.slice(0, 7)} isn't in your local clone and couldn't be fetched from ${remote}.`,
      remediation:
        "Pull this branch (or fetch the PR ref), then reopen the commit.",
      cause: err,
    });
  }
  if (!(await commitObjectExists(worktreePath, sha))) {
    throw new GitError({
      code: "GIT_COMMAND_FAILED",
      message: `Commit ${sha.slice(0, 7)} is not available locally.`,
      remediation: "Pull the latest changes for this branch and try again.",
    });
  }
}

export async function showCommit(
  workspaceId: string,
  sha: string,
): Promise<ShowCommitResult> {
  // sha is caller-supplied and reachable from a remote client (git.show).
  // assertSafeGitRef rejects empty/non-string AND a leading-`-` (flag
  // injection into the diff-tree argv).
  assertSafeGitRef(sha, "showCommit.sha");
  const ws = await resolveRepoForGitOp(workspaceId);
  // The commit may not be in the local store (force-push / behind) — fetch it
  // (or fail with a clear message) before diffing.
  await ensureCommitPresent(ws.path, sha, resolveRepoGit(ws.repoRoot, ws).remote);
  // The first commit of all added its files. The oldest one of a shallow clone only looks as if it did.
  const { stdout: commit } = await runGitRead(ws.path, ["cat-file", "commit", sha]);
  const root = /^parent /m.test(commit.split("\n\n", 1)[0]!) ? [] : ["--root"];
  // core.quotePath=false so a non-ASCII path appears UNQUOTED in the
  // `diff --git` header → the remote secret filter's a/…b/ parser matches it
  // (a quoted header fails closed = the file is dropped, never rendered).
  const { stdout: patch } = await runGitRead(ws.path, [
    "-c",
    "core.quotePath=false",
    "diff-tree",
    ...root,
    "--no-commit-id",
    "-p",
    "-U3",
    "--no-color",
    "-r",
    sha,
  ]);
  const { stdout: ns } = await runGitRead(ws.path, [
    "-c",
    "core.quotePath=false",
    "diff-tree",
    ...root,
    "--no-commit-id",
    "--name-status",
    "-z",
    "-r",
    sha,
  ]);
  return { files: parseNameStatusZ(ns), patch };
}

// ── log ──────────────────────────────────────────────────

export interface LogOptions {
  workspaceId: string;
  /** Max commits to return. Defaults to 50. */
  limit?: number;
  /** Offset into a log pinned to `ref`, for complete paginated history. */
  skip?: number;
  /** Filter to commits after this unix-ms timestamp. */
  since?: number;
  /** Start at a non-HEAD ref (e.g. 'main' to see only main's history). */
  ref?: string;
  /** When set, list ONLY `base..HEAD` — the commits this branch added on top
   *  of `base`, not the whole HEAD ancestry. */
  base?: string;
}

/** Return the commit log for the workspace.
 *
 *  • `base` set → ONLY this branch's own commits (`git log base..HEAD`):
 *    reachable from HEAD, not from base. isomorphic-git can't express an
 *    exclusion range, so this path shells out. Powers the Changes-tab scope
 *    picker, which must list the WORKTREE's commits — not the base branch's
 *    whole history.
 *  • no `base` → the fast isomorphic-git HEAD-history walk (no subprocess,
 *    JS-native commit objects, no parsing). */
export async function log(opts: LogOptions): Promise<Commit[]> {
  const ws = await resolveRepoForGitOp(opts.workspaceId);
  const limit = opts.limit ?? 50;
  const skip = opts.skip ?? 0;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
    throw new GitError({
      code: "VALIDATION_FAILED",
      message: "log: 'limit' must be between 1 and 1000",
    });
  }
  if (!Number.isSafeInteger(skip) || skip < 0) {
    throw new GitError({
      code: "VALIDATION_FAILED",
      message: "log: 'skip' must be a non-negative integer",
    });
  }
  if (opts.base) {
    return logRange(
      ws,
      opts.base,
      limit,
      resolveRepoGit(ws.repoRoot, ws).remote,
      opts.since,
      skip,
      opts.ref,
    );
  }

  let ref = opts.ref ?? ws.branch;
  if (ref === "HEAD") {
    try {
      // The shared ref store's HEAD belongs to the main checkout.
      ref = (await runGitRead(ws.path, ["rev-parse", "--verify", "--quiet", "HEAD"])).stdout.trim();
    } catch (error) {
      if (isGitError(error) && error.context?.exitCode === 1 && !error.context.stderr) return [];
      throw error;
    }
  }
  const gitdir = path.join(ws.repoRoot, ".git");
  const commits = await git.log({
    fs,
    gitdir,
    depth: skip + limit,
    ref,
    since: opts.since ? new Date(opts.since) : undefined,
  });
  return commits.slice(skip).map((c) => ({
    sha: c.oid,
    abbreviatedSha: c.oid.slice(0, 7),
    message: c.commit.message,
    authorName: c.commit.author.name,
    authorEmail: c.commit.author.email,
    authorDate: c.commit.author.timestamp * 1000,
    parents: c.commit.parent ?? [],
  }));
}

// Commits are NUL-terminated (`-z`); fields within a commit are split by US
// (0x1f), so a multi-line `%B` body stays intact inside its record.
const LOG_FIELD_SEP = "\x1f";
const LOG_FORMAT = ["%H", "%an", "%ae", "%at", "%P", "%B"].join(LOG_FIELD_SEP);

/** `git log base..HEAD` → only the commits this branch added on top of `base`
 *  (reachable from HEAD, not from base), newest first. */
async function logRange(
  workspace: Workspace,
  base: string,
  limit: number,
  remote: string,
  since?: number,
  skip = 0,
  ref = "HEAD",
): Promise<Commit[]> {
  const worktreePath = workspace.path;
  // Anchor to the worktree's FORK POINT (the commit it diverged from its base),
  // recovered robustly even when the base is remote-only, was deleted, or has
  // since absorbed this branch — that's what lets the list show the commits this
  // worktree added regardless of how/where the base moved.
  const floor = await workspaceForkPoint(workspace, base, remote);
  if (floor === null) return [];
  assertSafeGitRef(ref, "log.ref");
  if (floor === undefined && !await gitTry(worktreePath, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])) return [];
  const args = [
    "log",
    "--topo-order",
    `--max-count=${limit}`,
    `--skip=${skip}`,
    "-z",
    `--format=${LOG_FORMAT}`,
  ];
  if (since) args.push(`--since=${new Date(since).toISOString()}`);
  args.push(floor === undefined ? ref : `${floor}..${ref}`);
  const { stdout } = await runGitRead(worktreePath, args);
  return stdout
    .split("\0")
    .filter((r) => r.length > 0)
    .map((r) => {
      const parts = r.split(LOG_FIELD_SEP);
      const [
        sha = "",
        authorName = "",
        authorEmail = "",
        at = "0",
        parents = "",
      ] = parts;
      return {
        sha,
        abbreviatedSha: sha.slice(0, 7),
        message: parts.slice(5).join(LOG_FIELD_SEP),
        authorName,
        authorEmail,
        authorDate: (parseInt(at, 10) || 0) * 1000,
        parents: parents ? parents.split(" ").filter(Boolean) : [],
      };
    });
}
