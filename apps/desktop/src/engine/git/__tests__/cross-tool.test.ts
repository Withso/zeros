import { listProjects, projectForRoot, removeRepoByRoot, upsertRepoByRoot } from "../../db/projects";
import { openZerosDb } from "../../db/database";
import { workspacePushEnvironment } from "../workspace-push-default";
// Cross-tool interoperability. Tests build fixture repositories with worktrees
// that mimic other tools' markers, then assert the origin detection.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rename, symlink, mkdir, rm, writeFile, readFile, realpath } from "node:fs/promises";
import { existsSync } from "node:fs";
import { worktreeSeedPath } from "../../db/paths";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  adoptExistingWorktree,
  archiveWorkspace,
  closeState,
  createWorkspace,
  createWorkspaceFromBranch,
  deleteWorkspace,
  getCreateWorkspaceFromBranchStatus,
  getWorkspace,
  listAllBranches,
  listWorkspaces,
  restoreWorkspace,
  setStateRootForTesting,
  worktreesRoot,
} from "..";

const execFileAsync = promisify(execFile);

async function initRepo(repoRoot: string): Promise<void> {
  await mkdir(repoRoot, { recursive: true });
  await execFileAsync("git", ["init", "-q", "-b", "main"], { cwd: repoRoot });
  await execFileAsync(
    "git",
    ["remote", "add", "origin", "https://github.com/Acme/example.git"],
    { cwd: repoRoot },
  );
  await execFileAsync("git", ["config", "user.email", "t@t"], {
    cwd: repoRoot,
  });
  await execFileAsync("git", ["config", "user.name", "t"], { cwd: repoRoot });
  await writeFile(path.join(repoRoot, "README.md"), "# init\n");
  await execFileAsync("git", ["add", "."], { cwd: repoRoot });
  await execFileAsync("git", ["commit", "-q", "-m", "init"], { cwd: repoRoot });
}

