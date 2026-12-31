import { describe, it, expect } from "vitest";

import {
  buildActionPrompt,
  buildFixCheckPrompt,
  buildReviewCommentContext,
  isButtonRequest,
  promptActionBubble,
} from "../pr-action-prompts";
import type { PrIslandActionKind } from "../pr-status";

const ctx = { baseBranch: "main" };

describe("buildActionPrompt", () => {
  it("asks an agent on another computer to commit without publishing", () => {
    expect(buildActionPrompt("commit-and-push", { ...ctx, commitOnly: true })).toBe("Commit all changes.");
  });
  it("keeps persisted action prompt wording stable", () => {
    expect(buildActionPrompt("resolve", ctx)).toBe(
      "Merge the remote branch (main) into your branch and resolve conflicts. Then, commit and push your changes",
    );
    expect(buildActionPrompt("commit-and-push", ctx)).toBe(
      "Commit and push all changes",
    );
    expect(buildActionPrompt("update-from-base", ctx)).toBe(
      "Merge origin/main into this branch and resolve conflicts if any. Then push.",
    );
  });

  it("is told from what somebody wrote by its words alone", () => {
    const publish = { remote: "origin", branch: "feature" }, fork = { repository: "someone/app", branch: "fix" };
    const requests = (["resolve", "commit-and-push", "update-from-base"] as const).flatMap(kind =>
      [ctx, { ...ctx, commitOnly: true }, { ...ctx, publish }, { ...ctx, fork }].map(context => buildActionPrompt(kind, context)!));
    for (const request of [...requests, `${requests[0]}\n\nKeep our lockfile.`, "Open a pull request.", "Open a draft pull request."]) expect(isButtonRequest(request), request).toBe(true);
    for (const own of ["Commit and push all changes to the docs", "Open a pull request. Name it Search", "Merge main into this branch", "Resolve the merge conflicts"]) expect(isButtonRequest(own), own).toBe(false);
  });

  it("direct actions and navigation have no prompt", () => {
    (
      [
        "push",
        "pull",
        "ready-for-review",
        "continue",
        "merge",
        "archive",
        "show-checks",
      ] as PrIslandActionKind[]
    ).forEach((k) => {
      expect(buildActionPrompt(k, ctx)).toBeNull();
    });
  });

  it("names the configured remote / base in the update prompt", () => {
    const up = { ...ctx, remote: "upstream", baseBranch: "develop" };
    expect(buildActionPrompt("update-from-base", up)).toContain(
      "upstream/develop",
    );
    expect(buildActionPrompt("resolve", up)).toContain("(develop)");
  });
});

describe("promptActionBubble", () => {
  it("prompt actions get a short label + autoAction kind", () => {
    expect(promptActionBubble("resolve")).toEqual({
      label: "Resolve",
      autoAction: "resolve",
    });
    expect(promptActionBubble("commit-and-push")).toEqual({
      label: "Commit & Push",
      autoAction: "commit-and-push",
    });
    expect(promptActionBubble("update-from-base")).toEqual({
      label: "Update branch",
      autoAction: "update-branch",
    });
  });

  it("non-prompt actions have no bubble", () => {
    (["push", "pull", "merge", "archive"] as PrIslandActionKind[]).forEach(
      (k) => expect(promptActionBubble(k)).toBeNull(),
    );
  });
});

