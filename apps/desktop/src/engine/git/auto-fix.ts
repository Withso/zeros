// Auto-fix: when a check that blocks merging fails, the chat the person chose hears about it and its agent gets a turn.
// The reader (pull-request-watch.ts) says what GitHub shows; every step is saved before anything is sent.

import { AUTO_FIX_TRIES, AUTO_FIX_WORDS, type AutoFixState } from "../../../shared/auto-fix";
import { changeAutoFix, deleteAutoFix, getAutoFix, listAutoFix, saveAutoFix, type AutoFixRow } from "../db/pr-auto-fix";
import { GitError } from "./errors";
import { pullRequestTarget, type PullRequestSeen, type WatchedWorkspace } from "./pull-request-watch";

/** Starts that failed for a commit before it is left alone. */
const STARTS = 3;
/** The agent's account stopped the turn, so it was no try. */
export const ACCOUNT_FAILURES: ReadonlySet<string> = new Set(["rate-limited", "auth-required", "verification-required", "cloud-credentials-unavailable"]);

export interface AutoFixChat {
  /** `no-turn`: closed or in plan mode. `later`: a question waits for the person, or the turn is stopping. */
  state: "ready" | "later" | "no-turn" | "gone";
  /** The turn that runs. */
  turnId: string | null;
}

export interface AutoFixNote {
  workspace: WatchedWorkspace;
  chatId: string;
  /** The turn that runs and gets the note, or the new one. */
  turnId: string;
  join: boolean;
  owner: string;
  repo: string;
  prNumber: number;
  branch: string;
  headSha: string;
  checks: readonly { name: string; detailsUrl: string | null }[];
  publish: { remote: string; branch: string } | null;
  /** Asked again after everything that takes time. */
  wanted(): boolean;
}

/** `later`: the chat doesn't have it and can get it. `refused`: the agent's account doesn't let it start.
 *  `unknown`: it may have arrived, so it is never sent again. */
export type AutoFixSent = "told" | "later" | "refused" | "failed" | "unknown";

export interface AutoFixDependencies {
  /** A Local workspace that isn't archived or removed. */
  workspace(workspaceId: string): WatchedWorkspace | null;
  /** `branch` is null while none is checked out, as in a rebase. */
  checkout(workspace: WatchedWorkspace): Promise<{ branch: string | null; publish: AutoFixNote["publish"] }>;
  /** Throws what the person reads when this workspace can't push to its pull request. */
  assertCanPush(workspace: WatchedWorkspace): Promise<void>;
  pushedHead(workspace: WatchedWorkspace): Promise<string | null>;
  chat(chatId: string): AutoFixChat;
  chatWorkspace(chatId: string): string | null;
  /** Whether this commit was made in the workspace's own checkout while none of its agents worked. False when Git doesn't say. */
  madeByPerson(workspace: WatchedWorkspace, commit: string): Promise<boolean>;
  /** The commits that this turn recorded making. */
  turnCommits(chatId: string, turnId: string): readonly string[];
  newTurnId(): string;
  /** Asks GitHub about this pull request now. False without an answer. */
  look(pullRequest: string): Promise<boolean>;
  /** Whether this is still the newest commit of the open pull request, from GitHub. */
  isNewest(pullRequest: string, headSha: string): Promise<boolean>;
  want(pullRequest: string): void;
  send(note: AutoFixNote): Promise<AutoFixSent>;
  changed(): void;
  log(line: string): void;
}

export class AutoFix {
  private running = false;
  private readonly seen = new Map<string, PullRequestSeen>();
  private readonly telling = new Set<string>();
  private readonly failedStarts = new Map<string, { headSha: string; count: number }>();
  /** Switched off while the turn it started runs: switched on again, that turn still counts. */
  private readonly left = new Map<string, AutoFixRow>();

  constructor(private readonly deps: AutoFixDependencies) {}

  start(): void {
    this.running = true;
    this.quietly(() => {
      // An engine that ended in the middle of a turn never heard how it ended.
      for (const row of listAutoFix())
        if (isTold(row) && this.deps.chat(row.chatId).turnId !== row.toldTurnId) void this.settle(row, null);
    });
  }

  stop(): void {
    this.running = false;
    this.seen.clear();
    this.failedStarts.clear();
  }

  list(): AutoFixState[] {
    return listAutoFix().filter((row) => this.mayGoOn(row)).map((row) => ({
      workspaceId: row.workspaceId, prNumber: numberOf(row), chatId: row.chatId, paused: row.pausedAt !== null,
    }));
  }

