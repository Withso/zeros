// The engine's own reader of open pull requests: it hears about failed checks with no window open. Every read of a
// pull request, its own and the window's, ends here, and the one that began last counts.

import { GitError, isGitError } from "./errors";
import type { PrCheck, PrChecksResult, PullRequestRead } from "./github";
import type { GithubRateLimit, GithubRateLimits, GithubRequestCounter } from "./github-rate-limit";
import type { ObservedPullRequest, PullRequestAnswer, PullRequestHead, PullRequestReading } from "./pull-request-batch";
import type { Workspace } from "./types";

const MINUTE = 60_000, HOUR = 60 * MINUTE;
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
/** A check can start only after another one has ended, so what has just come to rest is looked at once more. */
const GAP_MS = 4 * MINUTE;
const JUST_ENDED_MS = 10 * MINUTE;
/** A draft with a failed check is news once it is ready, which only another look tells. */
const FAILED_DRAFT_MS = 10 * MINUTE;
/** GitHub allows one person five thousand an hour. The reader takes a fifth at most, and nothing of the last fifth. */
const REQUESTS_PER_HOUR = 1_000;
const KEPT_FOR_THE_PERSON = 1_000;
const MS_PER_REQUEST = HOUR / REQUESTS_PER_HOUR;
const LONGEST_WAIT_MS = HOUR;
const LIMITED_WITHOUT_TIME_MS = 5 * MINUTE;
/** GitHub gives the time its count starts anew in whole seconds. */
const AFTER_RESET_MS = 5_000;

const FAILED: ReadonlySet<string> = new Set(["failure", "timed_out", "startup_failure", "error"]);
/** What GitHub merges with. */
const PASSING: ReadonlySet<string> = new Set(["success", "neutral", "skipped"]);
const NO_ACCESS: ReadonlySet<string> = new Set([
  "GITHUB_REPO_NOT_INSTALLED", "GITHUB_SSO_REQUIRED", "GITHUB_FORBIDDEN_SCOPE", "GITHUB_INSTALLATION_SUSPENDED",
]);
/** The window's read of a pull request's checks doesn't carry these. */
const MERGE_STATE = ["reviewDecision", "mergeQueue", "autoMerge", "canEnableAutoMerge", "canDisableAutoMerge"] as const;

export type WatchedWorkspace = Pick<Workspace, "id" | "branch" | "path" | "repoRoot" | "organizationId" | "placement" | "status" |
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
  /** Checks that succeeded, each under every row of its name. */
  succeeded: string[];
  /** Every check that blocks merging has reported, and none of them went wrong or was cancelled. */
  clear: boolean;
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
  /** Asks GitHub what is left of this hour. Not one of the requests it counts. */
  readLimits(): Promise<void>;
  read(request: { owner: string; repo: string; numbers: readonly number[] }): AsyncIterable<PullRequestAnswer>;
  /** Null when the pull request is gone. */
  readHead(request: { owner: string; repo: string; number: number }): Promise<PullRequestHead | null>;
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
  /** GitHub's time. */
  githubNow(): number;
  notify(notice: FailedChecksNotice): void;
  changed(workspaceIds: string[]): void;
  log(line: string): void;
  autoFix?: {
    isOn(pullRequest: string): boolean;
    observed(seen: PullRequestSeen): Promise<"paused" | null>;
    sweep(): void;
  };
}

/** Waiting times and the order of answers hang on this one: it goes on evenly while the computer's clock is corrected. */
const now = (): number => performance.now();

interface Target {
  key: string; owner: string; repo: string; number: number; workspaces: WatchedWorkspace[];
  /** Each workspace's `prState` at the time of asking. */
  rows: Map<string, WatchedWorkspace["prState"]>;
}
interface Observation extends PullRequestReading {
  began: number;
  readAt: number;
  source: WorkspacePullRequest["source"];
  signature: string;
  /** The reader's own looks at this commit since something was last expected to change. */
  looks: number;
  /** Since when nothing runs any more, until the look after that. */
  restingSince: number | null;
  /** This commit was a draft's: what failed on it hasn't been told. */
  wasDraft: boolean;
  /** Failed checks of this commit that are no news. */
  known: Set<string>;
}

