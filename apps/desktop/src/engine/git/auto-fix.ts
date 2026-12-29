// Auto-fix: when a check that blocks merging fails, the chat the person chose hears about it and its agent gets a turn.
// The reader (pull-request-watch.ts) says what GitHub shows; every step is saved before anything is sent.

import { AUTO_FIX_TRIES, AUTO_FIX_WORDS, type AutoFixState } from "../../../shared/auto-fix";
import { changeAutoFix, deleteAutoFix, getAutoFix, listAutoFix, saveAutoFix, type AutoFixRow } from "../db/pr-auto-fix";
import { GitError } from "./errors";
import { pullRequestTarget, type PullRequestSeen, type WatchedWorkspace } from "./pull-request-watch";

/** Starts that failed for a commit before it is left alone. */
const STARTS = 3;
/** The agent's account stopped the turn, so it was no try. */
const ACCOUNT_FAILURES: ReadonlySet<string> = new Set(["rate-limited", "auth-required", "verification-required", "cloud-credentials-unavailable"]);

export interface AutoFixChat {
  /** `no-turn`: closed or in plan mode. `later`: a question waits for the person, or the turn is stopping. */
  state: "ready" | "later" | "no-turn" | "gone";
  /** The turn that runs. */
  turnId: string | null;
  /** A turn runs, or the agent goes on in the background. */
  working: boolean;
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
  /** The commits that this turn recorded making. */
  turnCommits(chatId: string, turnId: string): readonly string[];
  newTurnId(): string;
  /** Asks GitHub about this pull request now. False without an answer. */
  look(pullRequest: string): Promise<boolean>;
  want(pullRequest: string): void;
  send(note: AutoFixNote): Promise<AutoFixSent>;
  changed(): void;
  log(line: string): void;
}

export class AutoFix {
  private running = false;
  private readonly seen = new Map<string, PullRequestSeen>();
  private readonly telling = new Set<string>();
  /** Turns that have ended while Git still says what they pushed. */
  private readonly settling = new Set<string>();
  private readonly failedStarts = new Map<string, { headSha: string; count: number }>();
  /** Switched off while the turn it started runs: switched on again, that turn still counts. */
  private readonly left = new Map<string, AutoFixRow>();

  constructor(private readonly deps: AutoFixDependencies) {}

