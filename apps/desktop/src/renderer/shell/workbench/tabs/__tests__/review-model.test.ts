import { describe, it, expect } from "vitest";

import {
  appDisplayName,
  bucketChecks,
  checkCounts,
  checkOutcome,
  commitAuthorsLabel,
  activityCount,
  composeTimeline,
  composerChatFor,
  approvingViewer,
  derivePrStatusView,
  isPrStatusViewChecking,
  filterTimelineEvents,
  formatDuration,
  groupCommitsByRecency,
  hasPendingChecks,
  isBotLogin,
  latestReviewsByAuthor,
  mergeMethodDetail,
  recencyLabel,
  relTime,
  reviewActionBlockReason,
  partialChecksNote,
  summarizeChecks,
  reviewCommentViewer,
} from "../review-model";
import type {
  PR,
  PrCheck,
  PrChecksResult,
  PrCommitSummary,
  PrTimelineItem,
} from "../../../../platform/git";

const NOW = new Date("2026-07-15T12:00:00Z").getTime();

function check(over: Partial<PrCheck> = {}): PrCheck {
  return {
    name: "build",
    status: "completed",
    conclusion: "success",
    detailsUrl: null,
    startedAt: null,
    completedAt: null,
    ...over,
  };
}

function commit(over: Partial<PrCommitSummary> = {}): PrCommitSummary {
  return {
    sha: "a".repeat(40),
    abbreviatedSha: "aaaaaaa",
    message: "feat: thing",
    authorName: "Jordan Lee",
    authorLogin: "jordan",
    authorAvatarUrl: null,
    date: NOW - 3_600_000,
    coAuthors: [],
    additions: null,
    deletions: null,
    changedFiles: null,
    ...over,
  };
}

function timelineItem(over: Partial<PrTimelineItem> = {}): PrTimelineItem {
  return {
    kind: "comment",
    id: 1,
    author: "jordan",
    authorAvatarUrl: null,
    state: "",
    body: "hello",
    url: null,
    createdAt: NOW - 60_000,
    ...over,
  };
}

function pr(over: Partial<PR> = {}): PR {
  return {
    number: 7,
    url: "https://github.com/o/r/pull/7",
    state: "ready",
    title: "T",
    body: "",
    authorLogin: "jordan",
    baseBranch: "main",
    headBranch: "zeros/x",
    mergeableState: "clean",
    isMergeable: true,
    createdAt: NOW - 86_400_000,
    updatedAt: NOW,
    mergedAt: null,
    ...over,
  };
}

describe("relTime", () => {
  it("formats the ladder and clamps clock skew", () => {
    expect(relTime(NOW - 5_000, NOW)).toBe("just now");
    expect(relTime(NOW + 5_000, NOW)).toBe("just now"); // skew → clamp
    expect(relTime(NOW - 4 * 60_000, NOW)).toBe("4m ago");
    expect(relTime(NOW - 3 * 3_600_000, NOW)).toBe("3h ago");
    expect(relTime(NOW - 2 * 86_400_000, NOW)).toBe("2d ago");
    expect(relTime(NOW - 21 * 86_400_000, NOW)).toBe("3w ago");
    expect(relTime(0, NOW)).toBe("");
  });
});

describe("formatDuration", () => {
  it("scales s → m → h", () => {
    expect(formatDuration(2_000)).toBe("2s");
    expect(formatDuration(95_000)).toBe("1m 35s");
    expect(formatDuration(60_000)).toBe("1m");
    expect(formatDuration(3_840_000)).toBe("1h 4m");
    expect(formatDuration(-5)).toBe("");
  });
});

