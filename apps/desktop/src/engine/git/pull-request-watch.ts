// The engine's own reader of open pull requests: it hears about failed checks with no window open. Every read of a
// pull request, its own and the window's, ends here, and the one that began last counts.

import { isGitError } from "./errors";
import type { PullRequestRead } from "./github";
import type { GithubRateLimits, GithubRequestCounter } from "./github-rate-limit";
import type { ObservedPullRequest, PullRequestReading } from "./pull-request-batch";
import type { PrCheck, PrChecksResult } from "./github";
import type { Workspace } from "./types";

const MINUTE = 60_000;
const INTERVAL_MS = 2 * MINUTE;
const FIRST_LOOK_MS = 10_000;
const AFTER_TURN_MS = 5_000;
const AFTER_CONNECTION_MS = 3_000;
/** A read this recent, usually the window's, stands for the reader's own look. */
const FRESH_MS = INTERVAL_MS * 0.75;
/** A timer this late means the computer slept. */
const SLEPT_MS = MINUTE;
/** Looks at a commit GitHub hasn't said anything about yet. */
const LOOKS_WITHOUT_ANSWER = 3;
/** A thousand requests an hour: a fifth of what GitHub allows one person. */
const MS_PER_REQUEST = 3_600;
const NO_ACCESS_MS = 60 * MINUTE;
const LIMITED_WITHOUT_TIME_MS = 5 * MINUTE;
/** GitHub gives the time its count starts anew in whole seconds. */
const AFTER_RESET_MS = 5_000;

const FAILED: ReadonlySet<string> = new Set(["failure", "timed_out", "startup_failure", "error"]);
const NO_ACCESS: ReadonlySet<string> = new Set([
  "GITHUB_REPO_NOT_INSTALLED", "GITHUB_SSO_REQUIRED", "GITHUB_FORBIDDEN_SCOPE", "GITHUB_INSTALLATION_SUSPENDED",
]);
/** The window's read of a pull request's checks doesn't carry these. */
const MERGE_STATE = ["reviewDecision", "mergeQueue", "autoMerge", "canEnableAutoMerge", "canDisableAutoMerge"] as const;

export type WatchedWorkspace = Pick<Workspace, "id" | "branch" | "path" | "repoRoot" | "organizationId" | "placement" |
  "prNumber" | "prState" | "prUrl" | "prTitle">;

export interface FailedChecksNotice {
  /** The pull request and its commit: one notice each. */
  commit: string;
  prNumber: number;
  workspaceIds: string[];
  checks: string[];
  /** Auto-fix used its last try on this. */
  paused?: true;
}

/** One reading, for Auto-fix. */
export interface PullRequestSeen {
  key: string;
  owner: string;
  repo: string;
  number: number;
  headSha: string;
  open: boolean;
  /** Failed checks that block merging. */
  failed: { name: string; detailsUrl: string | null }[];
  /** Everything has reported, and nothing that blocks merging failed. */
  passed: boolean;
}

export interface WorkspacePullRequest {
  workspaceId: string;
  prNumber: number;
  readAt: number;
  /** The window has what it read itself, and more of it. */
  source: "engine" | "window";
  pr: ObservedPullRequest;
  checks: PrChecksResult | null;
}

export interface PullRequestWatchDependencies {
  /** Local workspaces that aren't archived, newest state. */
  workspaces(): WatchedWorkspace[];
  /** Null while GitHub may not be read; another value is another connection. */
  connection(): string | number | null;
  read(request: { owner: string; repo: string; numbers: readonly number[] }): Promise<Map<number, PullRequestReading>>;
  /** Null when GitHub doesn't say what the branch requires. */
  requiredNames(owner: string, repo: string, base: string): Promise<ReadonlySet<string> | null>;
  /** Finds the pull request with this newest commit and records its number. */
  discover(workspaceId: string, headSha: string): Promise<unknown>;
  /** The workspace's newest pushed commit, from Git alone. */
  pushedHead(workspace: WatchedWorkspace): Promise<string | null>;
  record(workspace: WatchedWorkspace, pr: ObservedPullRequest): boolean;
  rowsChanged(): void;
  toldCommit(workspaceId: string): string | null;
  tellCommit(workspaceId: string, commit: string): void;
  count<T>(counter: GithubRequestCounter, run: () => Promise<T>): Promise<T>;
  limits(): GithubRateLimits;
  /** GitHub's clock minus this computer's. */
  clockOffset(): number;
  notify(notice: FailedChecksNotice): void;
  changed(workspaceIds: string[]): void;
  log(line: string): void;
  autoFix?: {
    isOn(pullRequest: string): boolean;
    observed(seen: PullRequestSeen): "paused" | null;
    sweep(): void;
  };
}

