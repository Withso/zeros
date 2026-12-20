import { describe, expect, it } from "vitest";
import { buildReviewRequest, repositoryPromptsFrom, withRepositoryInstructions } from "../repository-prompt-text";

describe("repository prompts", () => {
  it("reads only non-empty Actions prompts", () => {
    expect(repositoryPromptsFrom({ prompts: { general: "g", create_pr: "  Title starts with JIRA-1  ", code_review: " ", fix_errors: 3 } }))
      .toEqual({ create_pr: "Title starts with JIRA-1" });
    expect(repositoryPromptsFrom(undefined)).toEqual({});
    expect(repositoryPromptsFrom({ prompts: [] })).toEqual({});
  });

  it("appends instructions after the built-in brief and leaves it unchanged when empty", () => {
    expect(withRepositoryInstructions("Brief.", "  ")).toBe("Brief.");
    expect(withRepositoryInstructions("Brief.", undefined)).toBe("Brief.");
    expect(withRepositoryInstructions("Brief.", "Run pnpm test.")).toBe(
      "Brief.\n\nThis repository's instructions for this action:\nRun pnpm test.",
    );
  });
});

describe("buildReviewRequest", () => {
  it("sends the bare /review command to agents that have it", () => {
    expect(buildReviewRequest({ agentId: "claude", baseBranch: "main" })).toEqual({ text: "/review" });
    expect(buildReviewRequest({ agentId: "codex", baseBranch: "main" })).toEqual({ text: "/review" });
  });

  it("writes a short review request for other agents and for repository instructions", () => {
    const cursor = buildReviewRequest({ agentId: "cursor", baseBranch: "develop" });
    expect(cursor.displayText).toBe("Review changes");
    expect(cursor.text).toContain("against develop");
    expect(cursor.text).toContain("Don't change any files.");
    const instructed = buildReviewRequest({ agentId: "codex", baseBranch: "main", instructions: "Focus on tests." });
    expect(instructed.text.startsWith("/review")).toBe(false);
    expect(instructed.text.endsWith("This repository's instructions for this action:\nFocus on tests.")).toBe(true);
  });
});