describe("recencyLabel / groupCommitsByRecency", () => {
  it("walks the bucket ladder and keeps year suffixes for past years", () => {
    expect(recencyLabel(NOW, NOW)).toBe("Today");
    expect(recencyLabel(NOW + 5_000, NOW)).toBe("Today"); // skew → clamp
    expect(recencyLabel(NOW - 86_400_000, NOW)).toBe("Yesterday");
    expect(recencyLabel(NOW - 3 * 86_400_000, NOW)).toBe("Last 7 days");
    expect(recencyLabel(NOW - 10 * 86_400_000, NOW)).toBe("Last 30 days");
    // >30 days but same year (NOW is 2026-07-15) → month only.
    expect(recencyLabel(new Date("2026-03-05T10:00:00Z").getTime(), NOW)).toBe(
      "March",
    );
    // A past year keeps the year suffix.
    expect(recencyLabel(new Date("2025-06-20T10:00:00Z").getTime(), NOW)).toBe(
      "June 2025",
    );
  });

  it("groups newest bucket first, commits newest-first inside", () => {
    const old = new Date("2025-06-20T10:00:00Z").getTime();
    const groups = groupCommitsByRecency(
      [
        commit({ sha: "1".repeat(40), date: NOW - 120_000 }),
        commit({ sha: "2".repeat(40), date: old }),
        commit({ sha: "3".repeat(40), date: NOW - 60_000 }),
      ],
      NOW,
    );
    expect(groups.map((g) => g.label)).toEqual(["Today", "June 2025"]);
    expect(groups[0].commits.map((c) => c.sha[0])).toEqual(["3", "1"]);
  });
});

describe("commitAuthorsLabel", () => {
  it("joins primary + co-authors GitHub-style", () => {
    expect(commitAuthorsLabel(commit())).toBe("Jordan Lee");
    expect(
      commitAuthorsLabel(
        commit({ coAuthors: [{ name: "Cursor Agent", avatarUrl: null }] }),
      ),
    ).toBe("Jordan Lee and Cursor Agent");
    expect(
      commitAuthorsLabel(
        commit({
          coAuthors: [
            { name: "B", avatarUrl: null },
            { name: "C", avatarUrl: null },
          ],
        }),
      ),
    ).toBe("Jordan Lee, B and C");
  });
});

describe("checks buckets + summary", () => {
  it("maps conclusions to outcomes", () => {
    expect(checkOutcome(check({ conclusion: "success" }))).toBe("passed");
    expect(checkOutcome(check({ conclusion: "skipped" }))).toBe("passed");
    expect(checkOutcome(check({ conclusion: "failure" }))).toBe("failed");
    expect(checkOutcome(check({ conclusion: "timed_out" }))).toBe("failed");
    expect(
      checkOutcome(check({ conclusion: null, status: "in_progress" })),
    ).toBe("pending");
  });

  it("buckets failed → pending → passed", () => {
    const buckets = bucketChecks([
      check({ name: "a", conclusion: "failure" }),
      check({ name: "b", conclusion: null, status: "queued" }),
      check({ name: "c" }),
    ]);
    expect(buckets.failed.map((c) => c.name)).toEqual(["a"]);
    expect(buckets.pending.map((c) => c.name)).toEqual(["b"]);
    expect(buckets.passed.map((c) => c.name)).toEqual(["c"]);
  });

  it("summarizes tone + fraction", () => {
    const base: PrChecksResult = {
      checks: [],
      deployments: [],
      total: 5,
      passed: 5,
      failed: 0,
      pending: 0,
    };
    expect(summarizeChecks(null)).toMatchObject({ tone: "none" });
    expect(summarizeChecks({ ...base, total: 0 })).toMatchObject({
      tone: "none",
    });
    expect(summarizeChecks(base)).toMatchObject({
      tone: "success",
      fraction: "5/5",
    });
    expect(summarizeChecks({ ...base, passed: 3, failed: 2 })).toMatchObject({
      tone: "failure",
      label: "2 checks failing",
    });
    expect(summarizeChecks({ ...base, passed: 4, failed: 1 }).label).toBe(
      "1 check failing",
    );
    expect(summarizeChecks({ ...base, passed: 4, pending: 1 })).toMatchObject({
      tone: "pending",
    });
  });

  it("never says every check passed from a list the token can't read in full, unless GitHub does", () => {
    const partial: PrChecksResult = {
      checks: [], deployments: [], total: 5, passed: 5, failed: 0, pending: 0, partial: { refused: [], unseen: [] },
    };
    for (const state of [undefined, "unstable", "blocked", "unknown"])
      expect(summarizeChecks(partial, state)).toMatchObject({ tone: "none", label: "Some checks may be missing", fraction: "5/5" });
    expect(summarizeChecks(partial, "clean")).toMatchObject({ tone: "success" });
    expect(summarizeChecks({ ...partial, passed: 4, failed: 1 }, "unstable")).toMatchObject({ tone: "failure" });
  });

  it("says what a partial list leaves out and which permission would show more", () => {
    expect(partialChecksNote({ refused: [], unseen: [] }, false))
      .toBe("Some checks may be missing. This GitHub token can’t read every check.");
    expect(partialChecksNote({ refused: ["actions", "statuses"], unseen: ["ci-ok"] }, false)).toBe(
      "Some checks may be missing. This GitHub token can’t read every check. " +
      "Give it read access to Actions and Commit statuses to show more. Required but not shown: ci-ok.");
    expect(partialChecksNote({ refused: [], unseen: ["a", "b", "c", "d"] }, true)).toBe(
      "A check hasn’t passed. This GitHub token can’t read every check. Required but not shown: a, b and 2 more.");
  });

  it("hasPendingChecks reads both counters and rows", () => {
    expect(hasPendingChecks(null)).toBe(false);
    expect(
      hasPendingChecks({
        checks: [check()],
        deployments: [],
        total: 1,
        passed: 1,
        failed: 0,
        pending: 0,
      }),
    ).toBe(false);
    expect(
      hasPendingChecks({
        checks: [check({ conclusion: null, status: "queued" })],
        deployments: [],
        total: 1,
        passed: 0,
        failed: 0,
        pending: 0, // counter lies → rows win
      }),
    ).toBe(true);
  });
});