interface Target { key: string; owner: string; repo: string; number: number; workspaces: WatchedWorkspace[] }
interface Observation extends PullRequestReading {
  readAt: number;
  source: WorkspacePullRequest["source"];
  signature: string;
  /** The reader's own looks at this commit since something was last expected to change. */
  looks: number;
}

export class PullRequestWatch {
  private startedAt: number | null = null;
  /** Changes with every start and stop, so an answer from before is dropped. */
  private session = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private working = false;
  private wakeAt = Infinity;
  private armedFor = Infinity;

  private connection: string | number | null = null;
  /** The connection the round in progress asks with: its refusals say nothing about a newer one. */
  private askedWith: string | number | null = null;
  private rejected = false;
  private paidUntil = 0;
  private stoppedUntil = 0;
  private retryAt = 0;
  private failures = 0;
  private readonly noAccessUntil = new Map<string, number>();

  private readonly observed = new Map<string, Observation>();
  private readonly due = new Set<string>();
  private readonly told = new Set<string>();
  private readonly pushed = new Map<string, string>();
  private readonly endedTurns = new Set<string>();
  private readonly movedBranches = new Set<string>();

  constructor(private readonly deps: PullRequestWatchDependencies) {}

  start(): void {
    if (this.startedAt !== null) return;
    this.startedAt = Date.now();
    this.session += 1;
    this.wake(FIRST_LOOK_MS);
  }

  stop(): void {
    this.startedAt = null;
    this.session += 1;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.wakeAt = this.armedFor = Infinity;
    this.working = false;
    this.connection = null;
    this.forgetRefusals();
    for (const state of [this.observed, this.due, this.told, this.pushed, this.endedTurns, this.movedBranches]) state.clear();
  }

  /** GitHub was connected, disconnected, or its credential arrived. */
  connectionChanged(): void {
    if (this.startedAt === null) return;
    this.adoptConnection();
    this.wake(AFTER_CONNECTION_MS);
  }

  turnEnded(workspaceId: string): void {
    if (this.startedAt === null) return;
    this.endedTurns.add(workspaceId);
    this.wake(AFTER_TURN_MS);
  }

  branchMoved(workspaceIds: readonly string[]): void {
    if (this.startedAt === null || workspaceIds.length === 0) return;
    for (const id of workspaceIds) this.movedBranches.add(id);
    this.wake(AFTER_TURN_MS);
  }

  observeWindowRead(read: PullRequestRead): void {
    if (this.startedAt === null) return;
    const { owner, repo, readAt, ...reading } = read;
    const place = pullRequestPlace(reading.pr.url, reading.pr.number) ?? { owner, repo };
    const target = this.targets().get(keyOf(place.owner, place.repo, reading.pr.number));
    if (!target) return;
    const changed: string[] = [];
    void this.counted((session) => this.take(session, target, reading, readAt, "window", changed))
      .finally(() => this.tellChanged(changed))
      // Settled at the next look: the reader asks again.
      .catch(() => { this.due.add(target.key); });
  }

  /** Looks at this pull request in the next round. */
  want(key: string): void {
    if (this.startedAt === null) return;
    this.due.add(key);
    this.wake(0);
  }

  /** Asks about one pull request now, for somebody about to act on it. False without an answer. */
  async lookNow(key: string): Promise<boolean> {
    const target = this.startedAt === null ? undefined : this.targets().get(key);
    if (!target || this.connection === null || this.connection !== this.deps.connection() || this.rejected ||
      Date.now() < Math.max(this.stoppedUntil, this.retryAt)) return false;
    let answered = false;
    const changed: string[] = [];
    this.askedWith = this.connection;
    try {
      await this.counted(async (session) => {
        const readAt = Date.now();
        const reading = (await this.deps.read({ owner: target.owner, repo: target.repo, numbers: [target.number] })).get(target.number);
        if (!reading || session !== this.session) return;
        await this.take(session, target, reading, readAt, "engine", changed);
        answered = session === this.session;
      });
    } catch (error) {
      if (this.startedAt !== null) this.goesOnAfter(error, `${target.owner}/${target.repo}`.toLowerCase());
    } finally {
      this.tellChanged(changed);
    }
    return answered;
  }