export class PullRequestWatch {
  private startedAt: number | null = null;
  /** Changes with every start and stop, so an answer from before is dropped. */
  private session = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private working = false;
  private refreshRequestedAt = -Infinity;
  private wakeAt = Infinity;
  private armed = { at: 0, wallAt: 0, delay: Infinity };

  private connection: string | number | null = null;
  /** The connection the round in progress asks with: its refusals say nothing about a newer one. */
  private askedWith: string | number | null = null;
  private rejected = false;
  private paidUntil = 0;
  private stoppedUntil = 0;
  private retryAt = 0;
  private failures = 0;
  private limitsAt = -Infinity;
  /** When each request of the last hour was made. */
  private readonly made: number[] = [];
  /** Pull requests, and repositories whose lookup failed, that wait on their own. */
  private readonly waits = new Map<string, { until: number; failures: number }>();

  private readonly observed = new Map<string, Observation>();
  private readonly due = new Set<string>();
  private readonly told = new Set<string>();
  private readonly pushed = new Map<string, string>();
  private readonly endedTurns = new Set<string>();
  private readonly movedBranches = new Set<string>();

  constructor(private readonly deps: PullRequestWatchDependencies) {}

  start(): void {
    if (this.startedAt !== null) return;
    this.startedAt = now();
    this.session += 1;
    this.wake(FIRST_LOOK_MS);
  }

  stop(): void {
    this.startedAt = null;
    this.session += 1;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.wakeAt = Infinity;
    this.working = false;
    this.refreshRequestedAt = -Infinity;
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
    const { owner, repo, began, row, ...reading } = read;
    const place = pullRequestPlace(reading.pr.url, reading.pr.number) ?? { owner, repo };
    const target = this.targets().get(keyOf(place.owner, place.repo, reading.pr.number));
    if (!target) return;
    if (target.rows.has(row.workspaceId)) target.rows.set(row.workspaceId, row.prState);
    const changed: string[] = [], connection = this.deps.connection();
    void this.counted(async (session) => {
      if (!await this.take(session, connection, target, reading, began, "window", changed)) this.due.add(target.key);
    }).finally(() => this.tellChanged(changed))
      // Settled at the next look: the reader asks again.
      .catch(() => { this.due.add(target.key); });
  }

  /** A look must start at or after the latest foreground request to satisfy it. */
  refreshRows(): void {
    if (this.startedAt === null) return;
    this.refreshRequestedAt = now();
    this.wake(0);
  }

  /** Looks at this pull request in the next round. */
  want(key: string): void {
    if (this.startedAt === null) return;
    this.due.add(key);
    this.wake(0);
  }

  /** Asks about one pull request now, for somebody about to act on it. False without an answer. */
  async lookNow(key: string): Promise<boolean> {
    const target = this.targets().get(key), connection = this.connection;
    if (this.startedAt === null || !target || !this.mayAskFor(connection)) return false;
    const changed: string[] = [], own = this.session;
    let answered = false;
    try {
      await this.counted(async (session) => {
        await this.knowLimits();
        for await (const answer of this.deps.read({ owner: target.owner, repo: target.repo, numbers: [target.number] })) {
          if (session !== this.session) return;
          if ("numbers" in answer) throw answer.error;
          if (answer.reading) answered = await this.take(session, connection, target, answer.reading, answer.began, "engine", changed);
        }
      });
    } catch (error) {
      if (own === this.session) {
        const ends = this.endOf(error, connection);
        if (ends !== "round") this.waitFor(key, ends === "repository");
      }
    } finally {
      this.tellChanged(changed);
    }
    return answered && own === this.session;
  }

