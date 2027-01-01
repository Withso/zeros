// An operation that no start can finish must not be tried at every start forever, and giving up deletes nothing.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  archiveWorkspace, closeState, createWorkspace, deleteWorkspace, getWorkspace, listWorkspaces, reconcileInterruptedWorkspaceLifecycles,
  restoreWorkspace, setStateRootForTesting,
} from "..";
import { beginWorkspaceLifecycle, getWorkspaceById, getWorkspaceLifecycle, updateWorkspace, type WorkspaceLifecycleJournal } from "../state";
import { getWorkspaceRecoveryInfo } from "../worktree";

const run = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await run("git", args, { cwd })).stdout.trim();
const MISSING_SNAPSHOT = "0123456789012345678901234567890123456789";

describe("recovery that can't succeed", () => {
  let workdir: string, repoRoot: string;
  let logged: string[];

  beforeEach(async () => {
    workdir = await realpath(await mkdtemp(path.join(tmpdir(), "zeros-recovery-limit-")));
    repoRoot = path.join(workdir, "repo");
    setStateRootForTesting(path.join(workdir, "state"));
    const remote = path.join(workdir, "remote");
    await mkdir(repoRoot);
    await git(workdir, "init", "-q", "--bare", "-b", "main", remote);
    await git(repoRoot, "init", "-q", "-b", "main");
    await git(repoRoot, "remote", "add", "origin", remote);
    await git(repoRoot, "config", "user.email", "test@test");
    await git(repoRoot, "config", "user.name", "test");
    await writeFile(path.join(repoRoot, "README.md"), "# test\n");
    await git(repoRoot, "add", ".");
    await git(repoRoot, "commit", "-q", "-m", "init");
    await git(repoRoot, "push", "-q", "-u", "origin", "main");
    await git(repoRoot, "remote", "set-head", "origin", "main");
    logged = [];
    for (const level of ["error", "warn"] as const)
      vi.spyOn(console, level).mockImplementation((...args) => { if (String(args[0]).includes("lifecycle recovery")) logged.push(args.join(" ")); });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    closeState();
    setStateRootForTesting(null);
    await rm(workdir, { recursive: true, force: true }).catch(() => {});
  });

  const start = async () => {
    logged = [];
    return reconcileInterruptedWorkspaceLifecycles();
  };

  function interrupt(workspaceId: string, entry: Partial<WorkspaceLifecycleJournal> & Pick<WorkspaceLifecycleJournal, "operation">) {
    const row = getWorkspace(workspaceId);
    beginWorkspaceLifecycle({
      workspaceId, phase: "prepared", sourcePath: row.path, targetPath: row.path, sourceBranch: row.branch, targetBranch: row.branch,
      createFrom: null, archiveSnapshot: null, archivedHead: null, adaptations: [], payload: {}, includeBranch: false, startedAt: 1, ...entry,
    });
  }

  async function lostRestore() {
    const { workspaceId, path: folder } = await createWorkspace({ repoRoot });
    await writeFile(path.join(folder, "wip.txt"), "draft\n");
    await archiveWorkspace({ workspaceId, stashUncommitted: true });
    updateWorkspace(workspaceId, { archiveSnapshot: MISSING_SNAPSHOT });
    interrupt(workspaceId, { operation: "restore", archiveSnapshot: MISSING_SNAPSHOT });
    return workspaceId;
  }

  it("leaves a restore without its snapshot as an ordinary archived workspace after three starts", async () => {
    const workspaceId = await lostRestore();
    const before = getWorkspaceById(workspaceId);

    for (let failed = 1; failed < 3; failed++) {
      expect(await start()).toEqual({ recovered: 0, failed: 1 });
      expect(getWorkspaceLifecycle(workspaceId)).not.toBeNull();
    }
    expect(await start()).toEqual({ recovered: 0, failed: 0 });
    expect(logged).toEqual([expect.stringMatching(/recovery stopped for restore .* after 3 starts: The saved workspace snapshot is unavailable\./)]);

    expect(await start()).toEqual({ recovered: 0, failed: 0 });
    expect(logged).toEqual([]);
    expect(getWorkspaceLifecycle(workspaceId)).toBeNull();
    expect(getWorkspaceById(workspaceId)).toEqual(before);
    expect(listWorkspaces({ archived: true }).map(ws => ws.id)).toEqual([workspaceId]);

    // Restore says what is missing, and the workspace can be deleted again.
    await expect(restoreWorkspace(workspaceId)).rejects.toThrow("The saved workspace snapshot is unavailable.");
    expect(getWorkspaceLifecycle(workspaceId)).toBeNull();
    await deleteWorkspace({ workspaceId, includeBranch: false });
    expect(getWorkspaceById(workspaceId)).toBeNull();
  });

  it("returns a workspace whose folder is gone to its own recovery choices", async () => {
    const { workspaceId, path: folder } = await createWorkspace({ repoRoot });
    await rm(folder, { recursive: true });
    await git(repoRoot, "worktree", "prune");
    interrupt(workspaceId, { operation: "restore", archiveSnapshot: MISSING_SNAPSHOT, payload: { recoverMissing: true } });

    for (let i = 0; i < 4; i++) await start();

    expect(getWorkspaceLifecycle(workspaceId)).toBeNull();
    expect(getWorkspace(workspaceId)).toMatchObject({ archivedAt: null, present: false });
    expect(await getWorkspaceRecoveryInfo(workspaceId)).toMatchObject({ deletable: true });
  });

  it("stops rolling back a create it can't prove is its own, and keeps the folder", async () => {
    const { workspaceId, path: folder } = await createWorkspace({ repoRoot });
    await writeFile(path.join(folder, "notes.txt"), "mine\n");
    interrupt(workspaceId, { operation: "create", phase: "worktree-created", includeBranch: true });
    await rename(repoRoot, path.join(workdir, "elsewhere"));

    for (let i = 0; i < 2; i++) expect(await start()).toEqual({ recovered: 0, failed: 1 });
    expect(await start()).toEqual({ recovered: 0, failed: 0 });
    expect(logged).toEqual([expect.stringMatching(/recovery stopped for create .* after 3 starts/)]);
    expect(logged[0]).toContain(`${folder} was kept`);
    expect(logged[0]).not.toContain("restart Zeros");

    expect(await start()).toEqual({ recovered: 0, failed: 0 });
    expect(logged).toEqual([]);
    expect(await readFile(path.join(folder, "notes.txt"), "utf8")).toBe("mine\n");
    expect(getWorkspaceById(workspaceId)).not.toBeNull();
    expect(listWorkspaces().map(ws => ws.id)).not.toContain(workspaceId);
  });

  it("still finishes on the third start when the cause has gone by then", async () => {
    const { workspaceId } = await createWorkspace({ repoRoot });
    await archiveWorkspace({ workspaceId, stashUncommitted: true });
    interrupt(workspaceId, { operation: "restore", archiveSnapshot: getWorkspace(workspaceId).archiveSnapshot ?? null });
    const away = path.join(workdir, "unplugged");
    await rename(repoRoot, away);
    for (let i = 0; i < 2; i++) expect(await start()).toEqual({ recovered: 0, failed: 1 });
    await rename(away, repoRoot);

    expect(await start()).toEqual({ recovered: 1, failed: 0 });
    expect(getWorkspace(workspaceId)).toMatchObject({ archivedAt: null, present: true });
  });

  it("keeps a restored folder with its operation, so Restore can go on there", async () => {
    const { workspaceId, path: folder } = await createWorkspace({ repoRoot });
    await writeFile(path.join(folder, "wip.txt"), "draft\n");
    const saved = (await archiveWorkspace({ workspaceId, stashUncommitted: true })).archiveSnapshot;
    interrupt(workspaceId, { operation: "restore", phase: "worktree-created", archiveSnapshot: saved });
    const { branch } = getWorkspace(workspaceId);
    await git(repoRoot, "worktree", "add", "-q", folder, branch);
    const away = path.join(workdir, "unplugged");
    await rename(repoRoot, away);
    for (let i = 0; i < 4; i++) await start();
    await rename(away, repoRoot);

    expect(existsSync(folder)).toBe(true);
    expect(await start()).toEqual({ recovered: 0, failed: 0 });
    expect(await restoreWorkspace(workspaceId)).toMatchObject({ path: folder });
    expect(await readFile(path.join(folder, "wip.txt"), "utf8")).toBe("draft\n");
    expect(getWorkspaceLifecycle(workspaceId)).toBeNull();
  });

  it("doesn't hold back another workspace", async () => {
    const lost = await lostRestore();
    for (let i = 0; i < 3; i++) await start();
    const { workspaceId } = await createWorkspace({ repoRoot });
    interrupt(workspaceId, { operation: "create", phase: "work-applied", includeBranch: true });
    expect(await start()).toEqual({ recovered: 1, failed: 0 });
    expect(listWorkspaces({ archived: false }).map(ws => ws.id)).toEqual([workspaceId]);
    expect(getWorkspace(lost).archivedAt).not.toBeNull();
  });
});