  observations(): WorkspacePullRequest[] {
    if (this.startedAt === null) return [];
    return [...this.targets().values()].flatMap((target) => {
      const seen = this.observed.get(target.key);
      return seen ? target.workspaces.map((workspace) => ({
        workspaceId: workspace.id, prNumber: target.number, readAt: seen.readAt, source: seen.source, pr: seen.pr, checks: seen.checks,
      })) : [];
    });
  }

  private wake(delay: number): void {
    this.wakeAt = Math.min(this.wakeAt, Date.now() + delay);
    this.arm();
  }

  private arm(): void {
    if (this.startedAt === null || this.working) return;
    if (this.timer) clearTimeout(this.timer);
    this.armedFor = Math.max(this.wakeAt, this.paidUntil, this.stoppedUntil, this.retryAt);
    this.timer = setTimeout(() => void this.round(), Math.max(0, this.armedFor - Date.now()));
    this.timer.unref?.();
  }

  private async round(): Promise<void> {
    const session = this.session;
    const slept = Date.now() - this.armedFor > SLEPT_MS;
    this.working = true;
    this.wakeAt = Infinity;
    try {
      this.adoptConnection();
      this.askedWith = this.connection;
      if (this.connection !== null && !this.rejected && !this.holdForLimit()) {
        if (slept) for (const key of this.targets().keys()) this.due.add(key);
        await this.counted((current) => this.look(current), true);
      }
    } catch (error) {
      if (session === this.session) this.deps.log(`round failed: ${isGitError(error) ? error.code : "unexpected"}`);
    }
    if (session !== this.session) return;
    this.working = false;
    this.wake(INTERVAL_MS * this.pace());
  }

  /** Runs GitHub work and lets it pay for the time after it. */
  private async counted(run: (session: number) => Promise<number | void>, isRound = false): Promise<void> {
    const session = this.session;
    const counter: GithubRequestCounter = { requests: 0 };
    try {
      const pullRequests = await this.deps.count(counter, () => run(session));
      if (isRound && session === this.session && counter.requests > 0) this.logRound(counter.requests, pullRequests ?? 0);
    } finally {
      if (session === this.session && counter.requests > 0)
        this.paidUntil = Math.max(this.paidUntil, Date.now()) + counter.requests * MS_PER_REQUEST;
    }
  }

  private logRound(requests: number, pullRequests: number): void {
    const { core, graphql } = this.deps.limits();
    this.deps.log([`round requests=${requests} pull_requests=${pullRequests}`,
      ...(graphql ? [`points_left=${graphql.remaining}/${graphql.limit}`] : []),
      ...(core ? [`requests_left=${core.remaining}/${core.limit}`] : [])].join(" "));
  }

  /** One pass over everything that needs a look. Returns how many pull requests were read. */
  private async look(session: number): Promise<number> {
    this.deps.autoFix?.sweep();
    if (!await this.followPushes(session)) return 0;
    const targets = this.targets();
    for (const key of [...this.observed.keys()]) if (!targets.has(key)) this.observed.delete(key);
    for (const key of [...this.due]) if (!targets.has(key)) this.due.delete(key);

    const now = Date.now();
    const repositories = new Map<string, Target[]>();
    for (const target of targets.values()) {
      if (!this.needsLook(target, now)) continue;
      const repository = `${target.owner}/${target.repo}`.toLowerCase();
      repositories.set(repository, [...repositories.get(repository) ?? [], target]);
    }
    let read = 0;
    for (const [repository, wanted] of repositories) {
      const readAt = Date.now();
      const changed: string[] = [];
      try {
        const { owner, repo } = wanted[0]!;
        const readings = await this.deps.read({ owner, repo, numbers: wanted.map((target) => target.number) });
        if (session !== this.session) return read;
        this.failures = 0;
        read += wanted.length;
        for (const target of wanted) {
          const reading = readings.get(target.number);
          if (reading) await this.take(session, target, reading, readAt, "engine", changed);
          else this.noAccessUntil.set(target.key, Date.now() + NO_ACCESS_MS);
          if (session !== this.session) return read;
          this.due.delete(target.key);
        }
      } catch (error) {
        if (session !== this.session) return read;
        if (!this.goesOnAfter(error, repository)) break;
      } finally {
        this.tellChanged(changed);
      }
    }
    return read;
  }

