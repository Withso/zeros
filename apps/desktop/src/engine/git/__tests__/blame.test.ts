import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { blame, closeState, createWorkspace, setStateRootForTesting } from "..";
import { getWorkspace } from "../worktree";

const run = promisify(execFile);

describe("blame", () => {
  let workdir: string;
  let checkout: string;
  let workspaceId: string;
  const git = (args: string[], env: Record<string, string> = {}) =>
    run("git", args, { cwd: checkout, env: { ...process.env, ...env } });
  const commit = async (file: string, content: string, author: string, date: string, message: string) => {
    await writeFile(path.join(checkout, file), content);
    await git(["add", "--", file]);
    await git(["commit", "-q", "-m", message], {
      GIT_AUTHOR_NAME: author,
      GIT_AUTHOR_EMAIL: `${author.toLowerCase()}@example.test`,
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_DATE: date,
    });
    return (await git(["rev-parse", "HEAD"])).stdout.trim();
  };

  beforeEach(async () => {
    workdir = await mkdtemp(path.join(tmpdir(), "zeros-blame-test-"));
    const repoRoot = path.join(workdir, "repo");
    setStateRootForTesting(path.join(workdir, "state"));
    await mkdir(repoRoot, { recursive: true });
    for (const args of [
      ["init", "-q", "-b", "main"],
      ["remote", "add", "origin", "https://example.com/test/blame.git"],
      ["config", "user.email", "t@t"],
      ["config", "user.name", "t"],
      ["commit", "-q", "--allow-empty", "-m", "initial"],
    ])
      await run("git", args, { cwd: repoRoot });
    workspaceId = (await createWorkspace({ repoRoot })).workspaceId;
    checkout = getWorkspace(workspaceId).path;
    await git(["config", "user.email", "t@t"]);
    await git(["config", "user.name", "t"]);
  });

  afterEach(async () => {
    closeState();
    setStateRootForTesting(null);
    await rm(workdir, { recursive: true, force: true }).catch(() => {});
  });

  it("names the commit behind each line and leaves uncommitted lines out", async () => {
    const first = await commit("notes.txt", "one\ntwo\nthree\n", "Ada", "2026-01-05T10:00:00Z", "Add notes");
    const second = await commit("notes.txt", "one\nTWO\nthree\n", "Grace", "2026-02-06T11:00:00Z", "Shout two");
    await writeFile(path.join(checkout, "notes.txt"), "one\nTWO\nthree\nfour\n");
    const result = await blame(workspaceId, "notes.txt");
    expect(result.ranges).toEqual([
      { sha: first, start: 1, count: 1 },
      { sha: second, start: 2, count: 1 },
      { sha: first, start: 3, count: 1 },
    ]);
    expect(result.lines).toBe(4);
    expect(result.commits).toEqual({
      [first]: { author: "Ada", authorTime: Date.parse("2026-01-05T10:00:00Z"), summary: "Add notes" },
      [second]: { author: "Grace", authorTime: Date.parse("2026-02-06T11:00:00Z"), summary: "Shout two" },
    });
    expect(JSON.stringify(result)).not.toContain("example.test");
  });

  it("has nothing to annotate for a file Git has never committed", async () => {
    await writeFile(path.join(checkout, "draft.txt"), "new\n");
    expect(await blame(workspaceId, "draft.txt")).toEqual({ commits: {}, ranges: [], lines: 0 });
    expect(await blame(workspaceId, "missing.txt")).toEqual({ commits: {}, ranges: [], lines: 0 });
  });

  it("refuses a path outside the workspace before running Git", async () => {
    for (const filePath of ["../repo/README.md", "/etc/hosts", "a/../../b", ""])
      await expect(blame(workspaceId, filePath)).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  });
});