  async set({ workspaceId, prNumber, chatId, on }: { workspaceId: string; prNumber: number; chatId: string | null; on: boolean }): Promise<void> {
    if (!on) {
      for (const row of listAutoFix()) if (row.workspaceId === workspaceId && numberOf(row) === prNumber) this.end(row);
      return;
    }
    const workspace = this.deps.workspace(workspaceId);
    const target = workspace && pullRequestTarget(workspace);
    if (!workspace || target?.number !== prNumber) throw gone("No open pull request.");
    if (!chatId || this.deps.chat(chatId).state === "gone" || this.deps.chatWorkspace(chatId) !== workspaceId)
      throw new GitError({ code: "VALIDATION_FAILED", message: AUTO_FIX_WORDS.noChat });
    await this.deps.assertCanPush(workspace);
    const { branch } = await this.deps.checkout(workspace);
    if (!branch) throw gone("No branch is checked out.");
    const pushedHead = await this.deps.pushedHead(workspace).catch(() => null);
    const now = getAutoFix(target.key);
    if (now && now.workspaceId === workspaceId && now.chatId === chatId && now.branch === branch && now.pausedAt === null) return;
    const before = now ?? this.left.get(target.key);
    // The turn that still runs for this commit is enough for it. A commit that paused it was never told.
    const works = before && before.pausedAt === null && before.toldTurnId !== null && this.deps.chat(before.chatId).turnId === before.toldTurnId ? before : null;
    saveAutoFix({
      pullRequest: target.key, workspaceId, chatId, branch, pausedAt: null, tries: 0,
      toldHead: works?.toldHead ?? null, toldState: works?.toldState ?? null, toldTurnId: works?.toldTurnId ?? null,
      toldChecks: works?.toldChecks ?? [], pushedHead, switchedOnAt: Math.max(Date.now(), (before?.switchedOnAt ?? 0) + 1),
    });
    this.left.delete(target.key);
    this.failedStarts.delete(target.key);
    this.deps.changed();
    this.deps.want(target.key);
  }

  isOn(pullRequest: string): boolean {
    return this.quietly(() => getAutoFix(pullRequest) !== null) ?? false;
  }

  /** Every reading of a pull request that counts. "paused" when it is this one that pauses it. */
  async observed(seen: PullRequestSeen): Promise<"paused" | null> {
    try {
      return await this.judge(seen);
    } catch (error) {
      this.failed(error);
      return null;
    }
  }

  /** A turn is over, with its commits recorded. */
  turnEnded({ chatId, turnId, failureKind }: { chatId: string; turnId: string; failureKind: string | null }): void {
    this.quietly(() => {
      for (const row of this.rowsOf(chatId)) {
        if (row.toldTurnId === turnId && isTold(row)) void this.settle(row, failureKind);
        const seen = this.seen.get(row.pullRequest);
        if (seen && this.isDue(row, seen)) this.deps.want(row.pullRequest);
      }
    });
  }

  /** Git's refs moved: a push, a fetch or another branch. */
  branchMoved(workspaceIds: readonly string[]): void {
    this.quietly(() => {
      for (const row of listAutoFix()) {
        if (!workspaceIds.includes(row.workspaceId)) continue;
        void this.checkBranch(row).then(() => this.countPush(row)).catch((error) => this.failed(error));
      }
    });
  }

  /** Retry or Resume of this chat's last note. For the same commit it is the same try, under every rule of the first. */
  again(chatId: string): void {
    this.quietly(() => {
      for (const row of this.rowsOf(chatId)) {
        // Pressed again while its agent still starts: that start goes on.
        if (this.telling.has(row.pullRequest)) continue;
        if (row.pausedAt !== null || (row.toldTurnId !== null && this.deps.chat(chatId).turnId === row.toldTurnId)) continue;
        const newest = this.seen.get(row.pullRequest)?.headSha ?? row.toldHead;
        if (row.toldHead !== null && row.toldHead === newest && !changeAutoFix(row, {
          toldHead: null, toldState: null, toldTurnId: null, tries: row.toldState === "skipped" ? row.tries : Math.max(0, row.tries - 1),
        })) continue;
        this.failedStarts.delete(row.pullRequest);
        void this.tell(row.pullRequest);
      }
    });
  }

  /** The person pressed Stop in this chat. */
  stopped(chatId: string): void {
    this.quietly(() => { for (const row of this.rowsOf(chatId)) this.end(row); });
  }

