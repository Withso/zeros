import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it, expect } from "vitest";

import { buildPrInstructions, prBubbleDisplayText } from "../pr-instructions";
import { withRepositoryInstructions } from "../repository-prompt-text";

describe("buildPrInstructions", () => {
  it("scopes cloud commits to intended paths and retains unrelated edits", () => {
    const out = buildPrInstructions({
      branch: "feature", baseBranch: "main", uncommittedCount: 3,
      hasUpstream: false, draft: false, placement: "cloud",
    });
    expect(out).toContain("stage only the intended paths");
    expect(out).toContain("Preserve unrelated staged and unstaged changes");
    expect(out).not.toContain("git add -A");
    expect(out).toContain("--body-file");
  });
  it("interpolates branch, target, and the exact push/create commands", () => {
    const out = buildPrInstructions({
      branch: "zeros/my-feature",
      baseBranch: "main",
      uncommittedCount: 18,
      hasUpstream: false,
      draft: false,
    });
    expect(out).toContain("There are 18 uncommitted changes.");
    expect(out).toContain("The current branch is zeros/my-feature.");
    expect(out).toContain("The target branch is origin/main.");
    expect(out).toContain("There is no upstream branch yet.");
    expect(out).toContain("The user requested a PR.");
    expect(out).toContain("git push -u 'origin' HEAD:'zeros/my-feature'");
    expect(out).toContain("gh pr create --base 'main'");
    expect(out).not.toContain("--draft");
  });

  it("pushes a continued branch or PR to its source branch", () => {
    const out = buildPrInstructions({
      branch: "zeros/w-15", pushBranch: "topic/source", baseBranch: "main",
      uncommittedCount: 0, hasUpstream: true, draft: false,
    });
    expect(out).toContain("git push -u 'origin' 'HEAD:refs/heads/topic/source'");
    expect(out).toContain("--head 'topic/source'");
  });

  it("pluralizes / singularizes / zeroes the uncommitted line", () => {
    const zero = buildPrInstructions({
      branch: "b",
      baseBranch: "main",
      uncommittedCount: 0,
      hasUpstream: true,
      draft: false,
    });
    expect(zero).toContain("There are no uncommitted changes.");
    expect(zero).toContain("The branch already has an upstream on origin.");

    const one = buildPrInstructions({
      branch: "b",
      baseBranch: "main",
      uncommittedCount: 1,
      hasUpstream: true,
      draft: false,
    });
    expect(one).toContain("There is 1 uncommitted change.");
  });

  it("draft mode changes wording and adds --draft", () => {
    const out = buildPrInstructions({
      branch: "b",
      baseBranch: "dev",
      uncommittedCount: 2,
      hasUpstream: true,
      draft: true,
    });
    expect(out).toContain("The user requested a draft PR.");
    expect(out).toContain("gh pr create --draft --base 'dev'");
  });

  // The direct button refuses a conflicted tree and offers "Ask agent" as the
  // recovery — a brief that opened with "the user likes the current state of the
  // code" and never mentioned the conflict would send the agent to commit
  // `<<<<<<<` markers.
  it("puts an unresolved conflict first, before the commit step", () => {
    const out = buildPrInstructions({
      branch: "b",
      baseBranch: "main",
      uncommittedCount: 3,
      conflictedCount: 2,
      hasUpstream: true,
      draft: false,
    });
    expect(out).toContain("2 files have unresolved merge conflicts");
    expect(out.indexOf("conflict")).toBeLessThan(out.indexOf("- Commit them"));
    expect(out).toContain("Resolve them first");
  });

  it("names an operation still in flight", () => {
    const out = buildPrInstructions({
      branch: "b",
      baseBranch: "main",
      uncommittedCount: 1,
      operationInProgress: "rebase",
      hasUpstream: true,
      draft: false,
    });
    expect(out).toContain("A rebase is in progress");
  });

  it("says nothing about conflicts on a clean-enough tree", () => {
    const out = buildPrInstructions({
      branch: "b",
      baseBranch: "main",
      uncommittedCount: 1,
      conflictedCount: 0,
      operationInProgress: null,
      hasUpstream: true,
      draft: false,
    });
    expect(out).not.toMatch(/conflict/i);
    expect(out).not.toMatch(/in progress/i);
  });

  it("names the configured remote everywhere origin appeared", () => {
    const out = buildPrInstructions({
      branch: "zeros/my-feature",
      baseBranch: "dev",
      remote: "upstream",
      uncommittedCount: 0,
      hasUpstream: true,
      draft: false,
    });
    expect(out).toContain("The target branch is upstream/dev.");
    expect(out).toContain("The branch already has an upstream on upstream.");
    expect(out).toContain("git push -u 'upstream' HEAD:'zeros/my-feature'");
    expect(out).not.toContain("origin");
  });

  it("reports failed probes as unknown instead of inventing a clean tree and missing upstream", () => {
    const out = buildPrInstructions({
      branch: "zeros/my-feature",
      baseBranch: "main",
      remote: "origin",
      uncommittedCount: null,
      statusKnown: false,
      hasUpstream: null,
      draft: false,
    });
    expect(out).toContain("could not be read");
    expect(out).toContain("Inspect the worktree for unresolved conflicts");
    expect(out).toContain(
      "If the inspection finds uncommitted changes, commit them",
    );
    expect(out).not.toContain("There are no uncommitted changes.");
    expect(out).not.toContain("There is no upstream branch yet.");
    expect(out).not.toContain("- Commit them");
  });

  it("commits Code and Design changes before pushing, leaving .context out", () => {
    const out = buildPrInstructions({
      branch: "zeros/my-feature",
      baseBranch: "main",
      uncommittedCount: 57,
      statusKnown: true,
      hasUpstream: false,
      draft: false,
    });
    expect(out.startsWith("The user likes the current state of the code.")).toBe(
      true,
    );
    expect(out).toContain("- Commit them: Code and Design changes together");
    expect(out).toContain("leaving `.context/` out unless the user asked");
    expect(out).toContain(
      "Follow any instructions the user gave you about writing commit messages.",
    );
    expect(out.indexOf("- Commit them")).toBeLessThan(out.indexOf("git push"));
    expect(out).not.toContain("Do not stage files or create a commit");
  });

  it("does not instruct the agent to create an empty commit on a confirmed clean tree", () => {
    const out = buildPrInstructions({
      branch: "zeros/my-feature",
      baseBranch: "main",
      uncommittedCount: 0,
      statusKnown: true,
      hasUpstream: true,
      draft: false,
    });
    expect(out).toContain("Do not create an empty commit");
    expect(out).not.toContain("- Commit them.");
  });

  it("shell-quotes unusual but legal refs and pins gh to the configured repository", () => {
    const out = buildPrInstructions({
      branch: "zeros/o'clock",
      baseBranch: "release/$next",
      remote: "team's-fork",
      repository: "withso/zeros",
      uncommittedCount: 0,
      statusKnown: true,
      hasUpstream: true,
      draft: false,
    });
    expect(out).toContain(
      "git push -u 'team'\\''s-fork' HEAD:'zeros/o'\\''clock'",
    );
    expect(out).toContain(
      "gh pr create --repo 'withso/zeros' --base 'release/$next'",
    );
  });
});