describe("cross-tool interop", () => {
  let workdir: string;
  let repoRoot: string;
  let stateRoot: string;

  beforeEach(async () => {
    workdir = await realpath(await mkdtemp(path.join(tmpdir(), "zeros-xtool-test-")));
    repoRoot = path.join(workdir, "repo");
    stateRoot = path.join(workdir, "state");
    setStateRootForTesting(stateRoot);
    await initRepo(repoRoot);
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

  it.each(["link", "both links", "archive", "pruned", "backlink", "checkout away"])(
    "keeps the reservation without proof of a distinct repository (%s)", async kind => {
      const disk = path.join(workdir, "disk"), saved = path.join(disk, "repo");
      await mkdir(disk);
      if (kind === "checkout away") await execFileAsync("git", ["clone", "-q", repoRoot, saved]);
      else await symlink(repoRoot, saved);
      upsertRepoByRoot({ repoRoot, repoSlug: "api" });
      openZerosDb().exec("UPDATE repos SET added_at = 1");
      await execFileAsync("git", ["-C", repoRoot, "branch", "topic"]);
      if (kind === "checkout away") await execFileAsync("git", ["-C", saved, "branch", "topic"]);
      const args = { repoRoot: saved, repoSlug: "api", branchName: "topic" };
      const checkout = path.join(workdir, "checkout");
      const alias = path.join(disk, "checkout");
      let id: string;
      if (kind === "archive") {
        id = (await createWorkspaceFromBranch(args)).workspaceId;
        await archiveWorkspace({ workspaceId: id, stashUncommitted: true, keepBranch: true });
      } else {
        const folder = kind === "checkout away" ? alias : checkout;
        await execFileAsync("git", ["-C", saved, "worktree", "add", folder, "topic"]);
        if (kind === "both links") await symlink(checkout, alias);
        id = (await adoptExistingWorktree({ ...args, worktreePath: kind === "both links" ? alias : folder })).workspaceId;
        await writeFile(path.join(folder, "unsaved"), "keep");
        const admin = path.join(repoRoot, ".git", "worktrees", "checkout");
        if (kind === "pruned") {
          await rm(admin, { recursive: true });
          await writeFile(path.join(folder, ".git"), "gitdir: " + path.relative(folder, admin) + "\n");
        }
        if (kind === "backlink") {
          await writeFile(path.join(folder, ".git"), "gitdir: " + path.join(saved, ".git/worktrees/checkout") + "\n");
          await writeFile(path.join(admin, "gitdir"), path.relative(admin, path.join(folder, ".git")) + "\n");
        }
      }
      await rename(disk, disk + "-away");
      upsertRepoByRoot({ repoRoot: saved, repoSlug: "api" });
      openZerosDb().exec("UPDATE workspaces SET repo_slug = 'api'");
      closeState();
      expect(listProjects(listWorkspaces()).map(p => p.repoSlug)).toEqual(["api", "api"]);
      expect(getWorkspace(id).repoSlug).toBe("api");
      if (kind === "checkout away") await execFileAsync("git", ["-C", repoRoot, "worktree", "add", checkout, "topic"]);
      const first = { ...args, repoRoot };
      await expect(kind === "both links" || kind === "checkout away"
        ? adoptExistingWorktree({ ...first, worktreePath: checkout }) : createWorkspaceFromBranch(first))
        .rejects.toMatchObject({ code: "WORKSPACE_ALREADY_EXISTS" });
      await rename(disk + "-away", disk);
      expect(listProjects([]).map(p => p.repoSlug)).toEqual(["api", kind === "checkout away" ? "api-2" : "api"]);
      expect(listWorkspaces().map(w => w.id)).toEqual([id]);
      if (kind === "archive") {
        expect(getWorkspace(id).archivedAt).not.toBeNull();
        await execFileAsync("git", ["-C", repoRoot, "show-ref", "--verify", "refs/heads/topic"]);
      } else expect(await readFile(path.join(getWorkspace(id).path, "unsaved"), "utf8")).toBe("keep");
    },
  );

  it("gives two missing paths to one distinct registry the same name", async () => {
    const disk = path.join(workdir, "disk"), link = path.join(workdir, "link");
    await execFileAsync("git", ["clone", "-q", repoRoot, disk]);
    await symlink(disk, link);
    upsertRepoByRoot({ repoRoot, repoSlug: "api" });
    openZerosDb().exec("UPDATE repos SET added_at = 1");
    for (const [i, root] of [disk, link].entries()) {
      const branchName = "shared-" + i;
      await execFileAsync("git", ["-C", root, "branch", branchName]);
      await createWorkspaceFromBranch({ repoRoot: root, repoSlug: "api", branchName });
    }
    await rename(disk, disk + "-away");
    for (const root of [disk, link]) upsertRepoByRoot({ repoRoot: root, repoSlug: "api" });
    openZerosDb().exec("UPDATE repos SET repo_slug = 'api'; UPDATE workspaces SET repo_slug = 'api'");
    closeState();
    expect(listProjects([]).map(p => p.repoSlug)).toEqual(["api", "api-2", "api-2"]);
    await rename(disk + "-away", disk);
    expect(listProjects([]).map(p => p.repoSlug)).toEqual(["api", "api-2", "api-2"]);
    expect(listWorkspaces({ repoSlug: "api-2" })).toHaveLength(2);
  });

  it.each(["unregistered link", "restart", "missing checkout"])("waits for all saved paths before separating the offline clone (%s)", async mode => {
    const disk = path.join(workdir, "disk"), link = path.join(workdir, "link");
    await execFileAsync("git", ["clone", "-q", repoRoot, disk]);
    await symlink(disk, link);
    upsertRepoByRoot({ repoRoot, repoSlug: "api" });
    openZerosDb().exec("UPDATE repos SET added_at = 1");
    upsertRepoByRoot({ repoRoot: disk, repoSlug: "api" });
    const saved = [];
    for (const [i, root] of [disk, mode === "missing checkout" ? disk : link].entries()) {
      const branchName = "topic-" + i;
      await execFileAsync("git", ["-C", root, "branch", branchName]);
      saved.push(await createWorkspaceFromBranch({ repoRoot: root, branchName }));
    }
    openZerosDb().exec("UPDATE repos SET repo_slug = 'api'; UPDATE workspaces SET repo_slug = 'api'");
    await rename(disk, disk + "-away");
    if (mode === "missing checkout") await rename(saved[1].path, saved[1].path + "-away");
    closeState();
    expect(listProjects([]).map(p => p.repoSlug)).toEqual(["api", "api"]);
    await rename(disk + "-away", disk);
    if (mode === "missing checkout") await rename(saved[1].path + "-away", saved[1].path);
    if (mode === "restart") closeState();
    listProjects(listWorkspaces());
    expect(listWorkspaces({ repoSlug: "api-2" }).map(w => w.id).sort()).toEqual(saved.map(w => w.workspaceId).sort());
  });

  it.each(["create", "adopt", "review", "restore"])("can %s while the later clone holding the branch is offline", async action => {
    const disk = path.join(workdir, "disk", "repo");
    await execFileAsync("git", ["clone", "-q", repoRoot, disk]);
    for (const root of [repoRoot, disk]) {
      upsertRepoByRoot({ repoRoot: root, repoSlug: "api" });
      if (root === repoRoot) openZerosDb().exec("UPDATE repos SET added_at = 1");
      await execFileAsync("git", ["-C", root, "branch", "topic"]);
    }
    const first = { repoRoot, repoSlug: "api", branchName: "topic" };
    const other = await createWorkspaceFromBranch({ ...first, repoRoot: disk });
    if (action === "review") {
      const file = path.join(other.path, ".git");
      const admin = (await readFile(file, "utf8")).trim().slice("gitdir: ".length);
      await writeFile(file, "gitdir: " + path.relative(other.path, admin) + "\n");
    }
    await writeFile(path.join(other.path, "unsaved"), "keep");
    const archived = action === "restore" ? await createWorkspaceFromBranch(first) : null;
    if (archived) await archiveWorkspace({ workspaceId: archived.workspaceId, stashUncommitted: true, keepBranch: true });
    openZerosDb().exec("UPDATE repos SET added_at = CASE WHEN repo_slug = 'api' THEN 1 ELSE 2 END, repo_slug = 'api'");
    if (archived) openZerosDb().prepare("UPDATE workspaces SET repo_slug = 'archive' WHERE id = ?").run(archived.workspaceId);
    openZerosDb().exec("UPDATE workspaces SET repo_slug = 'api' WHERE archived_at IS NULL");
    await rename(disk, disk + "-away");
    closeState();
    listProjects(listWorkspaces());
    const worktreePath = path.join(workdir, "external");
    if (action === "adopt") await execFileAsync("git", ["-C", repoRoot, "worktree", "add", worktreePath, "topic"]);
    const id = archived ? (await restoreWorkspace(archived.workspaceId)).workspace.id :
      (await (action === "adopt" ? adoptExistingWorktree({ ...first, worktreePath }) :
        createWorkspaceFromBranch({ ...first, prNumber: action === "review" ? 42 : undefined }))).workspaceId;
    expect(getWorkspace(id)).toMatchObject({ repoRoot, branch: "topic", prNumber: action === "review" ? 42 : null });
    await rename(disk + "-away", disk);
    expect(listProjects([]).map(p => p.repoSlug)).toEqual(["api", "api-2"]);
    expect(getWorkspace(other.workspaceId)).toMatchObject({ repoRoot: disk, repoSlug: "api-2", present: true });
    expect(getWorkspace(id).path).not.toBe(other.path);
    expect(await readFile(path.join(other.path, "unsaved"), "utf8")).toBe("keep");
    if (action === "create") {
      for (const workspaceId of [id, other.workspaceId]) {
        await archiveWorkspace({ workspaceId, stashUncommitted: true, keepBranch: true });
        expect((await restoreWorkspace(workspaceId)).workspace.branch).toBe("topic");
        if (workspaceId === id) await deleteWorkspace({ workspaceId, includeBranch: true });
        expect(await readFile(path.join(other.path, "unsaved"), "utf8")).toBe("keep");
      }
    }
  });

  it.each(["offline", "hidden", "unregistered"])("opens the same branch when the first project is %s", async state => {
    const second = path.join(workdir, "second");
    await initRepo(second);
    for (const dir of [repoRoot, second]) await execFileAsync("git", ["-C", dir, "branch", "topic"]);
    const first = { repoRoot, repoSlug: "api" };
    if (state !== "unregistered") upsertRepoByRoot(first);
    const a = await createWorkspaceFromBranch({ ...first, branchName: "topic" });
    if (state === "offline") await rm(repoRoot, { recursive: true });
    if (state === "hidden") removeRepoByRoot(repoRoot);
    upsertRepoByRoot({ repoRoot: second, repoSlug: "api" });
    const b = await createWorkspaceFromBranch({ repoRoot: second, branchName: "topic" });
    expect(getWorkspace(b.workspaceId).repoSlug).toBe("api-2");
    upsertRepoByRoot(first);
    expect(projectForRoot(repoRoot)?.repoSlug).toBe("api");
    expect(getWorkspace(a.workspaceId).repoSlug).toBe("api");
  });

  it.each(["create", "adopt"])("translates a late index collision during %s", async action => {
    const other = path.join(workdir, "other"), folder = path.join(workdir, "folder");
    await initRepo(other);
    await execFileAsync("git", ["-C", other, "branch", "topic"]);
    await createWorkspaceFromBranch({ repoRoot: other, repoSlug: "api", branchName: "topic" });
    upsertRepoByRoot({ repoRoot, repoSlug: "second" });
    openZerosDb().exec("UPDATE repos SET repo_slug = 'api'");
    await execFileAsync("git", ["-C", repoRoot, "branch", "topic"]);
    if (action === "adopt") await execFileAsync("git", ["-C", repoRoot, "worktree", "add", folder, "topic"]);
    const args = { repoRoot, branchName: "topic", worktreePath: folder };
    await expect(action === "adopt" ? adoptExistingWorktree(args) : createWorkspaceFromBranch(args))
      .rejects.toMatchObject({ code: "WORKSPACE_ALREADY_EXISTS" });
  });

  it("reserves archived branches across aliases and ASCII case variants", async () => {
    const alias = path.join(workdir, "alias");
    await symlink(repoRoot, alias);
    await execFileAsync("git", ["-C", repoRoot, "branch", "topic"]);
    const ws = await createWorkspaceFromBranch({ repoRoot, branchName: "topic" });
    await archiveWorkspace({ workspaceId: ws.workspaceId, stashUncommitted: true, keepBranch: true });
    expect(getCreateWorkspaceFromBranchStatus({ repoRoot: alias, repoSlug: "stale", branchName: "topic" }).workspace?.id).toBe(ws.workspaceId);
    await expect(createWorkspaceFromBranch({ repoRoot: alias, repoSlug: "stale", branchName: "topic" }))
      .rejects.toMatchObject({ code: "WORKSPACE_ALREADY_EXISTS" });
    await execFileAsync("git", ["-C", repoRoot, "branch", "Topic"]).catch(() => {});
    await expect(createWorkspaceFromBranch({ repoRoot, branchName: "Topic" }))
      .rejects.toMatchObject({ code: "WORKSPACE_ALREADY_EXISTS" });
  });

  it("rejects a replacement even when the earlier adoption used a linked path", async () => {
    const other = path.join(workdir, "replacement"), folder = path.join(workdir, "folder");
    const link = path.join(workdir, "linked-worktree");
    await initRepo(other);
    const add = (root: string) => execFileAsync("git", ["-C", root, "worktree", "add", "-b", "feature", folder]);
    await add(repoRoot);
    await symlink(folder, link);
    await adoptExistingWorktree({ repoRoot, worktreePath: link, branchName: "feature" });
    await execFileAsync("git", ["-C", repoRoot, "worktree", "remove", folder]);
    await add(other);
    await expect(adoptExistingWorktree({ repoRoot: other, worktreePath: folder, branchName: "feature" }))
      .rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  });

  it("rejects an adopted path reused by another repository", async () => {
    const other = path.join(workdir, "other"), worktreePath = path.join(workdir, "external");
    await initRepo(other);
    const add = (root: string) => execFileAsync("git", ["-C", root, "worktree", "add", "-b", "topic", worktreePath]);
    await add(repoRoot);
    const args = { repoRoot, worktreePath, branchName: "topic" };
    const first = await adoptExistingWorktree(args);
    await execFileAsync("git", ["-C", repoRoot, "worktree", "remove", worktreePath]);
    await add(other);
    await expect(adoptExistingWorktree({ ...args, repoRoot: other })).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(getWorkspace(first.workspaceId).repoRoot).toBe(repoRoot);
  });

  it("reserves a unique slug even for simultaneous first opens without a registered project", async () => {
    const second = path.join(workdir, "second");
    await initRepo(second);
    for (const dir of [repoRoot, second]) await execFileAsync("git", ["-C", dir, "branch", "topic"]);
    const rows = await Promise.all([repoRoot, second].map(root =>
      createWorkspaceFromBranch({ repoRoot: root, repoSlug: "api", branchName: "topic" })));
    expect(rows.map(r => getWorkspace(r.workspaceId).repoSlug).sort()).toEqual(["api", "api-2"]);
  });

  it.each(["create", "adopt"])("can %s the same branch in two clones independently", async (action) => {
    const branchName = "shared-topic", repoSlug = "api";
    const cloneAt = (dir: string) => ({
      repoRoot: path.join(workdir, dir, "api"), repoSlug, branchName,
    });
    const first = cloneAt("work"), second = cloneAt("private");
    for (const clone of [first, second]) {
      await execFileAsync("git", ["clone", "-q", repoRoot, clone.repoRoot]);
      await execFileAsync("git", ["-C", clone.repoRoot, "branch", branchName]);
    }
    const a = await createWorkspaceFromBranch(first);
    expect(getCreateWorkspaceFromBranchStatus(second).workspace).toBeNull();
    const branches = await listAllBranches(second);
    expect.soft(branches.find(b => b.name === branchName)?.origin).toBe("unknown");

    const worktreePath = path.join(workdir, "external");
    if (action === "adopt") {
      await execFileAsync("git", ["-C", second.repoRoot, "worktree", "add", worktreePath, branchName]);
    }
    const b = action === "adopt"
      ? await adoptExistingWorktree({ ...second, worktreePath })
      : await createWorkspaceFromBranch(second);
    expect(a.path).not.toBe(b.path);
    expect(getCreateWorkspaceFromBranchStatus(first).workspace?.id).toBe(a.workspaceId);
    expect(getCreateWorkspaceFromBranchStatus(second).workspace?.id).toBe(b.workspaceId);
    await expect(createWorkspaceFromBranch(second)).rejects.toMatchObject({
      code: "WORKSPACE_ALREADY_EXISTS", context: { workspaceId: b.workspaceId },
    });
  });

  describe("listAllBranches", () => {
    it.each(["topic|review", "topic||review|"])("keeps the full %s name, tip and checked-out worktree", async (name) => {
      await execFileAsync("git", ["-C", repoRoot, "switch", "-c", name]);
      const { stdout: tip } = await execFileAsync("git", ["-C", repoRoot, "rev-parse", "HEAD"]);
      const { stdout: date } = await execFileAsync("git", ["-C", repoRoot, "log", "-1", "--format=%ct"]);
      const branches = await listAllBranches({ repoSlug: "acme-example", repoRoot });
      expect(branches.find((branch) => branch.name === name)).toMatchObject({
        name, tipSha: tip.trim(), lastCommitDate: Number(date.trim()) * 1000,
        isCheckedOut: true, worktreePath: await realpath(repoRoot),
      });
    });

    it("keeps plain local branch names when a tag has the same name", async () => {
      await execFileAsync("git", ["-C", repoRoot, "tag", "main"]);
      const branches = await listAllBranches({ repoSlug: "acme-example", repoRoot });
      expect(branches.some((branch) => branch.name === "main")).toBe(true);
      expect(branches.some((branch) => branch.name === "heads/main")).toBe(false);
    });
    it("detects zeros origin from .zeros/workspace.json marker", async () => {
      const created = await createWorkspace({ repoRoot });
      const branches = await listAllBranches({
        repoSlug: "acme-example",
        repoRoot,
      });
      const zerosOnes = branches.filter((b) => b.origin === "zeros");
      expect(zerosOnes.find((b) => b.name === created.branch)).toBeDefined();
    });

    it("detects cursor origin from .cursor/worktrees.json marker", async () => {
      // Create a worktree carrying Cursor's compatibility marker.
      const cursorWt = path.join(workdir, "cursor-wt");
      await execFileAsync("git", [
        "-C",
        repoRoot,
        "worktree",
        "add",
        "-b",
        "cursor/feature-x",
        cursorWt,
      ]);
      await mkdir(path.join(cursorWt, ".cursor"), { recursive: true });
      await writeFile(
        path.join(cursorWt, ".cursor", "worktrees.json"),
        JSON.stringify({}),
      );
      const branches = await listAllBranches({
        repoSlug: "acme-example",
        repoRoot,
      });
      const found = branches.find((b) => b.name === "cursor/feature-x");
      expect(found).toBeDefined();
      expect(found?.origin).toBe("cursor");
      expect(found?.isCheckedOut).toBe(true);
    });

    it("detects superset origin from .superset/config.json marker", async () => {
      const supersetWt = path.join(workdir, "superset-wt");
      await execFileAsync("git", [
        "-C",
        repoRoot,
        "worktree",
        "add",
        "-b",
        "ss-feature",
        supersetWt,
      ]);
      await mkdir(path.join(supersetWt, ".superset"), { recursive: true });
      await writeFile(
        path.join(supersetWt, ".superset", "config.json"),
        JSON.stringify({}),
      );
      const branches = await listAllBranches({
        repoSlug: "acme-example",
        repoRoot,
      });
      const found = branches.find((b) => b.name === "ss-feature");
      expect(found?.origin).toBe("superset");
    });

    it("detects cursor branch by prefix when no marker", async () => {
      // Create a branch but no worktree — naming heuristic fallback.
      await execFileAsync("git", [
        "-C",
        repoRoot,
        "branch",
        "cursor/orphan-feature",
      ]);
      const branches = await listAllBranches({
        repoSlug: "acme-example",
        repoRoot,
      });
      const found = branches.find((b) => b.name === "cursor/orphan-feature");
      expect(found?.origin).toBe("cursor");
      expect(found?.isCheckedOut).toBe(false);
    });

    it("detects conductor branch by city-name heuristic", async () => {
      await execFileAsync("git", ["-C", repoRoot, "branch", "delhi"]);
      const branches = await listAllBranches({
        repoSlug: "acme-example",
        repoRoot,
      });
      const found = branches.find((b) => b.name === "delhi");
      expect(found?.origin).toBe("conductor");
    });

    it("falls back to unknown for branches with no signal", async () => {
      await execFileAsync("git", ["-C", repoRoot, "branch", "random-feature"]);
      const branches = await listAllBranches({
        repoSlug: "acme-example",
        repoRoot,
      });
      const found = branches.find((b) => b.name === "random-feature");
      expect(found?.origin).toBe("unknown");
    });

    it("reports tipSha + lastCommitDate", async () => {
      const branches = await listAllBranches({
        repoSlug: "acme-example",
        repoRoot,
      });
      expect(branches.length).toBeGreaterThan(0);
      for (const b of branches) {
        expect(b.tipSha).toMatch(/^[0-9a-f]{40}$/);
        expect(b.lastCommitDate).toBeGreaterThan(0);
      }
    });
  });

  describe("createWorkspaceFromBranch", () => {
    it("lets a workspace from an untracked branch push to origin", async () => {
      const branchName = "feature/first-push";
      const remote = path.join(workdir, "origin.git");
      await execFileAsync("git", ["init", "-q", "--bare", remote]);
      await execFileAsync("git", ["remote", "set-url", "origin", remote], { cwd: repoRoot });
      await execFileAsync("git", ["branch", "--no-track", branchName], { cwd: repoRoot });
      const result = await createWorkspaceFromBranch({ repoRoot, branchName });
      const cwd = result.path;
      const baseEnv = {
        PATH: process.env.PATH ?? "",
        HOME: workdir,
        GIT_CONFIG_GLOBAL: path.join(workdir, "global-git-config"),
        GIT_CONFIG_NOSYSTEM: "1",
      };
      await expect(execFileAsync("git", ["config", "--local", "--get", "push.autoSetupRemote"], { cwd, env: baseEnv }))
        .rejects.toMatchObject({ code: 1 });
      const env = await workspacePushEnvironment(cwd, baseEnv, getWorkspace(result.workspaceId));
      await execFileAsync("git", ["push"], { cwd, env });
      const { stdout } = await execFileAsync("git", ["rev-parse", "--abbrev-ref", "@{upstream}"], { cwd, env });
      expect(stdout.trim()).toBe(`origin/${branchName}`);
    });

    it("preserves an existing upstream on a different remote and branch", async () => {
      const remote = path.join(workdir, "fork.git");
      await execFileAsync("git", ["init", "-q", "--bare", remote]);
      await execFileAsync("git", ["remote", "add", "fork", remote], { cwd: repoRoot });
      await execFileAsync("git", ["push", "fork", "main:target"], { cwd: repoRoot });
      await execFileAsync("git", ["branch", "--track", "feature/fork", "fork/target"], { cwd: repoRoot });
      const result = await createWorkspaceFromBranch({ repoRoot, branchName: "feature/fork" });
      const { stdout } = await execFileAsync("git", ["rev-parse", "--abbrev-ref", "@{upstream}"], { cwd: result.path });
      expect(stdout.trim()).toBe("fork/target");
    });

    it("uses the registered slug for a local-only repository with no remote", async () => {
      await execFileAsync("git", [
        "-C",
        repoRoot,
        "remote",
        "remove",
        "origin",
      ]);
      await execFileAsync("git", [
        "-C",
        repoRoot,
        "branch",
        "feature/local-only",
      ]);

      const result = await createWorkspaceFromBranch({
        repoRoot,
        repoSlug: "local-repository",
        branchName: "feature/local-only",
      });

      // Workspace overrides are stored in zeros.db; creating one writes no settings file.
      expect(existsSync(path.join(result.path, ".zeros/settings.toml"))).toBe(false);
      expect(
        listWorkspaces().find(
          (workspace) => workspace.id === result.workspaceId,
        ),
      ).toMatchObject({
        repoSlug: "local-repository",
        branch: "feature/local-only",
        present: true,
      });
    });

    it("creates a workspace adopting an existing branch", async () => {
      // First create a branch directly in the root repo (simulating a
      // branch made by another tool).
      await execFileAsync("git", ["-C", repoRoot, "branch", "cursor/adopt-me"]);
      const result = await createWorkspaceFromBranch({
        repoRoot,
        branchName: "cursor/adopt-me",
        organizationId: null,
      });
      expect(result.workspaceId).toMatch(/^ws_[0-9a-f]{6}-/);
      expect(result.branch).toBe("cursor/adopt-me");
      // The seed lives in app-data now (not the worktree); listing detects us
      // via the registry below.
      expect(existsSync(path.join(result.path, ".zeros/settings.toml"))).toBe(
        false,
      );
      const seed = JSON.parse(
        await readFile(worktreeSeedPath(result.path), "utf8"),
      );
      expect(seed.branch).toBe("cursor/adopt-me");
      expect(seed).toMatchObject({
        organizationId: null,
        placement: "local",
      });
      expect(
        listWorkspaces().find(
          (workspace) => workspace.id === result.workspaceId,
        ),
      ).toMatchObject({
        organizationId: null,
        placement: "local",
      });
      // Listed via the cross-tool listing it should now appear as zeros.
      const branches = await listAllBranches({
        repoSlug: "acme-example",
        repoRoot,
      });
      const found = branches.find((b) => b.name === "cursor/adopt-me");
      expect(found?.origin).toBe("zeros"); // marker file flips ownership
    });

    it("single-flights concurrent opens of the same branch", async () => {
      await execFileAsync("git", [
        "-C",
        repoRoot,
        "branch",
        "feature/open-once",
      ]);
      const options = {
        repoRoot,
        branchName: "feature/open-once",
      };
      const first = createWorkspaceFromBranch(options);
      expect(
        getCreateWorkspaceFromBranchStatus({
          ...options,
          repoSlug: "acme-example",
        }),
      ).toMatchObject({
        active: true,
        operation: "create",
      });
      const second = createWorkspaceFromBranch({
        ...options,
        prNumber: 77,
        prUrl: "https://github.com/Acme/example/pull/77",
      });
      expect(second).toBe(first);

      const [a, b] = await Promise.all([first, second]);
      expect(b).toEqual(a);
      expect(
        getCreateWorkspaceFromBranchStatus({
          ...options,
          repoSlug: "acme-example",
        }),
      ).toMatchObject({
        active: false,
        operation: null,
        phase: null,
        workspace: { id: a.workspaceId, path: a.path },
      });
      expect(
        listWorkspaces().filter(
          (workspace) => workspace.branch === options.branchName,
        ),
      ).toHaveLength(1);
      expect(
        listWorkspaces().find(
          (workspace) => workspace.branch === options.branchName,
        ),
      ).toMatchObject({
        status: "in-review",
        prNumber: 77,
        prUrl: "https://github.com/Acme/example/pull/77",
      });
    });

    it("attaches an existing PR (prNumber/prUrl/status) when opening it", async () => {
      // Opening a PR by its head branch should link the PR so the Review tab
      // loads it (and a "Create draft PR" can't fire a duplicate that 422s).
      await execFileAsync("git", ["-C", repoRoot, "branch", "feature/with-pr"]);
      const result = await createWorkspaceFromBranch({
        repoRoot,
        branchName: "feature/with-pr",
        prNumber: 42,
        prUrl: "https://github.com/Acme/example/pull/42",
      });
      const ws = listWorkspaces().find((w) => w.id === result.workspaceId);
      expect(ws?.prNumber).toBe(42);
      expect(ws?.prUrl).toBe("https://github.com/Acme/example/pull/42");
      expect(ws?.status).toBe("in-review");
    });

    it("does not reuse an archived workspace path for a branch with the same sanitized name", async () => {
      await execFileAsync("git", [
        "-C",
        repoRoot,
        "branch",
        "feature/path-name",
      ]);
      await execFileAsync("git", [
        "-C",
        repoRoot,
        "branch",
        "feature-path-name",
      ]);
      const archivedOwner = await createWorkspaceFromBranch({
        repoRoot,
        branchName: "feature/path-name",
      });
      await archiveWorkspace({
        workspaceId: archivedOwner.workspaceId,
        stashUncommitted: true,
      });

      const next = await createWorkspaceFromBranch({
        repoRoot,
        branchName: "feature-path-name",
      });
      expect(next.path).toBe(`${archivedOwner.path}-2`);
      await archiveWorkspace({
        workspaceId: next.workspaceId,
        stashUncommitted: true,
      });
      await mkdir(archivedOwner.path, { recursive: true });
      await writeFile(path.join(archivedOwner.path, "FOREIGN.txt"), "keep\n");

      const restored = await restoreWorkspace(archivedOwner.workspaceId);
      expect(restored.path).toBe(`${archivedOwner.path}-3`);
      expect(
        await readFile(path.join(archivedOwner.path, "FOREIGN.txt"), "utf8"),
      ).toBe("keep\n");
    });

    it("seeds gitignored config files from the main checkout (files-to-copy parity)", async () => {
      // Isolate the user settings layer so the default .env* patterns apply.
      const userDir = path.join(workdir, "user-settings");
      await mkdir(userDir, { recursive: true });
      process.env.ZEROS_USER_SETTINGS_DIR = userDir;
      try {
        await writeFile(path.join(repoRoot, ".gitignore"), ".env*\n");
        await writeFile(path.join(repoRoot, ".env"), "root-secret\n");
        await execFileAsync("git", ["-C", repoRoot, "add", ".gitignore"]);
        await execFileAsync("git", [
          "-C",
          repoRoot,
          "commit",
          "-q",
          "-m",
          "ignore env",
        ]);
        await execFileAsync("git", [
          "-C",
          repoRoot,
          "branch",
          "feature/needs-env",
        ]);
        const result = await createWorkspaceFromBranch({
          repoRoot,
          branchName: "feature/needs-env",
        });
        // The from-branch worktree gets the main checkout's .env — a PR
        // workspace must not start without the user's configured seeds.
        expect(await readFile(path.join(result.path, ".env"), "utf8")).toBe(
          "root-secret\n",
        );
      } finally {
        delete process.env.ZEROS_USER_SETTINGS_DIR;
      }
    });

    it("does not clobber a file the branch itself committed at a seed path", async () => {
      const userDir = path.join(workdir, "user-settings2");
      await mkdir(userDir, { recursive: true });
      process.env.ZEROS_USER_SETTINGS_DIR = userDir;
      try {
        // The branch COMMITS a .env (bad practice, but it exists in the wild);
        // main's checkout has a DIFFERENT gitignored .env. The branch's own
        // committed file must win in its worktree.
        await execFileAsync("git", [
          "-C",
          repoRoot,
          "checkout",
          "-q",
          "-b",
          "feature/own-env",
        ]);
        await writeFile(path.join(repoRoot, ".env"), "branch-committed\n");
        await execFileAsync("git", ["-C", repoRoot, "add", "-f", ".env"]);
        await execFileAsync("git", [
          "-C",
          repoRoot,
          "commit",
          "-q",
          "-m",
          "commit env",
        ]);
        await execFileAsync("git", ["-C", repoRoot, "checkout", "-q", "main"]);
        await writeFile(path.join(repoRoot, ".gitignore"), ".env*\n");
        await writeFile(path.join(repoRoot, ".env"), "main-local\n");
        await execFileAsync("git", ["-C", repoRoot, "add", ".gitignore"]);
        await execFileAsync("git", [
          "-C",
          repoRoot,
          "commit",
          "-q",
          "-m",
          "ignore env",
        ]);
        const result = await createWorkspaceFromBranch({
          repoRoot,
          branchName: "feature/own-env",
        });
        expect(await readFile(path.join(result.path, ".env"), "utf8")).toBe(
          "branch-committed\n",
        );
      } finally {
        delete process.env.ZEROS_USER_SETTINGS_DIR;
      }
    });

    it("skips seeding when seedFiles:false (remote-client parity)", async () => {
      const userDir = path.join(workdir, "user-settings3");
      await mkdir(userDir, { recursive: true });
      process.env.ZEROS_USER_SETTINGS_DIR = userDir;
      try {
        await writeFile(path.join(repoRoot, ".gitignore"), ".env*\n");
        await writeFile(path.join(repoRoot, ".env"), "root-secret\n");
        await execFileAsync("git", ["-C", repoRoot, "add", ".gitignore"]);
        await execFileAsync("git", [
          "-C",
          repoRoot,
          "commit",
          "-q",
          "-m",
          "ignore env",
        ]);
        await execFileAsync("git", [
          "-C",
          repoRoot,
          "branch",
          "feature/remote-open",
        ]);
        const result = await createWorkspaceFromBranch({
          repoRoot,
          branchName: "feature/remote-open",
          seedFiles: false,
        });
        expect(existsSync(path.join(result.path, ".env"))).toBe(false);
      } finally {
        delete process.env.ZEROS_USER_SETTINGS_DIR;
      }
    });

    it("creates a workspace from a city-named branch", async () => {
      await execFileAsync("git", ["-C", repoRoot, "branch", "tokyo"]);
      const result = await createWorkspaceFromBranch({
        repoRoot,
        branchName: "tokyo",
        sourceTool: "conductor",
      });
      expect(result.branch).toBe("tokyo");
      // Seed is in app-data now (not the worktree); listing detects us via the
      // registry. Verify the seed exists there and no .zeros in the worktree.
      expect(existsSync(path.join(result.path, ".zeros/settings.toml"))).toBe(
        false,
      );
      const seed = JSON.parse(
        await readFile(worktreeSeedPath(result.path), "utf8"),
      );
      expect(seed.branch).toBe("tokyo");
    });

    it("throws BRANCH_IN_USE when the branch is already checked out elsewhere", async () => {
      const otherWt = path.join(workdir, "other");
      await execFileAsync("git", [
        "-C",
        repoRoot,
        "worktree",
        "add",
        "-b",
        "held-by-other",
        otherWt,
      ]);
      await expect(
        createWorkspaceFromBranch({
          repoRoot,
          branchName: "held-by-other",
        }),
      ).rejects.toMatchObject({ code: "BRANCH_IN_USE" });
    });

    it("rejects non-existent branches", async () => {
      await expect(
        createWorkspaceFromBranch({
          repoRoot,
          branchName: "does-not-exist",
        }),
      ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    });
  });

  describe("adoptExistingWorktree", () => {
    // A linked worktree created by another tool. Adoption is stamped durably;
    // location alone is never treated as ownership.
    async function addExternalWorktree(
      branch: string,
      dir: string,
    ): Promise<string> {
      await execFileAsync("git", [
        "-C",
        repoRoot,
        "worktree",
        "add",
        "-b",
        branch,
        dir,
      ]);
      return dir;
    }

    it("adopts an external worktree in place (DB row points at the real path)", async () => {
      const wt = await addExternalWorktree(
        "feature/ext",
        path.join(workdir, "ext-adopt"),
      );
      const res = await adoptExistingWorktree({
        repoRoot,
        worktreePath: wt,
        branchName: "feature/ext",
        repoSlug: "acme-example",
        organizationId: null,
      });
      expect(res.workspaceId).toMatch(/^ws_[0-9a-f]{6}-/);
      expect(res.branch).toBe("feature/ext");
      expect(res.path).toBe(wt);
      // The registered row points at the EXTERNAL path, status active.
      const row = listWorkspaces({}).find((w) => w.path === wt);
      expect(row).toBeDefined();
      expect(row?.status).toBe("in-progress");
      expect(row).toMatchObject({
        organizationId: null,
        placement: "local",
      });
      // Crash-recovery seed is written to app-data, NOT a .zeros/ in the worktree.
      expect(existsSync(path.join(wt, ".zeros"))).toBe(false);
      expect(existsSync(worktreeSeedPath(wt))).toBe(true);
      expect(
        JSON.parse(await readFile(worktreeSeedPath(wt), "utf8")),
      ).toMatchObject({
        organizationId: null,
        placement: "local",
      });
    });

    it("is idempotent and single-flighted on the worktree path", async () => {
      const wt = await addExternalWorktree(
        "feature/idem",
        path.join(workdir, "ext-idem"),
      );
      const opts = {
        repoRoot,
        worktreePath: wt,
        branchName: "feature/idem",
        repoSlug: "acme-example",
      };
      const first = adoptExistingWorktree(opts);
      const second = adoptExistingWorktree(opts);
      expect(second).toBe(first);
      const [a, concurrent] = await Promise.all([first, second]);
      expect(concurrent).toEqual(a);
      const b = await adoptExistingWorktree(opts);
      expect(b.workspaceId).toBe(a.workspaceId);
      // Exactly one row for that path — no duplicate insert on re-adopt.
      expect(listWorkspaces({}).filter((w) => w.path === wt)).toHaveLength(1);
    });

    it("refuses a second workspace for an already-adopted branch", async () => {
      const wt = await addExternalWorktree(
        "feature/dup",
        path.join(workdir, "ext-dup-a"),
      );
      await adoptExistingWorktree({
        repoRoot,
        worktreePath: wt,
        branchName: "feature/dup",
        repoSlug: "acme-example",
      });
      // A different (existing) path but the same branch → branch-collision guard.
      const other = path.join(workdir, "ext-dup-b");
      await mkdir(other, { recursive: true });
      await expect(
        adoptExistingWorktree({
          repoRoot,
          worktreePath: other,
          branchName: "feature/dup",
          repoSlug: "acme-example",
        }),
      ).rejects.toMatchObject({ code: "WORKSPACE_ALREADY_EXISTS" });
    });

    it("rejects a worktree path that no longer exists", async () => {
      await expect(
        adoptExistingWorktree({
          repoRoot,
          worktreePath: path.join(workdir, "does-not-exist"),
          branchName: "feature/ghost",
          repoSlug: "acme-example",
        }),
      ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    });

    it("rejects a stale adoption path that is not this repository's worktree", async () => {
      const unrelated = path.join(workdir, "unrelated-folder");
      await mkdir(unrelated, { recursive: true });
      await expect(
        adoptExistingWorktree({
          repoRoot,
          worktreePath: unrelated,
          branchName: "feature/stale",
          repoSlug: "acme-example",
        }),
      ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
      expect(listWorkspaces({}).some((w) => w.path === unrelated)).toBe(false);
    });

    it("rejects a stale picker branch after the external worktree changes", async () => {
      const wt = await addExternalWorktree(
        "feature/current",
        path.join(workdir, "ext-branch-changed"),
      );
      await expect(
        adoptExistingWorktree({
          repoRoot,
          worktreePath: wt,
          branchName: "feature/previous",
          repoSlug: "acme-example",
        }),
      ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
      expect(listWorkspaces({}).some((w) => w.path === wt)).toBe(false);
    });

    it("refuses to ARCHIVE an adopted worktree, leaving the folder intact", async () => {
      const wt = await addExternalWorktree(
        "feature/arch",
        path.join(workdir, "ext-arch"),
      );
      const res = await adoptExistingWorktree({
        repoRoot,
        worktreePath: wt,
        branchName: "feature/arch",
        repoSlug: "acme-example",
      });
      // The guard must fire BEFORE the stash+remove path that would delete the
      // user's external worktree.
      await expect(
        archiveWorkspace({
          workspaceId: res.workspaceId,
          stashUncommitted: true,
        }),
      ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
      expect(existsSync(wt)).toBe(true);
    });

    it("REMOVE drops the row but keeps the external folder + branch (the ~/qa/r1-wt guard)", async () => {
      const wt = await addExternalWorktree(
        "feature/keep",
        path.join(workdir, "ext-keep"),
      );
      // A user file in the adopted worktree must survive removal.
      await writeFile(path.join(wt, "user-file.txt"), "keep me\n");
      const res = await adoptExistingWorktree({
        repoRoot,
        worktreePath: wt,
        branchName: "feature/keep",
        repoSlug: "acme-example",
      });
      await deleteWorkspace({
        workspaceId: res.workspaceId,
        includeBranch: false,
      });
      // DB row gone…
      expect(listWorkspaces({}).find((w) => w.path === wt)).toBeUndefined();
      // …but the on-disk worktree, the user's file, and the branch all survive.
      expect(existsSync(wt)).toBe(true);
      expect(existsSync(path.join(wt, "user-file.txt"))).toBe(true);
      await expect(
        execFileAsync("git", [
          "-C",
          repoRoot,
          "show-ref",
          "--verify",
          "--quiet",
          "refs/heads/feature/keep",
        ]),
      ).resolves.toBeDefined();
    });

    it("keeps an adopted folder and branch even when another tool placed it under Zeros' root", async () => {
      const managedParent = path.join(worktreesRoot(), "foreign-owner");
      await mkdir(managedParent, { recursive: true });
      const wt = await addExternalWorktree(
        "feature/inside-managed-root",
        path.join(managedParent, "inside"),
      );
      await writeFile(path.join(wt, "FOREIGN.txt"), "keep\n");
      const adopted = await adoptExistingWorktree({
        repoRoot,
        worktreePath: wt,
        branchName: "feature/inside-managed-root",
        repoSlug: "acme-example",
      });

      await expect(
        archiveWorkspace({
          workspaceId: adopted.workspaceId,
          stashUncommitted: true,
        }),
      ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
      await deleteWorkspace({
        workspaceId: adopted.workspaceId,
        includeBranch: true,
      });

      expect(await readFile(path.join(wt, "FOREIGN.txt"), "utf8")).toBe(
        "keep\n",
      );
      await expect(
        execFileAsync("git", [
          "-C",
          repoRoot,
          "show-ref",
          "--verify",
          "refs/heads/feature/inside-managed-root",
        ]),
      ).resolves.toBeTruthy();
    });
  });
});