describe("reviewActionBlockReason", () => {
  it("enables Review's duplicate CTA only when the shared island enables the same action", () => {
    expect(reviewActionBlockReason("ready-to-merge", "merge")).toBeNull();
    expect(reviewActionBlockReason("draft", "ready")).toBeNull();
  });

  it("keeps merge disabled for every higher-priority local or GitHub blocker", () => {
    expect(reviewActionBlockReason("merge-conflicts", "merge")).toMatch(
      /conflicts/i,
    );
    expect(reviewActionBlockReason("uncommitted", "merge")).toMatch(/commit/i);
    expect(reviewActionBlockReason("diverged", "merge")).toMatch(/pull/i);
    expect(reviewActionBlockReason("ahead", "merge")).toMatch(/push/i);
    expect(reviewActionBlockReason("checks-pending", "merge")).toMatch(
      /checks/i,
    );
    expect(reviewActionBlockReason("unable-to-merge", "merge")).toMatch(
      /checks/i,
    );
    expect(reviewActionBlockReason("behind-base", "merge")).toMatch(/update/i);
    expect(reviewActionBlockReason("blocked", "merge")).toMatch(
      /requirements/i,
    );
    expect(reviewActionBlockReason("checking", "merge")).toMatch(/checking/i);
  });

  it("does not let a draft skip local blockers when marking ready", () => {
    expect(reviewActionBlockReason("uncommitted", "ready")).toMatch(/commit/i);
    expect(reviewActionBlockReason(null, "ready")).toMatch(/loading/i);
  });
});

describe("composeTimeline", () => {
  it("merges opened + commits + items chronologically", () => {
    const events = composeTimeline({
      pr: pr(),
      commits: [commit({ date: NOW - 7_200_000 })],
      items: [timelineItem({ createdAt: NOW - 1_800_000 })],
    });
    expect(events.map((e) => e.kind)).toEqual(["opened", "commit", "comment"]);
  });

  it("appends merged / closed terminal events", () => {
    const merged = composeTimeline({
      pr: pr({ state: "merged", mergedAt: NOW }),
      commits: [],
      items: [],
    });
    expect(merged[merged.length - 1].kind).toBe("merged");

    const closed = composeTimeline({
      pr: pr({ state: "closed" }),
      commits: [],
      items: [],
    });
    expect(closed[closed.length - 1].kind).toBe("closed");
  });

  it("review items keep their kind; zero-date commits are dropped", () => {
    const events = composeTimeline({
      pr: null,
      commits: [commit({ date: 0 })],
      items: [
        timelineItem({ kind: "review", state: "APPROVED", createdAt: NOW }),
      ],
    });
    expect(events).toHaveLength(1);
    expect(events[0].kind).toBe("review");
  });

  it("keeps insertion order for same-timestamp events", () => {
    const t = NOW - 1000;
    const events = composeTimeline({
      pr: pr({ createdAt: t }),
      commits: [commit({ date: t })],
      items: [timelineItem({ createdAt: t })],
    });
    expect(events.map((e) => e.kind)).toEqual(["opened", "commit", "comment"]);
  });
});