describe("the repository's pull request template", () => {
  const brief = (placement?: "local" | "cloud", draft = false) => buildPrInstructions({
    branch: "feature", baseBranch: "main", repository: "withso/zeros", uncommittedCount: 0, hasUpstream: true, draft, placement,
  });
  const step = (text: string) => text.split("\n").find((line) => line.startsWith("- Look for a pull request template"))!;

  it.each([[undefined, false], ["local", false], ["local", true], ["cloud", false], ["cloud", true]] as const)(
    "is filled in before the PR is created (placement=%s, draft=%s)", (placement, draft) => {
      const out = brief(placement, draft);
      expect(step(out)).toContain("root, `docs/` or `.github/`");
      expect(step(out)).toContain("fill in every section truthfully");
      expect(step(out)).toContain("If a section does not apply or was not done, say so, or delete it if the template says to.");
      expect(step(out)).toContain("Tick only checklist items");
      expect(step(out)).toContain("leave out notes meant for the author");
      expect(out.indexOf(step(out))).toBeGreaterThan(out.indexOf("- Review the full PR diff"));
      expect(out.indexOf(step(out))).toBeLessThan(out.indexOf("gh pr create"));
    });

  it.each(["local", "cloud"] as const)("limits the description to five sentences only without a template (%s)", (placement) => {
    const out = brief(placement);
    expect(out).toContain("Without a template, keep the description under five sentences, unless the user instructed you otherwise.");
    expect(out.match(/five sentences/g)).toHaveLength(1);
  });

  it.each(["local", "cloud"] as const)("yields to the instructions in Repository settings (%s)", (placement) => {
    const out = withRepositoryInstructions(brief(placement), "Don't use the template.");
    expect(step(out)).toContain("this repository's instructions for this action come first");
    expect(out.endsWith("This repository's instructions for this action:\nDon't use the template.")).toBe(true);
  });

  it("is looked up in every place and spelling GitHub accepts, and nowhere else", () => {
    const lookup = /`git (ls-files [^`]+)`/.exec(step(brief()))![1]!;
    const root = mkdtempSync(join(tmpdir(), "pr-template-"));
    try {
      const templates = [
        ".github/PULL_REQUEST_TEMPLATE/release.md", ".github/pull_request_template.md", "PULL_REQUEST_TEMPLATE.txt",
        "docs/Pull_Request_Template.md",
      ];
      const others = [
        ".github/ISSUE_TEMPLATE/bug.md", "third_party/lib/.github/PULL_REQUEST_TEMPLATE.md", "src/pull_request_template.ts",
      ];
      for (const file of [...templates, ...others]) {
        mkdirSync(dirname(join(root, file)), { recursive: true });
        writeFileSync(join(root, file), "");
      }
      execFileSync("git", ["init", "--quiet"], { cwd: root });
      execFileSync("git", ["add", "."], { cwd: root });
      const found = (cwd: string) => execFileSync("sh", ["-c", `git ${lookup}`], { cwd, encoding: "utf8" }).trim().split("\n");
      expect(found(root).sort()).toEqual([...templates].sort());
      expect(found(join(root, "src"))).toHaveLength(templates.length);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("prBubbleDisplayText", () => {
  it("matches the requested/draft phrasing", () => {
    expect(prBubbleDisplayText(false)).toBe("Create a PR");
    expect(prBubbleDisplayText(true)).toBe("Create a draft PR");
  });
});