  /** Whether GitHub still has this as the newest commit of an open pull request. */
  async isNewest(key: string, headSha: string): Promise<boolean> {
    const target = this.targets().get(key), connection = this.connection, session = this.session;
    if (!target || !this.mayAskFor(connection)) return false;
    const head = await this.headNow(target, connection);
    // Stopped meanwhile: nobody would hear what follows from it.
    return session === this.session && head?.headSha === headSha && isOpen(head);
  }

  private mayAskFor(connection: string | number | null): boolean {
    return connection !== null && connection === this.deps.connection() && !this.rejected && now() >= Math.max(this.stoppedUntil, this.retryAt);
  }

  /** Null when the pull request is gone, or GitHub was disconnected while it answered. */
  private async headNow(target: Target, connection: string | number | null): Promise<PullRequestHead | null> {
    await this.knowLimits();
    const head = await this.deps.readHead(target);
    return connection !== null && this.deps.connection() === connection ? head : null;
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
    this.wakeAt = Math.min(this.wakeAt, now() + delay);
    this.arm();
  }

  private arm(): void {
    if (this.startedAt === null || this.working) return;
    if (this.timer) clearTimeout(this.timer);
    const at = now(), delay = Math.max(0, Math.max(this.wakeAt, this.paidUntil, this.stoppedUntil, this.retryAt) - at);
    this.armed = { at, wallAt: Date.now(), delay };
    this.timer = setTimeout(() => void this.round(), delay);
    this.timer.unref?.();
  }