function checks(list: PrCheck[]): PrChecksResult {
  const failed = list.filter((c) => checkOutcome(c) === "failed").length;
  const pending = list.filter((c) => checkOutcome(c) === "pending").length;
  return { checks: list, deployments: [], total: list.length, passed: list.length - failed - pending, failed, pending };
}

const review = (author: string, state: string, at: number, body = "") =>
  timelineItem({ kind: "review", id: at, author, state, body, createdAt: NOW - at });

// Overview's PR status (plans.md §1.4): the verdict, the one action, only what
// blocks it with Add to chat, and what is already done in one line.
describe("latestReviewsByAuthor", () => {
  it("keeps each reviewer's latest verdict; a later comment does not undo it", () => {
    const latest = latestReviewsByAuthor([
      review("priya", "APPROVED", 300),
      review("priya", "CHANGES_REQUESTED", 200),
      review("priya", "COMMENTED", 100),
      review("sam", "COMMENTED", 50),
      timelineItem({ author: "sam", body: "a plain comment" }),
    ]);
    // Newest first: sam's comment is the latest review.
    expect(latest.map((r) => [r.author, r.state])).toEqual([
      ["sam", "COMMENTED"],
      ["priya", "CHANGES_REQUESTED"],
    ]);
  });
});

describe("approvingViewer", () => {
  it("offers Approve to someone else on an open, ready PR they have not approved", () => {
    expect(approvingViewer(pr({ state: "ready", authorLogin: "alex" }), "priya", [])).toBe("priya");
    expect(approvingViewer(pr({ state: "ready", authorLogin: "alex" }), "priya", [review("priya", "CHANGES_REQUESTED", 1)])).toBe("priya");
  });
  it.each([
    ["their own PR", pr({ state: "ready", authorLogin: "Priya" }), "priya", []],
    ["a draft", pr({ state: "draft", authorLogin: "alex" }), "priya", []],
    ["a merged PR", pr({ state: "merged", authorLogin: "alex" }), "priya", []],
    ["an unknown viewer", pr({ state: "ready", authorLogin: "alex" }), null, []],
    ["a PR they already approved", pr({ state: "ready", authorLogin: "alex" }), "priya", [review("priya", "APPROVED", 1)]],
  ] as const)("hides Approve on %s", (_label, value, login, timeline) => {
    expect(approvingViewer(value, login, timeline)).toBeNull();
  });
});