  start(): void {
    this.running = true;
    this.quietly(() => {
      // An engine that ended in the middle of a turn never heard how it ended.
      for (const row of listAutoFix())
        if ((row.toldState === "claimed" || row.toldState === "told") && this.deps.chat(row.chatId).turnId !== row.toldTurnId) void this.settle(row, true, null);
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
    if (!workspace || target?.number !== prNumber) throw refusal(AUTO_FIX_WORDS.noPullRequest);
    if (!chatId || this.deps.chat(chatId).state === "gone" || this.deps.chatWorkspace(chatId) !== workspaceId) throw refusal(AUTO_FIX_WORDS.noChat);
    await this.deps.assertCanPush(workspace);
    const { branch } = await this.deps.checkout(workspace);
    if (!branch) throw refusal(AUTO_FIX_WORDS.noBranch);
    const now = getAutoFix(target.key);
    if (now && now.workspaceId === workspaceId && now.chatId === chatId && now.branch === branch && now.pausedAt === null) return;
    const before = now ?? this.left.get(target.key);
    const works = before && before.toldTurnId !== null && this.deps.chat(before.chatId).turnId === before.toldTurnId ? before : null;
    saveAutoFix({
      pullRequest: target.key, workspaceId, chatId, branch, pausedAt: null, tries: works?.tries ?? 0,
      toldHead: works?.toldHead ?? null, toldState: works?.toldState ?? null, toldTurnId: works?.toldTurnId ?? null,
      agentHead: works?.agentHead ?? null, personWrote: false, switchedOnAt: Math.max(Date.now(), (before?.switchedOnAt ?? 0) + 1),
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
  observed(seen: PullRequestSeen): "paused" | null {
    return this.quietly(() => this.judge(seen)) ?? null;
  }

  /** A turn is over, with its commits recorded. */
  turnEnded({ chatId, turnId, failureKind }: { chatId: string; turnId: string; failureKind: string | null }): void {
    this.quietly(() => {
      for (const row of this.rowsOf(chatId)) {
        const own = row.toldTurnId === turnId && (row.toldState === "claimed" || row.toldState === "told");
        if (own || (row.toldHead && !row.personWrote)) void this.settle(row, own, failureKind);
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
        void this.checkBranch(row);
        // An agent that goes on in the background has no turn whose end would tell.
        if (row.toldHead && !row.personWrote && this.deps.chat(row.chatId).working) void this.settle(row, false, null);
      }
    });
  }

  personWrote(chatId: string): void {
    this.quietly(() => { for (const row of this.rowsOf(chatId)) if (!row.personWrote) changeAutoFix(row, { personWrote: true }); });
  }

  /** The person pressed Stop in this chat. */
  stopped(chatId: string): void {
    this.quietly(() => { for (const row of this.rowsOf(chatId)) this.end(row); });
  }

  /** Ends what lost its workspace, its pull request, its branch or its chat. */
  sweep(): void {
    this.quietly(() => { for (const row of listAutoFix()) if (this.mayGoOn(row)) void this.checkBranch(row); });
  }

  private judge(seen: PullRequestSeen): "paused" | null {
    let row = getAutoFix(seen.key);
    if (!row) return null;
    if (!seen.open) { this.end(row); return null; }
    this.seen.set(seen.key, seen);
    if (seen.passed) { this.giveTries(row); return null; }
    if (row.pausedAt !== null) {
      if (row.toldHead === seen.headSha || this.isAgents(row, seen.headSha)) return null;
      row = this.giveTries(row);
    }
    if (!row || !this.isDue(row, seen)) return null;
    if (this.triesFor(row, seen) >= AUTO_FIX_TRIES) {
      if (!changeAutoFix(row, { pausedAt: Date.now(), toldHead: seen.headSha, toldState: "skipped" })) return null;
      this.deps.changed();
      return "paused";
    }
    void this.tell(seen.key);
    return null;
  }

  private giveTries(row: AutoFixRow): AutoFixRow | null {
    if (row.tries === 0 && row.pausedAt === null) return row;
    const next = changeAutoFix(row, { tries: 0, pausedAt: null });
    if (row.pausedAt !== null) this.deps.changed();
    return next;
  }

  private isDue(row: AutoFixRow, seen: PullRequestSeen): boolean {
    return seen.open && seen.failed.length > 0 && row.pausedAt === null && row.toldHead !== seen.headSha;
  }

  /** The tries that led to this commit. One that a person pushed starts from none. */
  private triesFor(row: AutoFixRow, seen: PullRequestSeen): number {
    return this.isAgents(row, seen.headSha) ? row.tries : 0;
  }

  private isAgents(row: AutoFixRow, headSha: string): boolean {
    if (row.toldHead === null) return false;
    if (headSha === row.agentHead || this.settling.has(row.pullRequest)) return true;
    return row.toldTurnId !== null &&
      (this.deps.chat(row.chatId).turnId === row.toldTurnId || this.deps.turnCommits(row.chatId, row.toldTurnId).includes(headSha));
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
      this.deps.log(`auto-fix failed: ${error instanceof Error ? error.name : "unexpected"}`);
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
    const chat = this.deps.chat(row.chatId), tries = this.triesFor(row, seen);
    if (chat.state === "no-turn") changeAutoFix(row, { toldHead: seen.headSha, toldState: "skipped", tries });
    // Three tries were used up while this was on its way; the reading that said so paused it.
    return chat.state === "ready" && tries < AUTO_FIX_TRIES ? { row, seen, workspace, publish, chat, tries } : null;
  }

  private async send({ row, seen, workspace, publish, chat, tries }: NonNullable<Awaited<ReturnType<AutoFix["readyToTell"]>>>): Promise<void> {
    const key = row.pullRequest, turnId = chat.turnId ?? this.deps.newTurnId();
    // Saved first: from here on, nobody else sends for this commit, also not after a crash.
    const claimed = changeAutoFix(row, { toldHead: seen.headSha, toldState: "claimed", toldTurnId: turnId, tries: tries + 1, personWrote: false });
    if (!claimed) return;
    const current = () => {
      const now = getAutoFix(key);
      return now && now.switchedOnAt === row.switchedOnAt && now.toldState === "claimed" && now.toldTurnId === turnId ? now : null;
    };
    const wanted = () => {
      const latest = this.seen.get(key);
      return this.running && current() !== null && latest !== undefined && latest.open && latest.failed.length > 0 && latest.headSha === seen.headSha;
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
    changeAutoFix(now, leave ? { toldState: "skipped", tries }
      : { toldHead: row.toldHead, toldState: row.toldState, toldTurnId: row.toldTurnId, tries: row.tries, personWrote: row.personWrote || now.personWrote });
  }

  /** Records what the agent has pushed, and with `own` that the turn of the note is over. */
  private async settle(row: AutoFixRow, own: boolean, failureKind: string | null): Promise<void> {
    const key = row.pullRequest, workspace = this.deps.workspace(row.workspaceId);
    this.settling.add(key);
    try {
      const head = workspace && await this.deps.pushedHead(workspace).catch(() => null);
      const now = getAutoFix(key);
      if (!now || now.switchedOnAt !== row.switchedOnAt || now.toldTurnId !== row.toldTurnId) return;
      const agentHead = head ?? now.agentHead;
      const over = own && (now.toldState === "claimed" || now.toldState === "told");
      const pushed = (head !== null && head !== now.toldHead) || (now.toldTurnId !== null && this.deps.turnCommits(now.chatId, now.toldTurnId).length > 0);
      const noTry = over && !pushed && failureKind !== null && ACCOUNT_FAILURES.has(failureKind);
      changeAutoFix(now, { agentHead, ...(over ? { toldState: noTry ? "skipped" : "ended" } : {}), ...(noTry ? { tries: Math.max(0, now.tries - 1) } : {}) });
    } catch { /* The commit counts as the person's then. */ } finally {
      this.settling.delete(key);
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
      this.deps.log(`auto-fix failed: ${error instanceof Error ? error.name : "unexpected"}`);
      return undefined;
    }
  }
}

const numberOf = (row: AutoFixRow): number => Number(row.pullRequest.slice(row.pullRequest.lastIndexOf("#") + 1));
const refusal = (message: string): GitError => new GitError({ code: "VALIDATION_FAILED", message });