  private async round(): Promise<void> {
    const session = this.session;
    // Whichever of the two clocks went on while the computer slept.
    const slept = Math.max(now() - this.armed.at, Date.now() - this.armed.wallAt) - this.armed.delay > SLEPT_MS;
    this.working = true;
    this.wakeAt = Infinity;
    this.limitsAt = -Infinity;
    try {
      this.adoptConnection();
      this.askedWith = this.connection;
      if (this.connection !== null && !this.rejected) {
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
    const counter: GithubRequestCounter = { requests: 0, before: (left) => this.assertMayAsk(left) };
    try {
      const pullRequests = await this.deps.count(counter, () => run(session));
      if (isRound && session === this.session && counter.requests > 0) this.logRound(counter.requests, pullRequests ?? 0);
    } finally {
      if (session === this.session && counter.requests > 0)
        this.paidUntil = Math.max(this.paidUntil, now()) + counter.requests * MS_PER_REQUEST;
    }
  }

  /** Before each request, also in the middle of a round. What it throws reads like GitHub's own refusal. */
  private assertMayAsk(left: GithubRateLimit | undefined): void {
    while (this.made.length > 0 && this.made[0]! <= now() - HOUR) this.made.shift();
    const wait = this.made.length >= REQUESTS_PER_HOUR ? this.made[0]! + HOUR - now()
      : !left ? LIMITED_WITHOUT_TIME_MS
      : left.remaining <= KEPT_FOR_THE_PERSON ? left.resetAt - this.deps.githubNow() + AFTER_RESET_MS
      : 0;
    if (wait > 0) throw new GitError({ code: "GITHUB_RATE_LIMITED", message: "The rest is for the person.", context: { retryAfterSeconds: wait / 1_000 } });
    this.made.push(now());
  }

  /** What is left, from GitHub, before anything is asked. */
  private async knowLimits(): Promise<void> {
    if (now() - this.limitsAt < INTERVAL_MS) return;
    await this.deps.readLimits();
    this.limitsAt = now();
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

    // Longest unseen first, so a round that must stop early doesn't stop at the same ones every time.
    const wanted = [...targets.values()].filter((target) => this.needsLook(target))
      .sort((a, b) => (this.observed.get(a.key)?.began ?? 0) - (this.observed.get(b.key)?.began ?? 0));
    if (wanted.length === 0) return 0;
    const repositories = new Map<string, Map<number, Target>>();
    for (const target of wanted) {
      const repository = `${target.owner}/${target.repo}`.toLowerCase();
      repositories.set(repository, (repositories.get(repository) ?? new Map()).set(target.number, target));
    }
    if (!await this.limitsAreKnown(session)) return 0;
    let read = 0;
    for (const repository of repositories.values()) {
      const seen = await this.lookAt(session, repository);
      read += seen.read;
      if (seen.over) break;
    }
    return read;
  }

  /** Reads one repository's pull requests. `over` ends the round; what it didn't read stays wanted. */
  private async lookAt(session: number, wanted: Map<number, Target>): Promise<{ read: number; over: boolean }> {
    const { owner, repo } = wanted.values().next().value!;
    const changed: string[] = [];
    let read = 0, closed = 0;
    try {
      for await (const answer of this.deps.read({ owner, repo, numbers: [...wanted.keys()] })) {
        if (session !== this.session || this.askedWith !== this.connection) return { read, over: true };
        let numbers = "numbers" in answer ? answer.numbers : [answer.number], error: unknown;
        if ("numbers" in answer) error = answer.error;
        else {
          const target = wanted.get(answer.number)!;
          this.failures = 0;
          read += 1;
          closed = 0;
          try {
            if (!answer.reading) this.waits.set(target.key, { until: now() + LONGEST_WAIT_MS, failures: 0 });
            else {
              const counts = await this.take(session, this.askedWith, target, answer.reading, answer.began, "engine", changed);
              if (session !== this.session) return { read, over: true };
              this.waits.delete(target.key);
              if (!counts) { this.due.add(target.key); continue; }
            }
            this.due.delete(target.key);
            continue;
          } catch (failure) {
            this.due.add(target.key);
            error = failure;
          }
        }
        if (session !== this.session) return { read, over: true };
        const ends = this.endOf(error);
        if (ends === "round") return { read, over: true };
        // The second pull request in a row that may not be read says it for the whole repository.
        const everywhere = ends === "repository" && (numbers.length > 1 || ++closed > 1);
        if (everywhere) numbers = [...wanted.keys()];
        for (const number of numbers) this.waitFor(wanted.get(number)!.key, ends === "repository");
        if (everywhere) break;
      }
    } finally {
      this.tellChanged(changed);
    }
    return { read, over: false };
  }

  private waitFor(key: string, closed: boolean): void {
    const failures = (this.waits.get(key)?.failures ?? 0) + 1;
    this.waits.set(key, { failures, until: now() + (closed ? LONGEST_WAIT_MS : Math.min(INTERVAL_MS * 2 ** (failures - 1), LONGEST_WAIT_MS)) });
  }
  private isWaiting(key: string): boolean { return (this.waits.get(key)?.until ?? 0) > now(); }

  /** How far a failure reaches: everything, a repository that may not be read, or only what was asked. */
  private endOf(error: unknown, askedWith = this.askedWith): "round" | "repository" | "request" {
    if (askedWith !== this.connection) return "round";
    const code = isGitError(error) ? error.code : null;
    if (code === "NOT_AUTHENTICATED") this.rejected = true;
    else if (code === "GITHUB_RATE_LIMITED") this.stoppedUntil = this.limitedUntil(isGitError(error) ? error.context : undefined);
    else if (code === "NETWORK_ERROR") this.retryLater();
    else return code && NO_ACCESS.has(code) ? "repository" : "request";
    return "round";
  }
  private retryLater(): void { this.retryAt = now() + INTERVAL_MS * 2 ** Math.min(this.failures++, 2); }

  private limitedUntil(context: Record<string, unknown> | undefined): number {
    const wait = Number(context?.retryAfterSeconds);
    if (Number.isFinite(wait) && wait > 0) return now() + Math.min(wait * 1_000, LONGEST_WAIT_MS);
    const reset = Date.parse(String(context?.rateLimitResetAt)) - this.deps.githubNow();
    // With requests left, GitHub slows a burst down; the hourly count's reset says nothing about that.
    const outOfRequests = !(Number(context?.rateLimitRemaining) > 0);
    return now() + (outOfRequests && reset > 0 ? Math.min(reset + AFTER_RESET_MS, LONGEST_WAIT_MS) : LIMITED_WITHOUT_TIME_MS);
  }

  /** Without an answer nothing is read, whatever the reason. */
  private async limitsAreKnown(session: number): Promise<boolean> {
    try {
      await this.knowLimits();
    } catch (error) {
      if (session === this.session && this.endOf(error) !== "round") this.retryLater();
      return false;
    }
    return session === this.session && this.askedWith === this.connection;
  }

  /** False ends the round. */
  private async followPushes(session: number): Promise<boolean> {
    const ended = new Set(this.endedTurns), moved = new Set([...this.endedTurns, ...this.movedBranches]);
    this.endedTurns.clear();
    this.movedBranches.clear();
    if (moved.size === 0) return true;
    // Not an answer yet, so every turn keeps its lookup.
    const giveUp = () => {
      if (session !== this.session) return false;
      for (const id of ended) this.endedTurns.add(id);
      for (const id of moved) this.movedBranches.add(id);
      return false;
    };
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
        if (this.isWaiting(workspace.repoRoot)) { this.endedTurns.add(workspace.id); continue; }
        if (!await this.limitsAreKnown(session)) return giveUp();
        // The person's own requests can have used up these alone; the pull requests are read with the others.
        if ((this.deps.limits().core?.remaining ?? Infinity) <= KEPT_FOR_THE_PERSON) { this.endedTurns.add(workspace.id); continue; }
        try {
          await this.deps.discover(workspace.id, head);
          this.waits.delete(workspace.repoRoot);
        } catch (error) {
          if (session !== this.session) return false;
          const ends = this.endOf(error);
          if (ends === "round") return giveUp();
          if (ends === "request") {
            this.endedTurns.add(workspace.id);
            this.waitFor(workspace.repoRoot, false);
          }
        }
        if (session !== this.session) return false;
      }
    }
    return true;
  }