describe("derivePrStatusView", () => {
  const branch = "zeros/x";
  const armed = pr({ mergeableState: "blocked", autoMerge: { method: "squash", enabledAt: 1 } });
  it("shows auto-merge above repository rules without counting running checks twice", () => {
    const running = check({ status: "in_progress", conclusion: null });
    expect(derivePrStatusView({ pr: armed, branch, checks: checks([running, running, check()]), timeline: [] }))
      .toMatchObject({ title: "Auto-merge on", tone: "neutral", action: "cancel-auto-merge",
        detail: "waiting for 2 checks", done: "1 check passed", blockers: [] });
  });

  it("states the review wait even when the viewer cannot cancel", () => {
    const value = { ...armed, reviewDecision: "review_required" as const, canDisableAutoMerge: false };
    expect(derivePrStatusView({ pr: value, branch, checks: checks([]), timeline: [] }))
      .toMatchObject({ title: "Auto-merge on", detail: "waiting for review", action: null, blockers: [] });
  });

  it.each([
    ["conflicts", { mergeableState: "dirty" }, []],
    ["review", { reviewDecision: "changes_requested" }, []],
    ["check", {}, [check({ conclusion: "failure" })]],
  ] as const)("keeps the %s blocker and Cancel visible", (kind, patch, rows) => {
    expect(derivePrStatusView({ pr: { ...armed, ...patch }, branch, checks: checks([...rows]), timeline: [] }))
      .toMatchObject({ title: "Auto-merge on", action: "cancel-auto-merge", tone: "danger", blockers: [{ kind }] });
  });

  it.each([[false, "Ready to merge"], [true, "Merge blocked"]] as const)(
    "derives the unstable verdict with a failed check whose required flag is %s",
    (required, title) => {
      const view = derivePrStatusView({
        pr: pr({ mergeableState: "unstable", isMergeable: true }),
        branch,
        checks: checks([check({ conclusion: "failure", required })]),
        timeline: [],
      });
      expect(view).toMatchObject({ title, action: "merge" });
    },
  );
  it("holds Merge for optional checks that fail or run when Wait for every check is on", () => {
    const failed = derivePrStatusView({
      pr: pr({ mergeableState: "unstable", isMergeable: true }),
      branch,
      checks: checks([check({ name: "lint", conclusion: "failure", required: false }), check()]),
      timeline: [],
      waitForAllChecks: true,
    });
    expect([failed.title, failed.detail, failed.blockers.map((b) => b.title)]).toEqual([
      "Merge blocked", "1 failing check", ["lint failed"],
    ]);
    const running = derivePrStatusView({
      pr: pr({ mergeableState: "unstable", isMergeable: true }),
      branch,
      checks: checks([check({ name: "preview", status: "in_progress", conclusion: null, required: false }), check()]),
      timeline: [],
      waitForAllChecks: true,
    });
    expect([running.title, running.detail]).toEqual(["Checks running", "1 of 2 checks running"]);
  });

  it("keeps Merge with a list the token can't read in full, and reports what GitHub says about the rest", () => {
    const view = (mergeableState: string, options: { waitForAllChecks?: boolean; unseen?: string[] } = {}) =>
      derivePrStatusView({
        pr: pr({ mergeableState, isMergeable: true }),
        branch,
        checks: { ...checks([check()]), partial: { refused: [], unseen: options.unseen ?? [] } },
        timeline: [],
        waitForAllChecks: options.waitForAllChecks,
      });
    expect(view("clean")).toMatchObject({ title: "Ready to merge", detail: null, tone: "success", done: "1 check passed" });
    expect(view("unstable")).toMatchObject({
      title: "Ready to merge", detail: "A check hasn’t passed", tone: "success", action: "merge", done: "1 check passed",
    });
    expect(view("clean", { waitForAllChecks: true }).title).toBe("Ready to merge");
    expect(view("unstable", { waitForAllChecks: true })).toMatchObject({
      title: "A check hasn’t passed", detail: "This GitHub token can’t show which", tone: "neutral",
    });
    expect(view("blocked", { unseen: ["ci-ok"] })).toMatchObject({
      title: "Merge blocked",
      blockers: [{ kind: "requirements", title: "Repository merge requirements aren’t met (not shown: ci-ok)" }],
      done: "1 check passed · Some checks may be missing",
    });
    expect(view("blocked").blockers.map((b) => b.title)).toEqual(["Repository merge requirements aren’t met"]);
  });

  it("blocks Merge on a failing check and requested changes, each with Add to chat", () => {
    const view = derivePrStatusView({
      pr: pr(),
      branch,
      checks: checks([
        check({ name: "test (ubuntu-latest)", conclusion: "failure", detailsUrl: "https://ci/1" }),
        ...Array.from({ length: 5 }, (_, i) => check({ name: `ok-${i}` })),
        check({ name: "lint", status: "in_progress", conclusion: null }),
      ]),
      timeline: [review("priya", "CHANGES_REQUESTED", 100, "Please add a test"), review("sam", "APPROVED", 50)],
    });
    expect([view.title, view.detail, view.tone, view.action]).toEqual([
      "Merge blocked",
      "1 failing check and requested changes",
      "danger",
      "merge",
    ]);
    expect(view.blockers.map((b) => b.title)).toEqual(["test (ubuntu-latest) failed", "priya requested changes"]);
    expect(view.blockers[0].chatText).toContain("`test (ubuntu-latest)` is failing on PR #7");
    expect(view.blockers[1].chatText).toContain("> Please add a test");
    expect(view.blockers[1].chatText).toContain("PR o/r#7 — @priya (changes requested):");
    expect(view.done).toBe("5 checks passed · 1 running · Approved by sam");
  });

  it("reads ready, running, draft, conflicts and the terminal states", () => {
    const ready = derivePrStatusView({ pr: pr(), branch, checks: checks([check()]), timeline: [] });
    const checking = derivePrStatusView({
      pr: pr({ mergeableState: "unknown", isMergeable: null }),
      branch,
      checks: null,
      timeline: [],
    });
    expect([ready.title, ready.tone, ready.action, ready.blockers, ready.done]).toEqual([
      "Ready to merge", "success", "merge", [], "1 check passed",
    ]);
    expect(isPrStatusViewChecking(checking)).toBe(true);
    expect(isPrStatusViewChecking(ready)).toBe(false);
    const running = derivePrStatusView({ pr: pr(), branch, checks: checks([check({ status: "queued", conclusion: null })]), timeline: [] });
    expect([running.title, running.detail]).toEqual(["Checks running", "1 of 1 checks running"]);
    const draft = derivePrStatusView({ pr: pr({ state: "draft" }), branch, checks: null, timeline: [] });
    expect([draft.title, draft.action]).toEqual(["Draft", "ready"]);
    const dirty = derivePrStatusView({ pr: pr({ mergeableState: "dirty", isMergeable: false }), branch, checks: null, timeline: [] });
    expect([dirty.title, dirty.detail, dirty.blockers.map((b) => [b.title, b.chatText])]).toEqual([
      "Merge blocked", "conflicts with main", [["Conflicts with main", undefined]],
    ]);
    const merged = derivePrStatusView({ pr: pr({ state: "merged", mergedAt: NOW - 3_600_000 }), branch, checks: null, timeline: [], now: NOW });
    expect([merged.title, merged.detail, merged.tone, merged.action]).toEqual(["Merged", "Merged 1h ago", "merged", null]);
    const closed = derivePrStatusView({ pr: pr({ state: "closed" }), branch, checks: null, timeline: [] });
    expect([closed.title, closed.tone, closed.action]).toEqual(["Closed", "closed", null]);
  });
});

