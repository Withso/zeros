import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { closeState, createWorkspace, setStateRootForTesting } from "..";
import { getWorkspace } from "../worktree";
import { agentDiff } from "../agent-diff";

const exec = promisify(execFile);
const git = (cwd: string, ...args: string[]) => exec("git", args, { cwd });

describe("Local GetWorkspaceDiff", () => {
  let workdir: string;
  let worktree: string;
  let workspaceId: string;

  beforeEach(async () => {
    workdir = await mkdtemp(path.join(tmpdir(), "zeros-agent-diff-"));
    const repoRoot = path.join(workdir, "repo");
    setStateRootForTesting(path.join(workdir, "state"));
    await mkdir(repoRoot, { recursive: true });
    await git(repoRoot, "init", "-q", "-b", "main");
    await git(repoRoot, "remote", "add", "origin", "https://example.com/test/agent-diff.git");
    await git(repoRoot, "config", "user.email", "t@t");
    await git(repoRoot, "config", "user.name", "t");
    await writeFile(path.join(repoRoot, "README.md"), "# initial\n");
    await writeFile(path.join(repoRoot, "old.txt"), "old\n");
    await git(repoRoot, "add", ".");
    await git(repoRoot, "commit", "-qm", "initial");
    workspaceId = (await createWorkspace({ repoRoot })).workspaceId;
    worktree = getWorkspace(workspaceId).path;
    await git(worktree, "config", "user.email", "t@t");
    await git(worktree, "config", "user.name", "t");
    // Committed on the branch, uncommitted, and untracked: all three belong to All.
    await writeFile(path.join(worktree, "committed.ts"), "export const a = 1;\n");
    await git(worktree, "add", ".");
    await git(worktree, "commit", "-qm", "branch work");
    await writeFile(path.join(worktree, "README.md"), "# initial\nedited\n");
    await rm(path.join(worktree, "old.txt"));
    await writeFile(path.join(worktree, "new.txt"), "one\ntwo");
    await writeFile(path.join(worktree, "blob.bin"), Buffer.from([0, 1, 2]));
  });

  afterEach(async () => {
    closeState();
    setStateRootForTesting(null);
    await rm(workdir, { recursive: true, force: true });
  });

  it("lists the branch's committed, uncommitted and untracked changes", async () => {
    const { text, truncated } = await agentDiff(workspaceId, { stat: true });
    expect(truncated).toBe(false);
    expect(text.split("\n").filter(Boolean).sort()).toEqual([
      "A blob.bin (untracked)", "A committed.ts +1 -0", "A new.txt (untracked)", "D old.txt +0 -1", "M README.md +1 -0",
    ]);
  });

  it("prints the full diff, including untracked files, and limits it to one path", async () => {
    const { text } = await agentDiff(workspaceId, {});
    expect(text).toContain("+++ b/committed.ts\n@@ -0,0 +1 @@\n+export const a = 1;");
    expect(text).toContain("+edited");
    expect(text).toContain("diff --git a/new.txt b/new.txt\nnew file mode 100644\n--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1,2 @@\n+one\n+two\n\\ No newline at end of file\n");
    expect(text).toContain("Binary files /dev/null and b/blob.bin differ");
    const one = await agentDiff(workspaceId, { file: "README.md" });
    expect(one.text).toContain("+edited");
    expect(one.text).not.toContain("committed.ts");
    expect((await agentDiff(workspaceId, { file: path.join(worktree, "new.txt") })).text).toContain("+one");
  });

  it("shows an untracked symlink's target without reading what it points to", async () => {
    await writeFile(path.join(workdir, "secret.txt"), "outside content\n");
    await symlink(path.join(workdir, "secret.txt"), path.join(worktree, "link"));
    const { text } = await agentDiff(workspaceId, { file: "link" });
    expect(text).toContain(`new file mode 120000\n--- /dev/null\n+++ b/link\n@@ -0,0 +1 @@\n+${path.join(workdir, "secret.txt")}\n`);
    expect(text).not.toContain("outside content");
  });

  it("refuses a path outside the workspace", async () => {
    await expect(agentDiff(workspaceId, { file: "../outside.txt" })).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(agentDiff(workspaceId, { file: "/etc/passwd" })).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  });

  it("bounds the text at whole lines and says it was cut", async () => {
    const { text, truncated } = await agentDiff(workspaceId, {}, { maxBytes: 200 });
    expect(truncated).toBe(true);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(200);
    expect(text.endsWith("\n")).toBe(true);
    const listed = await agentDiff(workspaceId, {}, { gitBytes: 16 });
    expect(listed.truncated).toBe(true);
    expect(listed.text).toContain("The full diff is too large to show.");
    expect(listed.text).toContain("M README.md");
  });
});