  private needsLook(target: Target): boolean {
    if (this.isWaiting(target.key)) return false;
    const seen = this.observed.get(target.key);
    if (!seen || this.due.has(target.key)) return true;
    const refresh = seen.began < this.refreshRequestedAt;
    const remaining = seen.began + FRESH_MS - now();
    if (remaining <= 0) return refresh || this.expectsMore(target, seen);
    // A newer window read can satisfy the request before the freshness interval ends.
    if (refresh) this.wake(remaining);
    return false;
  }

  private expectsMore(target: Target, seen: Observation): boolean {
    if (!isOpen(seen.pr)) return false;
    if (this.deps.autoFix?.isOn(target.key)) return true;
    if (isRunning(seen.checks) || target.workspaces.some((workspace) => workspace.prState !== seen.pr.state)) return true;
    if (seen.pr.state === "draft" && seen.checks?.failed && now() - seen.began >= FAILED_DRAFT_MS) return true;
    if (seen.restingSince !== null && now() - seen.restingSince >= GAP_MS) return true;
    if (seen.looks >= LOOKS_WITHOUT_ANSWER) return false;
    return !seen.checks || seen.checks.total === 0 || seen.pr.isMergeable === null ||
      target.workspaces.some((workspace) => {
        const head = this.pushed.get(workspace.id);
        return head !== undefined && head !== seen.pr.headSha;
      });
  }

  private tellChanged(workspaceIds: string[]): void {
    if (this.startedAt !== null && workspaceIds.length > 0) this.deps.changed(workspaceIds);
  }