describe("mergeMethodDetail", () => {
  it("says what each GitHub method does to the commits", () => {
    expect(mergeMethodDetail("squash", 3, "main")).toBe("The 3 commits land on main as one");
    expect(mergeMethodDetail("merge", 3, "main")).toBe("All 3 commits join main with a merge commit");
    expect(mergeMethodDetail("rebase", 3, "main")).toBe("The 3 commits replay onto main");
  });

  it("reads one commit and an unknown count naturally", () => {
    expect(mergeMethodDetail("squash", 1, "main")).toBe("The commit lands on main");
    expect(mergeMethodDetail("merge", 1, "main")).toBe("The commit joins main with a merge commit");
    expect(mergeMethodDetail("rebase", null, "dev")).toBe("The commits replay onto dev");
  });

  it("has nothing to say about a method it doesn't know", () => {
    expect(mergeMethodDetail("fast-forward", 2, "main")).toBeNull();
  });
});

describe("timeline people and bots", () => {
  const item = (id: number, author: string, kind: "review" | "comment" = "comment") => ({
    kind, id, author, authorAvatarUrl: null, state: kind === "review" ? "COMMENTED" : "", body: "x", url: null, createdAt: id,
  });
  const commit = (sha: string, authorLogin: string): PrCommitSummary => ({
    sha, abbreviatedSha: sha.slice(0, 7), message: "m", authorName: authorLogin, authorLogin, authorAvatarUrl: null,
    coAuthors: [], date: 1, changedFiles: 1, additions: 1, deletions: 0,
  } as PrCommitSummary);
  const events = [
    { kind: "opened" as const, at: 1, author: "alex" },
    { kind: "commit" as const, at: 2, commit: commit("a1b2c3d4", "alex") },
    { kind: "commit" as const, at: 3, commit: commit("e5f6a7b8", "dependabot[bot]") },
    { kind: "review" as const, at: 4, item: item(4, "coderabbitai[bot]", "review") },
    { kind: "comment" as const, at: 5, item: item(5, "sam") },
    { kind: "merged" as const, at: 6 },
  ];

  it("tells a GitHub App's login from a person's", () => {
    expect(isBotLogin("coderabbitai[bot]")).toBe(true);
    expect(isBotLogin("github-actions[bot]")).toBe(true);
    expect(isBotLogin("robot")).toBe(false);
    expect(isBotLogin("bot-lover")).toBe(false);
    expect(appDisplayName("coderabbitai[bot]")).toBe("coderabbitai");
    expect(appDisplayName("sam-lee")).toBe("sam-lee");
  });

  it("filters by who acted, keeping authorless events with people", () => {
    expect(filterTimelineEvents(events, "all")).toHaveLength(6);
    expect(filterTimelineEvents(events, "people").map((e) => e.at)).toEqual([1, 2, 5, 6]);
    expect(filterTimelineEvents(events, "bots").map((e) => e.at)).toEqual([3, 4]);
  });
});