  /** Ends what lost its workspace, its pull request, its branch or its chat. */
  sweep(): void {
    this.quietly(() => { for (const row of listAutoFix()) if (this.mayGoOn(row)) void this.checkBranch(row); });
  }

  private async judge(seen: PullRequestSeen): Promise<"paused" | null> {
    let row = getAutoFix(seen.key);
    if (!row) return null;
    if (!seen.open) { this.end(row); return null; }
    this.seen.set(seen.key, seen);
    if (row.toldHead !== seen.headSha) {
      row = await this.countPush(row);
      if (!row || this.seen.get(seen.key) !== seen) return null;
    }
    if (hasPassed(row, seen)) { this.giveTries(row); return null; }
    if (!this.isDue(row, seen)) return null;
    if (row.tries < AUTO_FIX_TRIES) { void this.tell(seen.key); return null; }
    if (!await this.deps.isNewest(seen.key, seen.headSha)) { this.deps.want(seen.key); return null; }
    if (!changeAutoFix(row, { pausedAt: Date.now(), toldHead: seen.headSha, toldState: "skipped" })) return null;
    this.deps.changed();
    return "paused";
  }

  private giveTries(row: AutoFixRow, pushedHead = row.pushedHead): AutoFixRow | null {
    const next = changeAutoFix(row, { tries: 0, pausedAt: null, toldChecks: [], pushedHead });
    if (next && row.pausedAt !== null) this.deps.changed();
    return next;
  }

  /** New tries for a commit that the person made and pushed here. Any other push leaves the count as it is, whoever made it. */
  private async countPush(row: AutoFixRow): Promise<AutoFixRow | null> {
    const workspace = this.deps.workspace(row.workspaceId);
    const head = workspace && await this.deps.pushedHead(workspace).catch(() => null);
    if (!workspace || !head || head === row.pushedHead) return getAutoFix(row.pullRequest);
    const own = await this.deps.madeByPerson(workspace, head).catch(() => false);
    const now = getAutoFix(row.pullRequest);
    if (!now || now.switchedOnAt !== row.switchedOnAt || now.pushedHead === head) return now;
    return own ? this.giveTries(now, head) : changeAutoFix(now, { pushedHead: head });
  }

  private isDue(row: AutoFixRow, seen: PullRequestSeen): boolean {
    return seen.open && seen.failed.length > 0 && row.pausedAt === null && row.toldHead !== seen.headSha;
  }

  private async tell(key: string): Promise<void> {
    if (!this.running || this.telling.has(key)) return;
    this.telling.add(key);
    try {
      // Someone can have pushed since the look that found the failure.
      if (!await this.readyToTell(key) || !await this.deps.look(key)) return;
      const ready = await this.readyToTell(key);
      if (ready) await this.send(ready);
    } catch (error) {
      this.failed(error);
    } finally {
      this.telling.delete(key);
    }
  }

  private async readyToTell(key: string) {
    const before = getAutoFix(key);
    const workspace = before && this.mayGoOn(before) ? this.deps.workspace(before.workspaceId) : null;
    if (!before || !workspace) return null;
    const { branch, publish } = await this.deps.checkout(workspace);
    const row = getAutoFix(key), seen = this.seen.get(key);
    if (!this.running || !row || row.switchedOnAt !== before.switchedOnAt || !seen || !this.isDue(row, seen) || !branch) return null;
    if (branch !== row.branch) { this.end(row); return null; }
    const chat = this.deps.chat(row.chatId);
    if (chat.state === "no-turn") changeAutoFix(row, { toldHead: seen.headSha, toldState: "skipped" });
    // Without a try left, the next reading pauses it.
    return chat.state === "ready" && row.tries < AUTO_FIX_TRIES ? { row, seen, workspace, publish, chat } : null;
  }