  /** The one place a reading becomes what Zeros knows. `changed` gets the workspaces it is news for. False: it must be
   *  asked again. */
  private async take(
    session: number, connection: string | number | null, target: Target, reading: PullRequestReading, began: number,
    source: WorkspacePullRequest["source"], changed: string[],
  ): Promise<boolean> {
    if (this.isOlder(target.key, began)) return true;
    const required = await this.requiredNames(target, reading);
    if (session !== this.session || this.isOlder(target.key, began)) return true;
    const workspaces = this.targets().get(target.key)?.workspaces ?? [];
    // A row that changed while GitHub answered knows better, such as after Ready for review.
    if (workspaces.some((workspace) => target.rows.has(workspace.id) && target.rows.get(workspace.id) !== workspace.prState)) return false;

    const previous = this.observed.get(target.key);
    const same = previous !== undefined && previous.pr.headSha === reading.pr.headSha ? previous : null;
    const pr = { ...reading.pr };
    if (same && same.pr.state === pr.state)
      for (const field of MERGE_STATE) if (!(field in pr) && field in same.pr) Object.assign(pr, { [field]: same.pr[field] });
    const checks = withExpected(reading.checks, required);
    const signature = signatureOf(pr, checks);
    const seen: Observation = {
      ...reading, pr, checks, began, readAt: Date.now() - (now() - began), source, signature,
      looks: (same?.looks ?? 0) + (source === "engine" ? 1 : 0),
      restingSince: this.restingSince(reading, checks, signature, began, same),
      wasDraft: same?.wasDraft === true || pr.state === "draft", known: same?.known ?? new Set(),
    };
    this.observed.set(target.key, seen);

    let rowsChanged = false;
    for (const workspace of workspaces)
      if (workspace.prState !== pr.state || workspace.prTitle !== pr.title || workspace.prUrl !== pr.url)
        rowsChanged = this.deps.record(workspace, pr) || rowsChanged;
    if (rowsChanged) this.deps.rowsChanged();
    if (workspaces.length === 0) return true;
    const ids = workspaces.map((workspace) => workspace.id);
    if (previous?.signature !== signature) changed.push(...ids);
    return this.judge(session, connection, target, seen, required, previous !== undefined, ids);
  }

  private restingSince(
    reading: PullRequestReading, checks: PrChecksResult | null, signature: string, began: number, same: Observation | null,
  ): number | null {
    if (isRunning(checks) || !checks?.total) return null;
    if (!same) return Math.max(...reading.failedAt.values()) >= this.deps.githubNow() - JUST_ENDED_MS ? now() : null;
    if (same.signature !== signature) return now();
    return same.restingSince !== null && began - same.restingSince >= GAP_MS ? null : same.restingSince;
  }