describe("the account a conversation comment posts as", () => {
  const inline = { login: "inline-reader", avatarUrl: "https://avatars.githubusercontent.com/u/9" };
  it("prefers the account the pull request read checked (Local)", () => {
    expect(reviewCommentViewer({ login: "reviewer", avatarUrl: null }, inline)).toEqual({ login: "reviewer", avatarUrl: null });
  });
  it("falls back to the inline review read's account (cloud reads skip the check)", () => {
    expect(reviewCommentViewer({ login: null, avatarUrl: null }, inline)).toEqual(inline);
  });
  it("shows no account when neither read has named one", () => {
    expect(reviewCommentViewer({ login: null, avatarUrl: null }, null)).toBeNull();
    expect(reviewCommentViewer({ login: null, avatarUrl: null }, undefined)).toBeNull();
  });
});

describe("line comments in Activity", () => {
  const threadOf = (id: string, login: string, kind: "human" | "bot", at: number) => ({
    id,
    path: "src/a.ts",
    side: "RIGHT" as const,
    startLine: null,
    line: 4,
    originalStartLine: null,
    originalLine: 4,
    isResolved: false,
    isOutdated: false,
    canResolve: true,
    canUnresolve: false,
    commentsTruncated: false,
    comments: [
      { id: `${id}-c`, databaseId: 1, author: { login, avatarUrl: null, kind }, body: "Look here", url: null, createdAt: at, updatedAt: at, commitSha: null },
    ],
  });
  const emptyReview = {
    kind: "review" as const, id: 9, author: "priya", authorAvatarUrl: null, state: "COMMENTED", body: "", url: null, createdAt: 10,
  };
  const approval = { ...emptyReview, id: 10, state: "APPROVED", createdAt: 30 };

  it("adds each thread at its first comment and drops the empty review GitHub records for it", () => {
    const events = composeTimeline({
      pr: null,
      commits: [],
      items: [emptyReview, approval],
      threads: [threadOf("T1", "priya", "human", 10), threadOf("T2", "devin-ai-integration", "bot", 20)],
      threadsComplete: true,
    });
    expect(events.map((e) => e.kind)).toEqual(["thread", "thread", "review"]);
    expect(filterTimelineEvents(events, "bots").map((e) => e.at)).toEqual([20]);
    expect(filterTimelineEvents(events, "people").map((e) => e.at)).toEqual([10, 30]);
  });

  it("keeps the empty review unless a complete read shows that author's line comments", () => {
    const kinds = (threads: ReturnType<typeof threadOf>[] | null, threadsComplete: boolean) =>
      composeTimeline({ pr: null, commits: [], items: [emptyReview], threads, threadsComplete }).map((e) => e.kind);
    expect(kinds(null, true)).toEqual(["review"]);
    expect(kinds([threadOf("T1", "priya", "human", 10)], false)).toEqual(["thread", "review"]);
    expect(kinds([threadOf("T1", "sam", "human", 10)], true)).toEqual(["thread", "review"]);
    expect(kinds([threadOf("T1", "Priya", "human", 10)], true)).toEqual(["thread"]);
    expect(activityCount([emptyReview], [threadOf("T1", "priya", "human", 10)], true)).toBe(1);
    expect(activityCount([emptyReview], [threadOf("T1", "priya", "human", 10)], false)).toBe(2);
  });
});

describe("composerChatFor", () => {
  it("targets the active chat, never a terminal or a missing chat", () => {
    const chats = [{ id: "c1", kind: "chat" as const }, { id: "t1", kind: "terminal" as const }, { id: "legacy" }];
    expect(composerChatFor(chats, "c1")).toBe("c1");
    expect(composerChatFor(chats, "legacy")).toBe("legacy");
    expect(composerChatFor(chats, "t1")).toBeNull();
    expect(composerChatFor(chats, "gone")).toBeNull();
    expect(composerChatFor(chats, null)).toBeNull();
  });
});