  /** False ends the round; what it didn't read stays wanted. */
  private goesOnAfter(error: unknown, repository?: string): boolean {
    if (this.askedWith !== this.connection) return false;
    const code = isGitError(error) ? error.code : null;
    if (code && NO_ACCESS.has(code)) {
      if (repository) this.noAccessUntil.set(repository, Date.now() + NO_ACCESS_MS);
      return true;
    }
    if (code === "NOT_AUTHENTICATED") this.rejected = true;
    else if (code === "GITHUB_RATE_LIMITED") this.stoppedUntil = this.limitedUntil(isGitError(error) ? error.context : undefined);
    else this.retryAt = Date.now() + INTERVAL_MS * 2 ** Math.min(this.failures++, 2);
    return false;
  }

  private limitedUntil(context: Record<string, unknown> | undefined): number {
    const now = Date.now();
    const wait = Number(context?.retryAfterSeconds);
    if (Number.isFinite(wait) && wait > 0) return now + Math.min(wait * 1_000, NO_ACCESS_MS);
    const reset = Date.parse(String(context?.rateLimitResetAt)) - this.deps.clockOffset();
    // With requests left, GitHub slows a burst down; the hourly count's reset says nothing about that.
    const outOfRequests = !(Number(context?.rateLimitRemaining) > 0);
    return outOfRequests && reset > now ? Math.min(reset + AFTER_RESET_MS, now + NO_ACCESS_MS) : now + LIMITED_WITHOUT_TIME_MS;
  }

  /** False ends the round, as `goesOnAfter` does. */
  private async followPushes(session: number): Promise<boolean> {
    const ended = new Set(this.endedTurns), moved = new Set([...this.endedTurns, ...this.movedBranches]);
    this.endedTurns.clear();
    this.movedBranches.clear();
    if (moved.size === 0) return true;
    for (const workspace of this.deps.workspaces()) {
      if (!moved.has(workspace.id) || (workspace.prNumber === null && !ended.has(workspace.id))) continue;
      const head = await this.deps.pushedHead(workspace).catch(() => null);
      if (session !== this.session) return false;
      if (!head) continue;
      const target = pullRequestTarget(workspace);
      if (target) {
        const seen = this.observed.get(target.key);
        if (this.pushed.get(workspace.id) !== head && seen && seen.pr.headSha !== head) {
          seen.looks = 0;
          this.due.add(target.key);
        }
        this.pushed.set(workspace.id, head);
      } else if (workspace.prNumber === null) {
        // After every turn, not only one that pushed: a pull request is often opened later than its branch.
        try {
          await this.deps.discover(workspace.id, head);
        } catch (error) {
          if (session !== this.session) return false;
          if (!this.goesOnAfter(error)) {
            // Not an answer yet, so this turn keeps its lookup, and so do the others.
            for (const id of ended) this.endedTurns.add(id);
            for (const id of moved) this.movedBranches.add(id);
            return false;
          }
        }
        if (session !== this.session) return false;
      }
    }
    return true;
  }

  private needsLook(target: Target, now: number): boolean {
    const closed = [target.key, `${target.owner}/${target.repo}`.toLowerCase()]
      .some((key) => (this.noAccessUntil.get(key) ?? 0) > now);
    if (closed) return false;
    const seen = this.observed.get(target.key);
    if (!seen || this.due.has(target.key)) return true;
    return now - seen.readAt >= FRESH_MS && this.expectsMore(target, seen);
  }

  private expectsMore(target: Target, seen: Observation): boolean {
    if (!isOpen(seen.pr)) return false;
    if (this.deps.autoFix?.isOn(target.key)) return true;
    const checks = seen.checks;
    if (checks && (checks.pending > 0 || (checks.expected?.length ?? 0) > 0 ||
      checks.checks.some((check) => check.status === "waiting" || check.conclusion === "action_required"))) return true;
    if (seen.looks >= LOOKS_WITHOUT_ANSWER) return false;
    return !checks || checks.total === 0 || seen.pr.isMergeable === null ||
      target.workspaces.some((workspace) => {
        const head = this.pushed.get(workspace.id);
        return head !== undefined && head !== seen.pr.headSha;
      });
  }

