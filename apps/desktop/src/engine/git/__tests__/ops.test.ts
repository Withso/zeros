import {
  readDesignReviewSnapshot,
  readDesignReviewFile,
} from "../../design/review-git";
import {
  initializeDesignDocument,
  createDesignFrame,
  deleteDesignFrame,
} from "../../design/document";
// Git write-operation acceptance coverage.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  changeTargetBranch,
  closeState,
  commit,
  createWorkspace,
  getWorkspace,
  log,
  merge,
  pull,
  push,
  rebase,
  setStateRootForTesting,
  stagePaths,
  stashPop,
  stashSave,
  status,
  unstagePaths,
} from "..";
import { gitIndexFingerprint } from "../index-fingerprint";
import { setWorkspacePushTarget } from "../push-target";
import * as gitCommands from "../git-exec";
import { setGitCredentialSourceForTesting } from "../credential-broker";
import { setGithubHttpsStorePathForTesting } from "../github-https-fallback";
import { designDirectoryNameFor } from "../../design/directory-registry";
import { ensureLocalSettingsIgnored } from "../../settings/personal-repo";

const execFileAsync = promisify(execFile);

async function initRepoWithRemote(opts: {
  repoRoot: string;
  bareRemotePath: string;
}): Promise<void> {
  await mkdir(opts.repoRoot, { recursive: true });
  await execFileAsync("git", ["init", "-q", "-b", "main"], {
    cwd: opts.repoRoot,
  });
  await execFileAsync("git", ["init", "-q", "--bare", opts.bareRemotePath]);
  await execFileAsync("git", ["remote", "add", "origin", opts.bareRemotePath], {
    cwd: opts.repoRoot,
  });
  await execFileAsync("git", ["config", "user.email", "t@t"], {
    cwd: opts.repoRoot,
  });
  await execFileAsync("git", ["config", "user.name", "t"], {
    cwd: opts.repoRoot,
  });
  await writeFile(path.join(opts.repoRoot, "README.md"), "# initial\n");
  await execFileAsync("git", ["add", "."], { cwd: opts.repoRoot });
  await execFileAsync("git", ["commit", "-q", "-m", "initial"], {
    cwd: opts.repoRoot,
  });
  // Push main so the remote has it as default. Workspaces will fork off this.
  await execFileAsync("git", ["push", "-q", "-u", "origin", "main"], {
    cwd: opts.repoRoot,
  });
}

