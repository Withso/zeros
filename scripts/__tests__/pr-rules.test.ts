import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  AUTOMATION_BOTS,
  checkPullRequest,
  MAX_DESCRIPTION_LENGTH,
  MAX_TITLE_LENGTH,
  PR_SCOPES,
  PR_SECTIONS,
  PR_TYPES,
  readPullRequest,
  runCli,
} from "../ci/pr-rules.mjs";

const body = (extra = "") =>
  `${PR_SECTIONS.map(section => `## ${section}\n\nText.\n`).join("\n")}${extra}`;
const pr = (overrides: Partial<Parameters<typeof checkPullRequest>[0]> = {}) => ({
  title: "fix(files): read the tree from the tab's own workspace",
  body: body(),
  automationAuthor: false,
  commits: [{ sha: "a".repeat(40), message: "fix(files): read the tree from the tab's workspace" }],
  ...overrides,
});
// Built at runtime so the tracked source never holds a credential-shaped literal.
const token = `ghp_${"Ab3dEf5hJk7mNp9qRs2uVw4yXz6BcD8fGh1J"}`;
const email = `person@${"corp"}.com`;

describe("pr rules: titles", () => {
  it("accepts every type, with or without a listed scope, and a breaking marker", () => {
    for (const type of PR_TYPES) expect(checkPullRequest(pr({ title: `${type}: update the thing` }))).toEqual([]);
    for (const scope of PR_SCOPES)
      expect(checkPullRequest(pr({ title: `feat(${scope}): add the thing` }))).toEqual([]);
    expect(checkPullRequest(pr({ title: "feat(protocol)!: rename the event field" }))).toEqual([]);
    expect(checkPullRequest(pr({ title: "fix(ui): align `Button` padding" }))).toEqual([]);
  });

  it.each([
    ["Read the Files tab's tree from its workspace", "type(scope): summary"],
    ["feature: add the thing", "type must be one of"],
    ["feat(dashboard): add the thing", "scope must be one of"],
    ["feat(): add the thing", "scope must be one of"],
    ["fix(git): Handle detached heads", "lowercase imperative verb"],
    ["fix(git): handle detached heads.", "full stop"],
    ["fix(git): handle detached heads (#123)", "issue and PR numbers"],
    [`fix(git): ${"a".repeat(MAX_TITLE_LENGTH)}`, `${MAX_TITLE_LENGTH} characters`],
  ])("rejects %j", (title, problem) => {
    expect(checkPullRequest(pr({ title })).join("\n")).toContain(problem);
  });
});

describe("pr rules: description sections", () => {
  it("names each missing section", () => {
    const problems = checkPullRequest(pr({ body: "## Why\n\nBecause.\n## Tests\n" }));
    expect(problems).toEqual([
      "description: add the missing sections: What changes, Rollout, Local workspace impact, Cloud workspace impact",
    ]);
  });

  it("accepts any heading level, a trailing colon and emphasis, plus optional sections", () => {
    const text = PR_SECTIONS.map(section => `### **${section}:**\n`).join("") + "## Screenshots\n## Notes for reviewers\n";
    expect(checkPullRequest(pr({ body: text }))).toEqual([]);
  });

  it("rejects headings other than the RULES.md §9 sections", () => {
    for (const heading of ["### Root cause", "## Summary", "# Overview"])
      expect(checkPullRequest(pr({ body: body(`\n${heading}\n\nText.\n`) })).join("\n"))
        .toContain("use only the RULES.md §9 section headings");
  });

  it("ignores a review bot's marked summary block for headings and length, but not for safe text", () => {
    const block = (text: string) => [
      "<!-- This is an auto-generated comment: release notes by bot.example -->",
      "## Summary by Bot", `* ${text}`,
      "<!-- end of auto-generated comment: release notes by bot.example -->",
    ].join("\n");
    expect(checkPullRequest(pr({ body: body(`\n${block("x".repeat(MAX_DESCRIPTION_LENGTH))}\n`) }))).toEqual([]);
    expect(checkPullRequest(pr({ body: body(`\n${block(`Reported by ${email}`)}\n`) })).join("\n")).toContain("email address");
    expect(checkPullRequest(pr({ body: body("\n## Summary by Bot\n") })).join("\n")).toContain("section headings");
  });

  it("limits the visible description to MAX_DESCRIPTION_LENGTH characters", () => {
    const fill = (length: number) => body() + "x".repeat(length - body().length);
    expect(fill(MAX_DESCRIPTION_LENGTH).trim()).toHaveLength(MAX_DESCRIPTION_LENGTH);
    expect(checkPullRequest(pr({ body: fill(MAX_DESCRIPTION_LENGTH) }))).toEqual([]);
    expect(checkPullRequest(pr({ body: fill(MAX_DESCRIPTION_LENGTH + 1) })).join("\n"))
      .toContain(`keep it to ${MAX_DESCRIPTION_LENGTH} characters or fewer (it is ${MAX_DESCRIPTION_LENGTH + 1})`);
    expect(checkPullRequest(pr({ body: `<!--${"x".repeat(MAX_DESCRIPTION_LENGTH)}-->\n${body()}` }))).toEqual([]);
  });

  it("does not count headings inside code fences, HTML comments, quotes or lists", () => {
    const hidden = PR_SECTIONS.map(section => `## ${section}`).join("\n");
    for (const text of [
      `\`\`\`md\n${hidden}\n\`\`\``,
      `<!--\n${hidden}\n-->`,
      PR_SECTIONS.map(section => `> ## ${section}`).join("\n"),
      PR_SECTIONS.map(section => `- ## ${section}`).join("\n"),
    ])
      expect(checkPullRequest(pr({ body: text })).join("\n")).toContain("missing sections: Why");
  });

  it("lets repository automation keep its own title and description format", () => {
    expect(checkPullRequest(pr({ automationAuthor: true, title: "Update dependency x to v2", body: "" }))).toEqual([]);
    expect(checkPullRequest(pr({ automationAuthor: true, body: `### Release notes\n${"x".repeat(MAX_DESCRIPTION_LENGTH)}` }))).toEqual([]);
  });
});