  private tellChanged(workspaceIds: string[]): void {
    if (this.startedAt !== null && workspaceIds.length > 0) this.deps.changed(workspaceIds);
  }

  /** The one place a reading becomes what Zeros knows. `changed` gets the workspaces it is news for. */
  private async take(
    session: number, target: Target, reading: PullRequestReading, readAt: number, source: WorkspacePullRequest["source"], changed: string[],
  ): Promise<void> {
    if (this.isOlder(target.key, readAt)) return;
    const required = await this.requiredNames(target, reading);
    if (session !== this.session || this.isOlder(target.key, readAt)) return;

    const previous = this.observed.get(target.key);
    const sameHead = previous !== undefined && previous.pr.headSha === reading.pr.headSha;
    const pr = { ...reading.pr };
    if (sameHead && previous.pr.state === pr.state)
      for (const field of MERGE_STATE) if (!(field in pr) && field in previous.pr) Object.assign(pr, { [field]: previous.pr[field] });
    const checks = withExpected(reading.checks, required);
    const signature = signatureOf(pr, checks);
    this.observed.set(target.key, {
      ...reading, pr, checks, readAt, source, signature,
      looks: (sameHead ? previous.looks : 0) + (source === "engine" ? 1 : 0),
    });

    // Rows may have moved on while GitHub answered.
    const workspaces = this.targets().get(target.key)?.workspaces ?? [];
    let rowsChanged = false;
    for (const workspace of workspaces)
      if (workspace.prState !== pr.state || workspace.prTitle !== pr.title || workspace.prUrl !== pr.url)
        rowsChanged = this.deps.record(workspace, pr) || rowsChanged;
    if (rowsChanged) this.deps.rowsChanged();
    if (workspaces.length === 0) return;
    const ids = workspaces.map((workspace) => workspace.id);
    if (previous?.signature !== signature) changed.push(...ids);
    const failed = (checks?.checks ?? []).filter((check) => FAILED.has(check.conclusion ?? "") && (required.size === 0 || required.has(check.name)));
    const paused = pr.headSha !== undefined && this.deps.autoFix?.observed({
      key: target.key, owner: target.owner, repo: target.repo, number: target.number, headSha: pr.headSha, open: isOpen(pr),
      failed: failed.map(({ name, detailsUrl }) => ({ name, detailsUrl })), passed: failed.length === 0 && hasReported(checks),
    }) === "paused";
    this.judge(target, pr, failed, paused, reading.failedAt, previous !== undefined, ids);
  }

  private judge(
    target: Target, pr: ObservedPullRequest, failed: readonly PrCheck[], paused: boolean,
    failedAt: ReadonlyMap<string, number>, seenBefore: boolean, workspaceIds: string[],
  ): void {
    if (!isOpen(pr) || failed.length === 0) return;
    const commit = `${target.key}@${pr.headSha}`;
    const known = this.told.has(commit) || workspaceIds.some((id) => this.deps.toldCommit(id) === commit);
    this.told.add(commit);
    for (const id of workspaceIds) if (this.deps.toldCommit(id) !== commit) this.deps.tellCommit(id, commit);
    const notice = { commit, prNumber: target.number, workspaceIds, checks: failed.map((check) => check.name) };
    if (paused) { this.deps.notify({ ...notice, paused }); return; }
    if (known) return;
    const times = failed.flatMap((check) => failedAt.get(check.name) ?? []);
    const isNew = times.length > 0 ? Math.min(...times) >= this.startedAt! + this.deps.clockOffset() : seenBefore;
    if (isNew) this.deps.notify(notice);
  }

  /** Empty when nothing is required or GitHub doesn't say: then every failed check counts. */
  private async requiredNames(target: Target, { pr, checks, requiredNames }: PullRequestReading): Promise<ReadonlySet<string>> {
    const names = new Set(requiredNames);
    for (const check of checks?.checks ?? []) if (check.required) names.add(check.name);
    if (requiredNames || !checks || !isOpen(pr) || !pr.baseBranch) return names;
    const failedWithoutRule = names.size === 0 && checks.checks.some((check) => FAILED.has(check.conclusion ?? ""));
    // Everything reported has passed and GitHub still blocks: a required check may not have reported yet.
    const blockedWithoutReason = pr.mergeableState === "blocked" && checks.total > 0 && checks.pending === 0 && checks.failed === 0;
    if (!failedWithoutRule && !blockedWithoutReason) return names;
    for (const name of await this.deps.requiredNames(target.owner, target.repo, pr.baseBranch) ?? []) names.add(name);
    return names;
  }

