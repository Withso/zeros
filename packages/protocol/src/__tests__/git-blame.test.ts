import { describe, expect, it } from "vitest";
import { GIT_BLAME_ARGS, isGitBlameUnavailable, parseGitBlame } from "../git-blame";

const A = "a".repeat(40);
const B = "b".repeat(40);
const ZERO = "0".repeat(40);

const header = (sha: string, author: string, time: number, summary: string) =>
  [
    `author ${author}`,
    `author-mail <${author.toLowerCase()}@example.test>`,
    `author-time ${time}`,
    "author-tz +0530",
    "committer GitHub",
    "committer-mail <noreply@example.test>",
    `committer-time ${time + 5}`,
    "committer-tz +0000",
    `summary ${summary}`,
    `previous ${sha} src/a.ts`,
  ].join("\n");

describe("parseGitBlame", () => {
  it("reads each commit once and every range in file order", () => {
    const output = [
      `${A} 10 12 2`,
      header(A, "Ada Lovelace", 1_700_000_000, "Add the engine"),
      "filename src/a.ts",
      `${B} 1 1 3`,
      header(B, "Grace Hopper", 1_600_000_000, "summary author-time 5"),
      "filename src/old name.ts",
      `${A} 30 4 8`,
      `previous ${B} src/a.ts`,
      "filename src/a.ts",
      "",
    ].join("\n");
    expect(parseGitBlame(output)).toEqual({
      commits: {
        [A]: { author: "Ada Lovelace", authorTime: 1_700_000_000_000, summary: "Add the engine" },
        [B]: { author: "Grace Hopper", authorTime: 1_600_000_000_000, summary: "summary author-time 5" },
      },
      ranges: [
        { sha: B, start: 1, count: 3 },
        { sha: A, start: 4, count: 8 },
        { sha: A, start: 12, count: 2 },
      ],
      lines: 13,
    });
  });

  it("leaves lines that are not committed yet without a range", () => {
    const output = [
      `${ZERO} 2 2 1`,
      header(ZERO, "Not Committed Yet", 1_700_000_100, "Version of a.ts from a.ts"),
      "filename a.ts",
      `${A} 1 1 1`,
      header(A, "Ada", 1_700_000_000, "First"),
      "filename a.ts",
    ].join("\n");
    const blame = parseGitBlame(output);
    expect(blame.ranges).toEqual([{ sha: A, start: 1, count: 1 }]);
    expect(Object.keys(blame.commits)).toEqual([A]);
    expect(blame.lines).toBe(2);
  });

  it("never returns the author's address and ignores malformed entries", () => {
    const output = [`${A} x 1 1`, `${A} 1 0 1`, `${A} 1 3 0`, "garbage", `${B} 1 5 1`, header(B, "Bo", 7, "Ok"), "filename a"].join("\n");
    const blame = parseGitBlame(output);
    expect(blame.ranges).toEqual([{ sha: B, start: 5, count: 1 }]);
    expect(JSON.stringify(blame)).not.toContain("example.test");
    expect(parseGitBlame("")).toEqual({ commits: {}, ranges: [], lines: 0 });
  });

  it("reads SHA-256 object names", () => {
    const sha = "c".repeat(64);
    expect(parseGitBlame([`${sha} 1 1 2`, header(sha, "Cy", 9, "S"), "filename a"].join("\n")).ranges).toEqual([
      { sha, start: 1, count: 2 },
    ]);
  });
});

describe("git blame invocation", () => {
  it("asks for the incremental format, which carries no file content, and runs no textconv program", () => {
    expect(GIT_BLAME_ARGS).toEqual(["blame", "--no-textconv", "--incremental", "--"]);
  });

  it("treats a file or branch with no history as nothing to annotate", () => {
    expect(isGitBlameUnavailable("fatal: no such path 'new.ts' in HEAD")).toBe(true);
    expect(isGitBlameUnavailable("fatal: no such ref: HEAD")).toBe(true);
    expect(isGitBlameUnavailable("fatal: cannot stat path 'gone.ts': No such file or directory")).toBe(true);
    expect(isGitBlameUnavailable("fatal: not a git repository")).toBe(false);
    expect(isGitBlameUnavailable("")).toBe(false);
  });
});