describe("write ops", () => {
  let workdir: string;
  let repoRoot: string;
  let bareRemote: string;
  let stateRoot: string;
  let workspaceId: string;

  beforeEach(async () => {
    workdir = await mkdtemp(path.join(tmpdir(), "zeros-ops-test-"));
    repoRoot = path.join(workdir, "repo");
    bareRemote = path.join(workdir, "remote.git");
    stateRoot = path.join(workdir, "state");
    setStateRootForTesting(stateRoot);
    await initRepoWithRemote({ repoRoot, bareRemotePath: bareRemote });
    const created = await createWorkspace({ repoRoot });
    workspaceId = created.workspaceId;
  });

  afterEach(async () => {
    closeState();
    setStateRootForTesting(null);
    try {
      await rm(workdir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  });

  it("reviews Design-only comparisons with independent AD counts and bounded pages", async () => {
    const ws = getWorkspace(workspaceId);
    await initializeDesignDocument(ws.path);
    const directory = designDirectoryNameFor(ws.path);
    await stagePaths({ workspaceId, paths: [directory], force: true });
    await commit({
      workspaceId,
      message: "Initialize Design",
      authority: "design",
    });
    const frame = await createDesignFrame(ws.path, { title: "Abandoned" });
    await stagePaths({ workspaceId, paths: [directory], force: true });
    await deleteDesignFrame(ws.path, frame.file);
    await writeFile(
      path.join(ws.path, "code-only.txt"),
      "Not a Design change\n",
    );
    const scopes = ["all", "uncommitted", "staged", "unstaged"] as const;
    const snapshots = await Promise.all(
      scopes.map((scope) =>
        readDesignReviewSnapshot(workspaceId, ws.path, {
          scope,
          offset: 0,
          limit: 128,
        }),
      ),
    );
    expect(
      snapshots.map((snapshot) =>
        Number(
          snapshot.files.some(
            (file) => file.path === `${directory}/${frame.file}`,
          ),
        ),
      ),
    ).toEqual([0, 0, 1, 1]);
    expect(
      snapshots.every(
        (snapshot) =>
          !snapshot.files.some((file) => file.path === "code-only.txt"),
      ),
    ).toBe(true);
    const page = await readDesignReviewSnapshot(workspaceId, ws.path, {
      scope: "staged",
      offset: 0,
      limit: 1,
    });
    expect(page.files.length).toBe(1);
    expect(page.nextOffset).toBe(1);
    await expect(
      readDesignReviewFile(workspaceId, ws.path, {
        directoryId: page.directoryId,
        scope: "unstaged",
        path: "code-only.txt",
      }),
    ).rejects.toThrow(/outside/);
    const detail = await readDesignReviewFile(workspaceId, ws.path, {
      directoryId: page.directoryId,
      scope: "staged",
      path: `${directory}/${frame.file}`,
    });
    expect(detail.patch).toContain("Abandoned");
  });

  it("keeps both sides of a Design rename in review and rejects an outside old path", async () => {
    const ws = getWorkspace(workspaceId);
    await initializeDesignDocument(ws.path);
    const directory = designDirectoryNameFor(ws.path);
    const frame = await createDesignFrame(ws.path, { title: "Rename review" });
    await stagePaths({ workspaceId, paths: [directory], force: true });
    await commit({
      workspaceId,
      message: "Initialize Design",
      authority: "design",
    });
    const oldPath = `${directory}/${frame.file}`;
    const renamedPath = `${directory}/renamed.html`;
    // Simulate a source rename in this disposable repository fixture.
    await execFileAsync("git", ["mv", "--", oldPath, renamedPath], {
      cwd: ws.path,
    });
    const snapshot = await readDesignReviewSnapshot(workspaceId, ws.path, {
      scope: "staged",
      offset: 0,
      limit: 128,
    });
    expect(
      snapshot.files.find((file) => file.path === renamedPath)?.oldPath,
    ).toBe(oldPath);
    const input = {
      directoryId: snapshot.directoryId,
      scope: "staged" as const,
      path: renamedPath,
      oldPath,
    };
    const detail = await readDesignReviewFile(workspaceId, ws.path, input);
    expect(detail.patch).toContain(`rename from ${oldPath}`);
    expect(detail.patch).toContain(`rename to ${renamedPath}`);
    const outside = { ...input, oldPath: "README.md" };
    await expect(
      readDesignReviewFile(workspaceId, ws.path, outside),
    ).rejects.toThrow(/outside/);
  });

  it("commits staged changes (status stays in-progress — no draft→active step in v18)", async () => {
    const ws = getWorkspace(workspaceId);
    expect(ws.status).toBe("in-progress");
    await writeFile(path.join(ws.path, "new.txt"), "hello\n");
    await stagePaths({ workspaceId, paths: ["new.txt"] });
    const c = await commit({ workspaceId, message: "add new.txt" });
    expect(c.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(c.branch).toBe(ws.branch);
    const refreshed = getWorkspace(workspaceId);
    expect(refreshed.status).toBe("in-progress");
    expect(refreshed.lastActiveAt).not.toBeNull();
  });

  it("rejects a commit when staging changed after review and preserves the newer index", async () => {
    const ws = getWorkspace(workspaceId);
    await writeFile(path.join(ws.path, "review.txt"), "reviewed\n");
    await stagePaths({ workspaceId, paths: ["review.txt"] });
    const fingerprint = await gitIndexFingerprint(ws.path);
    await writeFile(path.join(ws.path, "review.txt"), "newer staging\n");
    await stagePaths({ workspaceId, paths: ["review.txt"] });
    await expect(
      commit({
        workspaceId,
        message: "stale review",
        expectedIndexFingerprint: fingerprint,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(
      (await execFileAsync("git", ["show", ":review.txt"], { cwd: ws.path }))
        .stdout,
    ).toBe("newer staging\n");
    await expect(
      commit({
        workspaceId,
        message: "current review",
        expectedIndexFingerprint: await gitIndexFingerprint(ws.path),
      }),
    ).resolves.toMatchObject({ sha: expect.any(String) });
  });

  it("unstages selected files before the first commit without deleting their contents", async () => {
    const ws = getWorkspace(workspaceId);
    await execFileAsync(
      "git",
      ["update-ref", "-d", `refs/heads/${ws.branch}`],
      { cwd: ws.path },
    );
    await writeFile(path.join(ws.path, "first.txt"), "keep this draft\n");
    await stagePaths({ workspaceId, paths: ["first.txt"] });
    await unstagePaths({ workspaceId, paths: ["first.txt"] });
    expect(
      (
        await execFileAsync("git", ["ls-files", "--", "first.txt"], {
          cwd: ws.path,
        })
      ).stdout,
    ).toBe("");
    expect(await readFile(path.join(ws.path, "first.txt"), "utf8")).toBe(
      "keep this draft\n",
    );
  });

  it("keeps exact filenames containing Git pathspec metacharacters usable", async () => {
    const ws = getWorkspace(workspaceId);
    const filename = "notes[1].txt";
    await writeFile(path.join(ws.path, filename), "literal path\n");
    await stagePaths({ workspaceId, paths: [filename] });

    await expect(
      commit({
        workspaceId,
        message: "literal metacharacter path",
        files: [filename],
        authority: "code",
      }),
    ).resolves.toMatchObject({ sha: expect.any(String) });
    await expect(readFile(path.join(ws.path, filename), "utf8")).resolves.toBe(
      "literal path\n",
    );
  });

  it("commit fails when nothing staged", async () => {
    await expect(commit({ workspaceId, message: "empty" })).rejects.toThrow(
      /Nothing to commit|VALIDATION_FAILED/,
    );
  });

  it("refuses a direct code commit when a Design path was staged outside the service", async () => {
    const ws = getWorkspace(workspaceId);
    const designName = designDirectoryNameFor(ws.path);
    const designDir = path.join(ws.path, designName);
    await mkdir(designDir, { recursive: true });
    await writeFile(path.join(designDir, "rogue.html"), "<main>rogue</main>\n");
    // Simulate a shell/agent bypass of the service's git.stage guard. The
    // commit primitive itself is the final backstop.
    await execFileAsync("git", ["-C", ws.path, "add", "--", designName]);
    const before = (
      await execFileAsync("git", ["-C", ws.path, "rev-parse", "HEAD"])
    ).stdout.trim();

    await expect(
      commit({
        workspaceId,
        message: "bypass design guard",
        authority: "code",
      }),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      remediation: expect.stringMatching(/stage and commit/i),
    });
    const after = (
      await execFileAsync("git", ["-C", ws.path, "rev-parse", "HEAD"])
    ).stdout.trim();
    expect(after).toBe(before);
  });

  it("commits only the staged Code lane while leaving staged Design changes intact", async () => {
    const ws = getWorkspace(workspaceId);
    const designName = designDirectoryNameFor(ws.path);
    const designDir = path.join(ws.path, designName);
    await mkdir(designDir, { recursive: true });
    await Promise.all([
      writeFile(path.join(ws.path, "code.txt"), "code\n"),
      writeFile(path.join(designDir, ".zeros-canvas.json"), "{}\n"),
      writeFile(path.join(designDir, "frame.html"), "<main>draft</main>\n"),
    ]);
    await execFileAsync("git", ["add", "--", "code.txt", designName], {
      cwd: ws.path,
    });

    await expect(
      commit({ workspaceId, message: "Commit Code lane", authority: "code" }),
    ).resolves.toMatchObject({ sha: expect.any(String) });
    const committed = (
      await execFileAsync(
        "git",
        ["show", "--pretty=format:", "--name-only", "HEAD"],
        { cwd: ws.path },
      )
    ).stdout;
    const stillStaged = (
      await execFileAsync("git", ["diff", "--cached", "--name-only"], {
        cwd: ws.path,
      })
    ).stdout;
    expect(committed).toContain("code.txt");
    expect(committed).not.toContain(`${designName}/`);
    expect(stillStaged).toContain(`${designName}/frame.html`);
    expect(stillStaged).not.toContain("code.txt");
  });

  it("commits the Code lane from an unborn HEAD while leaving staged Design changes intact", async () => {
    const ws = getWorkspace(workspaceId);
    const designName = designDirectoryNameFor(ws.path);
    await execFileAsync(
      "git",
      ["update-ref", "-d", `refs/heads/${ws.branch}`],
      { cwd: ws.path },
    );
    await mkdir(path.join(ws.path, designName), { recursive: true });
    await Promise.all([
      writeFile(path.join(ws.path, "code.txt"), "code\n"),
      writeFile(path.join(ws.path, designName, ".zeros-canvas.json"), "{}\n"),
      writeFile(path.join(ws.path, designName, "frame.html"), "<main />\n"),
    ]);
    await execFileAsync("git", ["add", "--", "code.txt", designName], {
      cwd: ws.path,
    });

    await expect(
      commit({ workspaceId, message: "Initial Code lane", authority: "code" }),
    ).resolves.toMatchObject({ sha: expect.any(String) });

    const committed = (
      await execFileAsync(
        "git",
        ["show", "--pretty=format:", "--name-only", "HEAD"],
        { cwd: ws.path },
      )
    ).stdout;
    const stillStaged = (
      await execFileAsync("git", ["diff", "--cached", "--name-only"], {
        cwd: ws.path,
      })
    ).stdout;
    expect(committed).toContain("code.txt");
    expect(committed).not.toContain(`${designName}/`);
    expect(stillStaged).toContain(`${designName}/frame.html`);
  });

  it("commits only the staged Design lane while leaving staged Code changes intact", async () => {
    const ws = getWorkspace(workspaceId);
    const designName = designDirectoryNameFor(ws.path);
    const designDir = path.join(ws.path, designName);
    await mkdir(designDir, { recursive: true });
    await Promise.all([
      writeFile(path.join(ws.path, "code.txt"), "code\n"),
      writeFile(path.join(designDir, ".zeros-canvas.json"), "{}\n"),
      writeFile(path.join(designDir, "frame.html"), "<main>draft</main>\n"),
    ]);
    await execFileAsync("git", ["add", "--", "code.txt", designName], {
      cwd: ws.path,
    });

    await expect(
      commit({
        workspaceId,
        message: "Commit Design lane",
        authority: "design",
      }),
    ).resolves.toMatchObject({ sha: expect.any(String) });
    const committed = (
      await execFileAsync(
        "git",
        ["show", "--pretty=format:", "--name-only", "HEAD"],
        { cwd: ws.path },
      )
    ).stdout;
    const stillStaged = (
      await execFileAsync("git", ["diff", "--cached", "--name-only"], {
        cwd: ws.path,
      })
    ).stdout;
    expect(committed).toContain(`${designName}/frame.html`);
    expect(committed).not.toContain("code.txt");
    expect(stillStaged).toContain("code.txt");
    expect(stillStaged).not.toContain(`${designName}/`);
  });

  it("refuses to amend a Design checkpoint through Code authority", async () => {
    const ws = getWorkspace(workspaceId);
    const designName = designDirectoryNameFor(ws.path);
    const designDir = path.join(ws.path, designName);
    await mkdir(designDir, { recursive: true });
    await writeFile(
      path.join(designDir, "frame.html"),
      "<main>checkpoint</main>\n",
    );
    await execFileAsync("git", ["add", "--", designName], {
      cwd: ws.path,
    });
    await execFileAsync("git", ["commit", "-q", "-m", "Design checkpoint"], {
      cwd: ws.path,
    });
    await writeFile(path.join(ws.path, "code.txt"), "code\n");
    await execFileAsync("git", ["add", "--", "code.txt"], { cwd: ws.path });

    await expect(
      commit({
        workspaceId,
        message: "Do not fold Code into Design",
        amend: true,
        authority: "code",
      }),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      message: expect.stringMatching(/Design checkpoint/i),
    });
  });

  it("preserves the original author identity when Code authority amends", async () => {
    const ws = getWorkspace(workspaceId);
    await writeFile(path.join(ws.path, "authored.txt"), "first\n");
    await execFileAsync("git", ["-C", ws.path, "add", "authored.txt"]);
    await execFileAsync(
      "git",
      ["-C", ws.path, "commit", "-q", "-m", "authored"],
      {
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Original Author",
          GIT_AUTHOR_EMAIL: "original@example.test",
        },
      },
    );
    await writeFile(path.join(ws.path, "authored.txt"), "amended\n");
    await execFileAsync("git", ["-C", ws.path, "add", "authored.txt"]);

    await commit({
      workspaceId,
      message: "amended",
      amend: true,
      authority: "code",
    });

    const author = (
      await execFileAsync("git", [
        "-C",
        ws.path,
        "show",
        "-s",
        "--format=%an <%ae>",
        "HEAD",
      ])
    ).stdout.trim();
    expect(author).toBe("Original Author <original@example.test>");
  });

  it("refuses a normal commit while an explicit Git continuation is required", async () => {
    const ws = getWorkspace(workspaceId);
    await writeFile(path.join(ws.path, "code.txt"), "code\n");
    await execFileAsync("git", ["add", "--", "code.txt"], { cwd: ws.path });
    const head = (
      await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: ws.path })
    ).stdout.trim();
    const mergeHead = (
      await execFileAsync("git", ["rev-parse", "--git-path", "MERGE_HEAD"], {
        cwd: ws.path,
      })
    ).stdout.trim();
    await writeFile(path.resolve(ws.path, mergeHead), `${head}\n`);

    await expect(
      commit({
        workspaceId,
        message: "bypass continuation",
        authority: "code",
      }),
    ).rejects.toMatchObject({ code: "MERGE_IN_PROGRESS" });
  });

  it("defaults internal commit callers to code authority instead of bypassing Design protection", async () => {
    const ws = getWorkspace(workspaceId);
    const designName = designDirectoryNameFor(ws.path);
    const designDir = path.join(ws.path, designName);
    await mkdir(designDir, { recursive: true });
    await writeFile(path.join(designDir, "rogue.html"), "<main>rogue</main>\n");
    await execFileAsync("git", ["-C", ws.path, "add", "--", designName]);
    const before = (
      await execFileAsync("git", ["-C", ws.path, "rev-parse", "HEAD"])
    ).stdout.trim();

    await expect(
      commit({
        workspaceId,
        message: "implicit authority bypass",
      }),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      remediation: expect.stringMatching(/stage and commit/i),
    });
    const after = (
      await execFileAsync("git", ["-C", ws.path, "rev-parse", "HEAD"])
    ).stdout.trim();
    expect(after).toBe(before);
  });

  it("treats an empty code pathspec as an ordinary commit and still blocks staged Design paths", async () => {
    const ws = getWorkspace(workspaceId);
    const designName = designDirectoryNameFor(ws.path);
    const designDir = path.join(ws.path, designName);
    await mkdir(designDir, { recursive: true });
    await writeFile(path.join(designDir, "rogue.html"), "<main>rogue</main>\n");
    await execFileAsync("git", ["-C", ws.path, "add", "--", designName]);

    await expect(
      commit({
        workspaceId,
        message: "empty pathspec bypass",
        files: [],
        authority: "code",
      }),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      remediation: expect.stringMatching(/stage and commit/i),
    });
  });

  it("does not expand a Git-magic-looking direct commit filename", async () => {
    const ws = getWorkspace(workspaceId);
    const designDir = path.join(ws.path, "Zeros Design");
    await mkdir(designDir, { recursive: true });
    await writeFile(path.join(designDir, "rogue.html"), "<main>rogue</main>\n");
    await execFileAsync("git", ["-C", ws.path, "add", "--", "Zeros Design"]);
    const before = (
      await execFileAsync("git", ["-C", ws.path, "rev-parse", "HEAD"])
    ).stdout.trim();

    await expect(
      commit({
        workspaceId,
        message: "magic pathspec bypass",
        files: [":(top)Zeros Design/rogue.html"],
        authority: "code",
      }),
    ).rejects.toMatchObject({ code: "GIT_COMMAND_FAILED" });
    const after = (
      await execFileAsync("git", ["-C", ws.path, "rev-parse", "HEAD"])
    ).stdout.trim();
    expect(after).toBe(before);
  });

  it("blocks a direct code commit scoped to an ancestor of nested Design", async () => {
    const ws = getWorkspace(workspaceId);
    const nestedDesign = path.join(ws.path, "apps", "web", "canvas");
    await mkdir(nestedDesign, { recursive: true });
    await writeFile(path.join(nestedDesign, ".zeros-canvas.json"), "{}\n");
    await writeFile(
      path.join(nestedDesign, "frame.html"),
      "<main>frame</main>\n",
    );
    await execFileAsync("git", ["-C", ws.path, "add", "--", "apps"]);
    const before = (
      await execFileAsync("git", ["-C", ws.path, "rev-parse", "HEAD"])
    ).stdout.trim();

    await expect(
      commit({
        workspaceId,
        message: "ancestor path bypass",
        files: ["apps"],
        authority: "code",
      }),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      remediation: expect.stringMatching(/stage and commit/i),
    });
    const after = (
      await execFileAsync("git", ["-C", ws.path, "rev-parse", "HEAD"])
    ).stdout.trim();
    expect(after).toBe(before);
  });

  it("blocks the Design source of a staged rename out of the active directory", async () => {
    const ws = getWorkspace(workspaceId);
    const designName = designDirectoryNameFor(ws.path);
    const designDir = path.join(ws.path, designName);
    await mkdir(designDir, { recursive: true });
    await writeFile(path.join(designDir, "frame.html"), "<main>frame</main>\n");
    await execFileAsync("git", ["-C", ws.path, "add", "--", designName]);
    await execFileAsync("git", [
      "-C",
      ws.path,
      "commit",
      "-q",
      "-m",
      "seed design",
    ]);
    await execFileAsync("git", [
      "-C",
      ws.path,
      "mv",
      `${designName}/frame.html`,
      "escaped-frame.html",
    ]);

    await expect(
      commit({
        workspaceId,
        message: "rename out of design",
        authority: "code",
      }),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      remediation: expect.stringMatching(/stage and commit/i),
    });
  });

  it("blocks staged content from every recognized Design directory, not only the active one", async () => {
    const ws = getWorkspace(workspaceId);
    const secondary = path.join(ws.path, "Secondary Design");
    await mkdir(secondary, { recursive: true });
    await writeFile(path.join(secondary, ".zeros-canvas.json"), "{}\n");
    await writeFile(
      path.join(secondary, "frame.html"),
      "<main>secondary</main>\n",
    );
    await execFileAsync("git", [
      "-C",
      ws.path,
      "add",
      "--",
      "Secondary Design",
    ]);

    await expect(
      commit({
        workspaceId,
        message: "bypass inactive design guard",
        authority: "code",
      }),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      remediation: expect.stringMatching(/stage and commit/i),
    });
  });

  it("push to new remote sets upstream and reports remoteRef", async () => {
    const ws = getWorkspace(workspaceId);
    await writeFile(path.join(ws.path, "a.txt"), "a\n");
    await stagePaths({ workspaceId, paths: ["a.txt"] });
    await commit({ workspaceId, message: "add a" });
    const result = await push({ workspaceId });
    expect(result.remoteRef).toBe(`origin/${ws.branch}`);
    // Upstream tracking — verify via git config.
    const { stdout } = await execFileAsync("git", [
      "-C",
      ws.path,
      "config",
      "--get",
      `branch.${ws.branch}.remote`,
    ]);
    expect(stdout.trim()).toBe("origin");
  });

  it("uses the explicit branch refspec instead of remote push mappings", async () => {
    const ws = getWorkspace(workspaceId);
    const git = async (cwd: string, ...args: string[]) =>
      (await execFileAsync("git", args, { cwd })).stdout.trim();
    await writeFile(path.join(ws.path, "mapped.txt"), "mapped\n");
    await stagePaths({ workspaceId, paths: ["mapped.txt"] });
    await commit({ workspaceId, message: "mapped branch" });
    await git(repoRoot, "config", "remote.origin.push", "main:refs/heads/misdirected");

    await push({ workspaceId });
    const head = await git(ws.path, "rev-parse", "HEAD");
    expect(await git(bareRemote, "rev-parse", `refs/heads/${ws.branch}`)).toBe(head);
    await expect(git(bareRemote, "rev-parse", "refs/heads/misdirected")).rejects.toThrow();
  });

  it("rechecks a repointed empty destination despite stale remote-tracking refs", async () => {
    const ws = getWorkspace(workspaceId);
    const git = async (cwd: string, ...args: string[]) =>
      (await execFileAsync("git", args, { cwd })).stdout.trim();
    await writeFile(path.join(ws.path, "new.txt"), "new branch work\n");
    await stagePaths({ workspaceId, paths: ["new.txt"] });
    await commit({ workspaceId, message: "new branch work" });
    expect(await git(repoRoot, "rev-parse", "refs/remotes/origin/main")).toBeTruthy();

    const emptyRemote = path.join(workdir, "repointed-empty.git");
    await git(workdir, "init", "--bare", "--initial-branch=trunk", emptyRemote);
    await git(repoRoot, "remote", "set-url", "origin", emptyRemote);
    await expect(push({ workspaceId })).rejects.toThrow("Push the first commit to trunk first");
    expect(await git(emptyRemote, "for-each-ref")).toBe("");
  });

  it("reads the linked worktree HEAD instead of the main checkout HEAD", async () => {
    const ws = getWorkspace(workspaceId);
    await writeFile(path.join(ws.path, "first.txt"), "workspace change\n");
    await stagePaths({ workspaceId, paths: ["first.txt"] });
    const { sha } = await commit({ workspaceId, message: "Workspace tip" });
    expect(await log({ workspaceId, ref: "HEAD", limit: 1 })).toMatchObject([{ sha }]);
  });

  it("preserves ordinary pushes to multiple initialized push URLs", async () => {
    const mirror = path.join(workdir, "mirror.git");
    const git = async (cwd: string, ...args: string[]) => (await execFileAsync("git", args, { cwd })).stdout.trim();
    await git(workdir, "clone", "--bare", "--", bareRemote, mirror);
    await git(repoRoot, "remote", "set-url", "--add", "--push", "origin", bareRemote);
    await git(repoRoot, "remote", "set-url", "--add", "--push", "origin", mirror);
    const ws = getWorkspace(workspaceId);
    expect(await status(workspaceId, { includeFirstPush: true })).toMatchObject({ firstPushProbeUnavailable: false });
    await expect(push({ workspaceId, firstCommitTo: "main" })).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(push({ workspaceId })).resolves.toMatchObject({ remoteRef: `origin/${ws.branch}` });
    const head = await git(ws.path, "rev-parse", "HEAD");
    expect(await git(bareRemote, "rev-parse", ws.branch)).toBe(head);
    expect(await git(mirror, "rev-parse", ws.branch)).toBe(head);
  });

  it.each([false, true])(
    "keeps ordinary pushes to an empty non-GitHub SSH remote available (with a supported empty mirror: %s)",
    async withMirror => {
      const git = async (cwd: string, ...args: string[]) => (await execFileAsync("git", args, { cwd })).stdout.trim();
      const remote = path.join(workdir, "empty-ssh.git");
      await git(workdir, "init", "--bare", "--initial-branch=trunk", remote);
      const ssh = path.join(workdir, "fixture-ssh");
      await writeFile(ssh, [
        "#!/bin/sh",
        'case "$*" in',
        `  *git-upload-pack*) exec git upload-pack ${JSON.stringify(remote)} ;;`,
        `  *git-receive-pack*) exec git receive-pack ${JSON.stringify(remote)} ;;`,
        "  *) exit 1 ;;",
        "esac",
      ].join("\n") + "\n", { mode: 0o700 });
      vi.stubEnv("ZEROS_TEST_GIT_SSH_COMMAND", ssh);
      try {
        const url = "ssh://git@gitlab.invalid/team/empty.git";
        await git(repoRoot, "remote", "set-url", "origin", url);
        await git(repoRoot, "update-ref", "-d", "refs/remotes/origin/main");
        if (withMirror) {
          const mirror = path.join(workdir, "empty-mirror.git");
          await git(workdir, "init", "--bare", "--initial-branch=trunk", mirror);
          await git(repoRoot, "remote", "set-url", "--add", "--push", "origin", url);
          await git(repoRoot, "remote", "set-url", "--add", "--push", "origin", mirror);
          await expect(push({ workspaceId })).rejects.toThrow("Push the first commit");
          expect(await git(mirror, "for-each-ref")).toBe("");
          expect(await git(remote, "for-each-ref")).toBe("");
          return;
        }
        const { branch, path: checkout } = getWorkspace(workspaceId);
        await expect(push({ workspaceId, firstCommitTo: "trunk" })).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
        expect(await git(remote, "for-each-ref")).toBe("");
        const before = await status(workspaceId, { includeFirstPush: true });
        await expect(push({ workspaceId })).resolves.toMatchObject({ remoteRef: `origin/${branch}` });
        expect(before).toMatchObject({ firstPush: null, firstPushRequired: false });
        expect(await git(remote, "for-each-ref", "--format=%(refname)")).toBe(`refs/heads/${branch}`);
        expect(await git(remote, "rev-parse", branch)).toBe(await git(checkout, "rev-parse", "HEAD"));
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it("offers HTTPS for a first push whose GitHub SSH probe is blocked", async () => {
    const ssh = path.join(workdir, "blocked-github-ssh");
    await writeFile(ssh, [
      "#!/bin/sh",
      'for value in "$@"; do if [ "$value" = -G ]; then echo "connecttimeout none"; exit 0; fi; done',
      "echo 'ssh: connect to host github.com port 22: Connection refused' >&2",
      "exit 255",
    ].join("\n") + "\n", { mode: 0o700 });
    vi.stubEnv("ZEROS_TEST_GIT_SSH_COMMAND", ssh);
    setGithubHttpsStorePathForTesting(path.join(workdir, "github-https.json"));
    setGitCredentialSourceForTesting({
      supports: ({ host }) => host === "github.com",
      getCredential: async () => ({ username: "x-access-token", password: "token" }),
    });
    try {
      await execFileAsync("git", ["remote", "set-url", "origin", "git@github.com:team/empty.git"], { cwd: repoRoot });
      await expect(push({ workspaceId, firstCommitTo: "main" })).rejects.toMatchObject({
        context: { githubHttpsOffer: expect.any(String) },
      });
    } finally {
      vi.unstubAllEnvs();
      setGitCredentialSourceForTesting(null);
      setGithubHttpsStorePathForTesting(null);
    }
  });

  it("guards an empty GitHub destination on an ordinary push without asking for the default branch", async () => {
    const url = "https://github.com/team/empty.git";
    await execFileAsync("git", ["remote", "set-url", "origin", url], { cwd: repoRoot });
    await execFileAsync("git", ["update-ref", "-d", "refs/remotes/origin/main"], { cwd: repoRoot });
    const realRun = gitCommands.runGit;
    const run = vi.spyOn(gitCommands, "runGit").mockImplementation(async (cwd, args, options) => {
      if (args[0] === "remote" && args[1] === "get-url") return { stdout: url, stderr: "" };
      if (args[0] === "ls-remote") return { stdout: "", stderr: "" };
      if (args[0] === "push") throw new Error("Ordinary push reached Git");
      return realRun(cwd, args, options);
    });
    try {
      await expect(push({ workspaceId })).rejects.toThrow("Push the first commit to the repository's default branch first");
      expect(run.mock.calls.some(([, args]) => args[0] === "push")).toBe(false);
    } finally {
      run.mockRestore();
    }
  });

  it("pushes the first commit only to the remote's real default and never moves local main", async () => {
    const bare = path.join(workdir, "empty.git");
    const run = async (cwd: string, ...args: string[]) => (await execFileAsync("git", args, { cwd })).stdout.trim();
    await run(workdir, "init", "--bare", "--initial-branch=trunk", bare);
    await run(repoRoot, "remote", "set-url", "origin", bare);
    await run(repoRoot, "update-ref", "-d", "refs/remotes/origin/main");
    const ws = getWorkspace(workspaceId), originalMain = await run(repoRoot, "rev-parse", "main");
    await writeFile(path.join(ws.path, "first.txt"), "first\n");
    await stagePaths({ workspaceId, paths: ["first.txt"] });
    await commit({ workspaceId, message: "first", files: ["first.txt"] });
    await run(ws.path, "config", "push.followTags", "true");
    await run(ws.path, "tag", "-a", "v1", "-m", "First local tag");
    expect(await status(workspaceId, { includeFirstPush: true })).toMatchObject({ firstPush: { branch: "trunk", committed: true } });
    await expect(push({ workspaceId })).rejects.toThrow("Push the first commit to trunk first");
    await expect(push({ workspaceId, firstCommitTo: "main" })).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(push({ workspaceId, firstCommitTo: "trunk" })).resolves.toMatchObject({ remoteRef: "origin/trunk" });
    expect(await run(bare, "for-each-ref", "--format=%(refname)")).toBe("refs/heads/trunk");
    expect(await run(bare, "rev-parse", "trunk")).toBe(await run(ws.path, "rev-parse", "HEAD"));
    expect(await run(ws.path, "status", "--short")).toBe("");
    expect(await run(repoRoot, "rev-parse", "main")).toBe(originalMain);
    expect(await run(repoRoot, "symbolic-ref", "refs/remotes/origin/HEAD")).toBe("refs/remotes/origin/trunk");
    await expect(push({ workspaceId, firstCommitTo: "trunk" })).rejects.toMatchObject({ code: "FIRST_PUSH_RACE" });
  });

  it("fetches the winning default branch when a first push races", async () => {
    const git = async (cwd: string, ...args: string[]) => (await execFileAsync("git", args, { cwd })).stdout.trim();
    const remote = path.join(workdir, "race.git"), winner = path.join(workdir, "winner");
    const ws = getWorkspace(workspaceId);
    await git(workdir, "init", "--bare", "--initial-branch=trunk", remote);
    await git(repoRoot, "remote", "set-url", "origin", remote);
    await git(workdir, "init", "--initial-branch=trunk", winner);
    await writeFile(path.join(winner, "winner.txt"), "won\n");
    await git(winner, "add", "winner.txt");
    await git(winner, "-c", "user.name=Winner", "-c", "user.email=winner@example.test", "commit", "-m", "winner");
    const winningHead = await git(winner, "rev-parse", "HEAD");
    await git(remote, "fetch", winner, "trunk");
    await writeFile(path.join(remote, "hooks", "pre-receive"),
      `#!/bin/sh\nunset GIT_QUARANTINE_PATH GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES\ngit update-ref refs/heads/trunk ${winningHead}\n`, { mode: 0o755 });
    const original = await git(ws.path, "rev-parse", "HEAD");
    await expect(push({ workspaceId, firstCommitTo: "trunk" })).rejects.toThrow("Rebase onto origin/trunk");
    expect(await git(ws.path, "rev-parse", "origin/trunk")).toBe(winningHead);
    expect(await git(ws.path, "rev-parse", "HEAD")).toBe(original);
  });

  it("leaves an ordinary push with an unverifiable destination to Git, while first publication refuses it", async () => {
    await execFileAsync("git", ["remote", "set-url", "--push", "origin", path.join(workdir, "missing.git")], { cwd: repoRoot });
    await expect(push({ workspaceId, firstCommitTo: "main" })).rejects.toThrow("The remote is no longer empty");
    await expect(push({ workspaceId })).rejects.toMatchObject({ code: "GIT_COMMAND_FAILED" });
  });

  it("avoids a network destination probe for an initialized tracked push", async () => {
    const { path: checkout, branch } = getWorkspace(workspaceId);
    await execFileAsync("git", ["push", "-q", "--set-upstream", "origin", `HEAD:refs/heads/${branch}`], {
      cwd: checkout,
    });
    const upstream = (
      await execFileAsync("git", ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], {
        cwd: checkout,
      })
    ).stdout.trim();
    expect(upstream).toBe(`origin/${branch}`);

    const run = vi.spyOn(gitCommands, "runGit");
    try {
      await expect(push({ workspaceId })).resolves.toMatchObject({ remoteRef: `origin/${branch}` });
      expect(run.mock.calls.some(([, args]) => args[0] === "ls-remote")).toBe(false);
    } finally {
      run.mockRestore();
    }
  });

  it.each(["GH006", "GH013"])("explains when GitHub rejects the first push with %s", async code => {
    const bare = path.join(workdir, "protected-empty.git");
    await execFileAsync("git", ["init", "--bare", "--initial-branch=trunk", bare]);
    await execFileAsync("git", ["remote", "set-url", "origin", bare], { cwd: repoRoot });
    await writeFile(path.join(bare, "hooks", "pre-receive"), `#!/bin/sh\necho 'remote: error: ${code}' >&2\nexit 1\n`, { mode: 0o755 });
    await expect(push({ workspaceId, firstCommitTo: "trunk" })).rejects.toThrow("GitHub rules blocked the first push to trunk");
    const { stdout } = await execFileAsync("git", ["for-each-ref"], { cwd: bare });
    expect(stdout).toBe("");
  });

  it("pushes the branch actually checked out by an unrestricted native Git command", async () => {
    const ws = getWorkspace(workspaceId);
    await execFileAsync("git", ["checkout", "-q", "-b", "manual-current"], {
      cwd: ws.path,
    });
    await writeFile(path.join(ws.path, "manual.txt"), "manual\n");
    await execFileAsync("git", ["add", "--", "manual.txt"], { cwd: ws.path });
    await execFileAsync("git", ["commit", "-q", "-m", "manual branch"], {
      cwd: ws.path,
    });

    await expect(push({ workspaceId })).resolves.toMatchObject({
      remoteRef: "origin/manual-current",
    });
    const remoteBranch = (
      await execFileAsync(
        "git",
        ["--git-dir", bareRemote, "rev-parse", "refs/heads/manual-current"],
        { cwd: workdir },
      )
    ).stdout.trim();
    const localHead = (
      await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: ws.path })
    ).stdout.trim();
    expect(remoteBranch).toBe(localHead);
  });

  it("pushes and pulls a continued branch at its source where a tag has the same name", async () => {
    const ws = getWorkspace(workspaceId), git = async (...args: string[]) => (await execFileAsync("git", ["-C", ws.path, ...args])).stdout.trim();
    const there = async () => (await execFileAsync("git", ["-C", bareRemote, "for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"])).stdout.trim().split("\n");
    await git("push", "-q", "origin", "HEAD:refs/heads/source");
    await setWorkspacePushTarget(ws.path, ws.branch, { remote: "origin", branch: "source" });
    await git("tag", ws.branch);
    const before = await there();
    await git("commit", "-q", "--allow-empty", "-m", "more");

    expect(await push({ workspaceId })).toEqual({ remoteRef: "origin/source", ahead: 0, behind: 0 });
    expect(await there()).toEqual(before);
    expect(await git("ls-remote", "origin", "refs/heads/source")).toContain(await git("rev-parse", "HEAD"));
    expect(await pull({ workspaceId })).toEqual({ applied: 0, conflicts: [] });
  });

  it("pushes a branch of its own where a tag has the same name", async () => {
    const ws = getWorkspace(workspaceId), git = async (...args: string[]) => (await execFileAsync("git", ["-C", ws.path, ...args])).stdout.trim();
    await git("tag", ws.branch);
    await git("commit", "-q", "--allow-empty", "-m", "more");

    expect(await push({ workspaceId })).toEqual({ remoteRef: `origin/${ws.branch}`, ahead: 0, behind: 0 });
    expect(await git("ls-remote", "origin", `refs/heads/${ws.branch}`)).toContain(await git("rev-parse", "HEAD"));

    // The remote has that tag as well, on the older commit.
    const pushed = await git("rev-parse", "HEAD");
    await git("push", "-q", "origin", `refs/tags/${ws.branch}`);
    await git("reset", "-q", "--hard", "HEAD~1");
    expect(await pull({ workspaceId })).toEqual({ applied: 1, conflicts: [] });
    expect(await git("rev-parse", "HEAD")).toBe(pushed);
  });

  it("pull --rebase when behind main with no conflicts → fast-forwards", async () => {
    const ws = getWorkspace(workspaceId);
    // Make a commit and push it from another clone, simulating a
    // teammate pushing to the workspace's branch upstream.
    await writeFile(path.join(ws.path, "a.txt"), "a\n");
    await stagePaths({ workspaceId, paths: ["a.txt"] });
    await commit({ workspaceId, message: "add a" });
    await push({ workspaceId });

    // Simulate a teammate push by cloning the bare remote elsewhere,
    // adding a commit, and pushing.
    const teammate = path.join(workdir, "teammate");
    await execFileAsync("git", ["clone", "-q", bareRemote, teammate]);
    await execFileAsync("git", [
      "-C",
      teammate,
      "config",
      "user.email",
      "t2@t",
    ]);
    await execFileAsync("git", ["-C", teammate, "config", "user.name", "t2"]);
    await execFileAsync("git", ["-C", teammate, "checkout", "-q", ws.branch]);
    await writeFile(path.join(teammate, "b.txt"), "b\n");
    await execFileAsync("git", ["-C", teammate, "add", "."]);
    await execFileAsync("git", [
      "-C",
      teammate,
      "commit",
      "-q",
      "-m",
      "teammate",
    ]);
    await execFileAsync("git", ["-C", teammate, "push", "-q"]);

    // Fetch + pull --rebase in our workspace.
    await execFileAsync("git", ["-C", ws.path, "fetch", "-q"]);
    const result = await pull({ workspaceId, strategy: "rebase" });
    expect(result.conflicts).toEqual([]);
    expect(result.applied).toBeGreaterThanOrEqual(1);
    // b.txt should exist locally now.
    const b = await readFile(path.join(ws.path, "b.txt"), "utf8");
    expect(b).toBe("b\n");
  });

  it.each([
    [undefined, 1],
    ["false", 2],
    ["true", 1],
  ] as const)(
    "pull without a strategy follows pull.rebase=%s",
    async (pullRebase, parents) => {
      const ws = getWorkspace(workspaceId);
      await push({ workspaceId });
      const teammate = path.join(workdir, `teammate-pull-${pullRebase ?? "unset"}`);
      await execFileAsync("git", ["clone", "-q", bareRemote, teammate]);
      await execFileAsync("git", ["-C", teammate, "config", "user.email", "t2@t"]);
      await execFileAsync("git", ["-C", teammate, "config", "user.name", "t2"]);
      await execFileAsync("git", ["-C", teammate, "checkout", "-q", ws.branch]);
      await writeFile(path.join(teammate, "theirs.txt"), "theirs\n");
      await execFileAsync("git", ["-C", teammate, "add", "."]);
      await execFileAsync("git", ["-C", teammate, "commit", "-q", "-m", "theirs"]);
      await execFileAsync("git", ["-C", teammate, "push", "-q"]);

      await writeFile(path.join(ws.path, "ours.txt"), "ours\n");
      await stagePaths({ workspaceId, paths: ["ours.txt"] });
      await commit({ workspaceId, message: "ours" });
      if (pullRebase)
        await execFileAsync("git", ["-C", ws.path, "config", "pull.rebase", pullRebase]);

      const result = await pull({ workspaceId, autoStash: true });
      expect(result.conflicts).toEqual([]);
      const { stdout } = await execFileAsync("git", ["-C", ws.path, "rev-list", "--parents", "-n", "1", "HEAD"]);
      expect(stdout.trim().split(" ")).toHaveLength(parents + 1);
      expect(await readFile(path.join(ws.path, "theirs.txt"), "utf8")).toBe("theirs\n");
    },
  );

  it("pulls code-only commits while an untracked Design draft stays live", async () => {
    const ws = getWorkspace(workspaceId);
    await push({ workspaceId });
    await mkdir(path.join(ws.path, "Zeros Design"), { recursive: true });
    const draft = path.join(ws.path, "Zeros Design", "draft.html");
    await writeFile(draft, "<main>local draft</main>\n");

    const teammate = path.join(workdir, "teammate-code-only");
    await execFileAsync("git", ["clone", "-q", bareRemote, teammate]);
    await execFileAsync("git", [
      "-C",
      teammate,
      "config",
      "user.email",
      "t2@t",
    ]);
    await execFileAsync("git", ["-C", teammate, "config", "user.name", "t2"]);
    await execFileAsync("git", ["-C", teammate, "checkout", "-q", ws.branch]);
    await writeFile(path.join(teammate, "code-only.txt"), "code\n");
    await execFileAsync("git", ["-C", teammate, "add", "code-only.txt"]);
    await execFileAsync("git", [
      "-C",
      teammate,
      "commit",
      "-q",
      "-m",
      "code only",
    ]);
    await execFileAsync("git", ["-C", teammate, "push", "-q"]);

    await expect(
      pull({ workspaceId, strategy: "rebase" }),
    ).resolves.toMatchObject({ conflicts: [] });
    await expect(readFile(draft, "utf8")).resolves.toBe(
      "<main>local draft</main>\n",
    );
    await expect(
      readFile(path.join(ws.path, "code-only.txt"), "utf8"),
    ).resolves.toBe("code\n");
  });

  it("refuses an incoming Design commit before it can overwrite an untracked draft", async () => {
    const ws = getWorkspace(workspaceId);
    await push({ workspaceId });
    await mkdir(path.join(ws.path, "Zeros Design"), { recursive: true });
    const draft = path.join(ws.path, "Zeros Design", "draft.html");
    await writeFile(draft, "<main>local draft</main>\n");
    const headBefore = (
      await execFileAsync("git", ["-C", ws.path, "rev-parse", "HEAD"])
    ).stdout.trim();

    const teammate = path.join(workdir, "teammate-design-untracked");
    await execFileAsync("git", ["clone", "-q", bareRemote, teammate]);
    await execFileAsync("git", [
      "-C",
      teammate,
      "config",
      "user.email",
      "t2@t",
    ]);
    await execFileAsync("git", ["-C", teammate, "config", "user.name", "t2"]);
    await execFileAsync("git", ["-C", teammate, "checkout", "-q", ws.branch]);
    await mkdir(path.join(teammate, "Zeros Design"), { recursive: true });
    await writeFile(
      path.join(teammate, "Zeros Design", ".zeros-canvas.json"),
      "{}\n",
    );
    await writeFile(
      path.join(teammate, "Zeros Design", "draft.html"),
      "<main>remote design</main>\n",
    );
    await execFileAsync("git", ["-C", teammate, "add", "Zeros Design"]);
    await execFileAsync("git", [
      "-C",
      teammate,
      "commit",
      "-q",
      "-m",
      "design",
    ]);
    await execFileAsync("git", ["-C", teammate, "push", "-q"]);

    await expect(
      pull({ workspaceId, strategy: "rebase" }),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      remediation: expect.stringMatching(/commit.*Design|Design.*commit/i),
    });
    await expect(readFile(draft, "utf8")).resolves.toBe(
      "<main>local draft</main>\n",
    );
    await expect(
      execFileAsync("git", ["-C", ws.path, "rev-parse", "HEAD"]),
    ).resolves.toMatchObject({ stdout: `${headBefore}\n` });
  });

  it("refuses an incoming Design commit before Git can silently overwrite an ignored draft", async () => {
    const ws = getWorkspace(workspaceId);
    await writeFile(path.join(ws.path, ".gitignore"), "Zeros Design/\n");
    await execFileAsync("git", ["-C", ws.path, "add", ".gitignore"]);
    await execFileAsync("git", [
      "-C",
      ws.path,
      "commit",
      "-q",
      "-m",
      "ignore draft",
    ]);
    await push({ workspaceId });
    await mkdir(path.join(ws.path, "Zeros Design"), { recursive: true });
    const draft = path.join(ws.path, "Zeros Design", "draft.html");
    await writeFile(draft, "<main>ignored local draft</main>\n");

    const teammate = path.join(workdir, "teammate-design-ignored");
    await execFileAsync("git", ["clone", "-q", bareRemote, teammate]);
    await execFileAsync("git", [
      "-C",
      teammate,
      "config",
      "user.email",
      "t2@t",
    ]);
    await execFileAsync("git", ["-C", teammate, "config", "user.name", "t2"]);
    await execFileAsync("git", ["-C", teammate, "checkout", "-q", ws.branch]);
    await mkdir(path.join(teammate, "Zeros Design"), { recursive: true });
    await writeFile(
      path.join(teammate, "Zeros Design", ".zeros-canvas.json"),
      "{}\n",
    );
    await writeFile(
      path.join(teammate, "Zeros Design", "draft.html"),
      "<main>remote design</main>\n",
    );
    await execFileAsync("git", ["-C", teammate, "add", "-f", "Zeros Design"]);
    await execFileAsync("git", [
      "-C",
      teammate,
      "commit",
      "-q",
      "-m",
      "design",
    ]);
    await execFileAsync("git", ["-C", teammate, "push", "-q"]);

    await expect(
      pull({ workspaceId, strategy: "merge" }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(readFile(draft, "utf8")).resolves.toBe(
      "<main>ignored local draft</main>\n",
    );
  });

  it("rebase onto main with uncommitted changes + autoStash=true succeeds", async () => {
    const ws = getWorkspace(workspaceId);
    // Add a commit to the root repo's main so the workspace branch
    // diverges.
    await writeFile(path.join(repoRoot, "main-new.txt"), "main\n");
    await execFileAsync("git", ["-C", repoRoot, "add", "."]);
    await execFileAsync("git", [
      "-C",
      repoRoot,
      "commit",
      "-q",
      "-m",
      "main update",
    ]);

    // Make a tracked-file modification in the workspace WITHOUT committing.
    await writeFile(path.join(ws.path, "README.md"), "# uncommitted\n");

    const result = await rebase({
      workspaceId,
      ontoBranch: "main",
      autoStash: true,
    });
    expect(result.conflicts).toEqual([]);
    // Uncommitted change should be restored after rebase.
    const readme = await readFile(path.join(ws.path, "README.md"), "utf8");
    expect(readme).toBe("# uncommitted\n");
    // The main update should now be in the worktree.
    const mainNew = await readFile(path.join(ws.path, "main-new.txt"), "utf8");
    expect(mainNew).toBe("main\n");
  });

  it("refuses an integration that would overwrite private workspace settings with a legacy tracked file", async () => {
    const ws = getWorkspace(workspaceId);
    // A workspace file an older build wrote, still holding an MCP server zeros.db does not.
    const privateFile = path.join(ws.path, ".zeros/settings.toml");
    const before = '[[mcp.servers]]\nname = "local"\ncommand = "echo"\n';
    await mkdir(path.dirname(privateFile), { recursive: true });
    await writeFile(privateFile, before);
    ensureLocalSettingsIgnored(ws.path, ".zeros/settings.toml");
    await mkdir(path.join(repoRoot, ".zeros"), { recursive: true });
    await writeFile(
      path.join(repoRoot, ".zeros/settings.toml"),
      "# legacy tracked settings\n",
    );
    await execFileAsync("git", [
      "-C",
      repoRoot,
      "add",
      "-f",
      ".zeros/settings.toml",
    ]);
    await execFileAsync("git", [
      "-C",
      repoRoot,
      "commit",
      "-qm",
      "legacy settings",
    ]);
    await expect(
      rebase({ workspaceId, ontoBranch: "main", autoStash: true }),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      message: expect.stringMatching(/private workspace settings/i),
    });
    expect(await readFile(privateFile, "utf8")).toBe(before);
  });

  it("refuses rebase before it can overwrite an ignored live Design draft", async () => {
    const ws = getWorkspace(workspaceId);
    await writeFile(path.join(ws.path, ".gitignore"), "Zeros Design/\n");
    await execFileAsync("git", ["add", ".gitignore"], { cwd: ws.path });
    await execFileAsync("git", ["commit", "-q", "-m", "ignore design"], {
      cwd: ws.path,
    });
    await mkdir(path.join(ws.path, "Zeros Design"), { recursive: true });
    const draft = path.join(ws.path, "Zeros Design", "draft.html");
    await writeFile(draft, "<main>local ignored draft</main>\n");

    await mkdir(path.join(repoRoot, "Zeros Design"), { recursive: true });
    await writeFile(
      path.join(repoRoot, "Zeros Design", ".zeros-canvas.json"),
      "{}\n",
    );
    await writeFile(
      path.join(repoRoot, "Zeros Design", "draft.html"),
      "<main>target design</main>\n",
    );
    await execFileAsync("git", ["add", "Zeros Design"], { cwd: repoRoot });
    await execFileAsync("git", ["commit", "-q", "-m", "target design"], {
      cwd: repoRoot,
    });

    await expect(
      rebase({ workspaceId, ontoBranch: "main" }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(readFile(draft, "utf8")).resolves.toBe(
      "<main>local ignored draft</main>\n",
    );
  });

  it("allows Design rebase conflicts to be repaired or aborted with Git", async () => {
    const ws = getWorkspace(workspaceId);
    await mkdir(path.join(repoRoot, "Zeros Design"), { recursive: true });
    await Promise.all([
      writeFile(
        path.join(repoRoot, "Zeros Design", ".zeros-canvas.json"),
        "{}\n",
      ),
      writeFile(
        path.join(repoRoot, "Zeros Design", "draft.html"),
        "<main>base</main>\n",
      ),
    ]);
    await execFileAsync("git", ["add", "Zeros Design"], { cwd: repoRoot });
    await execFileAsync("git", ["commit", "-q", "-m", "design base"], {
      cwd: repoRoot,
    });
    await merge({ workspaceId, branch: "main" });

    await writeFile(
      path.join(repoRoot, "Zeros Design", "draft.html"),
      "<main>target</main>\n",
    );
    await execFileAsync("git", ["commit", "-aqm", "target design"], {
      cwd: repoRoot,
    });
    const draft = path.join(ws.path, "Zeros Design", "draft.html");
    await writeFile(draft, "<main>local</main>\n");
    await execFileAsync("git", ["commit", "-aqm", "local design"], {
      cwd: ws.path,
    });

    expect(await rebase({ workspaceId, ontoBranch: "main" })).toMatchObject({ conflicts: ["Zeros Design/draft.html"] });
    expect(await readFile(draft, "utf8")).toContain("<<<<<<<");
    await execFileAsync("git", ["rebase", "--abort"], { cwd: ws.path });
    await expect(readFile(draft, "utf8")).resolves.toBe("<main>local</main>\n");
  });

  it("refuses Git autostash while a live Design draft is dirty", async () => {
    const ws = getWorkspace(workspaceId);
    await mkdir(path.join(repoRoot, "Zeros Design"), { recursive: true });
    await Promise.all([
      writeFile(
        path.join(repoRoot, "Zeros Design", ".zeros-canvas.json"),
        "{}\n",
      ),
      writeFile(
        path.join(repoRoot, "Zeros Design", "draft.html"),
        "<main>baseline</main>\n",
      ),
    ]);
    await execFileAsync("git", ["add", "Zeros Design"], { cwd: repoRoot });
    await execFileAsync("git", ["commit", "-q", "-m", "design baseline"], {
      cwd: repoRoot,
    });
    await merge({ workspaceId, branch: "main" });

    const draft = path.join(ws.path, "Zeros Design", "draft.html");
    await writeFile(draft, "<main>live draft</main>\n");
    await writeFile(path.join(repoRoot, "code-after-design.txt"), "code\n");
    await execFileAsync("git", ["add", "code-after-design.txt"], {
      cwd: repoRoot,
    });
    await execFileAsync("git", ["commit", "-q", "-m", "code update"], {
      cwd: repoRoot,
    });

    await expect(
      rebase({ workspaceId, ontoBranch: "main", autoStash: true }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(readFile(draft, "utf8")).resolves.toBe(
      "<main>live draft</main>\n",
    );
  });

  it("change target branch + rebase=true updates DB", async () => {
    // Create a second branch on the root repo.
    await execFileAsync("git", [
      "-C",
      repoRoot,
      "checkout",
      "-q",
      "-b",
      "develop",
    ]);
    await writeFile(path.join(repoRoot, "dev.txt"), "dev\n");
    await execFileAsync("git", ["-C", repoRoot, "add", "."]);
    await execFileAsync("git", ["-C", repoRoot, "commit", "-q", "-m", "dev"]);
    await execFileAsync("git", ["-C", repoRoot, "checkout", "-q", "main"]);

    const result = await changeTargetBranch({
      workspaceId,
      newTarget: "develop",
      rebase: true,
    });
    expect(result.baseBranch).toBe("develop");
    expect(result.conflicts).toEqual([]);
    const refreshed = getWorkspace(workspaceId);
    expect(refreshed.baseBranch).toBe("develop");
  });

  it("changes target metadata without rebasing or disturbing an AD working tree", async () => {
    const ws = getWorkspace(workspaceId);
    await writeFile(path.join(ws.path, "staged-new.txt"), "keep in index\n");
    await execFileAsync("git", ["add", "staged-new.txt"], { cwd: ws.path });
    await rm(path.join(ws.path, "staged-new.txt"));
    const before = (
      await execFileAsync("git", ["status", "--porcelain=v1"], {
        cwd: ws.path,
      })
    ).stdout;
    expect(before).toContain("AD staged-new.txt");

    const result = await changeTargetBranch({
      workspaceId,
      newTarget: "main",
    });

    expect(result).toEqual({ baseBranch: "main", conflicts: [] });
    expect(getWorkspace(workspaceId).baseBranch).toBe("main");
    const after = (
      await execFileAsync("git", ["status", "--porcelain=v1"], {
        cwd: ws.path,
      })
    ).stdout;
    expect(after).toBe(before);
  });

  it("stash save / pop round-trips", async () => {
    const ws = getWorkspace(workspaceId);
    await writeFile(path.join(ws.path, "README.md"), "# saved\n");
    const save = await stashSave({
      workspaceId,
      message: "wip",
    });
    expect(save.stashRef).toMatch(/^[0-9a-f]{40}$/);
    // After save, the worktree should be clean.
    const readme = await readFile(path.join(ws.path, "README.md"), "utf8");
    expect(readme).toBe("# initial\n");

    const pop = await stashPop({ workspaceId, stashRef: save.stashRef });
    expect(pop.conflicts).toEqual([]);
    const restored = await readFile(path.join(ws.path, "README.md"), "utf8");
    expect(restored).toBe("# saved\n");
  });

  it("stashes only Code work and leaves the live Design draft in place", async () => {
    const ws = getWorkspace(workspaceId);
    const designDir = path.join(ws.path, designDirectoryNameFor(ws.path));
    await mkdir(designDir, { recursive: true });
    const designDraft = path.join(designDir, "draft.html");
    await writeFile(designDraft, "<main>live design</main>\n");
    await writeFile(path.join(ws.path, "README.md"), "# code work\n");

    const save = await stashSave({ workspaceId, message: "code only" });
    await expect(readFile(designDraft, "utf8")).resolves.toBe(
      "<main>live design</main>\n",
    );
    await expect(
      readFile(path.join(ws.path, "README.md"), "utf8"),
    ).resolves.toBe("# initial\n");

    await stashPop({ workspaceId, stashRef: save.stashRef });
    await expect(
      readFile(path.join(ws.path, "README.md"), "utf8"),
    ).resolves.toBe("# code work\n");
    await expect(readFile(designDraft, "utf8")).resolves.toBe(
      "<main>live design</main>\n",
    );
  });

  it("does not return an older stash when only Design work is present", async () => {
    const ws = getWorkspace(workspaceId);
    await writeFile(path.join(ws.path, "README.md"), "# first code stash\n");
    const existing = await stashSave({ workspaceId, message: "existing" });
    const designDir = path.join(ws.path, designDirectoryNameFor(ws.path));
    await mkdir(designDir, { recursive: true });
    await writeFile(
      path.join(designDir, "draft.html"),
      "<main>only design</main>\n",
    );

    await expect(
      stashSave({ workspaceId, message: "design only" }),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
    const latest = (
      await execFileAsync("git", ["-C", ws.path, "rev-parse", "stash@{0}"])
    ).stdout.trim();
    expect(latest).toBe(existing.stashRef);
  });
});