describe("pr rules: safe public text", () => {
  it.each([
    ["Co-Authored-By: Agent <agent@example.com>", "Co-Authored-By"],
    ["co-authored-by: Someone <someone@example.com>", "Co-Authored-By"],
    ["See https://app.devin.ai/sessions/0123abcd", "session link"],
    ["![badge](https://static.devin.ai/assets/review.svg)", "session link"],
    ["Ran in https://claude.ai/code/session_0123", "session link"],
    ["[session](https://claude.ai/code/session_0123)", "session link"],
    ["Open conductor://workspace/abc", "session link"],
    ["![shot](https://files.example/img.png?token=abc)", "signed or token-bearing link"],
    ["Docs only [skip ci]", "CI skip marker"],
    [`GH_TOKEN=${token}`, "looks like a credential"],
    [`Reported by ${email}`, "email address"],
  ])("rejects %j in the description and commit messages", (text, problem) => {
    expect(checkPullRequest(pr({ body: body(`\n${text}\n`) })).join("\n")).toContain(`description: `);
    expect(checkPullRequest(pr({ body: body(`\n${text}\n`) })).join("\n")).toContain(problem);
    const commit = checkPullRequest(pr({ commits: [{ sha: "b".repeat(40), message: `fix: x\n\n${text}` }] }));
    expect(commit.join("\n")).toContain(`commit ${"b".repeat(9)}: `);
    expect(commit.join("\n")).toContain(problem);
  });

  it("allows an agent's generated-with footer in the description and commit messages", () => {
    for (const footer of [
      "🤖 Generated with [Claude Code](https://claude.com/claude-code)",
      "_Generated by [Claude Code](https://claude.ai/code)_",
    ]) {
      expect(checkPullRequest(pr({ body: body(`\n${footer}\n`) }))).toEqual([]);
      expect(checkPullRequest(pr({ commits: [{ sha: "c".repeat(40), message: `fix: x\n\n${footer}` }] }))).toEqual([]);
    }
  });

  it("applies the safety rules to automation too", () => {
    expect(checkPullRequest(pr({ automationAuthor: true, body: `Token ${token}` })).join("\n")).toContain("credential");
  });

  it("allows documentation-safe addresses, Git remotes and placeholder tokens", () => {
    const text = body(
      `\nuser@example.com, bot@users.noreply.github.com, git@github.com:org/repo.git, ghp_${"0".repeat(36)}\n`,
    );
    expect(checkPullRequest(pr({ body: text }))).toEqual([]);
  });
});

describe("pr rules: CLI", () => {
  const run = (event: unknown, commits: unknown) => {
    const directory = mkdtempSync(join(tmpdir(), "zeros-pr-rules-"));
    try {
      writeFileSync(join(directory, "event.json"), JSON.stringify(event));
      writeFileSync(join(directory, "commits.json"), JSON.stringify(commits));
      let stdout = "";
      let stderr = "";
      const code = runCli({
        argv: ["--event", join(directory, "event.json"), "--commits", join(directory, "commits.json")],
        stdout: { write: (text: string) => (stdout += text) } as NodeJS.WriteStream,
        stderr: { write: (text: string) => (stderr += text) } as NodeJS.WriteStream,
      });
      return { code, stdout, stderr };
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  };
  const event = (title: string, text: string, type = "User", login = "someone") => ({
    pull_request: { title, body: text, user: { type, login } },
  });

  it("passes a conforming pull request and counts paginated commits", () => {
    const pages = [[{ sha: "c".repeat(40), commit: { message: "fix: one" } }], [{ sha: "d".repeat(40), commit: { message: "fix: two" } }]];
    const result = run(event("fix(git): handle detached heads", body()), pages);
    expect(result).toMatchObject({ code: 0, stderr: "" });
    expect(result.stdout).toContain("2 commit message(s)");
  });

  it("fails without echoing the text that matched", () => {
    const result = run(event("fix(git): handle detached heads", body(`\n${token}\n${email}\n`)), [
      [{ sha: "e".repeat(40), commit: { message: `fix: x\n\nCo-authored-by: A <${email}>` } }],
    ]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("RULES.md §9");
    expect(result.stderr).not.toContain(token);
    expect(result.stderr).not.toContain(email);
  });

  it("exempts only listed automation that GitHub reports as a bot", () => {
    for (const login of AUTOMATION_BOTS)
      expect(readPullRequest(event("Update x", "", "Bot", login), []).automationAuthor).toBe(true);
    expect(readPullRequest(event("Update x", "", "Bot", "agent-app[bot]"), []).automationAuthor).toBe(false);
    expect(readPullRequest({ pull_request: { title: "x", body: null, user: { login: "renovate[bot]" } } }, []))
      .toMatchObject({ automationAuthor: false, body: "" });
  });

  it("holds agent apps to the title and section rules", () => {
    const result = run(event("Update the sidebar", "", "Bot", "agent-app[bot]"), []);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("missing sections");
  });

  it("refuses bad arguments and unreadable input", () => {
    const quiet = { write: () => true } as unknown as NodeJS.WriteStream;
    expect(runCli({ argv: [], stdout: quiet, stderr: quiet })).toBe(2);
    expect(runCli({ argv: ["--event", "a", "--event", "b"], stdout: quiet, stderr: quiet })).toBe(2);
    expect(run({}, []).code).toBe(2);
  });
});