describe("buildFixCheckPrompt", () => {
  it("keeps its exact words", () => {
    expect(buildFixCheckPrompt({ checkName: "test", prNumber: 42, branch: "fix-login",
      detailsUrl: "https://github.com/o/r/actions/runs/1/job/2", instructions: "Run lint." })).toBe(
      "The CI check `test` is failing on PR #42 (branch `fix-login`). Details: https://github.com/o/r/actions/runs/1/job/2 " +
      "Read the failed job’s log with `gh api repos/o/r/actions/jobs/2/logs`. This works while other jobs are still running. " +
      "Fix the root cause, verify the fix locally (build/tests), and commit and push so the check re-runs.\n\n" +
      "This repository's instructions for this action:\nRun lint.");
    expect(buildFixCheckPrompt({ checkName: "lint", prNumber: 1, branch: "b", detailsUrl: null })).toBe(
      "The CI check `lint` is failing on PR #1 (branch `b`). " +
      "Open the failing check’s own log from its details page. Run `gh pr checks 1` to find the check if needed. " +
      "Fix the root cause, verify the fix locally (build/tests), and commit and push so the check re-runs.");
  });
  it("appends the repository's Fix errors prompt after the brief", () => {
    const base = { checkName: "lint", prNumber: 7, branch: "b", detailsUrl: null };
    const plain = buildFixCheckPrompt(base);
    expect(buildFixCheckPrompt({ ...base, instructions: "  " })).toBe(plain);
    expect(buildFixCheckPrompt({ ...base, instructions: "Run pnpm lint --fix first." })).toBe(
      `${plain}\n\nThis repository's instructions for this action:\nRun pnpm lint --fix first.`,
    );
  });
  it("points to the finished job's log while the rest of the run is active", () => {
    const p = buildFixCheckPrompt({
      checkName: "Preflight / test",
      prNumber: 42,
      branch: "zeros/foo",
      detailsUrl: "https://github.com/o/r/actions/runs/123/job/456?check_suite_focus=true",
    });
    expect(p).toContain("`Preflight / test`");
    expect(p).toContain("PR #42");
    expect(p).toContain("`zeros/foo`");
    expect(p).toContain("https://github.com/o/r/actions/runs/123/job/456");
    expect(p).toContain("gh api repos/o/r/actions/jobs/456/logs");
    expect(p).not.toContain("--log-failed");
  });

  it("uses the check provider's details when there is no GitHub job link", () => {
    const p = buildFixCheckPrompt({
      checkName: "lint",
      prNumber: 1,
      branch: "b",
      detailsUrl: "https://ci.example.com/o/r/actions/runs/123/job/456",
    });
    expect(p).toContain("https://ci.example.com/o/r/actions/runs/123/job/456");
    expect(p).not.toContain("gh api repos/");
    expect(p).not.toContain("--log-failed");
  });

  it("helps find the check's own log when there's no URL", () => {
    const p = buildFixCheckPrompt({
      checkName: "lint",
      prNumber: 1,
      branch: "b",
      detailsUrl: null,
    });
    expect(p).not.toContain("Details:");
    expect(p).toContain("gh pr checks 1");
    expect(p).not.toContain("--log-failed");
  });
});

describe("buildReviewCommentContext", () => {
  it("quotes every line and carries the verdict", () => {
    const t = buildReviewCommentContext({
      prNumber: 9,
      author: "octocat",
      state: "CHANGES_REQUESTED",
      body: "line one\nline two",
    });
    expect(t).toContain("PR #9 — @octocat (changes requested):");
    expect(t).toContain("> line one\n> line two");
    expect(t.endsWith("\n\n")).toBe(true);
  });

  it("names the repository when it is known", () => {
    const t = buildReviewCommentContext({ prNumber: 9, repository: "acme/api", author: "octocat", state: "", body: "hi" });
    expect(t).toContain("PR acme/api#9 — @octocat:");
  });

  it("plain comments get no verdict suffix", () => {
    const t = buildReviewCommentContext({
      prNumber: 9,
      author: "octocat",
      state: "",
      body: "hi",
    });
    expect(t).toContain("@octocat:");
    expect(t).not.toContain("()");
  });
});

describe("a workspace continuing a branch or pull request", () => {
  it("names its publish destination in every prompt that pushes", () => {
    const publish = { remote: "origin", branch: "topic/pr" };
    for (const kind of ["commit-and-push", "resolve", "update-from-base"] as const) {
      const text = buildActionPrompt(kind, { baseBranch: "main", publish })!;
      expect(text).toContain("This workspace publishes to origin/topic/pr: push with `git push 'origin' 'HEAD:refs/heads/topic/pr'`.");
    }
    expect(buildActionPrompt("commit-and-push", { baseBranch: "main" })).toBe("Commit and push all changes");
    // A branch name is single-quoted, never run as shell.
    const hostile = buildActionPrompt("commit-and-push", { baseBranch: "main", publish: { remote: "origin", branch: "x';rm -rf ~;'" } })!;
    expect(hostile).toContain(String.raw`'HEAD:refs/heads/x'\'';rm -rf ~;'\'''`);
  });
});

describe("a workspace continuing a fork's pull request", () => {
  it("commits without pushing in every prompt that would push", () => {
    const fork = { repository: "contributor/repo", branch: "fix/login" };
    for (const kind of ["commit-and-push", "resolve", "update-from-base"] as const) {
      const text = buildActionPrompt(kind, { baseBranch: "main", fork })!;
      expect(text).toContain("Don't push: this pull request's branch fix/login is in contributor/repo");
      expect(text).not.toMatch(/\bpush (?:all|your)\b|Then push/);
    }
    expect(buildActionPrompt("commit-and-push", { baseBranch: "main", fork })).toMatch(/^Commit all changes\./);
  });
});