describe("checks waiting for approval", () => {
  const approval = check({ name: "deploy", status: "waiting", conclusion: null });
  const contributor = check({ name: "ci", conclusion: "action_required" });

  it("reads GitHub's waiting status and action_required conclusion as waiting, not running or failed", () => {
    expect(checkOutcome(approval)).toBe("waiting");
    expect(checkOutcome(contributor)).toBe("waiting");
    expect(checkOutcome(check({ status: "queued", conclusion: null }))).toBe("pending");
    expect(bucketChecks([approval, contributor, check()])).toMatchObject({
      waiting: [approval, contributor], failed: [], pending: [],
    });
  });

  it("counts from the rows when the reply holds all of them", () => {
    // An engine counts action_required as failed and the waiting run as pending.
    const data = { checks: [approval, contributor, check()], deployments: [], total: 3, passed: 1, failed: 1, pending: 1 };
    expect(checkCounts(data)).toEqual({ failed: 0, waiting: 2, pending: 0 });
    expect(checkCounts({ ...data, checks: [] })).toEqual({ failed: 1, waiting: 0, pending: 1 });
    expect(summarizeChecks(data)).toMatchObject({ tone: "waiting", label: "Waiting for approval" });
    // Approval can take hours: it does not hold the fast checks lane.
    expect(hasPendingChecks(data)).toBe(false);
  });

  it("titles Review's PR status card Waiting for approval", () => {
    const view = derivePrStatusView({
      pr: pr({ mergeableState: "blocked", isMergeable: null }),
      branch: "zeros/x",
      checks: { ...checks([approval, check()]), failed: 0, pending: 1 },
      timeline: [],
    });
    expect([view.title, view.detail, view.tone, view.blockers]).toEqual([
      "Waiting for approval", "1 of 2 checks waiting for approval", "neutral", [],
    ]);
  });
});

describe("derivePrStatusView — review and merge queue", () => {
  const branch = "zeros/x";
  it("says Waiting for review with the requested reviewers instead of unmet requirements", () => {
    const view = derivePrStatusView({
      pr: pr({
        mergeableState: "blocked",
        isMergeable: null,
        reviewDecision: "review_required",
        requestedReviewers: [{ login: "priya-shah", avatarUrl: null }, { login: "sam-lee", avatarUrl: null }],
      }),
      branch,
      checks: checks([check()]),
      timeline: [],
    });
    expect([view.title, view.tone, view.action]).toEqual(["Waiting for review", "neutral", "merge"]);
    expect(view.blockers.map((b) => [b.kind, b.title])).toEqual([
      ["awaiting-review", "Review requested from priya-shah and sam-lee"],
    ]);
    const unnamed = derivePrStatusView({
      pr: pr({ mergeableState: "blocked", isMergeable: null, reviewDecision: "review_required" }),
      branch, checks: null, timeline: [],
    });
    expect(unnamed.blockers.map((b) => b.title)).toEqual(["An approving review is required"]);
    const other = derivePrStatusView({ pr: pr({ mergeableState: "blocked", isMergeable: null, reviewDecision: null }), branch, checks: null, timeline: [] });
    expect([other.title, other.blockers.map((b) => b.kind)]).toEqual(["Merge blocked", ["requirements"]]);
  });

  it("shows a queued PR with its position and no Merge", () => {
    const view = derivePrStatusView({
      pr: pr({ mergeQueue: { position: 2 } }),
      branch,
      checks: checks([check({ conclusion: "failure" })]),
      timeline: [],
    });
    expect([view.title, view.detail, view.tone, view.action, view.blockers]).toEqual([
      "In merge queue", "Position 2", "neutral", null, [],
    ]);
  });

  it("names the island's new states when Review's Merge is blocked", () => {
    expect(reviewActionBlockReason("merge-queue", "merge")).toMatch(/merge queue/);
    expect(reviewActionBlockReason("review-required", "merge")).toMatch(/review/);
    expect(reviewActionBlockReason("checks-waiting", "merge")).toMatch(/approval/);
  });
});