  private isOlder(key: string, readAt: number): boolean {
    const seen = this.observed.get(key);
    return seen !== undefined && readAt < seen.readAt;
  }

  private targets(): Map<string, Target> {
    const targets = new Map<string, Target>();
    for (const workspace of this.deps.workspaces()) {
      const target = pullRequestTarget(workspace);
      if (!target) continue;
      const shared = targets.get(target.key);
      if (shared) shared.workspaces.push(workspace);
      else targets.set(target.key, target);
    }
    return targets;
  }

  private adoptConnection(): void {
    const connection = this.deps.connection();
    if (connection === this.connection) return;
    this.connection = connection;
    this.forgetRefusals();
    if (connection !== null) for (const key of this.targets().keys()) this.due.add(key);
  }

  private forgetRefusals(): void {
    this.rejected = false;
    this.paidUntil = this.stoppedUntil = this.retryAt = this.failures = 0;
    this.noAccessUntil.clear();
  }

  private holdForLimit(): boolean {
    const { share, resetAt } = this.tightestLimit();
    if (share >= 0.1) return false;
    this.stoppedUntil = Math.min(resetAt + AFTER_RESET_MS, Date.now() + NO_ACCESS_MS);
    return true;
  }

  private pace(): number {
    const { share } = this.tightestLimit();
    return share < 0.2 ? 4 : share < 0.4 ? 2 : 1;
  }

  private tightestLimit(): { share: number; resetAt: number } {
    let tightest = { share: 1, resetAt: 0 };
    for (const limit of Object.values(this.deps.limits())) {
      const resetAt = limit.resetAt - this.deps.clockOffset();
      const share = limit.remaining / limit.limit;
      if (resetAt > Date.now() && share < tightest.share) tightest = { share, resetAt };
    }
    return tightest;
  }
}

const isOpen = (pr: ObservedPullRequest): boolean => pr.state === "ready" || pr.state === "draft";

/** Every check has an answer, and none is missing. */
const hasReported = (checks: PrChecksResult | null): boolean => !!checks && checks.total > 0 && checks.pending === 0 && !checks.partial &&
  !checks.expected?.length && !checks.checks.some((check) => check.status === "waiting" || check.conclusion === "action_required");

const keyOf = (owner: string, repo: string, number: number): string => `${owner}/${repo}#${number}`.toLowerCase();

function pullRequestPlace(url: string | null, number: number | null): { owner: string; repo: string } | null {
  const match = url ? /^https:\/\/github\.com\/([^/?#]+)\/([^/?#]+)\/pull\/([1-9][0-9]*)\/?$/i.exec(url) : null;
  return match && Number(match[3]) === number ? { owner: match[1]!, repo: match[2]! } : null;
}

/** Its open pull request, by the address GitHub gave. */
export function pullRequestTarget(workspace: WatchedWorkspace): Target | null {
  if (workspace.prNumber === null || workspace.prState === "merged" || workspace.prState === "closed") return null;
  const place = pullRequestPlace(workspace.prUrl, workspace.prNumber);
  return place && { ...place, key: keyOf(place.owner, place.repo, workspace.prNumber), number: workspace.prNumber, workspaces: [workspace] };
}

/** The list of checks with the required ones that haven't reported, as the Review tab shows them. */
function withExpected(checks: PrChecksResult | null, required: ReadonlySet<string>): PrChecksResult | null {
  if (!checks || checks.expected || checks.partial || required.size === 0) return checks;
  const reported = new Set(checks.checks.map((check) => check.name));
  return { ...checks, expected: [...required].filter((name) => !reported.has(name)).map((name) => ({ name })) };
}

/** What a person could see change. The two ways of reading list the same checks in different orders. */
const signatureOf = (pr: ObservedPullRequest, checks: PrChecksResult | null): string => JSON.stringify([
  pr.state, pr.title, pr.url, pr.headSha, pr.baseBranch, pr.mergeableState, pr.isMergeable, pr.mergedAt, MERGE_STATE.map((field) => pr[field] ?? null),
  checks?.checks.map((check) => JSON.stringify([check.name, check.status, check.conclusion, check.required === true])).sort() ?? null,
  checks?.expected?.map((check) => check.name).sort() ?? [], checks?.partial ?? null,
]);