  private async send({ row, seen, workspace, publish, chat }: NonNullable<Awaited<ReturnType<AutoFix["readyToTell"]>>>): Promise<void> {
    const key = row.pullRequest, turnId = chat.turnId ?? this.deps.newTurnId();
    // Saved first: from here on, nobody else sends for this commit, also not after a crash.
    const claimed = changeAutoFix(row, {
      toldHead: seen.headSha, toldState: "claimed", toldTurnId: turnId, tries: row.tries + 1,
      toldChecks: [...new Set([...row.toldChecks, ...seen.failed.map((check) => check.name)])],
    });
    if (!claimed) return;
    const current = () => {
      const now = getAutoFix(key);
      return now && now.switchedOnAt === row.switchedOnAt && now.toldState === "claimed" && now.toldTurnId === turnId ? now : null;
    };
    const wanted = () => {
      const latest = this.seen.get(key);
      return this.running && current() !== null && latest !== undefined && latest.open && latest.failed.length > 0 && latest.headSha === seen.headSha &&
        this.deps.workspace(row.workspaceId) !== null && this.deps.chat(row.chatId).state === "ready";
    };
    const sent = await this.deps.send({
      workspace, chatId: row.chatId, turnId, join: chat.turnId !== null, owner: seen.owner, repo: seen.repo, prNumber: seen.number,
      branch: row.branch, headSha: seen.headSha, checks: seen.failed, publish, wanted,
    }).catch(() => "unknown" as const);
    const now = current();
    if (!now || sent === "unknown") return;
    if (sent === "told") { changeAutoFix(now, { toldState: "told" }); return; }
    let leave = sent === "refused";
    if (sent === "failed") {
      const failed = this.failedStarts.get(key), count = (failed?.headSha === seen.headSha ? failed.count : 0) + 1;
      this.failedStarts.set(key, { headSha: seen.headSha, count });
      leave = count >= STARTS;
    }
    const { tries, toldChecks, toldHead, toldState, toldTurnId } = row;
    changeAutoFix(now, leave ? { toldState: "skipped", tries, toldChecks } : { toldHead, toldState, toldTurnId, tries, toldChecks });
  }

  /** The turn of the note is over. */
  private async settle(row: AutoFixRow, failureKind: string | null): Promise<void> {
    try {
      const workspace = this.deps.workspace(row.workspaceId);
      const head = workspace && await this.deps.pushedHead(workspace).catch(() => null);
      const now = getAutoFix(row.pullRequest);
      if (!now || now.switchedOnAt !== row.switchedOnAt || now.toldTurnId !== row.toldTurnId || !isTold(now)) return;
      const pushed = (head !== null && head !== now.toldHead) || this.deps.turnCommits(now.chatId, now.toldTurnId!).length > 0;
      const noTry = !pushed && failureKind !== null && ACCOUNT_FAILURES.has(failureKind);
      changeAutoFix(now, noTry ? { toldState: "skipped", tries: Math.max(0, now.tries - 1) } : { toldState: "ended" });
    } catch (error) {
      this.failed(error);
    }
  }

  /** False ends it. */
  private mayGoOn(row: AutoFixRow): boolean {
    const workspace = this.deps.workspace(row.workspaceId);
    if (workspace && pullRequestTarget(workspace)?.key === row.pullRequest && this.deps.chat(row.chatId).state !== "gone") return true;
    this.end(row);
    return false;
  }

  private async checkBranch(row: AutoFixRow): Promise<void> {
    const workspace = this.deps.workspace(row.workspaceId);
    const checkout = workspace && await this.deps.checkout(workspace).catch(() => null);
    if (checkout?.branch && checkout.branch !== row.branch) this.quietly(() => this.end(row));
  }

  private end(row: AutoFixRow): void {
    if (!deleteAutoFix(row)) return;
    this.left.set(row.pullRequest, row);
    this.seen.delete(row.pullRequest);
    this.failedStarts.delete(row.pullRequest);
    this.deps.changed();
  }

  private rowsOf(chatId: string): AutoFixRow[] {
    return listAutoFix().filter((row) => row.chatId === chatId);
  }

  /** Auto-fix hangs on every turn and every reading. What fails here must not fail there. */
  private quietly<T>(run: () => T): T | undefined {
    try {
      return run();
    } catch (error) {
      this.failed(error);
      return undefined;
    }
  }

  private failed(error: unknown): void {
    this.deps.log(`auto-fix failed: ${error instanceof Error ? error.name : "unexpected"}`);
  }
}

/** The chat has the note, or may have it, and its turn isn't over. */
const isTold = (row: AutoFixRow): boolean => row.toldState === "claimed" || row.toldState === "told";

/** Exactly the checks that the agent heard about succeeded, and nothing else keeps the pull request from merging. */
const hasPassed = (row: AutoFixRow, seen: PullRequestSeen): boolean =>
  row.toldChecks.length > 0 && seen.clear && row.toldChecks.every((name) => seen.succeeded.includes(name));

const numberOf = (row: AutoFixRow): number => Number(row.pullRequest.slice(row.pullRequest.lastIndexOf("#") + 1));
/** Changed since the person looked. The window has no words for it. */
const gone = (message: string): GitError => new GitError({ code: "PR_CHANGED", message });