  /** False: what may be news can't be told before another look. */
  private async judge(
    session: number, connection: string | number | null, target: Target, seen: Observation, required: ReadonlySet<string>, seenBefore: boolean, workspaceIds: string[],
  ): Promise<boolean> {
    const checks = seen.checks?.checks ?? [], blocking = checks.filter((check) => required.size === 0 || required.has(check.name));
    const failed = blocking.filter((check) => FAILED.has(check.conclusion ?? ""));
    const commit = `${target.key}@${seen.pr.headSha}`;
    // Not for an answer that came after GitHub was disconnected.
    if (seen.pr.headSha !== undefined && connection !== null && this.deps.connection() === connection) {
      const unsuccessful = new Set(checks.flatMap((check) => check.conclusion === "success" ? [] : [check.name]));
      const autoFix = await this.deps.autoFix?.observed({
        key: target.key, owner: target.owner, repo: target.repo, number: target.number, headSha: seen.pr.headSha, open: isOpen(seen.pr),
        failed: failed.map(({ name, detailsUrl }) => ({ name, detailsUrl })),
        succeeded: [...new Set(checks.map((check) => check.name))].filter((name) => !unsuccessful.has(name)),
        clear: checks.length > 0 && !seen.checks!.partial && !seen.checks!.expected?.length && blocking.every((check) => PASSING.has(check.conclusion ?? "")),
      });
      if (session !== this.session) return true;
      if (autoFix === "paused") {
        this.told.add(commit);
        for (const id of workspaceIds) this.deps.tellCommit(id, commit);
        this.deps.notify({ commit, prNumber: target.number, workspaceIds, checks: failed.map((check) => check.name), paused: true });
        return true;
      }
      if (this.observed.get(target.key) !== seen) return true;
    }
    if (seen.pr.state !== "ready") return true;
    if (failed.length === 0 || this.told.has(commit) || workspaceIds.some((id) => this.deps.toldCommit(id) === commit)) return true;
    const startedAt = this.deps.githubNow() - (now() - this.startedAt!);
    const isNews = ({ name }: PrCheck) => {
      const at = seen.failedAt.get(name);
      return !seen.known.has(name) && (seen.wasDraft || (at === undefined ? seenBefore : at >= startedAt));
    };
    const news = failed.filter(isNews);
    for (const check of failed) if (!news.includes(check)) seen.known.add(check.name);
    if (news.length === 0) return true;

    // This answer can be a minute old: somebody can have pushed since, or disconnected GitHub.
    const head = await this.headNow(target, connection);
    if (session !== this.session || this.observed.get(target.key) !== seen) return true;
    if (head?.headSha !== seen.pr.headSha || head?.state !== "ready") return false;
    this.told.add(commit);
    // Nobody here can do anything about a branch in somebody else's copy.
    if (head.othersFork) return true;
    for (const id of workspaceIds) this.deps.tellCommit(id, commit);
    this.deps.notify({ commit, prNumber: target.number, workspaceIds, checks: news.map((check) => check.name) });
    return true;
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

  private isOlder(key: string, began: number): boolean {
    const seen = this.observed.get(key);
    return seen !== undefined && began < seen.began;
  }

  private targets(): Map<string, Target> {
    const targets = new Map<string, Target>();
    for (const workspace of this.deps.workspaces()) {
      const target = pullRequestTarget(workspace);
      if (!target) continue;
      const shared = targets.get(target.key);
      if (shared) {
        shared.workspaces.push(workspace);
        shared.rows.set(workspace.id, workspace.prState);
      } else targets.set(target.key, target);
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
    this.limitsAt = -Infinity;
    this.waits.clear();
  }

  private pace(): number {
    return Object.values(this.deps.limits()).some((limit) => limit.remaining < limit.limit * 0.4) ? 2 : 1;
  }
}

const isOpen = ({ state }: { state: ObservedPullRequest["state"] }): boolean => state === "ready" || state === "draft";

/** Something on this commit is still to come. */
const isRunning = (checks: PrChecksResult | null): boolean => !!checks && (checks.pending > 0 || (checks.expected?.length ?? 0) > 0 ||
  checks.checks.some((check) => check.status === "waiting" || check.conclusion === "action_required"));

const keyOf = (owner: string, repo: string, number: number): string => `${owner}/${repo}#${number}`.toLowerCase();

function pullRequestPlace(url: string | null, number: number | null): { owner: string; repo: string } | null {
  const match = url ? /^https:\/\/github\.com\/([^/?#]+)\/([^/?#]+)\/pull\/([1-9][0-9]*)\/?$/i.exec(url) : null;
  return match && Number(match[3]) === number ? { owner: match[1]!, repo: match[2]! } : null;
}

/** Its open pull request, by the address GitHub gave. */
export function pullRequestTarget(workspace: WatchedWorkspace): Target | null {
  if (workspace.prNumber === null || workspace.prState === "merged" || workspace.prState === "closed") return null;
  const place = pullRequestPlace(workspace.prUrl, workspace.prNumber);
  return place && { ...place, key: keyOf(place.owner, place.repo, workspace.prNumber), number: workspace.prNumber, workspaces: [workspace],
    rows: new Map([[workspace.id, workspace.prState]]) };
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
