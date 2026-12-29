import { encodeCanvasFile } from "../../design/canvas-file";
import { useLegacyDesignStorage } from "../../design/__tests__/storage-fixtures";
import {
  commitDesignMetadata,
  designDocumentMetadataPath,
  readDesignDirectoryRegistry,
} from "../../design/metadata";
// Workspace lifecycle integration coverage. Sets up a real temp repo with a remote, creates
// workspaces, archives + restores, deletes — asserting both the
// on-disk state and the DB.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { promisify } from "node:util";
import {
  mkdtemp,
  mkdir,
  chmod,
  realpath,
  rm,
  writeFile,
  readFile,
  rename,
  stat,
  symlink,
} from "node:fs/promises";
import { existsSync, promises as fs } from "node:fs";
import * as setupHooks from "../setup-hooks";
import * as gitCommands from "../git-exec";
import * as github from "../github";
import { GitError } from "../errors";
import * as contextArchive from "../../files/archived-contexts";
import { opSettingsRead, opSettingsWrite } from "../../settings/ops";
import { ensureLocalSettingsIgnored } from "../../settings/personal-repo";
import {
  backupWorkspaceSettings,
  workspaceSettingsBackupPath,
} from "../../settings/workspace-settings-backup";
import { readSettingsLayer, writeSettingsLayer } from "../../settings/store";
import { worktreeSeedPath } from "../../db/paths";
import { tmpdir } from "node:os";
import path from "node:path";
import { ensureContextGraph } from "../../files/context-graph";
import { setWorkspaceLinkResolver } from "../../env/workspace-identity";

import {
  archiveWorkspace,
  buildSetupCommandEnv,
  closeState,
  commit,
  createWorkspace,
  diff,
  prepareWorkspaceCreate,
  push,
  getWorkspaceLifecycleStatus,
  reconcileInterruptedWorkspaceLifecycles,
  deleteWorkspace,
  enterDesignMode,
  exitDesignMode,
  reconcileDesignModeTransition,
  renameDesignDirectory,
  getWorkingDirectories,
  getWorkspace,
  hasWorkspaceChanges,
  initRepoInPlace,
  listWorkspaces,
  restoreWorkspace,
  setStateRootForTesting,
  setWorkingDirectories,
  stagePaths,
  status,
  worktreesRoot,
  designWorktreesRoot,
  migrateWorktreesToNewRoot,
} from "..";
import { workspacePushEnvironment } from "../workspace-push-default";
import { adoptExistingWorktree, createWorkspaceFromBranch } from "../cross-tool";
import { listProjects, projectForRoot, removeRepoByRoot, upsertRepoByRoot } from "../../db/projects";
import { openZerosDb } from "../../db/database";
import { upsertChatMessage, windowChatMessages } from "../../db/messages";
import {
  upsertChat,
  getChat,
  rebindChatsFolder,
  type ChatRow,
} from "../../db/chats";
import {
  beginWorkspaceLifecycle,
  deleteWorkspaceRow,
  finishWorkspaceLifecycle,
  getWorkspaceLifecycle,
  getWorkspaceByBranch,
  getWorkspaceMeta,
  insertWorkspace,
  setWorkspaceMeta,
  updateWorkspace,
  updateWorkspaceLifecycleDetails,
  updateWorkspaceLifecyclePhase,
} from "../state";
import { DESIGN_MODE_TRANSITION_META_KEY } from "../design-mode";
import { withWorkspaceGitMutation } from "../mutation-lock";
import {
  pruneOrphanArchiveSnapshots,
  reconnectRepository,
  restoreWorkspaceContext,
  repositoryRemovalWorkspaces,
  recoverMissingWorkspace,
  getWorkspaceRecoveryInfo,
  locateWorkspaceFolder,
  deleteWorkspaceSnapshot,
  pruneOrphanWorkspaceBranchOwnershipRefs,
  resolveNewBranchPrefix,
} from "../worktree";
import {
  archiveSnapshotRef,
  applyArchiveSnapshotOntoCurrent,
  restoreWorktreeFromSnapshot,
  snapshotWorkingTree,
} from "../turns-git";
import {
  designDirectoryNameFor,
  primeDesignDirectoryName,
} from "../../design/directory-registry";

const execFileAsync = promisify(execFile);

// Set up a working repo with a real LOCAL bare repo as `origin`, so the
// `git fetch` on the worktree-create path works offline (createWorkspace now
// bases new worktrees on `origin/<default>` after a fetch). We push `main` and
// record `origin/HEAD` (like a clone) so default-branch detection is
// deterministic across git versions. The repoSlug derives from the bare path —
// stable within a run; tests that need it read it off the workspace row.
async function initRepo(repoRoot: string, bareRemote: string): Promise<void> {
  await mkdir(repoRoot, { recursive: true });
  await execFileAsync("git", ["init", "-q", "-b", "main"], { cwd: repoRoot });
  await execFileAsync("git", [
    "init",
    "-q",
    "--bare",
    "-b",
    "main",
    bareRemote,
  ]);
  await execFileAsync("git", ["remote", "add", "origin", bareRemote], {
    cwd: repoRoot,
  });
  // Required for `git commit` to work without global config.
  await execFileAsync("git", ["config", "user.email", "test@test"], {
    cwd: repoRoot,
  });
  await execFileAsync("git", ["config", "user.name", "test"], {
    cwd: repoRoot,
  });
  await writeFile(path.join(repoRoot, "README.md"), "# test\n");
  await execFileAsync("git", ["add", "."], { cwd: repoRoot });
  await execFileAsync("git", ["commit", "-q", "-m", "init"], { cwd: repoRoot });
  await execFileAsync("git", ["push", "-q", "-u", "origin", "main"], {
    cwd: repoRoot,
  });
  await execFileAsync("git", ["remote", "set-head", "origin", "main"], {
    cwd: repoRoot,
  });
}

describe("worktree lifecycle (integration)", () => {
  let workdir: string;
  let repoRoot: string;
  let stateRoot: string;

  beforeEach(async () => {
    // macOS exposes its temp root as /var/folders while Git reports the same
    // paths through the canonical /private/var/folders spelling. Derive every
    // fixture path from the real root so porcelain assertions remain exact
    // even after a tested worktree folder has been removed.
    workdir = await realpath(
      await mkdtemp(path.join(tmpdir(), "zeros-wt-test-")),
    );
    repoRoot = path.join(workdir, "repo");
    stateRoot = path.join(workdir, "state");
    setStateRootForTesting(stateRoot);
    await initRepo(repoRoot, path.join(workdir, "remote"));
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

  it("distinguishes a missing volume from a missing checkout, without touching cloud rows", async () => {
    const a = await createWorkspace({ repoRoot });
    const offline = "/Volumes/Backup/repo";
    const db = openZerosDb();
    db.prepare("UPDATE workspaces SET repo_root = ? WHERE id = ?").run(offline, a.workspaceId);
    expect(await getWorkspaceRecoveryInfo(a.workspaceId)).toMatchObject({ action: "repository", disk: "Backup" });
    db.prepare("UPDATE workspaces SET placement = 'cloud', organization_id = 'org' WHERE id = ?").run(a.workspaceId);
    expect(await getWorkspaceRecoveryInfo(a.workspaceId)).toMatchObject({ action: "none", deletable: false });
  });

  it("keeps a repository on a disconnected disk at startup, even without a native registration", async () => {
    const { WorkspaceService } = await import("../../workspace/service");
    const service = new WorkspaceService(repoRoot);
    const offline = path.join(workdir, "Backup", "api");
    upsertRepoByRoot({ repoRoot, repoSlug: "api" });
    openZerosDb().exec("UPDATE repos SET added_at = 1");
    const projects = [{ repoRoot: offline, repoSlug: "api" }, { repoRoot, repoSlug: "api" }];
    expect(await service.handle("project.bulkUpsert", { projects })).toMatchObject({ skippedRoots: [] });
    closeState();
    expect(projectForRoot(offline)?.repoSlug).toBe("api");
    expect(projectForRoot(repoRoot)?.repoSlug).toBe("api");
  });

  it.each(["remove", "choose"])("can %s the offline clone without touching the original", async action => {
    const disk = path.join(workdir, "disk"), moved = path.join(workdir, "moved");
    await execFileAsync("git", ["clone", "-q", repoRoot, disk]);
    upsertRepoByRoot({ repoRoot, repoSlug: "api" });
    openZerosDb().exec("UPDATE repos SET added_at = 1");
    upsertRepoByRoot({ repoRoot: disk, repoSlug: "api" });
    const first = await createWorkspace({ repoRoot });
    const second = await createWorkspace({ repoRoot: disk });
    await writeFile(path.join(first.path, "local"), "keep");
    await writeFile(path.join(second.path, "other"), "also keep");
    openZerosDb().exec("UPDATE repos SET repo_slug = 'api'; UPDATE workspaces SET repo_slug = 'api'");
    await rename(disk, moved);
    closeState();
    expect(listProjects([]).map(p => p.repoSlug)).toEqual(["api", "api-2"]);
    const before = getWorkspace(first.workspaceId);
    if (action === "remove") {
      expect(await repositoryRemovalWorkspaces(disk)).toBeNull();
      removeRepoByRoot(disk);
      closeState();
      expect(listProjects(listWorkspaces()).map(p => p.repoRoot)).toEqual([repoRoot]);
    } else {
      const choose = (folder: string) => reconnectRepository(second.workspaceId, folder, () => false);
      expect(await choose(repoRoot)).toMatchObject({ status: "different" });
      expect(await choose(moved)).toMatchObject({ status: "repaired" });
      expect(getWorkspace(second.workspaceId)).toMatchObject({ repoRoot: moved, repoSlug: "api-2", present: true });
    }
    expect(getWorkspace(first.workspaceId)).toEqual(before);
    expect(await readFile(path.join(first.path, "local"), "utf8")).toBe("keep");
    expect(await readFile(path.join(second.path, "other"), "utf8")).toBe("also keep");
  });

  it("repairs only pointers to the moved repository, including outside worktrees, by atomic replacement", async () => {
    const a = await createWorkspace({ repoRoot });
    const external = path.join(workdir, "external"), foreign = path.join(workdir, "foreign");
    await execFileAsync("git", ["-C", repoRoot, "worktree", "add", external, "-b", "external"]);
    await execFileAsync("git", ["clone", "-q", repoRoot, foreign]);
    const elsewhere = path.join(workdir, "elsewhere");
    await execFileAsync("git", ["-C", foreign, "worktree", "add", elsewhere, "-b", "elsewhere"]);
    const stale = path.join(repoRoot, ".git", "worktrees", "elsewhere");
    await mkdir(stale);
    const untouched = path.join(elsewhere, ".git");
    const original = await readFile(untouched, "utf8");
    await writeFile(path.join(stale, "gitdir"), untouched);
    await writeFile(path.join(stale, "commondir"), "../..");
    await writeFile(path.join(stale, "HEAD"), "ref: refs/heads/main\n");
    const moved = path.join(workdir, "new");
    await rename(repoRoot, moved);
    const file = path.join(a.path, ".git");
    const before = await stat(file);
    expect(await reconnectRepository(a.workspaceId, moved, () => false)).toMatchObject({ status: "repaired" });
    expect.soft(await readFile(untouched, "utf8")).toBe(original);
    expect(await readFile(path.join(external, ".git"), "utf8")).toContain(moved);
    expect((await stat(file)).ino).not.toBe(before.ino);
  });

  it("finishes a moved repository with empty and partial pointers only when the back links agree", async () => {
    const a = await createWorkspace({ repoRoot }), b = await createWorkspace({ repoRoot });
    const moved = path.join(workdir, "new");
    await rename(repoRoot, moved);
    const file = path.join(b.path, ".git");
    await writeFile(path.join(a.path, ".git"), "");
    await writeFile(file, "gitdir: /unrelated/.git/worktrees/foreign");
    const choose = () => reconnectRepository(a.workspaceId, moved, () => false);
    expect(await choose()).toMatchObject({ status: "different" });
    expect(await readFile(path.join(a.path, ".git"), "utf8")).toBe("");
    await writeFile(file, "gitdir: " + moved + "/.git/worktr");
    expect(await choose()).toMatchObject({ status: "repaired", count: 2 });
    for (const ws of [a, b]) expect(getWorkspace(ws.workspaceId).present).toBe(true);
  });

  it("does not mistake a valid Git directory for a partial pointer to the moved repository", async () => {
    const a = await createWorkspace({ repoRoot });
    const other = path.join(workdir, "other"), moved = other + "-folder";
    await execFileAsync("git", ["init", "-q", "--bare", other]);
    await rename(repoRoot, moved);
    const file = path.join(a.path, ".git");
    await writeFile(file, `gitdir: ${other}`);
    expect(await reconnectRepository(a.workspaceId, moved, () => false)).toMatchObject({ status: "different" });
    expect(await readFile(file, "utf8")).toBe(`gitdir: ${other}`);
  });

  it("repairs a workspace whose disk returns after its repository was moved", async () => {
    const a = await createWorkspace({ repoRoot }), b = await createWorkspace({ repoRoot });
    const moved = path.join(workdir, "new"), away = path.join(workdir, "offline");
    await rename(b.path, away);
    await rename(repoRoot, moved);
    expect(await reconnectRepository(a.workspaceId, moved, () => false)).toMatchObject({ status: "repaired", count: 1 });
    await rename(away, b.path);
    expect(await getWorkspaceRecoveryInfo(b.workspaceId)).toMatchObject({ action: "repository" });
    expect(await reconnectRepository(b.workspaceId, moved, () => false)).toMatchObject({ status: "repaired", count: 1 });
    expect(getWorkspace(b.workspaceId)).toMatchObject({ repoRoot: moved, present: true });
    expect(projectForRoot(moved)).not.toBeNull();
  });

  it("moves settings into an empty re-added repository and leaves a single project on restart", async () => {
    const a = await createWorkspace({ repoRoot });
    upsertRepoByRoot({ repoRoot });
    await execFileAsync("git", ["-C", repoRoot, "remote", "remove", "origin"]);
    opSettingsWrite("repo-local", { workspaces: { path: workdir } }, repoRoot);
    const moved = path.join(workdir, "new");
    await rename(repoRoot, moved);
    upsertRepoByRoot({ repoRoot: moved, name: "Added", repoSlug: "new" });
    expect(await reconnectRepository(a.workspaceId, moved, () => false)).toMatchObject({ status: "repaired" });
    closeState();
    const { WorkspaceService } = await import("../../workspace/service");
    const service = new WorkspaceService(moved);
    await service.handle("project.bulkUpsert", { projects: [{ repoRoot }, { repoRoot: moved, name: "Added" }] });
    expect(await service.handle("project.list", {})).toMatchObject({ projects: [{ repoRoot: moved, name: "Added" }] });
    expect(readSettingsLayer({ layer: "repo-local", repoRoot: moved }).doc.workspaces).toMatchObject({ path: workdir });
  });

  it("shares a repeated repair before resolving the path and ignores agents in another clone", async () => {
    const a = await createWorkspace({ repoRoot });
    const clone = path.join(workdir, "clone"), moved = path.join(workdir, "new");
    await execFileAsync("git", ["clone", "-q", repoRoot, clone]);
    const other = await createWorkspace({ repoRoot: clone });
    await rename(repoRoot, moved);
    const busy = vi.fn((id: string) => id === other.workspaceId);
    expect.soft(await reconnectRepository(a.workspaceId, clone, busy)).toMatchObject({ status: "different" });
    expect.soft(busy).not.toHaveBeenCalledWith(other.workspaceId);
    const choose = () => reconnectRepository(a.workspaceId, moved, busy);
    const first = choose(), second = choose();
    expect.soft(second).toBe(first);
    expect(await first).toMatchObject({ status: "repaired" });
    expect(await second).toEqual(await first);
  });

  it("repairs a moved repository before its first commit", async () => {
    const empty = path.join(workdir, "empty"), moved = path.join(workdir, "new");
    const remote = path.join(workdir, "empty.git");
    await execFileAsync("git", ["init", "--bare", "--initial-branch=main", remote]);
    await execFileAsync("git", ["clone", "--", remote, empty]);
    const a = await createWorkspace({ repoRoot: empty });
    await rename(empty, moved);
    expect(await reconnectRepository(a.workspaceId, moved, () => false)).toMatchObject({ status: "repaired" });
    expect(getWorkspace(a.workspaceId)).toMatchObject({ repoRoot: moved, present: true });
  });

  it("can choose the folder after re-adding a moved repository in either direction", async () => {
    const moved = path.join(workdir, "moved");
    upsertRepoByRoot({ repoRoot, repoSlug: "api" });
    const live = await createWorkspace({ repoRoot });
    for (const [from, to, slug] of [[repoRoot, moved, "api-2"], [moved, repoRoot, "api"]]) {
      await rename(from, to);
      upsertRepoByRoot({ repoRoot: to, repoSlug: "api" });
      expect(projectForRoot(to)?.repoSlug).toBe(slug);
      expect(await reconnectRepository(live.workspaceId, to, () => false)).toMatchObject({ status: "repaired" });
      expect(getWorkspace(live.workspaceId)).toMatchObject({ repoRoot: to, repoSlug: slug, present: true });
    }
  });

  it.each(["restore", "move"])("handles a stale index reservation during %s", async action => {
    const a = await createWorkspace({ repoRoot, repoSlug: "first" });
    const other = await createWorkspace({ repoRoot });
    if (action === "restore") await archiveWorkspace({ workspaceId: a.workspaceId, stashUncommitted: true });
    const to = action === "restore" ? repoRoot : path.join(workdir, "moved");
    if (action === "move") await rename(repoRoot, to);
    upsertRepoByRoot({ repoRoot: to, repoSlug: "second" });
    openZerosDb().prepare("UPDATE workspaces SET repo_root = ?, repo_slug = 'second', branch = ? WHERE id = ?")
      .run(path.join(workdir, "other"), a.branch, other.workspaceId);
    await expect(action === "restore" ? restoreWorkspace(a.workspaceId) : reconnectRepository(a.workspaceId, to, () => false))
      .rejects.toMatchObject({ code: "WORKSPACE_ALREADY_EXISTS" });
    expect(getWorkspace(a.workspaceId).repoSlug).toBe("first");
  });

  it("refuses two live claims before repairing any Git pointer", async () => {
    upsertRepoByRoot({ repoRoot, repoSlug: "api" });
    const original = await createWorkspace({ repoRoot });
    const sibling = await createWorkspace({ repoRoot });
    const pointers = () => Promise.all([original, sibling].map(ws => readFile(path.join(ws.path, ".git"), "utf8")));
    const before = await pointers();
    await execFileAsync("git", ["-C", original.path, "switch", "-c", "switched"]);
    const moved = path.join(workdir, "moved");
    await rename(repoRoot, moved);
    upsertRepoByRoot({ repoRoot: moved, repoSlug: "api" });
    await createWorkspaceFromBranch({ repoRoot: moved, branchName: original.branch });
    await expect(reconnectRepository(original.workspaceId, moved, () => false))
      .rejects.toMatchObject({ code: "WORKSPACE_ALREADY_EXISTS" });
    expect(await pointers()).toEqual(before);
    expect(getWorkspace(original.workspaceId).repoRoot).toBe(repoRoot);
  });

  it("restores the first of two archives of the same branch after a move", async () => {
    const live = await createWorkspace({ repoRoot, repoSlug: "before" });
    const a = await createWorkspace({ repoRoot });
    await archiveWorkspace({ workspaceId: a.workspaceId, stashUncommitted: true });
    const moved = path.join(workdir, "moved");
    await rename(repoRoot, moved);
    upsertRepoByRoot({ repoRoot: moved, repoSlug: "after" });
    const b = await createWorkspace({ repoRoot: moved });
    await archiveWorkspace({ workspaceId: b.workspaceId, stashUncommitted: true });
    updateWorkspace(b.workspaceId, { branch: a.branch });
    expect(await reconnectRepository(live.workspaceId, moved, () => false)).toMatchObject({ status: "repaired" });
    await restoreWorkspace(a.workspaceId);
    expect(getWorkspace(a.workspaceId).branch).toBe(a.branch + "-restored");
    expect(getWorkspace(b.workspaceId).archivedAt).not.toBeNull();
    await restoreWorkspace(b.workspaceId);
    expect(getWorkspace(b.workspaceId).branch).toBe(a.branch);
  });

  it("restores a moved archive on a free branch when the destination has a live copy", async () => {
    const original = await createWorkspace({ repoRoot, repoSlug: "before" });
    const saved = await createWorkspace({ repoRoot, repoSlug: "before" });
    await archiveWorkspace({ workspaceId: saved.workspaceId, stashUncommitted: true });
    const moved = path.join(workdir, "moved");
    await rename(repoRoot, moved);
    upsertRepoByRoot({ repoRoot: moved, repoSlug: "after" });
    const live = await createWorkspace({ repoRoot: moved, repoSlug: "after" });
    updateWorkspace(saved.workspaceId, { branch: live.branch });
    expect(await reconnectRepository(original.workspaceId, moved, () => false)).toMatchObject({ status: "repaired" });
    closeState();
    expect(listWorkspaces({ repoSlug: "after", archived: true })).toMatchObject([{ id: saved.workspaceId }]);
    await restoreWorkspace(saved.workspaceId);
    expect(getWorkspace(saved.workspaceId)).toMatchObject({ branch: live.branch + "-restored", repoSlug: "after" });
    expect(getWorkspaceByBranch(moved, live.branch)?.id).toBe(live.workspaceId);
  });

  it.each(["restore", "delete"])("can %s a destination archive after moving a live branch onto it", async action => {
    const live = await createWorkspace({ repoRoot, repoSlug: "before" });
    const moved = path.join(workdir, "moved");
    await rename(repoRoot, moved);
    upsertRepoByRoot({ repoRoot: moved, repoSlug: "after" });
    const saved = await createWorkspace({ repoRoot: moved, repoSlug: "after" });
    await archiveWorkspace({ workspaceId: saved.workspaceId, stashUncommitted: true });
    updateWorkspace(saved.workspaceId, { branch: live.branch });
    expect(await reconnectRepository(live.workspaceId, moved, () => false)).toMatchObject({ status: "repaired" });
    closeState();
    expect(getWorkspaceByBranch(moved, live.branch)?.id).toBe(live.workspaceId);
    expect(getWorkspace(saved.workspaceId).archivedAt).not.toBeNull();
    expect(listWorkspaces({ repoSlug: "after", archived: true })).toMatchObject([{ id: saved.workspaceId }]);
    if (action === "restore") {
      await restoreWorkspace(saved.workspaceId);
      expect(getWorkspace(saved.workspaceId)).toMatchObject({ branch: live.branch + "-restored", repoSlug: "after" });
    } else await deleteWorkspace({ workspaceId: saved.workspaceId, includeBranch: true });
    expect(getWorkspace(live.workspaceId)).toMatchObject({ repoSlug: "after", branch: live.branch, present: true });
  });

  it("brings archived notes back after the repository moves and the engine restarts", async () => {
    const live = await createWorkspace({ repoRoot });
    const saved = await createWorkspace({ repoRoot });
    await mkdir(path.join(saved.path, ".context"));
    await writeFile(path.join(saved.path, ".context", "notes.md"), "keep me");
    await archiveWorkspace({ workspaceId: saved.workspaceId, stashUncommitted: true });
    const visible = path.join(stateRoot, "archived-contexts",
      contextArchive.archivedContextSegment(getWorkspace(saved.workspaceId).repoSlug), path.basename(saved.path));
    // A note only in the archive proves the lookup worked independently of Git's snapshot.
    await writeFile(path.join(visible, "later.md"), "also keep me");
    const moved = path.join(workdir, "moved");
    await rename(repoRoot, moved);
    expect(await reconnectRepository(live.workspaceId, moved, () => false)).toMatchObject({ status: "repaired" });
    closeState();
    const restored = await restoreWorkspace(saved.workspaceId);
    await restoreWorkspaceContext(saved.workspaceId);
    expect(await readFile(path.join(restored.path, ".context", "notes.md"), "utf8")).toBe("keep me");
    expect(await readFile(path.join(restored.path, ".context", "later.md"), "utf8")).toBe("also keep me");
    expect(existsSync(visible)).toBe(false);
  });

  it("reconnects a moved repository after Git succeeds and SQLite fails, even after startup", async () => {
    const { WorkspaceService } = await import("../../workspace/service");
    const service = new WorkspaceService(repoRoot);
    upsertRepoByRoot({ repoRoot, name: "Personal" });
    const canonicalId = projectForRoot(repoRoot)!.canonicalId;
    const a = await createWorkspace({ repoRoot });
    const b = await createWorkspace({ repoRoot });
    const archived = await createWorkspace({ repoRoot });
    await archiveWorkspace({ workspaceId: archived.workspaceId, stashUncommitted: true });
    const nested = path.join(repoRoot, "nested");
    upsertRepoByRoot({ repoRoot: nested });
    const dirty = path.join(b.path, "draft.txt");
    await writeFile(dirty, "keep");
    for (const [id, folder] of [["moved", path.join(repoRoot, "src")], ["nested", nested], ["linked", a.path]]) upsertChat({
      id, folder, agentId: "codex", agentName: "Codex",
      model: null, effort: "", permissionMode: "default", lastModeId: null, prePlanModeId: null,
      fast: false, additionalDirectories: [], title: "Keep", createdAt: 1, updatedAt: 1,
      sessionId: null, pinned: false, archived: false, sourceChatId: null, kind: "chat",
    });
    opSettingsWrite("repo-local", { workspaces: { path: workdir } }, repoRoot);
    const moved = path.join(workdir, "renamed");
    const alias = path.join(workdir, "alias");
    await rename(repoRoot, moved);
    await symlink(moved, alias);
    const retry = () => service.handle("workspace.reconnectRepository", { workspaceId: a.workspaceId, path: alias });
    expect(await getWorkspaceRecoveryInfo(a.workspaceId)).toMatchObject({ action: "repository" });
    openZerosDb().exec(`CREATE TEMP TRIGGER interrupt BEFORE UPDATE OF repo_root ON workspaces
      BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
    await expect(retry()).rejects.toThrow("interrupted");
    openZerosDb().exec("DROP TRIGGER interrupt");
    expect(await readFile(path.join(a.path, ".git"), "utf8")).toContain(moved);
    expect(getChat("moved")?.folder).toBe(path.join(repoRoot, "src"));
    closeState();
    const { importLocalSettingsAtBoot } = await import("../../settings/local-layers");
    const { seedFromDisk } = await import("../state");
    importLocalSettingsAtBoot();
    await reconcileInterruptedWorkspaceLifecycles();
    await migrateWorktreesToNewRoot();
    expect(seedFromDisk().inserted).toBe(0);
    expect(getWorkspace(a.workspaceId)).toMatchObject({ present: false, repoRoot });
    expect(await getWorkspaceRecoveryInfo(a.workspaceId)).toMatchObject({ action: "repository" });
    expect(await retry()).toMatchObject({ status: "repaired", count: 2, project: { repoRoot: moved, name: "Personal", canonicalId } });
    for (const ws of [a, b]) expect(getWorkspace(ws.workspaceId)).toMatchObject({ present: true, repoRoot: moved });
    expect(getWorkspace(archived.workspaceId)).toMatchObject({ repoRoot: moved, present: false });
    expect(getChat("moved")?.folder).toBe(path.join(moved, "src"));
    expect(getChat("nested")?.folder).toBe(nested);
    expect(getChat("linked")?.folder).toBe(a.path);
    expect(readSettingsLayer({ layer: "repo-local", repoRoot: moved }).doc.workspaces).toMatchObject({ path: workdir });
    expect(await readFile(dirty, "utf8")).toBe("keep");
    expect(await service.handle("project.bulkUpsert", { projects: [{ repoRoot, canonicalId }] })).toMatchObject({ skippedRoots: [repoRoot] });
    expect(listWorkspaces().some(ws => ws.repoRoot === repoRoot)).toBe(false);
  });

  it("refuses a moved repository during a create before it has a workspace row", async () => {
    const { WorkspaceService } = await import("../../workspace/service");
    const service = new WorkspaceService(repoRoot);
    const a = await createWorkspace({ repoRoot });
    const moved = path.join(workdir, "new");
    await rename(repoRoot, moved);
    const repo = await import("../repo");
    let release!: (valid: boolean) => void;
    const waiting = new Promise<boolean>(resolve => { release = resolve; });
    const probe = vi.spyOn(repo, "isRepo").mockReturnValueOnce(waiting);
    const creating = createWorkspace({ repoRoot: moved }).catch(() => null);
    try {
      await expect(service.handle("workspace.reconnectRepository", {
        workspaceId: a.workspaceId, path: moved,
      })).rejects.toThrow("lifecycle");
      expect(await readFile(path.join(a.path, ".git"), "utf8")).toContain(repoRoot);
    } finally {
      release(false);
      await creating;
      probe.mockRestore();
    }
  });

  it("reconnects a moved repository only after every registration matches and every agent stops", async () => {
    const { WorkspaceService } = await import("../../workspace/service");
    const service = new WorkspaceService(repoRoot);
    const a = await createWorkspace({ repoRoot });
    const b = await createWorkspace({ repoRoot });
    const clone = path.join(workdir, "clone");
    writeSettingsLayer({ layer: "workspace-local", checkout: repoRoot }, { git: { base_branch: "personal" } });
    opSettingsWrite("repo-local", { workspaces: { path: stateRoot } }, repoRoot);
    await execFileAsync("git", ["clone", "-q", repoRoot, clone]);
    const moved = path.join(workdir, "renamed");
    await rename(repoRoot, moved);
    upsertRepoByRoot({ repoRoot: moved, repoSlug: "added", name: "Already added" });
    opSettingsWrite("repo-local", { workspaces: { path: workdir } }, moved);
    const choose = (folder = moved) => service.handle("workspace.reconnectRepository", { workspaceId: a.workspaceId, path: folder });
    expect(await choose(clone)).toMatchObject({ status: "different" });
    beginWorkspaceLifecycle({
      workspaceId: b.workspaceId, operation: "archive", phase: "prepared", sourcePath: b.path,
      targetPath: null, sourceBranch: b.branch, targetBranch: null, createFrom: null,
      archiveSnapshot: null, archivedHead: null, adaptations: [], payload: {}, includeBranch: false, startedAt: Date.now(),
    });
    await expect(choose()).rejects.toThrow("lifecycle");
    finishWorkspaceLifecycle(b.workspaceId, {});
    const gitFile = path.join(b.path, ".git");
    const pointer = await readFile(gitFile, "utf8");
    const admin = pointer.trim().slice("gitdir: ".length).replace(repoRoot, moved);
    await writeFile(gitFile, pointer.replace(repoRoot, clone));
    expect(await choose()).toMatchObject({ status: "different" });
    await writeFile(gitFile, pointer);
    const back = path.join(admin, "gitdir");
    const original = await readFile(back, "utf8");
    await writeFile(back, path.join(a.path, ".git"));
    expect(await choose()).toMatchObject({ status: "different" });
    await writeFile(back, original);
    const head = path.join(admin, "HEAD");
    const branch = await readFile(head, "utf8");
    await rm(head);
    expect(await choose()).toMatchObject({ status: "different" });
    await writeFile(head, "f".repeat(40) + "\n");
    expect(await choose()).toMatchObject({ status: "different" });
    await writeFile(head, branch);
    service.setAgentsAtWork(id => id === b.workspaceId);
    expect(await choose()).toMatchObject({ status: "working", workspace: { id: b.workspaceId, branch: b.branch } });
    expect(await readFile(path.join(a.path, ".git"), "utf8")).toContain(repoRoot);
    expect(await readFile(gitFile, "utf8")).toBe(pointer);
    service.setAgentsAtWork(() => false);
    await writeFile(gitFile, pointer.replace(repoRoot, moved));
    const paused: string[][] = [];
    service.setDesignTerritoryTransitioner(async (targets, run) => {
      paused.push(targets.map(target => target.workspaceId).sort());
      return run();
    });
    const [first, second] = await Promise.all([choose(), choose()]);
    expect(paused).toEqual([[a.workspaceId, b.workspaceId].sort()]);
    expect(first).toMatchObject({ status: "repaired", count: 2, project: { name: "Already added" } });
    expect(second).toEqual(first);
    expect(getWorkspace(b.workspaceId)).toMatchObject({ repoRoot: moved, repoSlug: "added" });
    expect(readSettingsLayer({ layer: "workspace-local", checkout: moved }).doc.git).toMatchObject({ base_branch: "personal" });
    expect(readSettingsLayer({ layer: "repo-local", repoRoot: moved }).doc.workspaces).toMatchObject({ path: workdir });
  });

  it("uses the personal workspaces path only for new worktrees and restores them there", async () => {
    const old = await createWorkspace({ repoRoot });
    const custom = path.join(workdir, "My Worktrees");
    await mkdir(custom);
    opSettingsWrite("repo-local", { workspaces: { path: custom } }, repoRoot);
    const created = await createWorkspace({ repoRoot });
    expect(path.dirname(created.path)).toBe(custom);
    expect(getWorkspace(old.workspaceId).path).toBe(old.path);
    await archiveWorkspace({ workspaceId: created.workspaceId, stashUncommitted: true });
    await restoreWorkspace(created.workspaceId);
    expect(existsSync(created.path)).toBe(true);
    expect(() => opSettingsWrite("repo-local", { workspaces: { path: created.path } }, repoRoot)).toThrow();
    expect(() => opSettingsWrite("repo-local", { workspaces: { path: repoRoot } }, repoRoot)).toThrow();
    expect(() => opSettingsWrite("repo-local", { workspaces: { path: path.join(custom, "missing") } }, repoRoot)).toThrow(/writable/);
    const otherRoot = path.join(workdir, "other-project");
    const inside = path.join(otherRoot, "worktrees");
    await mkdir(inside, { recursive: true });
    const { upsertRepoByRoot } = await import("../../db/projects");
    upsertRepoByRoot({ repoRoot: otherRoot });
    expect(() => opSettingsWrite("repo-local", { workspaces: { path: inside } }, repoRoot)).toThrow(/outside/);
    if (process.getuid?.() !== 0 && process.platform !== "win32") {
      await fs.chmod(custom, 0o555);
      try { expect(() => opSettingsWrite("repo-local", { workspaces: { path: custom } }, repoRoot)).toThrow(/writable/); }
      finally { await fs.chmod(custom, 0o755); }
    }
  });

  it("deletes a clean workspace branch on archive only when requested and restores its tip", async () => {
    opSettingsWrite("repo-local", { git: { delete_branch_on_archive: true } }, repoRoot);
    const created = await createWorkspace({ repoRoot });
    const ref = `refs/heads/${getWorkspace(created.workspaceId).branch}`;
    await archiveWorkspace({ workspaceId: created.workspaceId, stashUncommitted: true });
    await expect(execFileAsync("git", ["show-ref", "--verify", ref], { cwd: repoRoot })).rejects.toThrow();
    await restoreWorkspace(created.workspaceId);
    await expect(execFileAsync("git", ["show-ref", "--verify", ref], { cwd: repoRoot })).resolves.toBeDefined();
  });

  it.each([true, false, "api-error"] as const)("deletes a Zeros-published remote branch only after a positive GitHub check (%s)", async allowed => {
    const created = await createWorkspace({ repoRoot });
    const { branch } = getWorkspace(created.workspaceId);
    await push({ workspaceId: created.workspaceId });
    opSettingsWrite("repo-local", { git: { delete_branch_on_archive: true } }, repoRoot);
    const check = vi.spyOn(github, "canDeletePublishedBranch");
    if (allowed === "api-error") check.mockRejectedValue(new Error("GitHub unavailable"));
    else check.mockResolvedValue(allowed);
    try {
      await archiveWorkspace({ workspaceId: created.workspaceId, stashUncommitted: true });
      const { stdout } = await execFileAsync("git", ["ls-remote", "--heads", "origin", `refs/heads/${branch}`], { cwd: repoRoot });
      expect(check).toHaveBeenCalledOnce();
      expect(stdout.trim() === "").toBe(allowed === true);
    } finally { check.mockRestore(); }
  });

  it("auto-archives a merged PR only at its clean published head", async () => {
    const created = await createWorkspace({ repoRoot });
    const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: created.path });
    updateWorkspace(created.workspaceId, { prNumber: 41, prState: "merged" });
    const archiveInUse = vi.fn(() => false);
    const cleanup = vi.fn(async () => {});
    const archive = () => archiveWorkspace({ workspaceId: created.workspaceId, stashUncommitted: true,
      archiveInUse, mergedPullRequest: { number: 41, head: stdout.trim() } }, cleanup);
    await expect(archive()).rejects.toThrow();
    opSettingsWrite("repo-local", { git: { archive_on_merge: true } }, repoRoot);
    await writeFile(path.join(created.path, "untracked.txt"), "keep me");
    await expect(archive()).rejects.toThrow();
    expect(getWorkspace(created.workspaceId).archivedAt).toBeNull();
    await rm(path.join(created.path, "untracked.txt"));
    archiveInUse.mockReturnValue(true);
    await expect(archive()).rejects.toMatchObject({ context: { archiveInUse: true } });
    expect(getWorkspace(created.workspaceId).archivedAt).toBeNull();
    // An admitted task begins reporting background work during the asynchronous snapshot reads.
    archiveInUse.mockReturnValueOnce(false).mockReturnValueOnce(false).mockReturnValue(true);
    await expect(archive()).rejects.toMatchObject({ context: { archiveInUse: true } });
    expect(getWorkspace(created.workspaceId).archivedAt).toBeNull();
    expect(cleanup).not.toHaveBeenCalled();
    archiveInUse.mockReturnValue(false);
    await expect(archive()).resolves.toMatchObject({ workspace: { present: false } });
    expect(cleanup.mock.calls).toEqual([["idle-only"]]);
  });

  it("requires confirmation to delete a branch with unpublished commits", async () => {
    opSettingsWrite("repo-local", { git: { delete_branch_on_archive: true } }, repoRoot);
    const created = await createWorkspace({ repoRoot });
    await execFileAsync("git", ["commit", "--allow-empty", "-qm", "unpublished"], { cwd: created.path });
    await expect(archiveWorkspace({ workspaceId: created.workspaceId, stashUncommitted: true })).rejects.toThrow(/unpushed/i);
    expect(getWorkspace(created.workspaceId).archivedAt).toBeNull();
    const branch = getWorkspace(created.workspaceId).branch;
    await archiveWorkspace({ workspaceId: created.workspaceId, keepBranch: true, stashUncommitted: true });
    await expect(execFileAsync("git", ["rev-parse", "--verify", `refs/heads/${branch}`], { cwd: repoRoot })).resolves.toBeDefined();
  });

  it("creates from the selected fork PR when the base repository also has main", async () => {
    const git = (args: string[], cwd = repoRoot) => execFileAsync("git", args, { cwd });
    const origin = path.join(workdir, "remote");
    const fork = path.join(workdir, "fork");
    await git(["clone", "-q", origin, fork]);
    await writeFile(path.join(fork, "fork-only.txt"), "Fork PR head\n");
    await git(["add", "fork-only.txt"], fork);
    await git(["-c", "user.name=test", "-c", "user.email=test@test", "commit", "-qm", "fork change"], fork);
    const { stdout } = await git(["rev-parse", "refs/heads/main"], fork);
    const headSha = stdout.trim();
    await git(["push", "-q", origin, "refs/heads/main:refs/pull/58/head"], fork);

    const result = await createWorkspace({
      repoRoot,
      baseBranch: "refs/heads/main",
      basePullRequest: { number: 58, remote: "origin", headSha, targetBranch: "main" },
    });

    expect((await git(["rev-parse", "HEAD"], result.path)).stdout.trim()).toBe(headSha);
    expect(await readFile(path.join(result.path, "fork-only.txt"), "utf8")).toBe("Fork PR head\n");
    expect(getWorkspace(result.workspaceId)?.baseBranch).toBe("main");
    const { stdout: prRefs } = await git(["for-each-ref", "refs/zeros/create-pr", "refs/pull"]);
    expect(prRefs).toBe("");
  });

  it("fails closed when the selected PR head cannot be fetched", async () => {
    const headSha = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repoRoot })).stdout.trim();
    await expect(createWorkspace({
      repoRoot,
      baseBranch: "refs/heads/main",
      basePullRequest: { number: 58, remote: "origin", headSha, targetBranch: "main" },
    })).rejects.toThrow("Couldn't open pull request #58");
    expect(listWorkspaces()).toHaveLength(0);
  });

  it.each([false, true])("opens an untracked PR source with a stale tracking ref: %s", async (staleTrackingRef) => {
    const git = (args: string[]) => execFileAsync("git", args, { cwd: repoRoot });
    const targetBranch = "topic/pr-source";
    const origin = path.join(workdir, "remote");
    await git(["config", "remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/main"]);
    await git(["switch", "-qc", targetBranch]);
    try {
      await writeFile(path.join(repoRoot, "pr-only.txt"), "Already in the PR\n");
      await git(["add", "pr-only.txt"]);
      await git(["commit", "-qm", "PR change"]);
      await git(["push", "-q", origin, "HEAD:refs/pull/58/head", `HEAD:refs/heads/${targetBranch}`]);
    } finally {
      await git(["switch", "-q", "main"]);
      await git(["branch", "-D", targetBranch]);
    }
    await expect(git(["show-ref", "--verify", `refs/remotes/origin/${targetBranch}`])).rejects.toThrow();
    if (staleTrackingRef) {
      await git(["update-ref", "refs/remotes/origin/topic", "HEAD"]);
    }
    const { stdout } = await git(["ls-remote", origin, `refs/heads/${targetBranch}`]);
    const headSha = stdout.split("\t")[0];

    const result = await createWorkspace({
      repoRoot,
      basePullRequest: { number: 58, remote: "origin", headSha, targetBranch },
    });
    expect(await readFile(path.join(result.path, "pr-only.txt"), "utf8")).toBe("Already in the PR\n");
    expect(getWorkspace(result.workspaceId)?.baseBranch).toBe(targetBranch);
    if (staleTrackingRef) {
      await expect(git(["show-ref", "--verify", "refs/remotes/origin/topic"])).resolves.toBeDefined();
    } else {
      const changes = await diff({ workspaceId: result.workspaceId, mode: "worktree-vs-base" });
      expect(changes.hunks).toEqual([]);
    }
  });

  it("creates a design-at-birth workspace as a full territorial checkout with the code pipeline", async () => {
    upsertRepoByRoot({ repoRoot, repoSlug: "repo", name: "Odocs" });
    await mkdir(path.join(repoRoot, "src"), { recursive: true });
    await writeFile(path.join(repoRoot, "src", "code.ts"), "export {};\n");
    await execFileAsync("git", ["add", "src/code.ts"], { cwd: repoRoot });
    await execFileAsync("git", ["commit", "-q", "-m", "add code"], {
      cwd: repoRoot,
    });
    await execFileAsync("git", ["push", "-q"], { cwd: repoRoot });
    // Gitignored machine-local file — the files-to-copy default (.env*) must
    // seed design creates exactly like code creates (live-data use case).
    await writeFile(path.join(repoRoot, ".gitignore"), ".env\n");
    await execFileAsync("git", ["add", ".gitignore"], { cwd: repoRoot });
    await execFileAsync("git", ["commit", "-q", "-m", "ignore env"], {
      cwd: repoRoot,
    });
    await execFileAsync("git", ["push", "-q"], { cwd: repoRoot });
    await writeFile(path.join(repoRoot, ".env"), "API_URL=live\n");

    const created = await createWorkspace({
      repoRoot,
      kind: "design",
      setupScript: "setup.sh",
      agentId: "claude",
      optimisticChatId: "legacy-design-chat",
    });
    const workspace = getWorkspace(created.workspaceId);
    const designDirectory = "Odocs - Design";

    expect(workspace.kind).toBe("design");
    expect(workspace.agentId).toBeNull();
    expect(designDirectoryNameFor(workspace.path)).toBe(designDirectory);
    // One root for every workspace — design is a mode, not a placement.
    expect(workspace.path.startsWith(worktreesRoot() + path.sep)).toBe(true);
    // Setup resolves for design creates too (installs write gitignored paths).
    expect(created.setupCommand).toContain("setup.sh");
    expect(
      existsSync(path.join(workspace.path, designDirectory, "tokens.css")),
    ).toBe(true);
    expect(
      existsSync(designDocumentMetadataPath(workspace.path, designDirectory)),
    ).toBe(true);
    // FULL checkout: the codebase is present and writable to code actors,
    // because
    // seeing the real app is the point of designing in-repo.
    expect(existsSync(path.join(workspace.path, "src", "code.ts"))).toBe(true);
    expect(existsSync(path.join(workspace.path, ".context"))).toBe(false);
    expect(existsSync(path.join(workspace.path, "README.md"))).toBe(true);
    // Files-to-copy seeded the gitignored .env like any code create.
    expect(existsSync(path.join(workspace.path, ".env"))).toBe(true);

    // No sparse cone — the mode model never hides the checkout.
    const sparse = await getWorkingDirectories(workspace.path);
    expect(sparse.sparse).toBe(false);
    expect(sparse.included).toContain("src");
    const log = await execFileAsync("git", ["log", "-1", "--format=%s"], {
      cwd: workspace.path,
    });
    expect(log.stdout.trim()).toBe("ignore env");
    const dirty = await execFileAsync("git", ["status", "--porcelain"], {
      cwd: workspace.path,
    });
    expect(dirty.stdout).toContain(`${designDirectory}/`);

    // The shared checkout remains writable to external same-user tools. Zeros
    // code agents are isolated by their actor-scoped provider sandbox.
    await writeFile(
      path.join(workspace.path, designDirectory, "scratch.html"),
      "<!doctype html><html><body>Writable</body></html>\n",
    );
    // Concurrent duality: the CODEBASE is never locked — agents/terminals
    // keep editing code territory in design mode too.
    await writeFile(path.join(workspace.path, "README.md"), "writable\n");
    await writeFile(path.join(workspace.path, "src", "code.ts"), "writable\n");
    await writeFile(path.join(workspace.path, ".env"), "API_URL=changed\n");
    await writeFile(
      path.join(workspace.path, designDirectory, "tokens.css"),
      "external tool may write\n",
    );
    await deleteWorkspace({
      workspaceId: workspace.id,
      includeBranch: true,
    });
    expect(existsSync(workspace.path)).toBe(false);
  });

  it("refuses to convert an occupied first-use target into Design territory", async () => {
    const designDirectory = "repo - Design";
    const occupied = path.join(repoRoot, designDirectory);
    await mkdir(occupied, { recursive: true });
    await writeFile(path.join(occupied, "notes.txt"), "unrelated content\n");
    await execFileAsync("git", ["add", designDirectory], { cwd: repoRoot });
    await execFileAsync("git", ["commit", "-q", "-m", "occupied name"], {
      cwd: repoRoot,
    });
    await execFileAsync("git", ["push", "-q"], { cwd: repoRoot });
    let createdWorkspaceId: string | null = null;

    try {
      await expect(
        createWorkspace({ repoRoot, kind: "design" }).then((created) => {
          createdWorkspaceId = created.workspaceId;
          return created;
        }),
      ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
      await expect(execFileAsync("git", ["config", "--local", "--get", "push.autoSetupRemote"], {
        cwd: repoRoot,
      })).rejects.toMatchObject({ code: 1 });
      expect(await readFile(path.join(occupied, "notes.txt"), "utf8")).toBe(
        "unrelated content\n",
      );
      expect(existsSync(path.join(occupied, ".zeros-canvas.json"))).toBe(false);
    } finally {
      if (createdWorkspaceId) {
        await deleteWorkspace({
          workspaceId: createdWorkspaceId,
          includeBranch: true,
        });
      }
    }
  });

  it("keeps an ignored design bootstrap uncommitted without sparsifying the checkout", async () => {
    const designDirectory = "repo - Design";
    await writeFile(path.join(repoRoot, ".gitignore"), `${designDirectory}/\n`);
    await execFileAsync("git", ["add", ".gitignore"], { cwd: repoRoot });
    await execFileAsync("git", ["commit", "-q", "-m", "ignore designs"], {
      cwd: repoRoot,
    });
    await execFileAsync("git", ["push", "-q"], { cwd: repoRoot });

    const created = await createWorkspace({ repoRoot, kind: "design" });
    const sparse = await getWorkingDirectories(created.path);
    const tracked = await execFileAsync(
      "git",
      ["ls-files", "--", designDirectory],
      { cwd: created.path },
    );

    expect(sparse.sparse).toBe(false);
    expect(tracked.stdout).toBe("");
    expect(
      existsSync(path.join(created.path, designDirectory, "tokens.css")),
    ).toBe(true);
    expect(
      (
        await execFileAsync("git", ["log", "-1", "--format=%s"], {
          cwd: created.path,
        })
      ).stdout.trim(),
    ).toBe("ignore designs");

    await deleteWorkspace({
      workspaceId: created.workspaceId,
      includeBranch: true,
    });
  });

  it("suppresses checkout hooks and leaves the Design bootstrap uncommitted", async () => {
    const designDirectory = "repo - Design";
    const hook = path.join(repoRoot, ".git", "hooks", "post-checkout");
    const sentinel = path.join(workdir, "post-checkout-ran");
    await writeFile(
      hook,
      `#!/bin/sh
printf ran > '${sentinel}'
`,
      "utf8",
    );
    await chmod(hook, 0o755);

    const created = await createWorkspace({ repoRoot, kind: "design" });
    const tracked = await execFileAsync(
      "git",
      ["ls-files", "--", designDirectory],
      { cwd: created.path },
    );

    expect(existsSync(sentinel)).toBe(false);
    expect(tracked.stdout).toBe("");
    expect(
      existsSync(path.join(created.path, designDirectory, "tokens.css")),
    ).toBe(true);
    expect(
      (
        await execFileAsync("git", ["log", "-1", "--format=%s"], {
          cwd: created.path,
        })
      ).stdout.trim(),
    ).toBe("init");

    await deleteWorkspace({
      workspaceId: created.workspaceId,
      includeBranch: true,
    });
  });

  it("preserves a pre-existing tracked design document and seeds only missing foundations", async () => {
    const designDir = path.join(repoRoot, "Zeros Design");
    await mkdir(path.join(designDir, "assets"), { recursive: true });
    await mkdir(path.join(designDir, "components"), { recursive: true });
    await writeFile(
      path.join(designDir, "existing.html"),
      '<!doctype html><html data-oid="html"><body data-oid="body">Keep me</body></html>\n',
    );
    await writeFile(path.join(designDir, "tokens.css"), "/* custom */\n");
    await writeFile(path.join(designDir, ".zeros-canvas.json"), "{}\n");
    await execFileAsync("git", ["add", "Zeros Design"], { cwd: repoRoot });
    await execFileAsync("git", ["commit", "-q", "-m", "existing designs"], {
      cwd: repoRoot,
    });
    await execFileAsync("git", ["push", "-q"], { cwd: repoRoot });

    const created = await createWorkspace({ repoRoot, kind: "design" });
    expect(
      await readFile(
        path.join(created.path, "Zeros Design", "page-1/existing.html"),
        "utf8",
      ),
    ).toContain("Keep me");
    expect(
      await readFile(
        path.join(created.path, "Zeros Design", "tokens.css"),
        "utf8",
      ),
    ).toBe("/* custom */\n");
    expect(
      await readFile(
        designDocumentMetadataPath(created.path, "Zeros Design"),
        "utf8",
      ),
    ).toContain('"version": 2');
    await deleteWorkspace({
      workspaceId: created.workspaceId,
      includeBranch: true,
    });
  });

  it("restores a design workspace as a full writable checkout", async () => {
    await mkdir(path.join(repoRoot, "src"), { recursive: true });
    await writeFile(path.join(repoRoot, "src", "code.ts"), "export {};\n");
    await execFileAsync("git", ["add", "src/code.ts"], { cwd: repoRoot });
    await execFileAsync("git", ["commit", "-q", "-m", "add code"], {
      cwd: repoRoot,
    });
    await execFileAsync("git", ["push", "-q"], { cwd: repoRoot });
    opSettingsWrite("repo", { scripts: { setup: "make deps" } }, repoRoot);
    const created = await createWorkspace({ repoRoot, kind: "design" });
    expect(created.setupCommand).toContain("make deps");
    updateWorkspace(created.workspaceId, { setupState: "passed" });
    const designDirectory = designDirectoryNameFor(created.path);
    await writeFile(
      path.join(created.path, designDirectory, "restored.html"),
      "<!doctype html><html><body>Restore me</body></html>\n",
    );

    await archiveWorkspace({
      workspaceId: created.workspaceId,
      stashUncommitted: true,
    });
    const restored = await restoreWorkspace(created.workspaceId);
    const sparse = await getWorkingDirectories(restored.path);

    expect(restored.setupRestoreId).toEqual(expect.any(String));
    expect(getWorkspace(created.workspaceId).setupState).toBeNull();
    // A restored design-mode checkout is FULL — codebase readable AND
    // writable (concurrent duality); Zeros isolates agents rather than files.
    expect(sparse.sparse).toBe(false);
    expect(existsSync(path.join(restored.path, "src", "code.ts"))).toBe(true);
    expect(
      await readFile(
        path.join(restored.path, designDirectory, "restored.html"),
        "utf8",
      ),
    ).toContain("Restore me");
    await writeFile(path.join(restored.path, "README.md"), "writable\n");
    await writeFile(
      path.join(restored.path, designDirectory, "tokens.css"),
      "external tool may write again\n",
    );
    await deleteWorkspace({
      workspaceId: created.workspaceId,
      includeBranch: true,
    });
  });

  it("honors the [design] directory pointer for design creates", async () => {
    await mkdir(path.join(repoRoot, ".zeros"), { recursive: true });
    await writeFile(
      path.join(repoRoot, ".zeros", "settings.toml"),
      '[design]\ndirectory = "Brand"\n',
    );
    await execFileAsync("git", ["add", ".zeros/settings.toml"], {
      cwd: repoRoot,
    });
    await execFileAsync("git", ["commit", "-q", "-m", "design pointer"], {
      cwd: repoRoot,
    });
    await execFileAsync("git", ["push", "-q"], { cwd: repoRoot });

    const created = await createWorkspace({ repoRoot, kind: "design" });
    expect(existsSync(path.join(created.path, "Brand", "tokens.css"))).toBe(
      true,
    );
    expect(existsSync(designDocumentMetadataPath(created.path, "Brand"))).toBe(
      true,
    );
    expect(existsSync(path.join(created.path, "Zeros Design"))).toBe(false);
    const tracked = await execFileAsync("git", ["ls-files", "--", "Brand"], {
      cwd: created.path,
    });
    expect(tracked.stdout).toBe("");

    await deleteWorkspace({
      workspaceId: created.workspaceId,
      includeBranch: true,
    });
  });

  it("adopts the single committed design folder when the pointer dangles", async () => {
    // A design folder pasted in from another repo: recognizable by its
    // committed .zeros-canvas.json marker, under a non-default name.
    const pasted = path.join(repoRoot, "Product Design");
    await mkdir(path.join(pasted, "assets"), { recursive: true });
    await mkdir(path.join(pasted, "components"), { recursive: true });
    await writeFile(path.join(pasted, "tokens.css"), "/* pasted */\n");
    await writeFile(
      path.join(pasted, ".zeros-canvas.json"),
      '{"version":2,"frames":{}}\n',
    );
    await execFileAsync("git", ["add", "Product Design"], { cwd: repoRoot });
    await execFileAsync("git", ["commit", "-q", "-m", "pasted designs"], {
      cwd: repoRoot,
    });
    await execFileAsync("git", ["push", "-q"], { cwd: repoRoot });

    const created = await createWorkspace({ repoRoot, kind: "design" });
    // Adopted — and no SECOND design folder was silently created beside it.
    expect(
      await readFile(
        path.join(created.path, "Product Design", "tokens.css"),
        "utf8",
      ),
    ).toBe("/* pasted */\n");
    expect(existsSync(path.join(created.path, "Zeros Design"))).toBe(false);

    await deleteWorkspace({
      workspaceId: created.workspaceId,
      includeBranch: true,
    });
  });

  it("enterDesignMode initializes Design as uncommitted work without changing HEAD or the index", async () => {
    const created = await createWorkspace({ repoRoot });
    const workspace = getWorkspace(created.workspaceId);
    const designDirectory = "repo - Design";
    expect(workspace.kind).toBe("code");

    // In-flight code work: a staged file that must SURVIVE the mode switch
    // uncommitted — entering design mode must never manufacture a commit of
    // unrelated work.
    await writeFile(path.join(workspace.path, "wip.ts"), "export {};\n");
    await execFileAsync("git", ["add", "wip.ts"], { cwd: workspace.path });
    const headBefore = (
      await execFileAsync("git", ["rev-parse", "HEAD"], {
        cwd: workspace.path,
      })
    ).stdout.trim();

    await enterDesignMode(workspace);

    const flipped = getWorkspace(created.workspaceId);
    expect(flipped.kind).toBe("design");
    expect(designDirectoryNameFor(workspace.path)).toBe(designDirectory);
    expect(
      existsSync(path.join(workspace.path, designDirectory, "tokens.css")),
    ).toBe(true);
    expect(
      (
        await execFileAsync("git", ["rev-parse", "HEAD"], {
          cwd: workspace.path,
        })
      ).stdout.trim(),
    ).toBe(headBefore);
    const staged = await execFileAsync(
      "git",
      ["diff", "--cached", "--name-only"],
      { cwd: workspace.path },
    );
    expect(staged.stdout.trim()).toBe("wip.ts");
    const designStatus = await execFileAsync(
      "git",
      ["status", "--short", "-z", "--", designDirectory],
      { cwd: workspace.path },
    );
    expect(designStatus.stdout).toContain(`?? ${designDirectory}/`);
    // No cone under the mode model — the checkout stays full, and the
    // codebase stays WRITABLE (agents keep working while the user designs).
    expect((await getWorkingDirectories(workspace.path)).sparse).toBe(false);
    await writeFile(path.join(workspace.path, "README.md"), "writable\n");
    await writeFile(
      path.join(workspace.path, designDirectory, "tokens.css"),
      "external tool may write\n",
    );

    await deleteWorkspace({
      workspaceId: created.workspaceId,
      includeBranch: true,
    });
  });

  it("publishes first Design identity without an authority transition", async () => {
    const created = await createWorkspace({ repoRoot });
    const workspace = getWorkspace(created.workspaceId);
    const designDirectory = "repo - Design";
    primeDesignDirectoryName(workspace.path, "Old Design");

    await enterDesignMode(workspace);

    expect(existsSync(path.join(workspace.path, designDirectory))).toBe(true);
    expect(designDirectoryNameFor(workspace.path)).toBe(designDirectory);
    expect(getWorkspace(created.workspaceId).kind).toBe("design");

    await deleteWorkspace({
      workspaceId: created.workspaceId,
      includeBranch: true,
    });
  });

  it("adopts an untracked default Design seed without staging it", async () => {
    const created = await createWorkspace({ repoRoot });
    const workspace = getWorkspace(created.workspaceId);
    const seeded = path.join(workspace.path, "Zeros Design");
    await mkdir(seeded, { recursive: true });
    await writeFile(path.join(seeded, ".zeros-canvas.json"), "{}\n");
    const headBefore = (
      await execFileAsync("git", ["rev-parse", "HEAD"], {
        cwd: workspace.path,
      })
    ).stdout.trim();

    await enterDesignMode(workspace);

    const tracked = await execFileAsync(
      "git",
      ["ls-files", "--", "Zeros Design/.zeros-canvas.json"],
      { cwd: workspace.path },
    );
    expect(tracked.stdout.trim()).toBe("");
    expect(
      (
        await execFileAsync("git", ["rev-parse", "HEAD"], {
          cwd: workspace.path,
        })
      ).stdout.trim(),
    ).toBe(headBefore);

    await deleteWorkspace({
      workspaceId: created.workspaceId,
      includeBranch: true,
    });
  });

  it("exitDesignMode preserves a user-managed sparse checkout without creating an engine shape", async () => {
    await mkdir(path.join(repoRoot, "src"), { recursive: true });
    await mkdir(path.join(repoRoot, "Zeros Design"), { recursive: true });
    await writeFile(path.join(repoRoot, "src", "code.ts"), "export {};\n");
    await writeFile(
      path.join(repoRoot, "Zeros Design", ".zeros-canvas.json"),
      "{}\n",
    );
    await execFileAsync("git", ["add", "src", "Zeros Design"], {
      cwd: repoRoot,
    });
    await execFileAsync("git", ["commit", "-q", "-m", "code and design"], {
      cwd: repoRoot,
    });
    await execFileAsync("git", ["push", "-q"], { cwd: repoRoot });

    const created = await createWorkspace({ repoRoot });
    await setWorkingDirectories(created.path, ["src"], {
      forceSparse: true,
    });
    expect(existsSync(path.join(created.path, "Zeros Design"))).toBe(false);
    updateWorkspace(created.workspaceId, { kind: "design" });

    await exitDesignMode(getWorkspace(created.workspaceId));

    const flipped = getWorkspace(created.workspaceId);
    expect(flipped.kind).toBe("code");
    expect(existsSync(path.join(created.path, "src", "code.ts"))).toBe(true);
    expect(existsSync(path.join(created.path, "Zeros Design"))).toBe(false);
    expect(await getWorkingDirectories(created.path)).toMatchObject({
      sparse: true,
      included: ["src"],
    });
    // Writable again on every platform (the unlock sweep ran).
    await writeFile(path.join(created.path, "README.md"), "writable\n");

    await deleteWorkspace({
      workspaceId: created.workspaceId,
      includeBranch: true,
    });
  });

  it("dissolves only the exact sparse cone owned by a legacy Design workspace", async () => {
    await mkdir(path.join(repoRoot, "src"), { recursive: true });
    await mkdir(path.join(repoRoot, "Zeros Design"), { recursive: true });
    await writeFile(path.join(repoRoot, "src", "code.ts"), "export {};\n");
    await writeFile(
      path.join(repoRoot, "Zeros Design", ".zeros-canvas.json"),
      "{}\n",
    );
    await execFileAsync("git", ["add", "src", "Zeros Design"], {
      cwd: repoRoot,
    });
    await execFileAsync("git", ["commit", "-q", "-m", "legacy content"], {
      cwd: repoRoot,
    });
    const legacyPath = path.join(
      designWorktreesRoot(),
      "repo",
      "legacy-design",
    );
    await mkdir(path.dirname(legacyPath), { recursive: true });
    await execFileAsync(
      "git",
      ["worktree", "add", "-q", "-b", "legacy-design", legacyPath, "main"],
      { cwd: repoRoot },
    );
    await setWorkingDirectories(legacyPath, ["Zeros Design"], {
      forceSparse: true,
    });
    insertWorkspace({
      id: "ws_legacy-design-cone",
      kind: "design",
      organizationId: null,
      placement: "local",
      repoSlug: "repo",
      repoRoot,
      branch: "legacy-design",
      baseBranch: "main",
      path: legacyPath,
      status: "in-progress",
      createdAt: Date.now(),
      archivedAt: null,
      stashRef: null,
      archivedHead: null,
      archiveSnapshot: null,
      prNumber: null,
      prState: null,
      prUrl: null,
      agentId: null,
      lastActiveAt: null,
      setupState: null,
    });

    try {
      expect(existsSync(path.join(legacyPath, "src", "code.ts"))).toBe(false);
      await exitDesignMode(getWorkspace("ws_legacy-design-cone"));
      expect(await getWorkingDirectories(legacyPath)).toMatchObject({
        sparse: false,
        included: expect.arrayContaining(["src", "Zeros Design"]),
      });
      expect(existsSync(path.join(legacyPath, "src", "code.ts"))).toBe(true);
    } finally {
      deleteWorkspaceRow("ws_legacy-design-cone");
      await execFileAsync(
        "git",
        ["worktree", "remove", "--force", legacyPath],
        {
          cwd: repoRoot,
        },
      ).catch(() => undefined);
      await execFileAsync("git", ["branch", "-D", "legacy-design"], {
        cwd: repoRoot,
      }).catch(() => undefined);
    }
  });

  it("ignores the legacy sparse setting when switching Code and Design views", async () => {
    const previousSettingsDir = process.env.ZEROS_USER_SETTINGS_DIR;
    const settingsDir = path.join(workdir, "user-settings-sparse-roundtrip");
    process.env.ZEROS_USER_SETTINGS_DIR = settingsDir;
    await mkdir(settingsDir, { recursive: true });
    await writeFile(
      path.join(settingsDir, "settings.toml"),
      '[design.isolation]\nmode = "sparse"\n',
    );
    await mkdir(path.join(repoRoot, "src"), { recursive: true });
    await mkdir(path.join(repoRoot, "Zeros Design"), { recursive: true });
    await writeFile(path.join(repoRoot, "src", "code.ts"), "export {};\n");
    await writeFile(
      path.join(repoRoot, "Zeros Design", ".zeros-canvas.json"),
      "{}\n",
    );
    await execFileAsync("git", ["add", "src", "Zeros Design"], {
      cwd: repoRoot,
    });
    await execFileAsync("git", ["commit", "-q", "-m", "code and design"], {
      cwd: repoRoot,
    });
    await execFileAsync("git", ["push", "-q"], { cwd: repoRoot });

    const created = await createWorkspace({ repoRoot, kind: "design" });
    try {
      await exitDesignMode(getWorkspace(created.workspaceId));

      expect(getWorkspace(created.workspaceId).kind).toBe("code");
      expect(existsSync(path.join(created.path, "src", "code.ts"))).toBe(true);
      expect(existsSync(path.join(created.path, "Zeros Design"))).toBe(true);

      await writeFile(
        path.join(created.path, "src", "code.ts"),
        "export const changed = true;\n",
      );
      await stagePaths({
        workspaceId: created.workspaceId,
        paths: ["src/code.ts"],
      });
      await expect(
        commit({
          workspaceId: created.workspaceId,
          message: "change code with Design live",
          authority: "code",
        }),
      ).resolves.toMatchObject({ branch: created.branch });

      await enterDesignMode(getWorkspace(created.workspaceId));
      expect(getWorkspace(created.workspaceId).kind).toBe("design");
      expect(
        existsSync(designDocumentMetadataPath(created.path, "Zeros Design")),
      ).toBe(true);
    } finally {
      if (previousSettingsDir === undefined) {
        delete process.env.ZEROS_USER_SETTINGS_DIR;
      } else {
        process.env.ZEROS_USER_SETTINGS_DIR = previousSettingsDir;
      }
      await deleteWorkspace({
        workspaceId: created.workspaceId,
        includeBranch: true,
      });
    }
  });

  it("keeps nested recognized Design roots materialized in Code view", async () => {
    await mkdir(path.join(repoRoot, "Zeros Design", "Nested Design"), {
      recursive: true,
    });
    await writeFile(
      path.join(repoRoot, "Zeros Design", ".zeros-canvas.json"),
      "{}\n",
    );
    await writeFile(
      path.join(
        repoRoot,
        "Zeros Design",
        "Nested Design",
        ".zeros-canvas.json",
      ),
      "{}\n",
    );
    await execFileAsync("git", ["add", "Zeros Design"], { cwd: repoRoot });
    await execFileAsync("git", ["commit", "-q", "-m", "nested designs"], {
      cwd: repoRoot,
    });
    await execFileAsync("git", ["push", "-q"], { cwd: repoRoot });

    const created = await createWorkspace({ repoRoot, kind: "design" });
    try {
      await expect(
        exitDesignMode(getWorkspace(created.workspaceId)),
      ).resolves.toBeUndefined();
      expect(existsSync(path.join(created.path, "Zeros Design"))).toBe(true);
    } finally {
      await deleteWorkspace({
        workspaceId: created.workspaceId,
        includeBranch: true,
      });
    }
  });

  it("enters the configured Design root with multiple Design documents", async () => {
    await Promise.all([
      mkdir(path.join(repoRoot, "src"), { recursive: true }),
      mkdir(path.join(repoRoot, "Product Design"), { recursive: true }),
      mkdir(path.join(repoRoot, "Zeros Design"), { recursive: true }),
      mkdir(path.join(repoRoot, ".zeros"), { recursive: true }),
    ]);
    await Promise.all([
      writeFile(path.join(repoRoot, "src", "code.ts"), "export {};\n"),
      writeFile(
        path.join(repoRoot, "Product Design", ".zeros-canvas.json"),
        "{}\n",
      ),
      writeFile(
        path.join(repoRoot, "Zeros Design", ".zeros-canvas.json"),
        "{}\n",
      ),
      writeFile(
        path.join(repoRoot, ".zeros", "settings.toml"),
        '[design]\ndirectory = "Product Design"\n',
      ),
    ]);
    await execFileAsync("git", ["add", "-A"], { cwd: repoRoot });
    await execFileAsync("git", ["commit", "-q", "-m", "two designs"], {
      cwd: repoRoot,
    });
    await execFileAsync("git", ["push", "-q"], { cwd: repoRoot });

    const created = await createWorkspace({ repoRoot });
    try {
      await enterDesignMode(getWorkspace(created.workspaceId));

      expect(getWorkspace(created.workspaceId).kind).toBe("design");
      expect(designDirectoryNameFor(created.path)).toBe("Product Design");
      expect(
        existsSync(designDocumentMetadataPath(created.path, "Product Design")),
      ).toBe(true);
      expect(
        existsSync(designDocumentMetadataPath(created.path, "Zeros Design")),
      ).toBe(true);
    } finally {
      await deleteWorkspace({
        workspaceId: created.workspaceId,
        includeBranch: true,
      });
    }
  });

  it("keeps uncommitted Design work live through Code view without a commit", async () => {
    const created = await createWorkspace({ repoRoot, kind: "design" });
    const designDirectory = designDirectoryNameFor(created.path);
    const canvas = designDocumentMetadataPath(created.path, designDirectory);
    const original = JSON.parse(await readFile(canvas, "utf8"));
    const dirty = encodeCanvasFile(
      {
        id: original.id,
        pages: original.pages,
        version: 3,
        frames: {},
        frame_info: {},
        foundation: {
          schemaVersion: 1,
          parameters: [],
          variants: [],
          components: [],
        },
      },
      { version: 2 },
    );
    const frame = path.join(created.path, designDirectory, "frame.html");
    await writeFile(canvas, dirty);
    await writeFile(frame, "<main>draft</main>\n");
    const headBefore = (
      await execFileAsync("git", ["rev-parse", "HEAD"], {
        cwd: created.path,
      })
    ).stdout.trim();

    try {
      await expect(
        exitDesignMode(getWorkspace(created.workspaceId)),
      ).resolves.toBeUndefined();
      expect(getWorkspace(created.workspaceId).kind).toBe("code");
      expect(existsSync(path.join(created.path, designDirectory))).toBe(true);
      expect(
        (
          await execFileAsync(
            "git",
            ["status", "--short", "-z", "--", designDirectory],
            { cwd: created.path },
          )
        ).stdout,
      ).toContain(`${designDirectory}/`);
      expect(await readFile(canvas, "utf8")).toBe(dirty);
      expect(await readFile(frame, "utf8")).toBe("<main>draft</main>\n");
      expect(
        (
          await execFileAsync("git", ["rev-parse", "HEAD"], {
            cwd: created.path,
          })
        ).stdout.trim(),
      ).toBe(headBefore);

      await enterDesignMode(getWorkspace(created.workspaceId));
      expect(getWorkspace(created.workspaceId).kind).toBe("design");
      expect(await readFile(canvas, "utf8")).toBe(dirty);
      expect(await readFile(frame, "utf8")).toBe("<main>draft</main>\n");
      expect(
        (
          await execFileAsync("git", ["rev-parse", "HEAD"], {
            cwd: created.path,
          })
        ).stdout.trim(),
      ).toBe(headBefore);
    } finally {
      await deleteWorkspace({
        workspaceId: created.workspaceId,
        includeBranch: true,
      });
    }
  });

  it("renameDesignDirectory commits the folder and keeps its pointer personal, refusing incompatible legacy metadata", async () => {
    // Seed a committed design folder in the MAIN checkout.
    const designDir = path.join(repoRoot, "Zeros Design");
    await mkdir(designDir, { recursive: true });
    await writeFile(
      path.join(designDir, ".zeros-canvas.json"),
      '{"version":2,"frames":{}}\n',
    );
    await writeFile(path.join(designDir, "tokens.css"), "/* t */\n");
    await execFileAsync("git", ["add", "Zeros Design"], { cwd: repoRoot });
    await execFileAsync("git", ["commit", "-q", "-m", "designs"], {
      cwd: repoRoot,
    });

    // Refused while a live design-mode workspace exists for the repo.
    const live = await createWorkspace({ repoRoot, kind: "design" });
    await expect(
      renameDesignDirectory({
        repoRoot,
        from: "Zeros Design",
        to: "Brand",
      }),
    ).rejects.toMatchObject({
      message: expect.stringContaining("Design folder metadata"),
    });
    await deleteWorkspace({
      workspaceId: live.workspaceId,
      includeBranch: true,
    });

    const result = await renameDesignDirectory({
      repoRoot,
      from: "Zeros Design",
      to: "Brand",
    });
    expect(result.committedPointer).toBe(false);
    expect(existsSync(path.join(repoRoot, "Brand", "tokens.css"))).toBe(true);
    expect(existsSync(designDir)).toBe(false);
    // One commit carries the folder AND the committed pointer.
    const show = await execFileAsync(
      "git",
      ["show", "--name-only", "--format=%s", "HEAD"],
      { cwd: repoRoot },
    );
    expect(show.stdout).toContain("Rename design directory to Brand");
    expect(show.stdout).toContain("Brand/tokens.css");
    expect(show.stdout).not.toContain(".zeros/settings");
    expect(
      readSettingsLayer({ layer: "repo-local", repoRoot }).doc.design,
    ).toMatchObject({ directory_id: expect.stringMatching(/^design_/) });
    expect(existsSync(path.join(repoRoot, ".zeros", "settings.local.toml"))).toBe(false);
    const registry = readDesignDirectoryRegistry(repoRoot)!;
    expect(Object.values(registry.directories)).toEqual([{ path: "Brand" }]);
    // Design is fully committed, and nothing else in the repository changed.
    const dirty = await execFileAsync("git", ["status", "--porcelain"], {
      cwd: repoRoot,
    });
    expect(dirty.stdout).toBe("");
    // A subsequent rename uses the same ID, including when the private file
    // already selects that ID instead of the legacy directory path.
    const id = Object.keys(registry.directories)[0]!;
    await renameDesignDirectory({ repoRoot, from: "Brand", to: "Product" });
    expect(readDesignDirectoryRegistry(repoRoot)?.directories).toEqual({
      [id]: { path: "Product" },
    });
  });

  it("renames the repository Design folder without changing a live workspace's checkout or presentation", async () => {
    const folder = "Shared Design";
    await mkdir(path.join(repoRoot, folder));
    commitDesignMetadata(repoRoot, folder, '{"version":3,"frames":{}}');
    await execFileAsync("git", ["add", folder], { cwd: repoRoot });
    await execFileAsync("git", ["commit", "-qm", "Design metadata"], { cwd: repoRoot });
    const live = await createWorkspace({ repoRoot, kind: "design", baseBranch: "main" });
    const before = await readFile(path.join(live.path, folder, "meta/design.toml"), "utf8");
    try {
      await renameDesignDirectory({ repoRoot, from: folder, to: "Renamed Design" });
      expect(await readFile(path.join(live.path, folder, "meta/design.toml"), "utf8")).toBe(before);
      expect(existsSync(path.join(live.path, "Renamed Design"))).toBe(false);
    } finally { await deleteWorkspace({ workspaceId: live.workspaceId, includeBranch: true }); }
  });

  it("renames only the chosen Design folder and retains other staged changes", async () => {
    for (const folder of ["First Design", "Second Design"]) {
      await mkdir(path.join(repoRoot, folder));
      commitDesignMetadata(repoRoot, folder, '{"version":3,"frames":{}}');
    }
    await execFileAsync(
      "git",
      ["add", "First Design", "Second Design"],
      { cwd: repoRoot },
    );
    await execFileAsync("git", ["commit", "-m", "two Design folders"], {
      cwd: repoRoot,
    });
    const before = await readFile(
      path.join(repoRoot, "Second Design/design.toml"),
      "utf8",
    );
    commitDesignMetadata(
      repoRoot,
      "Second Design",
      '{"version":3,"frames":{},"extension":true}',
    );
    await writeFile(path.join(repoRoot, "separate-code.txt"), "keep staged");
    await execFileAsync("git", ["add", "Second Design", "separate-code.txt"], {
      cwd: repoRoot,
    });
    await renameDesignDirectory({
      repoRoot,
      from: "First Design",
      to: "Renamed Design",
    });
    expect(
      (
        await execFileAsync("git", ["show", "HEAD:Second Design/design.toml"], {
          cwd: repoRoot,
        })
      ).stdout,
    ).toBe(before);
    const staged = (
      await execFileAsync("git", ["diff", "--cached", "--name-only"], {
        cwd: repoRoot,
      })
    ).stdout;
    expect(staged).toContain("Second Design/canvas.json");
    expect(staged).toContain("separate-code.txt");
    expect(staged).not.toContain("Renamed Design");
    expect(
      (
        await execFileAsync(
          "git",
          ["show", "-s", "--format=%an <%ae>", "HEAD"],
          { cwd: repoRoot },
        )
      ).stdout.trim(),
    ).toBe("test <test@test>");
  });

  it.each([".zeros/design-dir.toml", ".zeros/design/design-dir.toml"])(
    "commits a %s migration together with a Settings directory rename",
    async (legacyFile) => {
      await mkdir(path.join(repoRoot, "Old Design"));
      await writeFile(
        path.join(repoRoot, "Old Design/tokens.css"),
        "/* tokens */\n",
      );
      commitDesignMetadata(
        repoRoot,
        "Old Design",
        '{"version":3,"frames":{}}\n',
      );
      const originalId = Object.keys(
        readDesignDirectoryRegistry(repoRoot)!.directories,
      )[0];
      useLegacyDesignStorage(repoRoot, "Old Design", legacyFile);
      await execFileAsync(
        "git",
        ["add", "-f", "Old Design", legacyFile, ".zeros/design"],
        { cwd: repoRoot },
      );
      await execFileAsync("git", ["commit", "-m", "legacy registry"], {
        cwd: repoRoot,
      });
      await renameDesignDirectory({
        repoRoot,
        from: "Old Design",
        to: "New Design",
      });
      expect(readDesignDirectoryRegistry(repoRoot)?.directories).toEqual({
        [originalId]: { path: "New Design" },
      });
      const files = (
        await execFileAsync("git", ["ls-tree", "-r", "--name-only", "HEAD"], {
          cwd: repoRoot,
        })
      ).stdout;
      expect(files).toContain("New Design/meta/design.toml");
      expect(files).toContain("New Design/rules.md");
      expect(files).not.toContain(legacyFile);
      expect(
        (
          await execFileAsync("git", ["status", "--porcelain"], {
            cwd: repoRoot,
          })
        ).stdout,
      ).toBe("");
    },
  );

  it("serializes a Design-directory rename with repository Git mutations", async () => {
    const designDir = path.join(repoRoot, "Zeros Design");
    await mkdir(designDir, { recursive: true });
    await writeFile(
      path.join(designDir, ".zeros-canvas.json"),
      '{"version":2,"frames":{}}\n',
    );
    await writeFile(path.join(designDir, "tokens.css"), "/* t */\n");
    await execFileAsync("git", ["add", "Zeros Design"], { cwd: repoRoot });
    await execFileAsync("git", ["commit", "-q", "-m", "designs"], {
      cwd: repoRoot,
    });

    let release!: () => void;
    let entered!: () => void;
    const admitted = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const blocker = new Promise<void>((resolve) => {
      release = resolve;
    });
    const held = withWorkspaceGitMutation(repoRoot, async () => {
      entered();
      await blocker;
    });
    await admitted;

    let settled = false;
    const renaming = renameDesignDirectory({
      repoRoot,
      from: "Zeros Design",
      to: "Brand",
    }).finally(() => {
      settled = true;
    });
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
      expect(settled).toBe(false);
      expect(existsSync(path.join(repoRoot, "Brand"))).toBe(false);
    } finally {
      release();
      await held;
      await renaming.catch(() => undefined);
    }
    await expect(renaming).resolves.toMatchObject({ committedPointer: false });
  });

  it("renames a Design folder whose literal name contains Git pathspec bytes", async () => {
    const literalName = "Design[1]";
    const literalDir = path.join(repoRoot, literalName);
    const pathspecDecoy = path.join(repoRoot, "Design1");
    await Promise.all([
      mkdir(literalDir, { recursive: true }),
      mkdir(pathspecDecoy, { recursive: true }),
    ]);
    await Promise.all([
      writeFile(
        path.join(literalDir, ".zeros-canvas.json"),
        '{"version":2,"frames":{}}\n',
      ),
      writeFile(path.join(literalDir, "tokens.css"), "/* literal */\n"),
      writeFile(path.join(pathspecDecoy, "decoy.txt"), "decoy\n"),
    ]);
    await execFileAsync(
      "git",
      ["add", "--", `:(literal)${literalName}`, ":(literal)Design1"],
      { cwd: repoRoot },
    );
    await execFileAsync("git", ["commit", "-q", "-m", "design fixtures"], {
      cwd: repoRoot,
    });

    await renameDesignDirectory({
      repoRoot,
      from: literalName,
      to: "Brand",
    });

    const tracked = (
      await execFileAsync("git", ["ls-tree", "-r", "--name-only", "HEAD"], {
        cwd: repoRoot,
      })
    ).stdout;
    expect(tracked).toContain("Brand/tokens.css");
    expect(tracked).toContain("Design1/decoy.txt");
    expect(tracked).not.toContain(`${literalName}/tokens.css`);
    expect(
      (
        await execFileAsync("git", ["status", "--porcelain"], {
          cwd: repoRoot,
        })
      ).stdout,
    ).toBe("");
  });

  it("checks a literal Design folder for edits instead of a pathspec decoy", async () => {
    const literalName = ":(literal)Design1";
    const literalDir = path.join(repoRoot, literalName);
    const pathspecDecoy = path.join(repoRoot, "Design1");
    await Promise.all([
      mkdir(literalDir, { recursive: true }),
      mkdir(pathspecDecoy, { recursive: true }),
    ]);
    await Promise.all([
      writeFile(
        path.join(literalDir, ".zeros-canvas.json"),
        '{"version":2,"frames":{}}\n',
      ),
      writeFile(path.join(literalDir, "tokens.css"), "/* committed */\n"),
      writeFile(path.join(pathspecDecoy, "decoy.txt"), "decoy\n"),
    ]);
    await execFileAsync(
      "git",
      ["add", "--", `:(literal)${literalName}`, ":(literal)Design1"],
      { cwd: repoRoot },
    );
    await execFileAsync("git", ["commit", "-q", "-m", "literal design"], {
      cwd: repoRoot,
    });
    await writeFile(path.join(literalDir, "tokens.css"), "/* pending */\n");

    await expect(
      renameDesignDirectory({
        repoRoot,
        from: literalName,
        to: "Brand",
      }),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      message: expect.stringContaining("uncommitted changes"),
    });
    expect(await readFile(path.join(literalDir, "tokens.css"), "utf8")).toBe(
      "/* pending */\n",
    );
    expect(existsSync(path.join(repoRoot, "Brand"))).toBe(false);
  });

  it.each(["staged", "unstaged"] as const)(
    "leaves %s legacy settings edits out of a Design rename commit",
    async (settingsState) => {
      const designDir = path.join(repoRoot, "Zeros Design");
      const settingsDir = path.join(repoRoot, ".zeros");
      const settingsFile = path.join(settingsDir, "settings.toml");
      await Promise.all([
        mkdir(designDir, { recursive: true }),
        mkdir(settingsDir, { recursive: true }),
      ]);
      await Promise.all([
        writeFile(
          path.join(designDir, ".zeros-canvas.json"),
          '{"version":2,"frames":{}}\n',
        ),
        writeFile(path.join(designDir, "tokens.css"), "/* t */\n"),
        writeFile(
          settingsFile,
          '[design]\ndirectory = "Zeros Design"\n\n[env]\nBASE = "one"\n',
        ),
      ]);
      await execFileAsync(
        "git",
        [
          "add",
          "--",
          ":(literal)Zeros Design",
          ":(literal).zeros/settings.toml",
        ],
        { cwd: repoRoot },
      );
      await execFileAsync("git", ["commit", "-q", "-m", "design settings"], {
        cwd: repoRoot,
      });
      const pendingSettings =
        '[design]\ndirectory = "Zeros Design"\n\n[env]\nBASE = "one"\nPENDING = "two"\n';
      await writeFile(settingsFile, pendingSettings);
      if (settingsState === "staged") {
        await execFileAsync(
          "git",
          ["add", "--", ":(literal).zeros/settings.toml"],
          { cwd: repoRoot },
        );
      }
      const headBefore = (
        await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repoRoot })
      ).stdout.trim();

      await expect(
        renameDesignDirectory({
          repoRoot,
          from: "Zeros Design",
          to: "Brand",
        }),
      ).resolves.toEqual({ committedPointer: false });
      expect(await readFile(settingsFile, "utf8")).toBe(pendingSettings);
      expect(existsSync(designDir)).toBe(false);
      expect(existsSync(path.join(repoRoot, "Brand"))).toBe(true);
      const committed = await execFileAsync(
        "git",
        ["show", "HEAD:.zeros/settings.toml"],
        { cwd: repoRoot },
      );
      expect(committed.stdout).not.toContain("PENDING");
      expect(
        (
          await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repoRoot })
        ).stdout.trim(),
      ).not.toBe(headBefore);
    },
  );

  const isolatedGitEnv = () => ({
    PATH: process.env.PATH ?? "",
    HOME: workdir,
    GIT_CONFIG_GLOBAL: path.join(workdir, "global-git-config"),
    GIT_CONFIG_NOSYSTEM: "1",
  });

  it("lets plain git push set a new workspace upstream only in the spawned environment", async () => {
    const baseEnv = isolatedGitEnv();
    const created = await createWorkspace({ repoRoot, runRepoScripts: false });
    const cwd = created.path;
    const workspace = getWorkspace(created.workspaceId);
    for (const checkout of [cwd, repoRoot]) {
      await expect(execFileAsync("git", ["config", "--get", "push.autoSetupRemote"], { cwd: checkout, env: baseEnv }))
        .rejects.toMatchObject({ code: 1 });
    }
    await expect(workspacePushEnvironment(repoRoot, baseEnv, workspace)).resolves.toBe(baseEnv);
    await expect(workspacePushEnvironment(cwd, baseEnv, null)).resolves.toBe(baseEnv);
    await expect(execFileAsync("git", ["push"], { cwd, env: baseEnv })).rejects.toThrow("has no upstream branch");
    const env = await workspacePushEnvironment(cwd, baseEnv, workspace);
    await expect(execFileAsync("git", ["config", "--get", "push.autoSetupRemote"], { cwd: repoRoot, env }))
      .rejects.toMatchObject({ code: 1 });
    const nested = path.join(cwd, "another-repository");
    await mkdir(nested);
    await execFileAsync("git", ["init", "-q"], { cwd: nested, env: baseEnv });
    await execFileAsync("git", ["config", "push.autoSetupRemote", "false"], { cwd: nested, env: baseEnv });
    await expect(execFileAsync("git", ["config", "--get", "push.autoSetupRemote"], { cwd: nested, env }))
      .resolves.toMatchObject({ stdout: "false\n" });
    await execFileAsync("git", ["push"], { cwd, env });
    const { stdout } = await execFileAsync("git", ["rev-parse", "--abbrev-ref", "@{upstream}"], { cwd, env });
    expect(stdout.trim()).toBe(`origin/${created.branch}`);
  });

  it("respects a global false added after creation, an include, and environment overrides", async () => {
    const env = isolatedGitEnv();
    const created = await createWorkspace({ repoRoot, runRepoScripts: false });
    const cwd = created.path;
    const workspace = getWorkspace(created.workspaceId);
    const fromEnv = {
      ...env,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "Push.AutoSetupRemote",
      GIT_CONFIG_VALUE_0: "false",
    };
    const unrelated = { ...fromEnv, GIT_CONFIG_KEY_0: "push.default", GIT_CONFIG_VALUE_0: "simple" };
    const extra = await workspacePushEnvironment(cwd, unrelated, workspace);
    expect(extra).toMatchObject({ ...unrelated, GIT_CONFIG_COUNT: "2" });
    await expect(execFileAsync("git", ["config", "--get", "push.autoSetupRemote"], { cwd, env: extra }))
      .resolves.toMatchObject({ stdout: "true\n" });
    expect(await workspacePushEnvironment(cwd, fromEnv, workspace)).toBe(fromEnv);
    const legacyEnv = { ...env, GIT_CONFIG_PARAMETERS: "'push.autosetupremote'='false'" };
    expect(await workspacePushEnvironment(cwd, legacyEnv, workspace)).toBe(legacyEnv);
    await writeFile(env.GIT_CONFIG_GLOBAL, "[push]\n\tautoSetupRemote = false\n");
    expect(await workspacePushEnvironment(cwd, env, workspace)).toBe(env);
    await expect(execFileAsync("git", ["push"], { cwd, env })).rejects.toThrow("has no upstream branch");
    await rm(env.GIT_CONFIG_GLOBAL);
    const included = path.join(workdir, "included-git-config");
    await writeFile(included, "[push]\n\tautoSetupRemote = false\n");
    await execFileAsync("git", ["config", "include.path", included], { cwd: repoRoot, env });
    expect(await workspacePushEnvironment(cwd, env, workspace)).toBe(env);
    await expect(execFileAsync("git", ["config", "--local", "--no-includes", "--get", "push.autoSetupRemote"], { cwd, env }))
      .rejects.toMatchObject({ code: 1 });
  });

  it("keeps the push default after Locate reconnects a workspace outside the managed root", async () => {
    const created = await createWorkspace({ repoRoot, runRepoScripts: false });
    const cwd = path.join(workdir, "returned worktree");
    await rename(created.path, cwd);
    const { workspace } = await locateWorkspaceFolder(created.workspaceId, cwd);
    const env = await workspacePushEnvironment(cwd, isolatedGitEnv(), workspace);
    await expect(execFileAsync("git", ["config", "--get", "push.autoSetupRemote"], { cwd, env }))
      .resolves.toMatchObject({ stdout: "true\n" });
  });

  it("reconcileDesignModeTransition completes a crash-interrupted exit at boot", async () => {
    const created = await createWorkspace({ repoRoot, kind: "design" });
    // Simulate the crash window: the row already flipped to code, the durable
    // marker survives, and the unlock sweep never ran.
    updateWorkspace(created.workspaceId, { kind: "code" });
    setWorkspaceMeta(
      created.workspaceId,
      DESIGN_MODE_TRANSITION_META_KEY,
      "exit",
    );

    await reconcileDesignModeTransition(created.workspaceId);

    expect(getWorkspace(created.workspaceId).kind).toBe("code");
    expect(
      getWorkspaceMeta(created.workspaceId, DESIGN_MODE_TRANSITION_META_KEY),
    ).toBe("");
    await writeFile(path.join(created.path, "README.md"), "writable\n");

    await deleteWorkspace({
      workspaceId: created.workspaceId,
      includeBranch: true,
    });
  });

  it("migrateWorktreesToNewRoot relocates worktrees (git move) + updates the registry", async () => {
    const ws = await createWorkspace({ repoRoot });
    const oldPath = ws.path;
    expect(oldPath.startsWith(worktreesRoot())).toBe(true);
    const newRoot = path.join(workdir, "visible-workspaces");

    const res = await migrateWorktreesToNewRoot(worktreesRoot(), newRoot);
    expect(res).toEqual({ moved: 1, failed: 0 });

    const newPath = path.join(newRoot, path.relative(worktreesRoot(), oldPath));
    expect(existsSync(newPath)).toBe(true); // moved on disk
    expect(existsSync(oldPath)).toBe(false); // source gone
    expect(getWorkspace(ws.workspaceId).path).toBe(newPath); // registry updated
    // git move kept the worktree pointers valid → git still operates there.
    const out = await execFileAsync("git", [
      "-C",
      newPath,
      "rev-parse",
      "--is-inside-work-tree",
    ]);
    expect(out.stdout.trim()).toBe("true");

    // Idempotent: the path is now outside the legacy root → a re-run is a no-op.
    const again = await migrateWorktreesToNewRoot(worktreesRoot(), newRoot);
    expect(again).toEqual({ moved: 0, failed: 0 });
  });

  it("relocation skips lifecycle-owned paths and never adopts an occupied destination", async () => {
    const pending = await createWorkspace({ repoRoot });
    const pendingRow = getWorkspace(pending.workspaceId);
    beginWorkspaceLifecycle({
      workspaceId: pendingRow.id,
      operation: "archive",
      phase: "prepared",
      sourcePath: pendingRow.path,
      targetPath: null,
      sourceBranch: pendingRow.branch,
      targetBranch: null,
      createFrom: null,
      archiveSnapshot: null,
      archivedHead: null,
      adaptations: [],
      payload: {},
      includeBranch: false,
      startedAt: Date.now(),
    });
    const pendingRoot = path.join(workdir, "pending-destination");
    expect(
      await migrateWorktreesToNewRoot(worktreesRoot(), pendingRoot),
    ).toEqual({ moved: 0, failed: 0 });
    expect(getWorkspace(pendingRow.id).path).toBe(pendingRow.path);
    expect(existsSync(pendingRow.path)).toBe(true);

    // A separate clean row hits a destination another process already owns.
    const clean = await createWorkspace({ repoRoot });
    const cleanRow = getWorkspace(clean.workspaceId);
    const occupiedRoot = path.join(workdir, "occupied-destination");
    const occupiedPath = path.join(
      occupiedRoot,
      path.relative(worktreesRoot(), cleanRow.path),
    );
    await mkdir(occupiedPath, { recursive: true });
    await writeFile(path.join(occupiedPath, "FOREIGN.txt"), "keep\n");
    expect(
      await migrateWorktreesToNewRoot(worktreesRoot(), occupiedRoot),
    ).toEqual({ moved: 0, failed: 1 });
    expect(getWorkspace(cleanRow.id).path).toBe(cleanRow.path);
    expect(await readFile(path.join(occupiedPath, "FOREIGN.txt"), "utf8")).toBe(
      "keep\n",
    );
  });

  it("relocation repairs a crash after git moved the checkout but before the row update", async () => {
    const created = await createWorkspace({ repoRoot });
    const original = getWorkspace(created.workspaceId);
    const newRoot = path.join(workdir, "relocation-crash-destination");
    const newPath = path.join(
      newRoot,
      path.relative(worktreesRoot(), original.path),
    );
    await mkdir(path.dirname(newPath), { recursive: true });
    await execFileAsync("git", [
      "-C",
      repoRoot,
      "worktree",
      "move",
      original.path,
      newPath,
    ]);
    expect(existsSync(original.path)).toBe(false);
    expect(getWorkspace(original.id).path).toBe(original.path);

    expect(await migrateWorktreesToNewRoot(worktreesRoot(), newRoot)).toEqual({
      moved: 1,
      failed: 0,
    });
    expect(getWorkspace(original.id).path).toBe(newPath);
    expect(existsSync(newPath)).toBe(true);
  });

  it("relocation preserves a foreign repository that replaced a stale source checkout", async () => {
    const created = await createWorkspace({ repoRoot });
    const row = getWorkspace(created.workspaceId);
    await rm(row.path, { recursive: true, force: true }); // keep stale Git registration
    await mkdir(row.path, { recursive: true });
    await execFileAsync("git", ["init", "-q", "-b", "main"], {
      cwd: row.path,
    });
    await writeFile(path.join(row.path, "FOREIGN.txt"), "keep\n");

    const destination = path.join(workdir, "safe-relocation-destination");
    expect(
      await migrateWorktreesToNewRoot(worktreesRoot(), destination),
    ).toEqual({ moved: 0, failed: 1 });
    expect(getWorkspace(row.id).path).toBe(row.path);
    expect(await readFile(path.join(row.path, "FOREIGN.txt"), "utf8")).toBe(
      "keep\n",
    );
  });

  it("prepareWorkspaceCreate reserves identity without leaking a folder; create completes at the same path", async () => {
    const prepared = await prepareWorkspaceCreate({ repoRoot });
    expect(prepared.workspaceId).toMatch(/^ws_[0-9a-f]{6}-/);
    // The workspace's number names its branch and folder from the first frame.
    expect(prepared.number).toBe(1);
    expect(prepared.branch).toBe("zeros/w-1");
    expect(path.basename(prepared.path)).toBe("w-1");
    expect(prepared.path.startsWith(worktreesRoot())).toBe(true);
    // Prepare is metadata-only. A timed-out/disconnected caller cannot leak an
    // empty directory; the renderer may still use this final path while settling.
    expect(existsSync(prepared.path)).toBe(false);

    const created = await createWorkspace({
      repoRoot,
      repoSlug: prepared.repoSlug,
      preparedId: prepared.workspaceId,
      preparedBranch: prepared.branch,
    });
    // Same identity end-to-end: the folder the renderer navigated to IS the
    // worktree the engine checked out, under the name it already showed.
    expect(created.workspaceId).toBe(prepared.workspaceId);
    expect(created.path).toBe(prepared.path);
    expect(created.branch).toBe(prepared.branch);
    const dotGit = await stat(path.join(created.path, ".git"));
    expect(dotGit.isFile()).toBe(true); // linked worktree checkout landed
    expect(getWorkspace(created.workspaceId).path).toBe(prepared.path);
    expect(getWorkspace(created.workspaceId).branch).toBe(prepared.branch);
  });

  it("materializes an internal cloud copy at an immutable Git base and publishes its canonical identity atomically", async () => {
    const baseCommit = (
      await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repoRoot })
    ).stdout.trim();
    await writeFile(path.join(repoRoot, "AFTER_EXPORT.txt"), "later\n");
    await execFileAsync("git", ["add", "AFTER_EXPORT.txt"], { cwd: repoRoot });
    await execFileAsync("git", ["commit", "-q", "-m", "later"], {
      cwd: repoRoot,
    });
    const canonicalId = randomUUID();
    let published = 0;
    const created = await createWorkspace(
      { repoRoot, runRepoScripts: false },
      {
        canonicalId,
        exactBaseCommit: baseCommit,
        provision: async ({ workspacePath, canonicalId: observed }) => {
          expect(observed).toBe(canonicalId);
          expect(existsSync(path.join(workspacePath, "AFTER_EXPORT.txt"))).toBe(
            false,
          );
          await writeFile(
            path.join(workspacePath, "FROM_CLOUD.txt"),
            "cloud\n",
          );
        },
        beforePublish: ({ workspaceId }) => {
          expect(getWorkspaceLifecycle(workspaceId)?.phase).toBe(
            "worktree-created",
          );
          published += 1;
        },
      },
    );
    const workspace = getWorkspace(created.workspaceId);
    expect(workspace.canonicalId).toBe(canonicalId);
    expect(workspace.baseBranch).toBe(baseCommit);
    expect(
      await readFile(path.join(workspace.path, "FROM_CLOUD.txt"), "utf8"),
    ).toBe("cloud\n");
    expect(published).toBe(1);
    expect(getWorkspaceLifecycle(created.workspaceId)).toBeNull();
  });

  it("rolls back an internal cloud copy when its atomic publish hook fails", async () => {
    const prepared = await prepareWorkspaceCreate({ repoRoot });
    await expect(
      createWorkspace(
        {
          repoRoot,
          repoSlug: prepared.repoSlug,
          preparedId: prepared.workspaceId,
          preparedBranch: prepared.branch,
          runRepoScripts: false,
        },
        {
          canonicalId: randomUUID(),
          beforePublish: () => {
            throw new Error("portable record import failed");
          },
        },
      ),
    ).rejects.toThrow("portable record import failed");
    expect(existsSync(prepared.path)).toBe(false);
    expect(
      listWorkspaces().some((entry) => entry.id === prepared.workspaceId),
    ).toBe(false);
    expect(getWorkspaceLifecycle(prepared.workspaceId)).toBeNull();
  });

  // Workspace names are their numbers (w-<n>), reserved durably at prepare.
  // prepare writes no workspace row, so the reservation is what keeps a
  // prepared number and name spoken for.
  it("two prepares before either create pick DIFFERENT names", async () => {
    const a = await prepareWorkspaceCreate({ repoRoot });
    const b = await prepareWorkspaceCreate({ repoRoot });
    expect(a.branch).not.toBe(b.branch);
    expect(a.path).not.toBe(b.path);
    expect([a.number, b.number]).toEqual([1, 2]);
    expect([a.branch, b.branch]).toEqual(["zeros/w-1", "zeros/w-2"]);
  });

  it("numbers workspaces permanently: a deleted workspace's number is never reused", async () => {
    const first = await createWorkspace({ repoRoot });
    const second = await createWorkspace({ repoRoot });
    expect([first.number, second.number]).toEqual([1, 2]);
    expect(getWorkspace(second.workspaceId)).toMatchObject({ number: 2, title: null, branch: "zeros/w-2" });
    await deleteWorkspace({ workspaceId: second.workspaceId, includeBranch: true });
    await deleteWorkspace({ workspaceId: first.workspaceId, includeBranch: true });
    const third = await createWorkspace({ repoRoot });
    expect(third.number).toBe(3);
    expect(third.branch).toBe("zeros/w-3");
  });

  it("names a branch w-<n>-2 when w-<n> already exists in the repository", async () => {
    await execFileAsync("git", ["-C", repoRoot, "branch", "zeros/w-1"]);
    const created = await createWorkspace({ repoRoot });
    expect(created.number).toBe(1);
    expect(created.branch).toBe("zeros/w-1-2");
  });

  it("never re-uses a name across many prepares in one repo", async () => {
    const seen = new Set<string>();
    for (let i = 0; i < 30; i++) {
      seen.add((await prepareWorkspaceCreate({ repoRoot })).branch);
    }
    expect(seen.size).toBe(30);
  });

  it("does not reuse the name of an ARCHIVED workspace", async () => {
    const created = await createWorkspace({ repoRoot });
    await archiveWorkspace({
      workspaceId: created.workspaceId,
      stashUncommitted: false,
    });
    // The row survives archiving, so the name stays claimed.
    for (let i = 0; i < 10; i++) {
      const prepared = await prepareWorkspaceCreate({ repoRoot });
      expect(prepared.branch).not.toBe(created.branch);
    }
  });

  it("single-flights duplicate prepared creates and exposes the rowless active phase", async () => {
    const prepared = await prepareWorkspaceCreate({ repoRoot });
    const input = {
      repoRoot,
      repoSlug: prepared.repoSlug,
      preparedId: prepared.workspaceId,
      preparedBranch: prepared.branch,
    };

    const first = createWorkspace(input);
    expect(getWorkspaceLifecycleStatus(prepared.workspaceId)).toMatchObject({
      active: true,
      operation: "create",
      phase: null,
    });
    const second = createWorkspace(input);
    expect(second).toBe(first);

    const [a, b] = await Promise.all([first, second]);
    expect(b).toEqual(a);
    expect(getWorkspaceLifecycleStatus(prepared.workspaceId)).toEqual({
      active: false,
      operation: null,
      phase: null,
      startedAt: null,
    });
    await expect(
      execFileAsync("git", [
        "-C",
        repoRoot,
        "show-ref",
        "--verify",
        `refs/zeros/create/${prepared.workspaceId}`,
      ]),
    ).rejects.toBeTruthy();
  });

  it("keeps a repository's human folder stable when a same-basename repo is registered later", async () => {
    const first = await createWorkspace({ repoRoot });
    const firstRow = getWorkspace(first.workspaceId);
    const firstDirectory = path.dirname(first.path);
    upsertRepoByRoot({ repoRoot, repoSlug: firstRow.repoSlug });

    const otherRoot = path.join(workdir, "other", path.basename(repoRoot));
    await mkdir(otherRoot, { recursive: true });
    await execFileAsync("git", ["init", "-q", "-b", "main"], {
      cwd: otherRoot,
    });
    // Needs a commit like any real repo: prepareWorkspaceCreate rejects an
    // unborn HEAD. This fixture only exists to collide on folder basename.
    await execFileAsync("git", ["config", "user.email", "test@test"], {
      cwd: otherRoot,
    });
    await execFileAsync("git", ["config", "user.name", "test"], {
      cwd: otherRoot,
    });
    await execFileAsync(
      "git",
      ["commit", "-q", "--allow-empty", "-m", "init"],
      { cwd: otherRoot },
    );
    upsertRepoByRoot({ repoRoot: otherRoot, repoSlug: "same-name-other" });

    const sameOwner = await prepareWorkspaceCreate({
      repoRoot,
      repoSlug: firstRow.repoSlug,
    });
    expect(path.dirname(sameOwner.path)).toBe(firstDirectory);

    const collidingOwner = await prepareWorkspaceCreate({
      repoRoot: otherRoot,
      repoSlug: "same-name-other",
    });
    expect(path.basename(path.dirname(collidingOwner.path))).toBe(
      "same-name-other",
    );
  });

  it("does not perpetuate the legacy repoSlug/workspaceId folder layout", async () => {
    const first = await createWorkspace({ repoRoot });
    const row = getWorkspace(first.workspaceId);
    const legacyPath = path.join(worktreesRoot(), row.repoSlug, row.id);
    await mkdir(path.dirname(legacyPath), { recursive: true });
    await execFileAsync("git", [
      "-C",
      repoRoot,
      "worktree",
      "move",
      row.path,
      legacyPath,
    ]);
    updateWorkspace(row.id, { path: legacyPath });

    const prepared = await prepareWorkspaceCreate({
      repoRoot,
      repoSlug: row.repoSlug,
    });
    expect(path.basename(path.dirname(prepared.path))).toBe(
      path.basename(repoRoot),
    );
    expect(path.basename(prepared.path)).not.toMatch(
      /^ws_[a-z0-9]{6}-[a-z0-9-]+$/,
    );
  });

  it("never claims an empty folder that appears after prepare", async () => {
    const prepared = await prepareWorkspaceCreate({ repoRoot });
    await mkdir(prepared.path, { recursive: true });

    await expect(
      createWorkspace({
        repoRoot,
        repoSlug: prepared.repoSlug,
        preparedId: prepared.workspaceId,
        preparedBranch: prepared.branch,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });

    // The unrelated folder is untouched, no hidden row was published, and the
    // operation never created/deleted the prepared branch.
    expect((await stat(prepared.path)).isDirectory()).toBe(true);
    expect(() => getWorkspace(prepared.workspaceId)).toThrow(/not found/i);
    const { stdout } = await execFileAsync("git", [
      "-C",
      repoRoot,
      "branch",
      "--list",
      prepared.branch,
    ]);
    expect(stdout.trim()).toBe("");
  });

  it("prepared create rejects a malformed prepared branch", async () => {
    const prepared = await prepareWorkspaceCreate({ repoRoot });
    await expect(
      createWorkspace({
        repoRoot,
        repoSlug: prepared.repoSlug,
        preparedId: prepared.workspaceId,
        preparedBranch: "main", // arbitrary refs are never accepted
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  });

  it("prepared create rejects a reserved name and a hostile prefix", async () => {
    // Settings → Git (2026-07-29) made the branch PREFIX optional, so the
    // shape gate can no longer lean on a mandatory `zeros/` namespace to keep
    // these out. "Main" matters most: on a case-insensitive filesystem
    // `refs/heads/Main` is the same loose ref as `main`.
    for (const preparedBranch of [
      "Main",
      "Master",
      "Release",
      "--upload-pack=x/Cream",
      "-Cream",
      "zeros/../../Cream",
      "a..b/Cream",
    ]) {
      const prepared = await prepareWorkspaceCreate({ repoRoot });
      await expect(
        createWorkspace({
          repoRoot,
          repoSlug: prepared.repoSlug,
          preparedId: prepared.workspaceId,
          preparedBranch,
        }),
      ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    }
  });

  it("prepared create accepts an allocator name under any valid prefix", async () => {
    // The other half of the gate: a configured prefix must still round-trip.
    const prepared = await prepareWorkspaceCreate({ repoRoot });
    const created = await createWorkspace({
      repoRoot,
      repoSlug: prepared.repoSlug,
      preparedId: prepared.workspaceId,
      preparedBranch: "jordan/Cream",
    });
    expect(created.branch).toBe("jordan/Cream");
  });

  it("prepared create never deletes a branch that appeared after prepare", async () => {
    const prepared = await prepareWorkspaceCreate({ repoRoot });
    await execFileAsync("git", [
      "-C",
      repoRoot,
      "branch",
      prepared.branch,
      "main",
    ]);
    const before = (
      await execFileAsync("git", ["-C", repoRoot, "rev-parse", prepared.branch])
    ).stdout.trim();

    await expect(
      createWorkspace({
        repoRoot,
        repoSlug: prepared.repoSlug,
        preparedId: prepared.workspaceId,
        preparedBranch: prepared.branch,
      }),
    ).rejects.toMatchObject({ code: "WORKSPACE_ALREADY_EXISTS" });

    const after = (
      await execFileAsync("git", ["-C", repoRoot, "rev-parse", prepared.branch])
    ).stdout.trim();
    expect(after).toBe(before);
    expect(existsSync(prepared.path)).toBe(false);
  });

  it("prepared create fails cleanly when the announced target is not empty", async () => {
    const prepared = await prepareWorkspaceCreate({ repoRoot });
    // Something occupied the final path between prepare and create.
    await mkdir(prepared.path, { recursive: true });
    await writeFile(path.join(prepared.path, "intruder.txt"), "x");
    await expect(
      createWorkspace({
        repoRoot,
        repoSlug: prepared.repoSlug,
        preparedId: prepared.workspaceId,
        preparedBranch: prepared.branch,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    // No half-created DB row.
    expect(listWorkspaces().some((w) => w.id === prepared.workspaceId)).toBe(
      false,
    );
  });

  it("startup rolls back a checkout whose create provisioning never completed", async () => {
    const created = await createWorkspace({ repoRoot });
    const row = getWorkspace(created.workspaceId);
    const optimisticChatId = "optimistic-create-chat";
    upsertChat({
      id: optimisticChatId,
      folder: row.path,
      agentId: "codex",
      agentName: "Codex",
      model: null,
      effort: "",
      permissionMode: "default",
      lastModeId: null,
      prePlanModeId: null,
      fast: false,
      additionalDirectories: [],
      title: "Never published",
      createdAt: 1,
      updatedAt: 1,
      sessionId: null,
      pinned: false,
      archived: false,
      sourceChatId: null,
      kind: "chat",
    });
    await execFileAsync("git", [
      "-C",
      repoRoot,
      "update-ref",
      `refs/zeros/create/${row.id}`,
      row.branch,
    ]);
    beginWorkspaceLifecycle({
      workspaceId: row.id,
      operation: "create",
      phase: "worktree-created",
      sourcePath: row.path,
      targetPath: row.path,
      sourceBranch: row.branch,
      targetBranch: row.branch,
      createFrom: row.baseBranch,
      archiveSnapshot: null,
      archivedHead: null,
      adaptations: [],
      payload: { seedFiles: true, optimisticChatId },
      includeBranch: true,
      startedAt: Date.now(),
    });
    expect(listWorkspaces().some((workspace) => workspace.id === row.id)).toBe(
      false,
    );

    expect(await reconcileInterruptedWorkspaceLifecycles()).toEqual({
      recovered: 1,
      failed: 0,
    });
    expect(existsSync(row.path)).toBe(false);
    expect(listWorkspaces().some((workspace) => workspace.id === row.id)).toBe(
      false,
    );
    expect(getChat(optimisticChatId)).toBeNull();
    await expect(
      execFileAsync("git", [
        "-C",
        repoRoot,
        "show-ref",
        "--verify",
        `refs/heads/${row.branch}`,
      ]),
    ).rejects.toBeTruthy();
  });

  it("retains create recovery state when a proven checkout survives without a Git registration", async () => {
    const created = await createWorkspace({ repoRoot });
    const row = getWorkspace(created.workspaceId);
    beginWorkspaceLifecycle({
      workspaceId: row.id,
      operation: "create",
      phase: "worktree-created",
      sourcePath: row.path,
      targetPath: row.path,
      sourceBranch: row.branch,
      targetBranch: row.branch,
      createFrom: row.baseBranch,
      archiveSnapshot: null,
      archivedHead: null,
      adaptations: [],
      payload: { seedFiles: true },
      includeBranch: true,
      startedAt: Date.now(),
    });

    // Reproduce a partial external/unregister failure: the checkout directory
    // survives, but its common-dir registration is gone. Recovery must not
    // recursively delete the ambiguous occupant or discard its hidden journal.
    const dotGit = await readFile(path.join(row.path, ".git"), "utf8");
    const gitDir = dotGit.match(/^gitdir: (.+)$/m)?.[1];
    expect(gitDir).toBeTruthy();
    await rm(gitDir as string, { recursive: true, force: true });

    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await reconcileInterruptedWorkspaceLifecycles()).toEqual({
        recovered: 0,
        failed: 1,
      });
      // The retained journal repeats at every launch, so the line names the fix.
      expect(String(logged.mock.calls.at(-1)?.[0])).toMatch(
        /lifecycle recovery failed for create .*Create rollback is still pending.*\(Close processes using the workspace folder, then restart Zeros to retry recovery\.\)/,
      );
    } finally {
      logged.mockRestore();
    }
    expect(existsSync(row.path)).toBe(true);
    expect(getWorkspace(row.id).id).toBe(row.id);
    expect(getWorkspaceLifecycleStatus(row.id)).toMatchObject({
      active: false,
      operation: "create",
      phase: "worktree-created",
    });
  });

  it("never publishes or removes a foreign repository that replaces a create target behind a stale registration", async () => {
    const created = await createWorkspace({ repoRoot });
    const row = getWorkspace(created.workspaceId);
    await execFileAsync("git", [
      "-C",
      repoRoot,
      "update-ref",
      `refs/zeros/create/${row.id}`,
      row.branch,
    ]);
    beginWorkspaceLifecycle({
      workspaceId: row.id,
      operation: "create",
      phase: "work-applied",
      sourcePath: row.path,
      targetPath: row.path,
      sourceBranch: row.branch,
      targetBranch: row.branch,
      createFrom: row.baseBranch,
      archiveSnapshot: null,
      archivedHead: null,
      adaptations: [],
      payload: { seedFiles: true },
      includeBranch: true,
      startedAt: Date.now(),
    });

    // Leave the parent repository's registration stale, then put a genuinely
    // unrelated repository at the human-readable target. Recovery must verify
    // the folder's own Git identity before either publishing or removing it.
    await rm(row.path, { recursive: true, force: true });
    await mkdir(row.path, { recursive: true });
    await execFileAsync("git", ["init", "-q", "-b", "main"], {
      cwd: row.path,
    });
    await writeFile(path.join(row.path, "FOREIGN.txt"), "keep\n");

    expect(await reconcileInterruptedWorkspaceLifecycles()).toEqual({
      recovered: 0,
      failed: 1,
    });
    expect(listWorkspaces().some((workspace) => workspace.id === row.id)).toBe(
      false,
    );
    expect(getWorkspaceLifecycleStatus(row.id)).toMatchObject({
      operation: "create",
      phase: "work-applied",
    });
    expect(await readFile(path.join(row.path, "FOREIGN.txt"), "utf8")).toBe(
      "keep\n",
    );
  });

  it("startup publishes a fully provisioned create interrupted before its DB commit", async () => {
    const created = await createWorkspace({ repoRoot });
    const row = getWorkspace(created.workspaceId);
    beginWorkspaceLifecycle({
      workspaceId: row.id,
      operation: "create",
      phase: "work-applied",
      sourcePath: row.path,
      targetPath: row.path,
      sourceBranch: row.branch,
      targetBranch: row.branch,
      createFrom: row.baseBranch,
      archiveSnapshot: null,
      archivedHead: null,
      adaptations: [],
      payload: { seedFiles: true },
      includeBranch: true,
      startedAt: Date.now(),
    });

    expect(await reconcileInterruptedWorkspaceLifecycles()).toEqual({
      recovered: 1,
      failed: 0,
    });
    expect(getWorkspace(row.id)).toMatchObject({
      id: row.id,
      path: row.path,
      present: true,
    });
  });

  it("prepared create rejects a malformed prepared id", async () => {
    await expect(
      createWorkspace({
        repoRoot,
        repoSlug: "repo",
        preparedId: "../../escape",
        preparedBranch: "zeros/orchid-1234",
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  });

  it("prepared create rejects an incomplete identity pair", async () => {
    const prepared = await prepareWorkspaceCreate({ repoRoot });
    await expect(
      createWorkspace({
        repoRoot,
        repoSlug: prepared.repoSlug,
        preparedId: prepared.workspaceId,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(existsSync(prepared.path)).toBe(false);
  });

  it("prepareWorkspaceCreate rejects a repo with no commits, before reserving anything", async () => {
    // Freshly `git init`'d, never committed — passes isRepo but has an unborn
    // HEAD, so there's no base commit for `git worktree add`. Rejecting in
    // PREPARE is what keeps the renderer from navigating to an announced path
    // and spawning a provisional chat it then has to roll back.
    const unborn = path.join(workdir, "unborn");
    await mkdir(unborn, { recursive: true });
    await execFileAsync("git", ["init", "-q", "-b", "main"], { cwd: unborn });
    await writeFile(path.join(unborn, "a.txt"), "hi\n");

    await expect(
      prepareWorkspaceCreate({ repoRoot: unborn }),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      message: expect.stringContaining("no commits yet"),
    });

    // The check runs before repoSlug derivation, so an origin-less local repo
    // gets the actionable message rather than "Could not read origin URL".
    await expect(
      prepareWorkspaceCreate({ repoRoot: unborn }),
    ).rejects.not.toMatchObject({ code: "NOT_A_REPO" });

    // Once it has a commit, prepare succeeds — same repo, nothing else changed.
    await execFileAsync("git", ["config", "user.email", "test@test"], {
      cwd: unborn,
    });
    await execFileAsync("git", ["config", "user.name", "test"], {
      cwd: unborn,
    });
    await execFileAsync("git", ["add", "-A"], { cwd: unborn });
    await execFileAsync("git", ["commit", "-q", "-m", "first"], {
      cwd: unborn,
    });
    const prepared = await prepareWorkspaceCreate({
      repoRoot: unborn,
      repoSlug: "unborn",
    });
    expect(prepared.workspaceId).toMatch(/^ws_[0-9a-f]{6}-/);
  });

  it("createWorkspace still rejects an unborn HEAD when prepare was skipped", async () => {
    // createWorkspace is callable without a prepare (relay/adopt/tests), so the
    // guard stays in both phases rather than moving.
    const unborn = path.join(workdir, "unborn-direct");
    await mkdir(unborn, { recursive: true });
    await execFileAsync("git", ["init", "-q", "-b", "main"], { cwd: unborn });

    await expect(
      createWorkspace({ repoRoot: unborn, repoSlug: "unborndirect" }),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      message: expect.stringContaining("no commits yet"),
    });
  });

  it.each([false, true])("creates and rolls back linked worktrees from a truly empty clone (old Git=%s)", async (oldGit) => {
    const runGit = gitCommands.runGit;
    const engineGit = vi.spyOn(gitCommands, "runGit").mockImplementation(async (cwd, args, options) => {
      if (oldGit && args[0] === "worktree" && args[1] === "add" && args.includes("--orphan")) {
        throw new GitError({ code: "GIT_COMMAND_FAILED", message: "Unsupported option", context: { stderr: "error: unknown option `orphan'" } });
      }
      return runGit(cwd, args, options);
    });
    const remote = path.join(workdir, "empty.git"), clone = path.join(workdir, "empty-clone");
    const git = async (cwd: string, ...args: string[]) => (await execFileAsync("git", args, { cwd })).stdout.trim();
    await git(workdir, "init", "--bare", "--initial-branch=trunk", remote);
    await git(workdir, "-c", "init.defaultBranch=master", "clone", "--", remote, clone);
    const prepared = await prepareWorkspaceCreate({ repoRoot: clone, repoSlug: "empty-clone" });
    const workspace = await createWorkspace({ repoRoot: clone, repoSlug: prepared.repoSlug,
      preparedId: prepared.workspaceId, preparedBranch: prepared.branch });
    expect(getWorkspace(workspace.workspaceId).baseBranch).toBe("trunk");
    expect(await git(workspace.path, "symbolic-ref", "--short", "HEAD")).toBe(workspace.branch);
    await expect(git(workspace.path, "rev-parse", "--verify", "HEAD")).rejects.toThrow();
    expect(await git(workspace.path, "status", "--porcelain")).toBe("");
    expect(await git(remote, "for-each-ref")).toBe("");
    const failed = await prepareWorkspaceCreate({ repoRoot: clone, repoSlug: "empty-clone" });
    const hooks = vi.spyOn(setupHooks, "runSetupHooks").mockRejectedValueOnce(new Error("provisioning failed"));
    try {
      await expect(createWorkspace({ repoRoot: clone, repoSlug: failed.repoSlug,
        preparedId: failed.workspaceId, preparedBranch: failed.branch })).rejects.toThrow("provisioning failed");
    } finally {
      hooks.mockRestore();
      engineGit.mockRestore();
    }
    expect(existsSync(failed.path)).toBe(false);
    expect(await git(clone, "worktree", "list", "--porcelain")).not.toContain(failed.branch);
  });

  it("rejects an unborn clone before creating a tab when its default branch cannot be verified", async () => {
    const root = path.join(workdir, "unavailable-source");
    await execFileAsync("git", ["init", root]);
    await execFileAsync("git", ["remote", "add", "origin", path.join(workdir, "missing.git")], { cwd: root });
    await expect(prepareWorkspaceCreate({ repoRoot: root, repoSlug: "unavailable-source" }))
      .rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  });

  it("asks the user to connect GitHub before creating from an empty GitHub repository", async () => {
    const root = path.join(workdir, "empty-github");
    await execFileAsync("git", ["init", root]);
    const url = "https://github.com/example/empty.git";
    await execFileAsync("git", ["remote", "add", "origin", url], { cwd: root });
    const runGit = gitCommands.runGit;
    const remote = vi.spyOn(gitCommands, "runGit").mockImplementation(async (cwd, args, options) => {
      if (args[0] === "remote" && args[1] === "get-url") return { stdout: url, stderr: "" };
      if (args[0] === "ls-remote" || args[0] === "fetch") return { stdout: "", stderr: "" };
      return runGit(cwd, args, options);
    });
    const defaultBranch = vi.spyOn(github, "repositoryDefaultBranch").mockRejectedValue(
      new GitError({ code: "NOT_AUTHENTICATED", message: "Not signed in to GitHub" }));
    try {
      await expect(prepareWorkspaceCreate({ repoRoot: root, repoSlug: "empty-github" })).rejects.toMatchObject({
        code: "NOT_AUTHENTICATED",
        message: expect.stringContaining("Connect GitHub in Settings → Integrations"),
      });
    } finally {
      defaultBranch.mockRestore();
      remote.mockRestore();
    }
  });

  it.each([false, true])("restores an archived unborn worktree without creating a commit (draft=%s)", async (draft) => {
    const remote = path.join(workdir, "unborn-restore.git");
    const clone = path.join(workdir, "unborn-restore");
    const git = async (cwd: string, ...args: string[]) => (await execFileAsync("git", args, { cwd })).stdout.trim();
    await git(workdir, "init", "--bare", "--initial-branch=trunk", remote);
    await git(workdir, "clone", "--", remote, clone);
    const created = await createWorkspace({ repoRoot: clone });
    if (draft) await writeFile(path.join(created.path, "draft.txt"), "keep this\n");
    await archiveWorkspace({ workspaceId: created.workspaceId, stashUncommitted: true });
    const restored = await restoreWorkspace(created.workspaceId);
    expect(await git(restored.path, "symbolic-ref", "--short", "HEAD")).toBe(created.branch);
    await expect(git(restored.path, "rev-parse", "--verify", "HEAD")).rejects.toThrow();
    expect(await git(restored.path, "status", "--porcelain")).toBe(draft ? "?? draft.txt" : "");
    if (draft) expect(await readFile(path.join(restored.path, "draft.txt"), "utf8")).toBe("keep this\n");
  });

  it("Initialize Git makes an empty folder workspace-ready end to end", async () => {
    // The exact journey both guards point at: a folder that can't host a
    // workspace → Initialize Git → create succeeds. An EMPTY folder is the case
    // that used to dead-end, because `git commit` exits 1 on nothing-to-commit
    // and Initialize Git was the only remediation offered.
    const folder = path.join(workdir, "empty-project");
    await mkdir(folder, { recursive: true });

    await expect(
      prepareWorkspaceCreate({ repoRoot: folder }),
    ).rejects.toMatchObject({ code: "NOT_A_REPO" });

    await initRepoInPlace(folder);

    const prepared = await prepareWorkspaceCreate({
      repoRoot: folder,
      repoSlug: "emptyproject",
    });
    const created = await createWorkspace({
      repoRoot: folder,
      repoSlug: prepared.repoSlug,
      preparedId: prepared.workspaceId,
      preparedBranch: prepared.branch,
    });
    expect(created.path).toBe(prepared.path);
    expect((await stat(path.join(created.path, ".git"))).isFile()).toBe(true);
  });

  it("early create failure leaves no announced-path folder", async () => {
    const prepared = await prepareWorkspaceCreate({ repoRoot });
    // Force an early failure: a repoRoot that is not a git repository.
    const notARepo = path.join(workdir, "not-a-repo");
    await mkdir(notARepo, { recursive: true });
    await expect(
      createWorkspace({
        repoRoot: notARepo,
        repoSlug: prepared.repoSlug,
        preparedId: prepared.workspaceId,
      }),
    ).rejects.toMatchObject({ code: "NOT_A_REPO" });
    // Prepare was metadata-only — no orphan folder.
    expect(existsSync(prepared.path)).toBe(false);
  });

  it("creates a workspace from main", async () => {
    const result = await createWorkspace({ repoRoot });
    expect(result.workspaceId).toMatch(/^ws_[0-9a-f]{6}-/);
    // The branch is the workspace's number under the configured prefix.
    expect(result.branch).toBe("zeros/w-1");
    expect(result.status).toBe("in-progress");

    // Folder should exist and be a git worktree.
    const folder = await stat(result.path);
    expect(folder.isDirectory()).toBe(true);
    const dotGit = path.join(result.path, ".git");
    const dotGitStat = await stat(dotGit);
    // Linked worktree: .git is a file pointing into the main repo.
    expect(dotGitStat.isFile()).toBe(true);

    // DB row should exist.
    const ws = getWorkspace(result.workspaceId);
    expect(ws.status).toBe("in-progress");
    expect(ws.repoRoot).toBe(repoRoot);
    expect(ws.path).toBe(result.path);

    // Crash-recovery seed lives in app-data, NOT in the worktree (.zeros retired).
    // Workspace settings live in zeros.db, so a new worktree gets no settings file.
    expect(existsSync(path.join(result.path, ".zeros/settings.toml"))).toBe(
      false,
    );
    expect(existsSync(path.join(result.path, ".zeros/worktree.json"))).toBe(
      false,
    );
    const seed = JSON.parse(
      await readFile(worktreeSeedPath(result.path), "utf8"),
    );
    expect(seed.id).toBe(result.workspaceId);
    expect(seed.repoRoot).toBe(repoRoot);

    // Human-readable layout:
    // <workspaces>/<repository basename>/<display branch>.
    expect(result.path.startsWith(worktreesRoot())).toBe(true);
    expect(path.basename(path.dirname(result.path))).toBe(
      path.basename(repoRoot),
    );
    expect(path.basename(result.path)).toBe(
      result.branch.replace(/^zeros\//, ""),
    );
  });

  it("hasWorkspaceChanges: false when clean + no commits, true when dirty or committed", async () => {
    const created = await createWorkspace({ repoRoot });
    // Fresh worktree: HEAD == base, clean tree → nothing worth a PR.
    expect(await hasWorkspaceChanges(created.workspaceId)).toBe(false);
    // Uncommitted file → dirty tree → has changes.
    await writeFile(path.join(created.path, "new.txt"), "hi\n");
    expect(await hasWorkspaceChanges(created.workspaceId)).toBe(true);
    // Commit it → clean tree again, but a commit on top of base → still changes.
    await stagePaths({ workspaceId: created.workspaceId, paths: ["new.txt"] });
    await commit({ workspaceId: created.workspaceId, message: "add new.txt" });
    expect(await hasWorkspaceChanges(created.workspaceId)).toBe(true);
  });

  it("hasWorkspaceChanges ignores a staged add removed from disk (empty net AD diff)", async () => {
    const created = await createWorkspace({ repoRoot });
    const added = path.join(created.path, "cancelled.txt");
    await writeFile(added, "temporary\n");
    await stagePaths({
      workspaceId: created.workspaceId,
      paths: ["cancelled.txt"],
    });
    await rm(added);

    // The index still contains A and the worktree contains D, but HEAD and the
    // current filesystem are identical. There is nothing to show in All
    // Changes and nothing to submit in a PR.
    expect(await hasWorkspaceChanges(created.workspaceId)).toBe(false);
  });

  it("fetches + bases a new worktree on the latest origin/<default>, not stale local main", async () => {
    // Advance origin/main from a SECOND clone so repoRoot's local main AND its
    // cached origin/main are both behind — only a fetch sees the new tip.
    const other = path.join(workdir, "other");
    await execFileAsync("git", [
      "clone",
      "-q",
      path.join(workdir, "remote"),
      other,
    ]);
    await execFileAsync("git", ["-C", other, "config", "user.email", "o@o"]);
    await execFileAsync("git", ["-C", other, "config", "user.name", "o"]);
    await writeFile(path.join(other, "remote-only.txt"), "from origin\n");
    await execFileAsync("git", ["-C", other, "add", "."]);
    await execFileAsync("git", ["-C", other, "commit", "-q", "-m", "ahead"]);
    await execFileAsync("git", ["-C", other, "push", "-q", "origin", "main"]);
    const remoteTip = (
      await execFileAsync("git", ["-C", other, "rev-parse", "HEAD"])
    ).stdout.trim();

    const localHead = (
      await execFileAsync("git", ["-C", repoRoot, "rev-parse", "HEAD"])
    ).stdout.trim();
    expect(localHead).not.toBe(remoteTip); // repoRoot is behind the remote

    await execFileAsync("git", ["-C", other, "push", "-q", "origin", "HEAD:refs/heads/unrelated", "HEAD:refs/tags/unrelated"]);
    const ws = await createWorkspace({ repoRoot });
    const wtHead = (
      await execFileAsync("git", ["-C", ws.path, "rev-parse", "HEAD"])
    ).stdout.trim();
    expect(wtHead).toBe(remoteTip); // fetched the new tip and forked from it
    expect(wtHead).not.toBe(localHead); // NOT the stale local checkout
    expect(existsSync(path.join(ws.path, "remote-only.txt"))).toBe(true);
    expect((await execFileAsync("git", ["-C", repoRoot, "for-each-ref", "refs/remotes/origin/unrelated", "refs/tags/unrelated"])).stdout).toBe("");
    // Persisted baseBranch is the plain branch name, never "origin/main".
    expect(getWorkspace(ws.workspaceId).baseBranch).toBe("main");
  });

  it.each(["clean", "untracked", "committed", "staged", "replaced", "renamed", "redirected", "lock", "unchanged"] as const)("retries an old offline start with %s work", async kind => {
    const git = async (cwd: string, ...args: string[]) => (await execFileAsync("git", args, { cwd })).stdout.trim();
    const origin = path.join(workdir, "remote"), saved = path.join(workdir, "offline");
    const start = await git(repoRoot, "rev-parse", "HEAD");
    const ref = "refs/remotes/origin/main";
    await git(repoRoot, "update-ref", "-d", ref);
    await execFileAsync("git", ["update-ref", ref, start], { cwd: repoRoot,
      env: { ...process.env, GIT_COMMITTER_DATE: new Date(Date.now() - 3 * 86_400_000).toISOString() } });
    const writer = path.join(workdir, "writer");
    await git(repoRoot, "clone", "-q", origin, writer);
    await git(writer, "-c", "user.name=test", "-c", "user.email=test@test", "commit", "--allow-empty", "-qm", "new main");
    const tip = await git(writer, "rev-parse", "HEAD");
    await git(writer, "push", "-q", "origin", "main");
    expect(await git(repoRoot, "rev-parse", ref)).toBe(start);
    await rename(origin, saved);
    const ws = await createWorkspace({ repoRoot });
    expect(await git(ws.path, "rev-parse", "HEAD")).toBe(start);
    expect(ws.baseRefresh).toBeTruthy();
    const { workspaceBaseRefresh } = await import("../workspace-base-refresh");
    const read = (retry = false) => workspaceBaseRefresh(ws.workspaceId, ws.baseRefresh!, retry);
    updateWorkspace(ws.workspaceId, { title: "New name" });
    expect(await read()).toMatchObject({ state: "failed", name: "New name", branch: "main", days: 3 });
    if (kind === "clean") {
      await git(ws.path, "config", "branch." + ws.branch + ".mergeOptions", "--squash");
      const other = await createWorkspace({ repoRoot });
      expect(await workspaceBaseRefresh(other.workspaceId, other.baseRefresh!, false)).toMatchObject({ state: "failed" });
      await workspaceBaseRefresh(ws.workspaceId, ws.baseRefresh!, false, true);
      expect(await workspaceBaseRefresh(other.workspaceId, other.baseRefresh!, false)).toEqual({ state: "quiet" });
      expect(await read()).toMatchObject({ state: "failed" });
      expect(await read(true)).toMatchObject({ state: "failed" });
    }
    if (kind === "redirected") {
      await git(repoRoot, "remote", "set-url", "origin", saved);
      await read(true);
      expect(await git(repoRoot, "rev-parse", ref)).toBe(start);
      expect(await git(ws.path, "rev-parse", "HEAD")).toBe(start);
      return;
    }
    if (kind === "renamed") await git(saved, "branch", "-m", "main", "trunk");
    const clean = kind === "clean" || kind === "renamed";
    if (kind === "replaced") {
      await rename(ws.path, ws.path + "-moved");
      await git(repoRoot, "clone", "-q", saved, ws.path);
      await git(ws.path, "switch", "-qc", ws.branch, start);
    } else if (kind === "lock" || kind === "unchanged") {
      await rename(saved, origin);
      const original = gitCommands.runGit, beforeSpawn = vi.fn();
      const spy = vi.spyOn(gitCommands, "runGit").mockImplementation(async (cwd, args, options) => {
        if (args[0] !== "merge") return original(cwd, args, options);
        if (kind === "unchanged") return { stdout: "", stderr: "" };
        const lock = await git(cwd, "rev-parse", "--git-path", "index.lock");
        await writeFile(path.resolve(cwd, lock), "");
        return original(cwd, args, { ...options, beforeSpawn });
      });
      try {
        expect(await read(true)).toMatchObject({ state: "failed" });
        if (kind === "lock") expect(beforeSpawn).toHaveBeenCalledOnce();
      } finally { spy.mockRestore(); }
      return;
    } else if (!clean) {
      await writeFile(path.join(ws.path, "work"), "mine");
      if (kind !== "untracked") await git(ws.path, "add", "work");
      if (kind === "committed") await git(ws.path, "commit", "-qm", "mine");
    }
    const before = await git(ws.path, "rev-parse", "HEAD");
    await rename(saved, origin);
    const expected = { state: clean ? "updated" : "has-work" };
    expect(await Promise.all([read(true), read(true)])).toEqual([expected, expected]);
    expect(await git(ws.path, "rev-parse", "HEAD")).toBe(clean ? tip : before);
    if (kind === "renamed") expect(getWorkspace(ws.workspaceId).baseBranch).toBe("trunk");
    if (kind === "replaced") return;
    if (!clean) expect(await readFile(path.join(ws.path, "work"), "utf8")).toBe("mine");
    expect((await status(ws.workspaceId, { includeSummary: true })).summary?.base?.behind).toBe(clean ? 0 : 1);
  });

  it("stays quiet for a recent offline base, an explicit branch, and an unrelated fallback", async () => {
    await rename(path.join(workdir, "remote"), path.join(workdir, "offline"));
    const recent = await createWorkspace({ repoRoot });
    const { workspaceBaseRefresh } = await import("../workspace-base-refresh");
    expect(await workspaceBaseRefresh(recent.workspaceId, recent.baseRefresh!, false)).toEqual({ state: "quiet" });
    expect((await createWorkspace({ repoRoot, baseBranch: "refs/heads/main" })).baseRefresh).toBeUndefined();
    await execFileAsync("git", ["-C", repoRoot, "branch", "-m", "unrelated"]);
    await execFileAsync("git", ["-C", repoRoot, "update-ref", "-d", "refs/remotes/origin/main"]);
    expect((await createWorkspace({ repoRoot })).baseRefresh).toBeUndefined();
  });

  it("discovers a renamed default even with a stale local remote HEAD", async () => {
    const origin = path.join(workdir, "remote");
    await execFileAsync("git", ["-C", origin, "branch", "-m", "main", "trunk"]);
    expect(getWorkspace((await createWorkspace({ repoRoot })).workspaceId).baseBranch).toBe("trunk");
  });

  it("falls back to the local branch when the repo has no remote", async () => {
    await execFileAsync("git", ["-C", repoRoot, "remote", "remove", "origin"]);
    const localHead = (
      await execFileAsync("git", ["-C", repoRoot, "rev-parse", "HEAD"])
    ).stdout.trim();
    // repoSlug must be explicit now (no origin URL to derive it from).
    const ws = await createWorkspace({ repoRoot, repoSlug: "local-only" });
    const wtHead = (
      await execFileAsync("git", ["-C", ws.path, "rev-parse", "HEAD"])
    ).stdout.trim();
    expect(wtHead).toBe(localHead); // local main, no fetch
    expect(getWorkspace(ws.workspaceId).baseBranch).toBe("main");
  });

  it("Local main: status() resolves a registered repo ROOT to a trunk workspace (no row)", async () => {
    // The trunk has no workspace row — register the repo root so isKnownRepoRoot
    // trusts it, then run a read op against the root directly.
    upsertRepoByRoot({ repoRoot, repoSlug: "test-sample" });
    await writeFile(path.join(repoRoot, "trunk-change.txt"), "x\n");
    const s = await status(repoRoot);
    expect(s.untracked).toContain("trunk-change.txt");
  });

  it("Local main: WRITE ops run against a registered repo ROOT (trunk is editable, not read-only)", async () => {
    // Main used to reject writes with TRUNK_READ_ONLY. It's now a first-class
    // editable workspace — stage + commit directly on the trunk root works.
    upsertRepoByRoot({ repoRoot, repoSlug: "test-sample" });
    await writeFile(path.join(repoRoot, "trunk-edit.txt"), "hello\n");
    await stagePaths({ workspaceId: repoRoot, paths: ["trunk-edit.txt"] });
    const res = await commit({
      workspaceId: repoRoot,
      message: "trunk commit",
    });
    expect(res.sha).toMatch(/^[0-9a-f]{7,40}$/);
    // The commit actually landed on the trunk's HEAD…
    const log = await execFileAsync("git", [
      "-C",
      repoRoot,
      "log",
      "-1",
      "--format=%s",
    ]);
    expect(log.stdout.trim()).toBe("trunk commit");
    // …and the file is no longer dirty.
    const s = await status(repoRoot);
    expect(s.untracked).not.toContain("trunk-edit.txt");
  });

  it("read ops throw for an unregistered path (no trunk fallback)", async () => {
    await expect(status(path.join(workdir, "nope"))).rejects.toThrow();
  });

  it("creates 3 workspaces from the same base with distinct branches", async () => {
    const a = await createWorkspace({ repoRoot });
    const b = await createWorkspace({ repoRoot });
    const c = await createWorkspace({ repoRoot });

    expect(new Set([a.branch, b.branch, c.branch]).size).toBe(3);
    expect(new Set([a.workspaceId, b.workspaceId, c.workspaceId]).size).toBe(3);

    const listed = listWorkspaces();
    expect(listed.map((w) => w.id).sort()).toEqual(
      [a.workspaceId, b.workspaceId, c.workspaceId].sort(),
    );
  });

  it("uses the prompt hint in the workspace identity", async () => {
    const result = await createWorkspace({
      repoRoot,
      prompt: "Add Canvas Zoom support",
    });
    expect(result.workspaceId).toMatch(/add-canvas-zoom-support/);
  });

  it("archives a workspace with uncommitted changes (folder gone, branch kept, archive_snapshot stored)", async () => {
    const created = await createWorkspace({ repoRoot });
    // Make some uncommitted changes (tracked edit + untracked file).
    await writeFile(
      path.join(created.path, "scratch.txt"),
      "uncommitted edit\n",
    );
    await writeFile(path.join(created.path, "README.md"), "# changed\n");

    const result = await archiveWorkspace({
      workspaceId: created.workspaceId,
      stashUncommitted: true,
    });
    // v17: archive captures a durable snapshot (no git stash).
    expect(result.stashRef).toBeNull();
    expect(result.archiveSnapshot).toMatch(/^[0-9a-f]{40,64}$/);

    // Folder should be gone.
    let exists = true;
    try {
      await stat(created.path);
    } catch {
      exists = false;
    }
    expect(exists).toBe(false);

    // Branch still exists on the ref store.
    const { stdout } = await execFileAsync("git", [
      "-C",
      repoRoot,
      "branch",
      "--list",
      created.branch,
    ]);
    expect(stdout.includes(created.branch)).toBe(true);

    // The durable archive snapshot ref exists, pointing at the captured commit.
    const { stdout: refSha } = await execFileAsync("git", [
      "-C",
      repoRoot,
      "rev-parse",
      `refs/zeros/archive/${created.workspaceId}`,
    ]);
    expect(refSha.trim()).toBe(result.archiveSnapshot);

    // DB row reflects archived state — archived is the `archivedAt` flag now;
    // lifecycle `status` is preserved across archive (orthogonal).
    const ws = getWorkspace(created.workspaceId);
    expect(ws.archivedAt).not.toBeNull();
    expect(ws.status).toBe("in-progress");
    expect(ws.stashRef).toBeNull();
    expect(ws.archiveSnapshot).toBe(result.archiveSnapshot);
  });

  it.each([null, "organization-archive-fixture"])(
    "keeps a visible context copy on archive without changing the restore snapshot (owner %s)",
    async (organizationId) => {
      const created = await createWorkspace({ repoRoot });
      // Existing organization-local rows remain supported even though new ones are cloud-only.
      openZerosDb().prepare("UPDATE workspaces SET organization_id = ? WHERE id = ?").run(organizationId, created.workspaceId);
      const workspace = getWorkspace(created.workspaceId);
      await mkdir(path.join(created.path, ".context", "attachments"), { recursive: true });
      await writeFile(path.join(created.path, ".context", "notes.md"), "archive notes\n");
      await writeFile(path.join(created.path, ".context", "attachments", "original.txt"), "restore attachment\n");
      const archived = await archiveWorkspace({ workspaceId: created.workspaceId, stashUncommitted: true });
      // A long temp path (macOS) makes the slug longer than one folder name allows.
      const visible = path.join(stateRoot, "archived-contexts", contextArchive.archivedContextSegment(workspace.repoSlug), path.basename(created.path));

      expect(await readFile(path.join(visible, "notes.md"), "utf8")).toBe("archive notes\n");
      expect(existsSync(path.join(visible, "attachments"))).toBe(false);
      expect(existsSync(created.path)).toBe(false);
      expect(archived.archiveSnapshot).toMatch(/^[0-9a-f]{40,64}$/);
      await writeFile(path.join(visible, "notes.md"), "visible copy edited\n");
      await restoreWorkspace(created.workspaceId);
      expect(await readFile(path.join(created.path, ".context", "notes.md"), "utf8")).toBe("archive notes\n");
      expect(await readFile(path.join(created.path, ".context", "attachments", "original.txt"), "utf8")).toBe("restore attachment\n");
      expect(getWorkspace(created.workspaceId).organizationId ?? null).toBe(organizationId);
    },
  );

  it.each([null, "organization-archive-fixture"].flatMap(organizationId =>
    ["storage-file", "inside-source"].map(failure => ({ organizationId, failure }))))(
    "still archives and restores when the visible copy fails ($failure, owner $organizationId)",
    async ({ organizationId, failure }) => {
      const created = await createWorkspace({ repoRoot });
      openZerosDb().prepare("UPDATE workspaces SET organization_id = ? WHERE id = ?").run(organizationId, created.workspaceId);
      await mkdir(path.join(created.path, ".context", "attachments"), { recursive: true });
      await writeFile(path.join(created.path, ".context", "notes.md"), "archive notes\n");
      await writeFile(path.join(created.path, ".context", "attachments", "original.txt"), "restore attachment\n");
      const storage = path.join(stateRoot, "archived-contexts");
      if (failure === "storage-file") await writeFile(storage, "not an archive directory");
      const copy = contextArchive.archiveContext;
      const copySpy = failure === "inside-source" ? vi.spyOn(contextArchive, "archiveContext")
        .mockImplementation(input => copy({ ...input, channelRoot: path.join(input.sourceRoot, ".context") })) : undefined;
      const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const archived = await archiveWorkspace({ workspaceId: created.workspaceId, stashUncommitted: true });

        expect(existsSync(created.path)).toBe(false);
        expect(getWorkspace(created.workspaceId).archivedAt).not.toBeNull();
        expect(archived.archiveSnapshot).toMatch(/^[0-9a-f]{40,64}$/);
        expect(warnings.mock.calls.filter(([line]) => String(line).startsWith("[archive] context copy skipped")))
          .toEqual([["[archive] context copy skipped reason=copy_failed"]]);
        if (failure === "storage-file") expect(await readFile(storage, "utf8")).toBe("not an archive directory");
        else expect(existsSync(storage)).toBe(false);
        await restoreWorkspace(created.workspaceId);
        expect(await readFile(path.join(created.path, ".context", "notes.md"), "utf8")).toBe("archive notes\n");
        expect(await readFile(path.join(created.path, ".context", "attachments", "original.txt"), "utf8")).toBe("restore attachment\n");
        expect(getWorkspace(created.workspaceId).organizationId ?? null).toBe(organizationId);
      } finally { warnings.mockRestore(); copySpy?.mockRestore(); }
    },
  );

  it("includes a live uncommitted Design draft in archive and restore", async () => {
    const created = await createWorkspace({ repoRoot, kind: "design" });
    const designDirectory = designDirectoryNameFor(created.path);
    const canvas = designDocumentMetadataPath(created.path, designDirectory);
    const frame = path.join(created.path, designDirectory, "draft.html");
    const draft = encodeCanvasFile(
      { version: 3, uncommitted: true },
    );
    await writeFile(canvas, draft);
    await writeFile(frame, "<main>archive me</main>\n");
    const headBefore = (
      await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: created.path })
    ).stdout.trim();
    updateWorkspace(created.workspaceId, { kind: "code" });
    expect(existsSync(path.join(created.path, designDirectory))).toBe(true);

    await archiveWorkspace({
      workspaceId: created.workspaceId,
      stashUncommitted: true,
    });
    const restored = await restoreWorkspace(created.workspaceId);

    expect(await readFile(canvas, "utf8")).toBe(draft);
    expect(await readFile(frame, "utf8")).toBe("<main>archive me</main>\n");
    expect(
      (
        await execFileAsync("git", ["rev-parse", "HEAD"], {
          cwd: restored.path,
        })
      ).stdout.trim(),
    ).toBe(headBefore);
  });

  it("awaits exact watcher retirement before moving an archived checkout", async () => {
    const created = await createWorkspace({ repoRoot });
    const order: string[] = [];

    await archiveWorkspace(
      {
        workspaceId: created.workspaceId,
        stashUncommitted: false,
      },
      undefined,
      async (workspaceId, worktreePath) => {
        expect(workspaceId).toBe(created.workspaceId);
        expect(worktreePath).toBe(created.path);
        expect(existsSync(worktreePath)).toBe(true);
        order.push("suspended");
        return {
          resume() {
            order.push("resumed");
          },
          retire() {
            expect(existsSync(worktreePath)).toBe(false);
            order.push("retired");
          },
        };
      },
    );

    expect(order).toEqual(["suspended", "retired"]);
    expect(getWorkspace(created.workspaceId).archivedAt).not.toBeNull();
  });

  it.each(["nested-project", "..project"])("never archives or deletes across a separately registered nested repository %s", async name => {
    const created = await createWorkspace({ repoRoot });
    const nestedRoot = path.join(created.path, name);
    await mkdir(nestedRoot, { recursive: true });
    await execFileAsync("git", ["init", "-q", "-b", "main"], {
      cwd: nestedRoot,
    });
    upsertRepoByRoot({ repoRoot: nestedRoot, repoSlug: "nested-project" });

    await expect(
      archiveWorkspace({
        workspaceId: created.workspaceId,
        stashUncommitted: true,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(
      deleteWorkspace({
        workspaceId: created.workspaceId,
        includeBranch: false,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });

    expect(existsSync(nestedRoot)).toBe(true);
    expect(getWorkspace(created.workspaceId).archivedAt).toBeNull();
  });

  it("recovers the exact crash seam: directory removed while the DB row is still live", async () => {
    const created = await createWorkspace({ repoRoot });
    await writeFile(path.join(created.path, "WIP.txt"), "must survive\n");
    const snapshot = await snapshotWorkingTree(
      created.path,
      archiveSnapshotRef(created.workspaceId), { largeFiles: "keep" },
    );
    expect(snapshot).toBeTruthy();
    const archivedHead = (
      await execFileAsync("git", ["-C", repoRoot, "rev-parse", created.branch])
    ).stdout.trim();
    beginWorkspaceLifecycle(
      {
        workspaceId: created.workspaceId,
        operation: "archive",
        phase: "worktree-removed",
        sourcePath: created.path,
        targetPath: null,
        sourceBranch: created.branch,
        targetBranch: null,
        createFrom: null,
        archiveSnapshot: snapshot,
        archivedHead,
        adaptations: [],
        payload: {},
        includeBranch: false,
        startedAt: Date.now(),
      },
      { archiveSnapshot: snapshot, archivedHead },
    );
    await execFileAsync("git", [
      "-C",
      repoRoot,
      "worktree",
      "remove",
      "--force",
      created.path,
    ]);

    // This is the field failure: folder gone, archived_at not committed yet.
    expect(getWorkspace(created.workspaceId).archivedAt).toBeNull();
    expect(existsSync(created.path)).toBe(false);
    // Retention must fail closed while the lifecycle intent owns the ref.
    expect(await pruneOrphanArchiveSnapshots()).toBe(0);
    expect(
      (
        await execFileAsync("git", [
          "-C",
          repoRoot,
          "rev-parse",
          archiveSnapshotRef(created.workspaceId),
        ])
      ).stdout.trim(),
    ).toBe(snapshot);

    const recovery = await reconcileInterruptedWorkspaceLifecycles();
    expect(recovery).toEqual({ recovered: 1, failed: 0 });
    const archived = getWorkspace(created.workspaceId);
    expect(archived.archivedAt).not.toBeNull();
    expect(archived.archiveSnapshot).toBe(snapshot);

    await restoreWorkspace(created.workspaceId);
    expect(await readFile(path.join(created.path, "WIP.txt"), "utf8")).toBe(
      "must survive\n",
    );
  });

  it("shares concurrent archive clicks as one engine operation", async () => {
    const created = await createWorkspace({ repoRoot });
    await writeFile(path.join(created.path, "race.txt"), "one snapshot\n");
    const [first, second] = await Promise.all([
      archiveWorkspace({
        workspaceId: created.workspaceId,
        stashUncommitted: true,
      }),
      archiveWorkspace({
        workspaceId: created.workspaceId,
        stashUncommitted: true,
      }),
    ]);
    expect(second.archivedAt).toBe(first.archivedAt);
    expect(second.archiveSnapshot).toBe(first.archiveSnapshot);
    expect(listWorkspaces({ archived: true })).toHaveLength(1);
  });

  it("refuses to archive a worktree whose folder was deleted out-of-band (WORKTREE_MISSING, row untouched)", async () => {
    const created = await createWorkspace({ repoRoot });

    // Simulate an external `rm -rf` / Finder-trash of the worktree folder: the
    // DB row survives, the checkout does not.
    await rm(created.path, { recursive: true, force: true });

    // The presence stamp flips to false on both list + get.
    const listed = listWorkspaces().find((w) => w.id === created.workspaceId);
    expect(listed?.present).toBe(false);
    expect(getWorkspace(created.workspaceId).present).toBe(false);

    // Archiving is REFUSED with the structured code, not silently "succeeded" —
    // otherwise a later restore fabricates a phantom worktree with the same name.
    await expect(
      archiveWorkspace({
        workspaceId: created.workspaceId,
        stashUncommitted: true,
      }),
    ).rejects.toMatchObject({ code: "WORKTREE_MISSING" });

    // The row is left exactly as it was — never flipped to archived, so the
    // renderer's "Delete permanently" is the only path forward.
    const ws = getWorkspace(created.workspaceId);
    expect(ws.archivedAt).toBeNull();
    expect(ws.archiveSnapshot ?? null).toBeNull();
  });

  it("never archives or removes a foreign repository that replaced a stale workspace path", async () => {
    const created = await createWorkspace({ repoRoot });
    // Remove only the directory, deliberately leaving the parent repository's
    // worktree registration behind. Path+branch registration alone therefore
    // still looks valid — the folder's own common Git dir must disprove it.
    await rm(created.path, { recursive: true, force: true });

    // Another tool/user claims the same human-readable folder before the stale
    // renderer row refreshes. Make it a real repository so a path-only archive
    // implementation could successfully snapshot it before deleting it.
    await mkdir(created.path, { recursive: true });
    await execFileAsync("git", ["init", "-q", "-b", "main"], {
      cwd: created.path,
    });
    await writeFile(path.join(created.path, "FOREIGN.txt"), "do not remove\n");

    await expect(
      archiveWorkspace({
        workspaceId: created.workspaceId,
        stashUncommitted: true,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(await readFile(path.join(created.path, "FOREIGN.txt"), "utf8")).toBe(
      "do not remove\n",
    );
    expect(getWorkspace(created.workspaceId).archivedAt).toBeNull();

    // Explicit deletion removes only the stale Zeros record. The disproved
    // checkout ownership also suppresses branch deletion.
    await deleteWorkspace({
      workspaceId: created.workspaceId,
      includeBranch: true,
    });
    expect(await readFile(path.join(created.path, "FOREIGN.txt"), "utf8")).toBe(
      "do not remove\n",
    );
    expect(() => getWorkspace(created.workspaceId)).toThrow(/not found/i);
    const { stdout } = await execFileAsync("git", [
      "-C",
      repoRoot,
      "branch",
      "--list",
      created.branch,
    ]);
    expect(stdout).toContain(created.branch);
  });

  it("restores an archived workspace (folder back, branch checked out, stashed changes re-applied)", async () => {
    const created = await createWorkspace({ repoRoot });
    // Tracked-change so stash captures something.
    await writeFile(path.join(created.path, "README.md"), "# changed\n");

    const archived = await archiveWorkspace({
      workspaceId: created.workspaceId,
      stashUncommitted: true,
    });
    expect(archived.archiveSnapshot).toBeTruthy();

    const restored = await restoreWorkspace(created.workspaceId);
    expect(restored.restoredAt).toBeGreaterThan(0);
    expect(restored.conflicts).toEqual([]);

    // Folder back.
    const folder = await stat(created.path);
    expect(folder.isDirectory()).toBe(true);

    // Uncommitted change re-applied from the snapshot.
    const readme = await readFile(path.join(created.path, "README.md"), "utf8");
    expect(readme).toBe("# changed\n");

    // DB state reset; the latest snapshot remains a recovery point. Restore is the inverse
    // of archive: `archivedAt` clears and `status` is preserved (was in-progress).
    const ws = getWorkspace(created.workspaceId);
    expect(ws.status).toBe("in-progress");
    expect(ws.stashRef).toBeNull();
    expect(ws.archiveSnapshot).toBe(archived.archiveSnapshot);
    expect(ws.archivedAt).toBeNull();
    const refGone = await execFileAsync("git", [
      "-C",
      repoRoot,
      "rev-parse",
      "--verify",
      "--quiet",
      `refs/zeros/archive/${created.workspaceId}`,
    ])
      .then(() => false)
      .catch(() => true);
    expect(refGone).toBe(false);
  });

  it("recognizes a returned folder only when its Git metadata is usable", async () => {
    const created = await createWorkspace({ repoRoot });
    const rescued = `${created.path}.returned`;
    await rename(created.path, rescued);
    expect(getWorkspace(created.workspaceId).present).toBe(false);
    await rename(rescued, created.path);
    expect(getWorkspace(created.workspaceId).present).toBe(true);
    const gitdir = (await readFile(path.join(created.path, ".git"), "utf8"))
      .trim()
      .slice(8);
    await rm(gitdir, { recursive: true });
    expect(getWorkspace(created.workspaceId).present).toBe(false);
  });

  it("rejects oversized common-directory metadata during presence checks", async () => {
    const created = await createWorkspace({ repoRoot });
    const gitdir = (await readFile(path.join(created.path, ".git"), "utf8"))
      .trim()
      .slice(8);
    const commonFile = path.join(gitdir, "commondir");
    const common = await readFile(commonFile, "utf8");
    await writeFile(commonFile, common.trim() + " ".repeat(65536));

    expect(getWorkspace(created.workspaceId).present).toBe(false);
  });

  it("refuses recovery when the checked Git pointer is replaced by a symlink", async () => {
    const created = await createWorkspace({ repoRoot });
    const dotGit = path.join(created.path, ".git");
    const originalPointer = await readFile(dotGit, "utf8");
    const gitdir = originalPointer.trim().slice(8);
    await rm(gitdir, { recursive: true });
    await writeFile(path.join(created.path, "draft.txt"), "returned edits\n");

    const originalMkdir = fs.mkdir.bind(fs);
    let replaced = false;
    const mkdirHook = vi
      .spyOn(fs, "mkdir")
      .mockImplementation(async (...args) => {
        const result = await originalMkdir(...args);
        if (String(args[0]) === path.dirname(gitdir) && !replaced) {
          replaced = true;
          const savedPointer = path.join(created.path, ".git.saved");
          await rename(dotGit, savedPointer);
          await symlink(savedPointer, dotGit);
        }
        return result;
      });
    syncBuiltinESMExports();
    try {
      await expect(
        recoverMissingWorkspace(created.workspaceId),
      ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
      expect(replaced).toBe(true);
      expect(existsSync(gitdir)).toBe(false);
      expect(await readFile(path.join(created.path, "draft.txt"), "utf8")).toBe(
        "returned edits\n",
      );
    } finally {
      mkdirHook.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it("reattaches a returned folder without overwriting edits, deletions or ignored files", async () => {
    const created = await createWorkspace({ repoRoot });
    await rm(path.join(created.path, "README.md"));
    await writeFile(path.join(created.path, "draft.txt"), "returned WIP\n");
    await writeFile(path.join(created.path, ".gitignore"), "private.txt\n");
    await writeFile(path.join(created.path, "private.txt"), "keep this\n");
    const gitdir = (await readFile(path.join(created.path, ".git"), "utf8"))
      .trim()
      .slice(8);
    await rm(gitdir, { recursive: true });
    const result = await recoverMissingWorkspace(created.workspaceId);
    expect(result.workspace.present).toBe(true);
    expect(result.path).toBe(created.path);
    expect(existsSync(path.join(created.path, "README.md"))).toBe(false);
    expect(await readFile(path.join(created.path, "draft.txt"), "utf8")).toBe(
      "returned WIP\n",
    );
    expect(await readFile(path.join(created.path, "private.txt"), "utf8")).toBe(
      "keep this\n",
    );
    expect(
      (
        await execFileAsync("git", [
          "-C",
          created.path,
          "status",
          "--porcelain",
        ])
      ).stdout,
    ).toContain(" D README.md");
  });

  it("recovers a missing live checkout from its retained archive snapshot", async () => {
    const created = await createWorkspace({ repoRoot });
    await writeFile(path.join(created.path, "saved.txt"), "saved WIP\n");
    await archiveWorkspace({
      workspaceId: created.workspaceId,
      stashUncommitted: true,
    });
    await restoreWorkspace(created.workspaceId);
    await rm(created.path, { recursive: true });
    const result = await recoverMissingWorkspace(created.workspaceId);
    expect(result.workspace.id).toBe(created.workspaceId);
    expect(result.workspace.archivedAt).toBeNull();
    expect(await readFile(path.join(result.path, "saved.txt"), "utf8")).toBe(
      "saved WIP\n",
    );
    expect(result.workspace.archiveSnapshot).toBeTruthy();
  });

  it("explicitly removes a missing workspace record when its source repository is also gone", async () => {
    const created = await createWorkspace({ repoRoot });
    await rm(created.path, { recursive: true });
    await rm(repoRoot, { recursive: true });
    await deleteWorkspace({
      workspaceId: created.workspaceId,
      includeBranch: false,
    });
    expect(listWorkspaces()).not.toContainEqual(
      expect.objectContaining({ id: created.workspaceId }),
    );
    expect(() => getWorkspace(created.workspaceId)).toThrow();
  });

  it("verifies recovery sources instead of offering every missing folder Restore", async () => {
    const created = await createWorkspace({ repoRoot });
    await rm(created.path, { recursive: true });
    expect(await getWorkspaceRecoveryInfo(created.workspaceId)).toMatchObject({
      action: "locate",
    });
    updateWorkspace(created.workspaceId, { archiveSnapshot: "f".repeat(40) });
    expect(await getWorkspaceRecoveryInfo(created.workspaceId)).toMatchObject({
      action: "locate",
    });
    await rm(repoRoot, { recursive: true });
    expect(await getWorkspaceRecoveryInfo(created.workspaceId)).toMatchObject({
      action: "none",
    });
  });

  it("rejects removal through a redirected registration even without a second project row", async () => {
    const other = path.join(workdir, "second");
    await execFileAsync("git", ["clone", "-q", repoRoot, other]);
    upsertRepoByRoot({ repoRoot });
    const ws = await createWorkspace({ repoRoot: other });
    await rename(repoRoot, repoRoot + "-old");
    await symlink(other, repoRoot);
    expect.soft(await repositoryRemovalWorkspaces(repoRoot)).toBeNull();
    const stop = vi.fn();
    await expect(deleteWorkspace({ workspaceId: ws.workspaceId, expectedRepoRoot: repoRoot, includeBranch: false }, stop))
      .rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(stop).not.toHaveBeenCalled();
    expect(existsSync(ws.path)).toBe(true);
  });

  it("removes a repository registered through a stable link, including the registration", async () => {
    const { WorkspaceService } = await import("../../workspace/service");
    const { listKnownRepoRoots } = await import("../../db/projects");
    const service = new WorkspaceService(repoRoot);
    const alias = path.join(workdir, "link");
    await symlink(repoRoot, alias);
    await service.handle("project.upsert", { repoRoot: alias });
    const ws = await createWorkspace({ repoRoot });
    expect.soft(await service.handle("project.removalWorkspaces", { repoRoot: alias }))
      .toMatchObject({ workspaces: [{ id: ws.workspaceId }] });
    await service.handle("workspace.deleteFromRepository", {
      workspaceId: ws.workspaceId, expectedRepoRoot: alias, expectedUncommitted: 0,
    });
    expect(existsSync(ws.path)).toBe(false);
    await service.handle("project.remove", { repoRoot: alias });
    expect(listKnownRepoRoots()).not.toContain(repoRoot);
  });

  it("refuses a retargeted link using the original registration returned on add", async () => {
    const { WorkspaceService } = await import("../../workspace/service");
    const service = new WorkspaceService(repoRoot);
    const alias = path.join(workdir, "link"), other = path.join(workdir, "second");
    await execFileAsync("git", ["clone", "-q", repoRoot, other]);
    await symlink(repoRoot, alias);
    const { project } = await service.handle("project.upsert", { repoRoot: alias }) as { project: { repoRoot: string } };
    const ws = await createWorkspace({ repoRoot: other });
    await rm(alias);
    await symlink(other, alias);
    expect(await service.handle("project.removalWorkspaces", { repoRoot: alias, registeredRoot: project.repoRoot }))
      .toMatchObject({ entryOnly: true, workspaces: [] });
    expect(existsSync(ws.path)).toBe(true);
  });

  it("checks the shown count again before each repository deletion", async () => {
    const { WorkspaceService } = await import("../../workspace/service");
    const service = new WorkspaceService(repoRoot);
    const a = await createWorkspace({ repoRoot });
    const b = await createWorkspace({ repoRoot });
    const file = path.join(b.path, "late.txt");
    const stop = vi.fn(async (id: string) => { if (id === a.workspaceId) await writeFile(file, "keep"); });
    service.setWorkspaceProcessReaper(stop);
    const remove = (workspaceId: string, expectedUncommitted: number) =>
      service.handle("workspace.deleteFromRepository", { workspaceId, expectedRepoRoot: repoRoot, expectedUncommitted });
    await remove(a.workspaceId, 0);
    await expect(remove(b.workspaceId, 0)).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(stop).toHaveBeenCalledTimes(1);
    expect(await readFile(file, "utf8")).toBe("keep");
    await remove(b.workspaceId, 1);
    expect(existsSync(b.path)).toBe(false);
  });

  it("preserves a file flushed while the workspace processes stop", async () => {
    const ws = await createWorkspace({ repoRoot });
    const file = path.join(ws.path, "flushed.txt");
    await expect(deleteWorkspace({
      workspaceId: ws.workspaceId, includeBranch: false, expectedRepoRoot: repoRoot, expectedUncommitted: 0,
    }, () => writeFile(file, "keep"))).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(await readFile(file, "utf8")).toBe("keep");
    expect(getWorkspaceLifecycle(ws.workspaceId)).toBeNull();
  });

  it("retains an archived sibling's path inside the removed repository", async () => {
    const { WorkspaceService } = await import("../../workspace/service");
    const service = new WorkspaceService(repoRoot);
    const other = path.join(workdir, "second");
    await execFileAsync("git", ["clone", "-q", repoRoot, other]);
    const ws = await createWorkspace({ repoRoot: other });
    await archiveWorkspace({ workspaceId: ws.workspaceId, stashUncommitted: true });
    const saved = path.join(repoRoot, "archived");
    openZerosDb().prepare("UPDATE workspaces SET path = ? WHERE id = ?").run(saved, ws.workspaceId);
    openZerosDb().prepare("INSERT INTO chats (id, workspace_id, folder, title, archived, created_at, updated_at) VALUES ('kept', ?, ?, 'Keep', 1, 1, 1)")
      .run(ws.workspaceId, path.join(repoRoot, "earlier-path"));
    expect(await service.handle("project.removalWorkspaces", { repoRoot }))
      .toMatchObject({ workspaces: [], retainedRoots: [saved], retainedChatIds: ["kept"] });
  });

  it("rejects removal after an old root becomes a link to another registered clone", async () => {
    const { WorkspaceService } = await import("../../workspace/service");
    const { listKnownRepoRoots } = await import("../../db/projects");
    const service = new WorkspaceService(repoRoot);
    const other = path.join(workdir, "other");
    await execFileAsync("git", ["clone", "-q", repoRoot, other]);
    for (const root of [repoRoot, other]) upsertRepoByRoot({ repoRoot: root });
    const ws = await createWorkspace({ repoRoot: other });
    await rename(repoRoot, repoRoot + "-moved");
    await symlink(other, repoRoot);
    const stop = vi.fn();
    expect.soft(await repositoryRemovalWorkspaces(repoRoot)).toBeNull();
    expect.soft(await repositoryRemovalWorkspaces(other)).toBeNull();
    await expect(deleteWorkspace({ workspaceId: ws.workspaceId, expectedRepoRoot: repoRoot, includeBranch: false }, stop))
      .rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(stop).not.toHaveBeenCalled();
    expect(existsSync(ws.path)).toBe(true);
    await service.handle("project.remove", { repoRoot });
    expect(listKnownRepoRoots()).toEqual([other]);
  });

  it("rejects removal when a workspace pointer was replaced by another clone's pointer", async () => {
    const other = path.join(workdir, "other");
    await execFileAsync("git", ["clone", "-q", repoRoot, other]);
    const a = await createWorkspace({ repoRoot });
    const b = await createWorkspace({ repoRoot: other });
    await writeFile(path.join(a.path, ".git"), await readFile(path.join(b.path, ".git")));
    expect.soft(await repositoryRemovalWorkspaces(repoRoot)).toBeNull();
    const stop = vi.fn();
    await expect(deleteWorkspace({ workspaceId: a.workspaceId, expectedRepoRoot: repoRoot, includeBranch: false }, stop))
      .rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(stop).not.toHaveBeenCalled();
    expect(existsSync(a.path)).toBe(true);
  });

  it("leaves a checkout alone if the linked Git directory now uses another common directory", async () => {
    const ws = await createWorkspace({ repoRoot });
    const pointer = await readFile(path.join(ws.path, ".git"), "utf8");
    const admin = pointer.trim().slice("gitdir: ".length);
    const other = path.join(workdir, "second");
    await execFileAsync("git", ["clone", "-q", repoRoot, other]);
    await writeFile(path.join(admin, "commondir"), path.join(other, ".git"));
    expect(await repositoryRemovalWorkspaces(repoRoot)).toBeNull();
    await rename(path.join(admin, "commondir"), path.join(admin, "missing"));
    expect(await repositoryRemovalWorkspaces(repoRoot)).toBeNull();
  });

  it("reports an unreadable checkout as unchecked during repository removal", async () => {
    const { removalChangeCount } = await import("../diff");
    const ws = await createWorkspace({ repoRoot });
    await rename(ws.path, ws.path + "-missing");
    await expect(removalChangeCount(getWorkspace(ws.workspaceId))).rejects.toThrow();
  });

  it("scopes repository removal to the real checkout before stopping or deleting a workspace", async () => {
    const { WorkspaceService } = await import("../../workspace/service");
    const service = new WorkspaceService(repoRoot);
    const other = path.join(workdir, "second");
    const alias = path.join(workdir, "alias");
    await execFileAsync("git", ["clone", "-q", path.join(workdir, "remote"), other]);
    await symlink(repoRoot, alias);
    const a = await createWorkspace({ repoRoot });
    const b = await createWorkspace({ repoRoot: other });
    // Recreate a database from before distinct slugs, without opening the project list.
    openZerosDb().prepare("UPDATE workspaces SET repo_slug = ? WHERE id = ?").run(getWorkspace(a.workspaceId).repoSlug, b.workspaceId);
    expect(getWorkspace(a.workspaceId).repoSlug).toBe(getWorkspace(b.workspaceId).repoSlug);
    const dirty = path.join(b.path, "keep.txt");
    await writeFile(dirty, "private work");
    const stop = vi.fn();
    await expect(deleteWorkspace({
      workspaceId: b.workspaceId, includeBranch: false, expectedRepoRoot: alias,
    }, stop)).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(stop).not.toHaveBeenCalled();
    expect(await service.handle("project.removalWorkspaces", { repoRoot: alias }))
      .toMatchObject({ workspaces: [{ id: a.workspaceId }] });
    await service.handle("workspace.deleteFromRepository", {
      workspaceId: a.workspaceId, expectedRepoRoot: alias, includeBranch: false,
    });
    expect(existsSync(a.path)).toBe(false);
    expect(await readFile(dirty, "utf8")).toBe("private work");
    expect(getWorkspace(b.workspaceId).repoRoot).toBe(other);
  });

  it("keeps changes in an unrelated origin-less folder with the same name", async () => {
    const { WorkspaceService } = await import("../../workspace/service");
    const roots = [path.join(workdir, "work/api"), path.join(workdir, "private/api")];
    const workspaces = [];
    for (const root of roots) {
      await initRepo(root, path.join(path.dirname(root), "remote"));
      await execFileAsync("git", ["-C", root, "remote", "remove", "origin"]);
      await execFileAsync("git", ["-C", root, "commit", "-q", "--allow-empty", "-m", path.basename(path.dirname(root))]);
      workspaces.push(await createWorkspace({ repoRoot: root, repoSlug: "api" }));
    }
    const [target, sibling] = workspaces;
    const service = new WorkspaceService(roots[0]);
    const dirty = path.join(sibling.path, "new.txt");
    await writeFile(dirty, "still here");
    expect(await service.handle("project.removalWorkspaces", { repoRoot: roots[0] }))
      .toMatchObject({ workspaces: [{ id: target.workspaceId }] });
    await service.handle("workspace.deleteFromRepository", {
      workspaceId: target.workspaceId, expectedRepoRoot: roots[0], includeBranch: false,
    });
    expect(await service.handle("project.removalChanges", { repoRoot: roots[1], workspaceId: sibling.workspaceId }))
      .toEqual({ uncommitted: 1 });
    expect(await readFile(dirty, "utf8")).toBe("still here");
  });

  it("counts archived work at risk against its saved head without restoring it", async () => {
    const { WorkspaceService } = await import("../../workspace/service");
    const service = new WorkspaceService(repoRoot);
    for (const dirty of [true, false]) {
      const { workspaceId, path: folder } = await createWorkspace({ repoRoot });
      if (dirty) await writeFile(path.join(folder, "new.txt"), "work");
      await archiveWorkspace({ workspaceId, stashUncommitted: true });
      expect(await service.handle("project.removalChanges", { repoRoot, workspaceId }))
        .toEqual({ uncommitted: dirty ? 1 : 0 });
      expect(existsSync(folder)).toBe(false);
    }
  });

  it("re-adding a removed repository lists only available or verifiably recoverable old workspaces", async () => {
    const { WorkspaceService } = await import("../../workspace/service");
    const service = new WorkspaceService(repoRoot);
    await service.handle("project.upsert", { repoRoot, repoSlug: "repo" });
    const available = await createWorkspace({ repoRoot });
    const saved = await createWorkspace({ repoRoot });
    await archiveWorkspace({ workspaceId: saved.workspaceId, stashUncommitted: true });
    const missing = await createWorkspace({ repoRoot });
    const missingBackup = path.join(workdir, "original-outside-registration");
    await rename(missing.path, missingBackup);
    const corrupt = await createWorkspace({ repoRoot });
    await archiveWorkspace({ workspaceId: corrupt.workspaceId, stashUncommitted: true });
    updateWorkspace(corrupt.workspaceId, { archiveSnapshot: "f".repeat(40) });
    const moved = await createWorkspace({ repoRoot });
    const movedPath = path.join(workdir, "moved-original");
    await execFileAsync("git", ["worktree", "move", moved.path, movedPath], { cwd: repoRoot });

    // Folder loss alone retains history, even without a recovery source.
    expect(listWorkspaces().map((row) => row.id)).toContain(missing.workspaceId);
    await service.handle("project.remove", { repoRoot });
    expect(listWorkspaces()).toEqual([]);
    await service.handle("project.upsert", { repoRoot, repoSlug: "repo" });
    expect(listWorkspaces().map((row) => row.id).sort()).toEqual(
      [available.workspaceId, saved.workspaceId, moved.workspaceId].sort(),
    );
    // Omission does not destroy the workspace identity or recovery metadata.
    expect(getWorkspace(missing.workspaceId).present).toBe(false);
    expect(getWorkspace(corrupt.workspaceId).archiveSnapshot).toBe("f".repeat(40));
    await service.handle("project.remove", { repoRoot });
    await service.handle("project.bulkUpsert", { projects: [{ repoRoot, repoSlug: "repo" }] });
    expect(listWorkspaces().map((row) => row.id).sort()).toEqual(
      [available.workspaceId, saved.workspaceId, moved.workspaceId].sort(),
    );
    await rm(available.path, { recursive: true });
    expect(listWorkspaces().map((row) => row.id)).toContain(available.workspaceId);
    await rename(missingBackup, missing.path);
    expect(listWorkspaces().map((row) => row.id)).toContain(missing.workspaceId);
    await rm(missing.path, { recursive: true });
    expect(listWorkspaces().map((row) => row.id)).toContain(missing.workspaceId);
  });

  it("does not offer Restore when a captured file object is missing", async () => {
    const created = await createWorkspace({ repoRoot });
    await writeFile(
      path.join(created.path, "unique.txt"),
      "unique snapshot contents\n",
    );
    const archived = await archiveWorkspace({
      workspaceId: created.workspaceId,
      stashUncommitted: true,
    });
    await restoreWorkspace(created.workspaceId);
    await rm(created.path, { recursive: true });
    const blob = (
      await execFileAsync(
        "git",
        ["rev-parse", `${archived.archiveSnapshot}:unique.txt`],
        { cwd: repoRoot },
      )
    ).stdout.trim();
    await rm(
      path.join(repoRoot, ".git", "objects", blob.slice(0, 2), blob.slice(2)),
    );
    expect(await getWorkspaceRecoveryInfo(created.workspaceId)).toMatchObject({
      action: "locate",
    });
    await expect(
      recoverMissingWorkspace(created.workspaceId),
    ).rejects.toMatchObject({ code: "STASH_FAILED" });
    expect(existsSync(created.path)).toBe(false);
  });

  it("offers Restore only for a readable snapshot and keeps newer returned files authoritative", async () => {
    const created = await createWorkspace({ repoRoot });
    await archiveWorkspace({
      workspaceId: created.workspaceId,
      stashUncommitted: true,
    });
    await restoreWorkspace(created.workspaceId);
    const returned = path.join(workdir, "original-folder-moved");
    await rename(created.path, returned);
    expect(await getWorkspaceRecoveryInfo(created.workspaceId)).toMatchObject({
      action: "restore",
    });
    await writeFile(path.join(returned, "draft.txt"), "newer draft\n");
    const result = await locateWorkspaceFolder(created.workspaceId, returned);
    expect(result.workspace.id).toBe(created.workspaceId);
    expect(result.workspace.present).toBe(true);
    expect(result.path).toBe(returned);
    expect(await readFile(path.join(returned, "draft.txt"), "utf8")).toBe(
      "newer draft\n",
    );
    expect(existsSync(created.path)).toBe(false);
    await archiveWorkspace({
      workspaceId: created.workspaceId,
      stashUncommitted: true,
    });
    const restored = await restoreWorkspace(created.workspaceId);
    expect(restored.workspace.present).toBe(true);
    expect(await readFile(path.join(restored.path, "draft.txt"), "utf8")).toBe(
      "newer draft\n",
    );
    await deleteWorkspace({
      workspaceId: created.workspaceId,
      includeBranch: false,
    });
    expect(existsSync(restored.path)).toBe(false);
  });

  it("rejects a foreign folder during Locate without rebinding the workspace", async () => {
    const created = await createWorkspace({ repoRoot });
    await rm(created.path, { recursive: true });
    await expect(
      locateWorkspaceFolder(created.workspaceId, repoRoot),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(getWorkspace(created.workspaceId).path).toBe(created.path);
    expect(await readFile(path.join(repoRoot, "README.md"), "utf8")).toBe(
      "# test\n",
    );
  });

  it("reconnects a returned folder after Git prunes the last worktree registration", async () => {
    const created = await createWorkspace({ repoRoot });
    await writeFile(path.join(created.path, "draft.txt"), "returned edits\n");
    const returnedPath = `${created.path}.returned`;
    await rename(created.path, returnedPath);
    await execFileAsync("git", [
      "-C",
      repoRoot,
      "worktree",
      "prune",
      "--expire=now",
    ]);
    expect(existsSync(path.join(repoRoot, ".git", "worktrees"))).toBe(false);
    await rename(returnedPath, created.path);
    const result = await recoverMissingWorkspace(created.workspaceId);
    expect(result.workspace.present).toBe(true);
    expect(await readFile(path.join(created.path, "draft.txt"), "utf8")).toBe(
      "returned edits\n",
    );
  });

  it("restores a workspace whose folders are hidden by Working folders, without deleting them", async () => {
    // Regression, and the worst failure this feature could produce.
    //
    // A sparse-excluded folder is REMOVED from the worktree, and the archive
    // checkpoint is `git add -A` into a scratch index — which can only stage
    // what is on disk. With an empty seed that checkpoint therefore omitted
    // every hidden folder. Restore replays it with `read-tree --reset -u`
    // followed by `reset --mixed HEAD`, leaving the index at HEAD (folder
    // present) and the worktree at the snapshot (folder absent) — so the hidden
    // folder came back as an uncommitted DELETION of every file in it, and the
    // next "commit all" (a human's or an agent's) erased it from the branch.
    const created = await createWorkspace({ repoRoot });
    await mkdir(path.join(created.path, "hideme"), { recursive: true });
    await writeFile(
      path.join(created.path, "hideme", "keepme.txt"),
      "precious\n",
    );
    await execFileAsync("git", ["add", "-A"], { cwd: created.path });
    await execFileAsync("git", ["commit", "-q", "-m", "add hideme"], {
      cwd: created.path,
    });

    await setWorkingDirectories(created.path, []);
    expect(existsSync(path.join(created.path, "hideme"))).toBe(false);
    // Something uncommitted, so the archive genuinely has to checkpoint.
    await writeFile(path.join(created.path, "README.md"), "# changed\n");

    const archived = await archiveWorkspace({
      workspaceId: created.workspaceId,
      stashUncommitted: true,
    });
    expect(archived.archiveSnapshot).toBeTruthy();

    const restored = await restoreWorkspace(created.workspaceId);
    expect(restored.conflicts).toEqual([]);

    // The uncommitted edit still round-trips.
    expect(await readFile(path.join(created.path, "README.md"), "utf8")).toBe(
      "# changed\n",
    );
    // The committed folder is neither deleted from disk nor staged for
    // deletion. (The restored worktree is a fresh `worktree add`, so it is no
    // longer sparse — the folder is simply back as ordinary tracked content.)
    const { stdout: status } = await execFileAsync(
      "git",
      ["status", "--porcelain=v1", "--untracked-files=all"],
      { cwd: created.path },
    );
    expect(status).not.toMatch(/hideme/);
    expect(
      await readFile(path.join(created.path, "hideme", "keepme.txt"), "utf8"),
    ).toBe("precious\n");
  });

  it("restoring one workspace never prunes another missing worktree registration", async () => {
    const otherInstance = await createWorkspace({ repoRoot });
    const restorable = await createWorkspace({ repoRoot });
    await archiveWorkspace({
      workspaceId: restorable.workspaceId,
      stashUncommitted: true,
    });
    await rm(otherInstance.path, { recursive: true, force: true });

    await restoreWorkspace(restorable.workspaceId);

    const { stdout } = await execFileAsync("git", [
      "-C",
      repoRoot,
      "worktree",
      "list",
      "--porcelain",
    ]);
    expect(stdout).toContain(`worktree ${otherInstance.path}\n`);
    expect(getWorkspace(otherInstance.workspaceId).present).toBe(false);
    expect(getWorkspace(restorable.workspaceId).present).toBe(true);
  });

  it("keeps the setup reset through a crash before recording worktree creation", async () => {
    const { workspaceId } = await createWorkspace({ repoRoot });
    updateWorkspace(workspaceId, { setupState: "passed" });
    await archiveWorkspace({ workspaceId, stashUncommitted: true });
    openZerosDb().exec(`CREATE TEMP TRIGGER interrupt BEFORE UPDATE OF phase ON workspace_lifecycle_journal
      WHEN NEW.phase = 'worktree-created' BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
    try {
      await expect(restoreWorkspace(workspaceId)).rejects.toThrow("interrupted");
    } finally {
      openZerosDb().exec("DROP TRIGGER interrupt");
    }
    const pending = getWorkspaceLifecycle(workspaceId)!;
    expect(pending.payload.setupRestoreId).toEqual(expect.any(String));
    expect(getWorkspace(workspaceId).archivedAt).not.toBeNull();
    expect((await restoreWorkspace(workspaceId)).workspace?.setupState).toBeNull();
    expect(getWorkspaceMeta(workspaceId, "setup.restore.v1")).toBe(pending.payload.setupRestoreId);
  });

  it("preserves a Design workspace's setup on restore", async () => {
    const { workspaceId } = await createWorkspace({ repoRoot, kind: "design" });
    updateWorkspace(workspaceId, { setupState: "passed" });
    await archiveWorkspace({ workspaceId, stashUncommitted: true });
    const result = await restoreWorkspace(workspaceId);
    expect(result.workspace?.setupState).toBe("passed");
    expect(result.setupRestoreId).toBeUndefined();
  });

  it("leaves setup alone when a prepared restore still has its original checkout", async () => {
    const { workspaceId } = await createWorkspace({ repoRoot });
    const row = getWorkspace(workspaceId);
    updateWorkspace(workspaceId, { setupState: "passed", archivedAt: Date.now() });
    beginWorkspaceLifecycle({
      workspaceId, operation: "restore", phase: "prepared", sourcePath: row.path, targetPath: row.path,
      sourceBranch: row.branch, targetBranch: row.branch, createFrom: null, archiveSnapshot: null,
      archivedHead: null, adaptations: [], payload: {}, includeBranch: false, startedAt: Date.now(),
    });
    expect((await restoreWorkspace(workspaceId)).workspace?.setupState).toBe("passed");
    expect(getWorkspaceMeta(workspaceId, "setup.restore.v1")).toBeNull();
  });

  it("finishes a restore interrupted after work was applied but before the DB commit", async () => {
    const created = await createWorkspace({ repoRoot });
    await writeFile(path.join(created.path, "resume.txt"), "recovered\n");
    const archived = await archiveWorkspace({
      workspaceId: created.workspaceId,
      stashUncommitted: true,
    });
    const row = getWorkspace(created.workspaceId);
    beginWorkspaceLifecycle({
      workspaceId: created.workspaceId,
      operation: "restore",
      phase: "prepared",
      sourcePath: row.path,
      targetPath: row.path,
      sourceBranch: row.branch,
      targetBranch: row.branch,
      createFrom: null,
      archiveSnapshot: archived.archiveSnapshot,
      archivedHead: row.archivedHead ?? null,
      adaptations: [],
      payload: {},
      includeBranch: false,
      startedAt: Date.now(),
    });
    await execFileAsync("git", [
      "-C",
      repoRoot,
      "worktree",
      "add",
      row.path,
      row.branch,
    ]);
    const applied = await restoreWorktreeFromSnapshot(
      row.path,
      archived.archiveSnapshot as string,
    );
    expect(applied).toBe(true);
    updateWorkspaceLifecycleDetails(created.workspaceId, {
      phase: "work-applied",
      adaptations: [],
      payload: { conflicts: [] },
    });

    // Archived remains truthful until startup recovery commits the inverse.
    expect(getWorkspace(created.workspaceId).archivedAt).not.toBeNull();
    const recovery = await reconcileInterruptedWorkspaceLifecycles();
    expect(recovery).toEqual({ recovered: 1, failed: 0 });
    expect(getWorkspace(created.workspaceId).archivedAt).toBeNull();
    expect(await readFile(path.join(row.path, "resume.txt"), "utf8")).toBe(
      "recovered\n",
    );
  });

  it("retains the archived row without creating a checkout when its snapshot is missing", async () => {
    const created = await createWorkspace({ repoRoot });
    await writeFile(path.join(created.path, "WIP.txt"), "must not vanish\n");
    await archiveWorkspace({
      workspaceId: created.workspaceId,
      stashUncommitted: true,
    });
    // Simulate damaged external Git metadata without deleting the real recovery
    // ref. Restore must fail closed instead of finalizing at committed state.
    updateWorkspace(created.workspaceId, {
      archiveSnapshot: "f".repeat(40),
    });

    await expect(restoreWorkspace(created.workspaceId)).rejects.toMatchObject({
      code: "STASH_FAILED",
    });
    const retained = getWorkspace(created.workspaceId);
    expect(retained.archivedAt).not.toBeNull();
    expect(existsSync(retained.path)).toBe(false);
    expect(getWorkspaceLifecycleStatus(retained.id)).toMatchObject({
      active: false,
      operation: null,
      phase: null,
    });
    expect(
      (
        await execFileAsync("git", [
          "-C",
          repoRoot,
          "rev-parse",
          archiveSnapshotRef(created.workspaceId),
        ])
      ).stdout.trim(),
    ).toMatch(/^[0-9a-f]{40}$/);
  });

  it("round-trips an UNTRACKED file through archive→restore (snapshot, not stash)", async () => {
    const created = await createWorkspace({ repoRoot });
    await writeFile(
      path.join(created.path, "new-untracked.txt"),
      "fresh work\n",
    );

    await archiveWorkspace({
      workspaceId: created.workspaceId,
      stashUncommitted: true,
    });
    await restoreWorkspace(created.workspaceId);

    // The untracked file (gitignore-respecting `add -A` keeps it) comes back.
    expect(
      await readFile(path.join(created.path, "new-untracked.txt"), "utf8"),
    ).toBe("fresh work\n");
  });

  it("round-trips a BINARY uncommitted file (tree snapshot is binary-safe)", async () => {
    const created = await createWorkspace({ repoRoot });
    const bytes = Buffer.from([0, 1, 2, 3, 255, 254, 0, 42, 128, 7]);
    await writeFile(path.join(created.path, "blob.bin"), bytes);

    await archiveWorkspace({
      workspaceId: created.workspaceId,
      stashUncommitted: true,
    });
    await restoreWorkspace(created.workspaceId);

    const got = await readFile(path.join(created.path, "blob.bin"));
    expect(got.equals(bytes)).toBe(true);
  });

  it("round-trips a modified ignored files-to-copy file", async () => {
    await writeFile(path.join(repoRoot, ".gitignore"), ".env*\n");
    await execFileAsync("git", ["-C", repoRoot, "add", ".gitignore"]);
    await execFileAsync("git", [
      "-C",
      repoRoot,
      "commit",
      "-q",
      "-m",
      "ignore env",
    ]);
    await execFileAsync("git", ["-C", repoRoot, "push", "-q"]);
    await writeFile(path.join(repoRoot, ".env.local"), "source=value\n");

    const created = await createWorkspace({ repoRoot });
    expect(await readFile(path.join(created.path, ".env.local"), "utf8")).toBe(
      "source=value\n",
    );
    await writeFile(
      path.join(created.path, ".env.local"),
      "workspace=custom\n",
    );

    await archiveWorkspace({
      workspaceId: created.workspaceId,
      stashUncommitted: true,
    });
    await restoreWorkspace(created.workspaceId);

    expect(await readFile(path.join(created.path, ".env.local"), "utf8")).toBe(
      "workspace=custom\n",
    );
  });

  it("checkpoints a file seeded by MAIN's patterns even when the workspace's differ", async () => {
    // `.worktreeinclude` is COMMITTED, so it is per-branch: a workspace whose
    // branch predates a pattern (or narrows the list) carries a different
    // list from the main checkout that SEEDED it. Archive scanned only the
    // worktree's patterns, so anything seeded under a main-only pattern was
    // left out of the snapshot — and `git worktree remove` then destroyed it
    // with no way back.
    await writeFile(path.join(repoRoot, ".gitignore"), ".env*\ncerts/\n");
    await writeFile(path.join(repoRoot, ".worktreeinclude"), ".env*\ncerts/\n");
    await execFileAsync("git", ["-C", repoRoot, "add", "-A"]);
    await execFileAsync("git", [
      "-C",
      repoRoot,
      "commit",
      "-q",
      "-m",
      "seed certs",
    ]);
    await execFileAsync("git", ["-C", repoRoot, "push", "-q"]);
    await mkdir(path.join(repoRoot, "certs"), { recursive: true });
    await writeFile(path.join(repoRoot, "certs", "server.pem"), "MAIN-KEY\n");

    const created = await createWorkspace({ repoRoot });
    // Seeded from main's patterns.
    expect(
      await readFile(path.join(created.path, "certs", "server.pem"), "utf8"),
    ).toBe("MAIN-KEY\n");

    // The workspace's own list no longer mentions certs/ …
    await writeFile(path.join(created.path, ".worktreeinclude"), ".env*\n");
    // … and an agent edits the seeded file.
    await writeFile(
      path.join(created.path, "certs", "server.pem"),
      "AGENT-EDITED-KEY\n",
    );

    await archiveWorkspace({
      workspaceId: created.workspaceId,
      stashUncommitted: true,
    });
    await restoreWorkspace(created.workspaceId);

    expect(
      await readFile(path.join(created.path, "certs", "server.pem"), "utf8"),
    ).toBe("AGENT-EDITED-KEY\n");
  });

  it("round-trips an ignored include file created only inside the workspace", async () => {
    await writeFile(path.join(repoRoot, ".gitignore"), ".env*\n");
    await execFileAsync("git", ["-C", repoRoot, "add", ".gitignore"]);
    await execFileAsync("git", [
      "-C",
      repoRoot,
      "commit",
      "-q",
      "-m",
      "ignore workspace env",
    ]);
    await execFileAsync("git", ["-C", repoRoot, "push", "-q"]);

    const created = await createWorkspace({ repoRoot });
    const workspaceOnly = path.join(created.path, ".env.workspace-only");
    await writeFile(workspaceOnly, "workspace-only=secret\n");
    expect(existsSync(path.join(repoRoot, ".env.workspace-only"))).toBe(false);

    await archiveWorkspace({
      workspaceId: created.workspaceId,
      stashUncommitted: true,
    });
    await restoreWorkspace(created.workspaceId);

    expect(await readFile(workspaceOnly, "utf8")).toBe(
      "workspace-only=secret\n",
    );
  });

  it("runs the workspace archive script override", async () => {
    const created = await createWorkspace({ repoRoot });
    opSettingsWrite(
      "workspace-local",
      { scripts: { archive: "echo workspace cleanup" } },
      created.path,
    );
    const hook = vi
      .spyOn(setupHooks, "runInlineScript")
      .mockResolvedValue(undefined);
    try {
      await archiveWorkspace({
        workspaceId: created.workspaceId,
        stashUncommitted: true,
      });
      expect(hook).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "echo workspace cleanup",
          worktreePath: created.path,
        }),
      );
    } finally {
      hook.mockRestore();
    }
  });

  it("archives past a failed optional archive script and returns its error", async () => {
    const created = await createWorkspace({ repoRoot });
    opSettingsWrite(
      "workspace-local",
      { scripts: { archive: "exit 1" } },
      created.path,
    );
    const hook = vi
      .spyOn(setupHooks, "runInlineScript")
      .mockRejectedValue(new Error("archive script exited with code 1"));
    try {
      const result = await archiveWorkspace({
        workspaceId: created.workspaceId,
        stashUncommitted: true,
      });
      expect(result.workspace.archivedAt).not.toBeNull();
      expect(result.archiveScriptError).toBe("archive script exited with code 1");
    } finally {
      hook.mockRestore();
    }
  });

  it("keeps a tracked legacy filename in archive snapshots while restoring the private fallback", async () => {
    const created = await createWorkspace({ repoRoot });
    const legacy = path.join(created.path, ".zeros/settings.toml");
    const sharedText = "# old shared file on this branch\n";
    await mkdir(path.dirname(legacy), { recursive: true });
    await writeFile(legacy, sharedText);
    await execFileAsync("git", [
      "-C",
      created.path,
      "add",
      "-f",
      ".zeros/settings.toml",
    ]);
    await execFileAsync("git", [
      "-C",
      created.path,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-qm",
      "legacy tracked settings",
    ]);
    opSettingsWrite(
      "workspace-local",
      { design: { directory: "workspace-private-designs" } },
      created.path,
    );
    // The private file beside the tracked one still holds what zeros.db does not (MCP servers).
    const privateText =
      '# private\n[[mcp.servers]]\nname = "local"\ncommand = "echo"\n';
    ensureLocalSettingsIgnored(created.path, ".zeros/settings.local.toml");
    await writeFile(
      path.join(created.path, ".zeros/settings.local.toml"),
      privateText,
    );
    await archiveWorkspace({
      workspaceId: created.workspaceId,
      stashUncommitted: true,
    });
    const { stdout: files } = await execFileAsync("git", [
      "-C",
      repoRoot,
      "ls-tree",
      "-r",
      "--name-only",
      archiveSnapshotRef(created.workspaceId),
    ]);
    expect(files.split("\n")).toContain(".zeros/settings.toml");
    expect(files.split("\n")).not.toContain(".zeros/settings.local.toml");
    const restored = await restoreWorkspace(created.workspaceId);
    expect(
      await readFile(path.join(restored.path, ".zeros/settings.toml"), "utf8"),
    ).toBe(sharedText);
    expect(
      await readFile(
        path.join(restored.path, ".zeros/settings.local.toml"),
        "utf8",
      ),
    ).toBe(privateText);
    expect(
      opSettingsRead("workspace-local", restored.path).doc.design,
    ).toEqual({ directory: "workspace-private-designs" });
  });

  it("does not copy a symbolic link's target into the workspace settings backup", async () => {
    const created = await createWorkspace({ repoRoot });
    const outside = path.join(workdir, "outside-settings.toml");
    await writeFile(outside, "# outside the checkout\n");
    await mkdir(path.join(created.path, ".zeros"), { recursive: true });
    await symlink(outside, path.join(created.path, ".zeros/settings.toml"));
    expect(() =>
      backupWorkspaceSettings(created.workspaceId, created.path),
    ).toThrow();
    expect(existsSync(workspaceSettingsBackupPath(created.workspaceId))).toBe(
      false,
    );
  });

  it("preserves private settings when an alias prevents Git from proving checkout ownership", async () => {
    const actual = path.join(workdir, "actual-worktrees");
    await mkdir(actual);
    await mkdir(stateRoot, { recursive: true });
    await symlink(actual, path.join(stateRoot, "worktrees"), "dir");
    const created = await createWorkspace({ repoRoot });
    const before = '[[mcp.servers]]\nname = "local"\ncommand = "echo"\n';
    await mkdir(path.join(created.path, ".zeros"), { recursive: true });
    await writeFile(path.join(created.path, ".zeros/settings.toml"), before);
    await expect(
      archiveWorkspace({
        workspaceId: created.workspaceId,
        stashUncommitted: true,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(
      await readFile(path.join(created.path, ".zeros/settings.toml"), "utf8"),
    ).toBe(before);
  });

  it("creates private workspace overrides and restores their exact bytes without committing them", async () => {
    const created = await createWorkspace({ repoRoot });
    const file = path.join(created.path, ".zeros/settings.toml");
    // A file older builds left behind, still holding what zeros.db does not (MCP servers).
    // "wx" also proves a new workspace gets no settings file of its own.
    const contents =
      '# private workspace preference\n[[mcp.servers]]\nname = "local"\ncommand = "echo"\n';
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, contents, { flag: "wx" });
    ensureLocalSettingsIgnored(created.path, ".zeros/settings.toml");
    const { stdout: before } = await execFileAsync("git", [
      "-C",
      created.path,
      "status",
      "--porcelain",
    ]);
    expect(before).toBe("");
    await archiveWorkspace({
      workspaceId: created.workspaceId,
      stashUncommitted: true,
    });
    const { stdout: snapshot } = await execFileAsync("git", [
      "-C",
      repoRoot,
      "ls-tree",
      "-r",
      "--name-only",
      archiveSnapshotRef(created.workspaceId),
    ]);
    expect(snapshot).not.toContain(".zeros/settings.toml");
    const restored = await restoreWorkspace(created.workspaceId);
    expect(
      await readFile(path.join(restored.path, ".zeros/settings.toml"), "utf8"),
    ).toBe(contents);
    const { stdout: after } = await execFileAsync("git", [
      "-C",
      restored.path,
      "status",
      "--porcelain",
    ]);
    expect(after).toBe("");
  });

  it("leaves context storage absent until the first explicit write", async () => {
    const created = await createWorkspace({ repoRoot });
    expect(existsSync(path.join(created.path, ".context"))).toBe(false);
    await ensureContextGraph(created.path);
    // Only the attachments folder: no earlier-build scopes and no ignore
    // rules. Whether .context is committed is the repository's choice.
    expect(await fs.readdir(path.join(created.path, ".context"))).toEqual([
      "attachments",
    ]);
    // An empty folder leaves a fresh workspace reading clean.
    const { stdout } = await execFileAsync("git", [
      "-C",
      created.path,
      "status",
      "--porcelain=v1",
      "--untracked-files=all",
    ]);
    expect(stdout.trim()).toBe("");
  });

  it("preserves existing context contents without adding generated folders during workspace creation", async () => {
    await mkdir(path.join(repoRoot, ".context"));
    await writeFile(path.join(repoRoot, ".context", "notes.txt"), "user-owned context\n");
    await execFileAsync("git", ["-C", repoRoot, "add", ".context/notes.txt"]);
    await execFileAsync("git", ["-C", repoRoot, "commit", "-m", "add context notes"]);
    await execFileAsync("git", ["-C", repoRoot, "push", "-q", "origin", "main"]);
    const created = await createWorkspace({ repoRoot });
    expect(await fs.readdir(path.join(created.path, ".context"))).toEqual(["notes.txt"]);
    expect(await readFile(path.join(created.path, ".context", "notes.txt"), "utf8")).toBe("user-owned context\n");
  });

  it.each([".context", ".context-graph"])(
    "round-trips %s attachments and working files but never private tool state",
    async (directory) => {
      const created = await createWorkspace({ repoRoot });
      // Like this repository, ignore all context so only force-added paths
      // reach the snapshot; `git add -A` alone would drop them.
      await writeFile(
        path.join(repoRoot, ".git", "info", "exclude"),
        ".context/\n.context-graph/\n",
      );
      // A real attachment write prepares its storage on demand.
      await ensureContextGraph(created.path);
      const attachmentDir =
        directory === ".context"
          ? path.join(created.path, ".context", "attachments", "att-test-1")
          : path.join(created.path, directory, "local", "attachments", "att-test-1");
      await mkdir(attachmentDir, { recursive: true });
      await writeFile(path.join(attachmentDir, "notes.md"), "# keep me\n");
      await mkdir(path.join(created.path, ".context", "plan-task"), {
        recursive: true,
      });
      await writeFile(
        path.join(created.path, ".context", "plan-task", "plan.md"),
        "the plan",
      );
      // Owner-only tool state, such as a development checkout binding.
      await mkdir(path.join(created.path, ".context", "zeros-dev"), {
        mode: 0o700,
      });
      await writeFile(
        path.join(created.path, ".context", "zeros-dev", "owner.json"),
        "{}",
        { mode: 0o600 },
      );

      await archiveWorkspace({
        workspaceId: created.workspaceId,
        stashUncommitted: true,
      });
      const { stdout: snapshot } = await execFileAsync("git", [
        "-C",
        repoRoot,
        "ls-tree",
        "-r",
        "--name-only",
        archiveSnapshotRef(created.workspaceId),
      ]);
      expect(snapshot).toContain(
        `${path.relative(created.path, attachmentDir)}/notes.md`,
      );
      expect(snapshot).toContain(".context/plan-task/plan.md");
      expect(snapshot).not.toContain("zeros-dev");
      await restoreWorkspace(created.workspaceId);

      expect(await readFile(path.join(attachmentDir, "notes.md"), "utf8")).toBe(
        "# keep me\n",
      );
      expect(
        await readFile(
          path.join(created.path, ".context", "plan-task", "plan.md"),
          "utf8",
        ),
      ).toBe("the plan");
    },
  );

  it("preserves migrated root documents and working files through repeated archive/restore", async () => {
    const created = await createWorkspace({ repoRoot });
    await mkdir(path.join(created.path, ".context-graph", "docs"), {
      recursive: true,
    });
    await writeFile(
      path.join(created.path, ".context-graph", "overview.md"),
      "root document",
    );
    await writeFile(
      path.join(created.path, ".context-graph", "docs", "plan.md"),
      "plan",
    );
    await mkdir(path.join(created.path, ".context", "docs"), {
      recursive: true,
    });
    await writeFile(
      path.join(created.path, ".context", "docs", "scratch.md"),
      "private scratch",
    );
    expect(await ensureContextGraph(created.path)).toMatchObject({ ok: true });
    for (let attempt = 0; attempt < 2; attempt++) {
      await archiveWorkspace({
        workspaceId: created.workspaceId,
        stashUncommitted: true,
      });
      const { stdout: snapshot } = await execFileAsync("git", [
        "-C",
        repoRoot,
        "ls-tree",
        "-r",
        "--name-only",
        archiveSnapshotRef(created.workspaceId),
      ]);
      expect(snapshot).toContain(".context/overview.md");
      expect(snapshot).toContain(".context/docs/plan.md");
      expect(snapshot).toContain(".context/docs/scratch.md");
      await restoreWorkspace(created.workspaceId);
      expect(
        await readFile(
          path.join(created.path, ".context", "overview.md"),
          "utf8",
        ),
      ).toBe("root document");
      expect(
        await readFile(
          path.join(created.path, ".context", "docs", "plan.md"),
          "utf8",
        ),
      ).toBe("plan");
    }
  });

  it("preserves pre-context-graph attachments until transcript migration", async () => {
    const created = await createWorkspace({ repoRoot });
    const legacyAttachment = path.join(
      created.path,
      ".context",
      "attachments",
      "legacy-chat",
      "old-shot.png",
    );
    await mkdir(path.dirname(legacyAttachment), { recursive: true });
    await writeFile(path.join(created.path, ".context", ".gitignore"), "*\n");
    await writeFile(legacyAttachment, "legacy image bytes");

    await archiveWorkspace({
      workspaceId: created.workspaceId,
      stashUncommitted: true,
    });
    await restoreWorkspace(created.workspaceId);

    expect(await readFile(legacyAttachment, "utf8")).toBe("legacy image bytes");
  });

  it("retries restore idempotently after WIP applied but before its phase write", async () => {
    const created = await createWorkspace({ repoRoot });
    await writeFile(path.join(created.path, "retry.txt"), "durable WIP\n");
    await archiveWorkspace({
      workspaceId: created.workspaceId,
      stashUncommitted: true,
    });
    const archived = getWorkspace(created.workspaceId);
    beginWorkspaceLifecycle({
      workspaceId: archived.id,
      operation: "restore",
      phase: "prepared",
      sourcePath: archived.path,
      targetPath: archived.path,
      sourceBranch: archived.branch,
      targetBranch: archived.branch,
      createFrom: null,
      archiveSnapshot: archived.archiveSnapshot ?? null,
      archivedHead: archived.archivedHead ?? null,
      adaptations: [],
      payload: {},
      includeBranch: false,
      startedAt: Date.now(),
    });
    await execFileAsync("git", [
      "-C",
      repoRoot,
      "worktree",
      "add",
      archived.path,
      archived.branch,
    ]);
    updateWorkspaceLifecyclePhase(archived.id, "worktree-created");
    expect(
      await applyArchiveSnapshotOntoCurrent(
        archived.path,
        archived.archiveSnapshot as string,
        archived.archivedHead as string,
      ),
    ).toBe("applied");
    expect(await readFile(path.join(archived.path, "retry.txt"), "utf8")).toBe(
      "durable WIP\n",
    );
    // Also emulate the narrower crash between `git apply --index` and its
    // cleanup reset: the recovered WIP is present but still staged.
    await execFileAsync("git", ["-C", archived.path, "add", "-A"]);
    await expect(
      execFileAsync("git", [
        "-C",
        archived.path,
        "diff",
        "--cached",
        "--quiet",
      ]),
    ).rejects.toBeTruthy();

    // Simulate the crash: the checkout contains WIP but the durable phase still
    // says worktree-created. Recovery must detect the already-applied delta,
    // preserve it, and restore archive's unstaged-WIP contract.
    const recovery = await reconcileInterruptedWorkspaceLifecycles();
    expect(recovery).toEqual({ recovered: 1, failed: 0 });
    expect(await readFile(path.join(archived.path, "retry.txt"), "utf8")).toBe(
      "durable WIP\n",
    );
    await expect(
      execFileAsync("git", [
        "-C",
        archived.path,
        "diff",
        "--cached",
        "--quiet",
      ]),
    ).resolves.toBeTruthy();
    expect(getWorkspace(archived.id).archivedAt).toBeNull();
  });

  it("restores WIP onto a branch that advanced while archived", async () => {
    const created = await createWorkspace({ repoRoot });
    await writeFile(path.join(created.path, "wip.txt"), "saved WIP\n");
    await archiveWorkspace({
      workspaceId: created.workspaceId,
      stashUncommitted: true,
    });

    const other = path.join(workdir, "advanced-branch");
    await execFileAsync("git", [
      "-C",
      repoRoot,
      "worktree",
      "add",
      other,
      created.branch,
    ]);
    await writeFile(path.join(other, "advanced.txt"), "new commit\n");
    await execFileAsync("git", ["-C", other, "add", "advanced.txt"]);
    await execFileAsync("git", [
      "-C",
      other,
      "commit",
      "-q",
      "-m",
      "advance while archived",
    ]);
    await execFileAsync("git", [
      "-C",
      repoRoot,
      "worktree",
      "remove",
      "--force",
      other,
    ]);

    const restored = await restoreWorkspace(created.workspaceId);
    expect(restored.conflicts).toEqual([]);
    expect(
      await readFile(path.join(restored.path, "advanced.txt"), "utf8"),
    ).toBe("new commit\n");
    expect(await readFile(path.join(restored.path, "wip.txt"), "utf8")).toBe(
      "saved WIP\n",
    );
  });

  it("surfaces a conflict when archived WIP overlaps a later branch commit", async () => {
    const created = await createWorkspace({ repoRoot });
    await writeFile(path.join(created.path, "README.md"), "archived WIP\n");
    await archiveWorkspace({
      workspaceId: created.workspaceId,
      stashUncommitted: true,
    });

    const other = path.join(workdir, "conflicting-branch");
    await execFileAsync("git", [
      "-C",
      repoRoot,
      "worktree",
      "add",
      other,
      created.branch,
    ]);
    await writeFile(path.join(other, "README.md"), "later commit\n");
    await execFileAsync("git", ["-C", other, "add", "README.md"]);
    await execFileAsync("git", [
      "-C",
      other,
      "commit",
      "-q",
      "-m",
      "conflict while archived",
    ]);
    await execFileAsync("git", [
      "-C",
      repoRoot,
      "worktree",
      "remove",
      "--force",
      other,
    ]);

    const restored = await restoreWorkspace(created.workspaceId);
    expect(restored.conflicts).toContain("README.md");
    const contents = await readFile(
      path.join(restored.path, "README.md"),
      "utf8",
    );
    expect(contents).toContain("archived WIP");
    expect(contents).toContain("later commit");
  });

  it("refuses to remove a dirty worktree when its Git admin entry prevents a durable snapshot", async () => {
    const created = await createWorkspace({ repoRoot });
    await writeFile(path.join(created.path, "scratch.txt"), "x\n");
    // Simulate the real orphaning: another tool's `git worktree prune`/`gc`
    // removed git's admin entry while the folder stayed on disk. `git worktree
    // remove` then dies with "is not a working tree".
    const adminDir = path.join(
      repoRoot,
      ".git",
      "worktrees",
      path.basename(created.path),
    );
    await rm(adminDir, { recursive: true, force: true });

    // Without a usable gitdir we cannot prove the dirty file was checkpointed.
    // Preserve the folder + live row instead of silently deleting user work.
    await expect(
      archiveWorkspace({
        workspaceId: created.workspaceId,
        stashUncommitted: true,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(existsSync(created.path)).toBe(true);
    expect(getWorkspace(created.workspaceId).archivedAt).toBeNull();
  });

  it("cleans up the archive snapshot ref on hard-delete", async () => {
    const created = await createWorkspace({ repoRoot });
    await writeFile(path.join(created.path, "README.md"), "# changed\n");
    const { archiveSnapshot } = await archiveWorkspace({
      workspaceId: created.workspaceId,
      stashUncommitted: true,
    });
    expect(archiveSnapshot).toBeTruthy();

    await deleteWorkspace({
      workspaceId: created.workspaceId,
      includeBranch: false,
    });
    const refGone = await execFileAsync("git", [
      "-C",
      repoRoot,
      "rev-parse",
      "--verify",
      "--quiet",
      `refs/zeros/archive/${created.workspaceId}`,
    ])
      .then(() => false)
      .catch(() => true);
    expect(refGone).toBe(true);
  });

  it("retains an archive ref whose workspace is absent from this instance's DB", async () => {
    const a = await createWorkspace({ repoRoot });
    const row = getWorkspace(a.workspaceId);
    upsertRepoByRoot({ repoRoot, repoSlug: row.repoSlug });
    await writeFile(path.join(a.path, "README.md"), "# changed\n");
    await archiveWorkspace({
      workspaceId: a.workspaceId,
      stashUncommitted: true,
    });
    // Delete a's ROW out-of-band (NOT via deleteWorkspace), orphaning its ref.
    deleteWorkspaceRow(a.workspaceId);

    const dropped = await pruneOrphanArchiveSnapshots();
    expect(dropped).toBe(0);
    const refAfter = await execFileAsync("git", [
      "-C",
      repoRoot,
      "rev-parse",
      "--verify",
      "--quiet",
      `refs/zeros/archive/${a.workspaceId}`,
    ])
      .then(() => "present")
      .catch(() => "");
    expect(refAfter).toBe("present");
  });

  it("keeps the latest archive snapshot after unarchive and startup cleanup", async () => {
    const created = await createWorkspace({ repoRoot });
    await writeFile(path.join(created.path, "saved.txt"), "recovery copy\n");
    const archived = await archiveWorkspace({
      workspaceId: created.workspaceId,
      stashUncommitted: true,
    });
    const anchor = getWorkspace(created.workspaceId).archivedHead;
    await restoreWorkspace(created.workspaceId);
    await pruneOrphanArchiveSnapshots();

    expect(getWorkspace(created.workspaceId)).toMatchObject({
      archivedAt: null,
      archiveSnapshot: archived.archiveSnapshot,
      archivedHead: anchor,
    });
    expect(
      (
        await execFileAsync("git", [
          "-C",
          repoRoot,
          "rev-parse",
          archiveSnapshotRef(created.workspaceId),
        ])
      ).stdout.trim(),
    ).toBe(archived.archiveSnapshot);
  });

  it("repins a saved snapshot when its ref is missing and the object survives", async () => {
    const created = await createWorkspace({ repoRoot });
    await writeFile(path.join(created.path, "saved.txt"), "recovery copy\n");
    const archived = await archiveWorkspace({
      workspaceId: created.workspaceId,
      stashUncommitted: true,
    });
    await execFileAsync("git", [
      "-C",
      repoRoot,
      "update-ref",
      "-d",
      archiveSnapshotRef(created.workspaceId),
    ]);
    await pruneOrphanArchiveSnapshots();
    expect(
      (
        await execFileAsync("git", [
          "-C",
          repoRoot,
          "rev-parse",
          archiveSnapshotRef(created.workspaceId),
        ])
      ).stdout.trim(),
    ).toBe(archived.archiveSnapshot);
  });

  it("preserves the previous recovery ref when a new archive cannot persist its journal", async () => {
    const created = await createWorkspace({ repoRoot });
    await writeFile(
      path.join(created.path, "saved.txt"),
      "previous snapshot\n",
    );
    const archived = await archiveWorkspace({
      workspaceId: created.workspaceId,
      stashUncommitted: true,
    });
    await restoreWorkspace(created.workspaceId);
    await writeFile(path.join(created.path, "saved.txt"), "new edits\n");
    const state = await import("../state");
    const failedWrite = vi
      .spyOn(state, "beginWorkspaceLifecycle")
      .mockImplementationOnce(() => {
        throw new Error("simulated database failure");
      });
    try {
      await expect(
        archiveWorkspace({
          workspaceId: created.workspaceId,
          stashUncommitted: true,
        }),
      ).rejects.toThrow("simulated database failure");
    } finally {
      failedWrite.mockRestore();
    }
    expect(
      (
        await execFileAsync("git", [
          "-C",
          repoRoot,
          "rev-parse",
          archiveSnapshotRef(created.workspaceId),
        ])
      ).stdout.trim(),
    ).toBe(archived.archiveSnapshot);
    expect(await readFile(path.join(created.path, "saved.txt"), "utf8")).toBe(
      "new edits\n",
    );
  });

  it("deletes only the reviewed snapshot, retaining its workspace, chat and branch", async () => {
    const created = await createWorkspace({ repoRoot });
    const chat: ChatRow = {
      id: "retained-chat",
      folder: created.path,
      agentId: "test",
      agentName: "Test",
      model: null,
      effort: "",
      permissionMode: "default",
      lastModeId: null,
      prePlanModeId: null,
      fast: false,
      additionalDirectories: [],
      title: "Keep this conversation",
      createdAt: 1,
      updatedAt: 1,
      sessionId: null,
      pinned: false,
      archived: false,
      sourceChatId: null,
      kind: "chat",
    };
    upsertChat(chat);
    upsertChatMessage(chat.id, {
      msgId: "message-1",
      kind: "text",
      payload: JSON.stringify({ text: "Keep this message", role: "user" }),
      createdAt: 1,
    });
    const messages = windowChatMessages(chat.id, 100);
    await writeFile(
      path.join(created.path, "scratch.txt"),
      "discard this snapshot\n",
    );
    const archived = await archiveWorkspace({
      workspaceId: created.workspaceId,
      stashUncommitted: true,
    });
    const args = {
      workspaceId: created.workspaceId,
      archiveSnapshot: archived.archiveSnapshot!,
      archivedAt: archived.archivedAt,
    };
    await expect(
      deleteWorkspaceSnapshot({ ...args, archivedAt: args.archivedAt - 1 }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    const kept = await deleteWorkspaceSnapshot(args);
    expect(kept.archivedAt).toBe(archived.archivedAt);
    expect(kept.archiveSnapshot).toBeNull();
    expect(windowChatMessages(chat.id, 100)).toEqual(messages);
    expect(getChat(chat.id)?.title).toBe(chat.title);
    await pruneOrphanArchiveSnapshots();
    expect(
      (
        await execFileAsync("git", [
          "-C",
          repoRoot,
          "for-each-ref",
          "--format=%(refname)",
          archiveSnapshotRef(created.workspaceId),
        ])
      ).stdout,
    ).toBe("");
    const restored = await restoreWorkspace(created.workspaceId);
    expect(restored.branch).toBe(created.branch);
    expect(existsSync(path.join(restored.path, "scratch.txt"))).toBe(false);
    expect(restored.adaptations.join(" ")).toContain("Only committed files");
    expect(getChat(chat.id)?.title).toBe(chat.title);
  });

  it("finishes interrupted snapshot disposal without deleting the workspace", async () => {
    const created = await createWorkspace({ repoRoot });
    await writeFile(path.join(created.path, "scratch.txt"), "saved\n");
    await archiveWorkspace({
      workspaceId: created.workspaceId,
      stashUncommitted: true,
    });
    const ws = getWorkspace(created.workspaceId);
    beginWorkspaceLifecycle({
      workspaceId: ws.id,
      operation: "delete",
      phase: "prepared",
      sourcePath: ws.path,
      targetPath: null,
      sourceBranch: ws.branch,
      targetBranch: null,
      createFrom: null,
      archiveSnapshot: ws.archiveSnapshot ?? null,
      archivedHead: ws.archivedHead ?? null,
      adaptations: [],
      payload: { snapshotOnly: true },
      includeBranch: false,
      startedAt: Date.now(),
    });
    await execFileAsync("git", [
      "-C",
      repoRoot,
      "update-ref",
      "-d",
      archiveSnapshotRef(ws.id),
    ]);
    expect(await reconcileInterruptedWorkspaceLifecycles()).toEqual({
      recovered: 1,
      failed: 0,
    });
    expect(getWorkspace(ws.id).archiveSnapshot).toBeNull();
    expect(getWorkspace(ws.id).archivedAt).toBe(ws.archivedAt);
    expect(getWorkspaceLifecycle(ws.id)).toBeNull();
  });

  it("prunes stale create/restore branch ownership proofs after publication", async () => {
    const created = await createWorkspace({ repoRoot });
    const pending = await createWorkspace({ repoRoot });
    for (const operation of ["create", "restore"]) {
      await execFileAsync("git", [
        "-C",
        repoRoot,
        "update-ref",
        `refs/zeros/${operation}/${created.workspaceId}`,
        "HEAD",
      ]);
    }
    beginWorkspaceLifecycle({
      workspaceId: pending.workspaceId,
      operation: "create",
      phase: "branch-created",
      sourcePath: pending.path,
      targetPath: pending.path,
      sourceBranch: pending.branch,
      targetBranch: pending.branch,
      createFrom: "main",
      archiveSnapshot: null,
      archivedHead: null,
      adaptations: [],
      payload: {},
      includeBranch: true,
      startedAt: Date.now(),
    });
    await execFileAsync("git", [
      "-C",
      repoRoot,
      "update-ref",
      `refs/zeros/create/${pending.workspaceId}`,
      pending.branch,
    ]);

    expect(await pruneOrphanWorkspaceBranchOwnershipRefs()).toBe(2);
    for (const operation of ["create", "restore"]) {
      await expect(
        execFileAsync("git", [
          "-C",
          repoRoot,
          "show-ref",
          "--verify",
          `refs/zeros/${operation}/${created.workspaceId}`,
        ]),
      ).rejects.toBeTruthy();
    }
    await expect(
      execFileAsync("git", [
        "-C",
        repoRoot,
        "show-ref",
        "--verify",
        `refs/zeros/create/${pending.workspaceId}`,
      ]),
    ).resolves.toBeTruthy();
  });

  it("legacy archive (stash_ref only, no archive_snapshot) still restores", async () => {
    const created = await createWorkspace({ repoRoot });
    await execFileAsync("git", [
      "-C",
      created.path,
      "config",
      "user.email",
      "t@t",
    ]);
    await execFileAsync("git", [
      "-C",
      created.path,
      "config",
      "user.name",
      "t",
    ]);
    await writeFile(path.join(created.path, "README.md"), "# legacy\n");
    // Emulate the OLD (pre-v17) archive: a real stash + worktree removal, then a
    // row carrying ONLY stash_ref (no archive_snapshot).
    await execFileAsync("git", [
      "-C",
      created.path,
      "stash",
      "push",
      "--include-untracked",
      "-m",
      `zeros-archive:${created.workspaceId}`,
    ]);
    const stashSha = (
      await execFileAsync("git", ["-C", created.path, "rev-parse", "stash@{0}"])
    ).stdout.trim();
    await execFileAsync("git", [
      "-C",
      repoRoot,
      "worktree",
      "remove",
      "--force",
      created.path,
    ]);
    updateWorkspace(created.workspaceId, {
      // Legacy stash-based archive: archived is now the `archivedAt` flag; status
      // is preserved across archive/restore (orthogonal).
      archivedAt: Date.now(),
      stashRef: stashSha,
    });

    const restored = await restoreWorkspace(created.workspaceId);
    expect(existsSync(restored.path)).toBe(true);
    expect(await readFile(path.join(created.path, "README.md"), "utf8")).toBe(
      "# legacy\n",
    );
    expect(getWorkspace(created.workspaceId).status).toBe("in-progress");
  });

  // ── Option B: "always succeeds" restore (adapts instead of failing) ──

  it("restore preserves a non-worktree folder that occupies the original path", async () => {
    const created = await createWorkspace({ repoRoot });
    await writeFile(path.join(created.path, "README.md"), "# changed\n");
    await archiveWorkspace({
      workspaceId: created.workspaceId,
      stashUncommitted: true,
    });
    // A non-empty, non-registered folder may be unrelated user data. Restore
    // must never infer that it is disposable merely because it occupies the
    // workspace's former path.
    await mkdir(created.path, { recursive: true });
    await writeFile(path.join(created.path, "unrelated.txt"), "keep me\n");

    const restored = await restoreWorkspace(created.workspaceId);
    expect(restored.path).toBe(`${created.path}-2`);
    expect(getWorkspace(created.workspaceId).path).toBe(restored.path);
    expect(restored.adaptations.join(" ")).toContain("without changing");
    const { stdout } = await execFileAsync("git", [
      "-C",
      restored.path,
      "rev-parse",
      "--is-inside-work-tree",
    ]);
    expect(stdout.trim()).toBe("true");
    expect(
      await readFile(path.join(created.path, "unrelated.txt"), "utf8"),
    ).toBe("keep me\n");
    expect(await readFile(path.join(restored.path, "README.md"), "utf8")).toBe(
      "# changed\n",
    );
  });

  it("restore preserves an empty folder that occupies the original path", async () => {
    const created = await createWorkspace({ repoRoot });
    await archiveWorkspace({
      workspaceId: created.workspaceId,
      stashUncommitted: true,
    });
    await mkdir(created.path, { recursive: true });

    const restored = await restoreWorkspace(created.workspaceId);
    expect(restored.path).toBe(`${created.path}-2`);
    expect((await stat(created.path)).isDirectory()).toBe(true);
    expect(existsSync(path.join(restored.path, ".git"))).toBe(true);
  });

  it("restore preserves a folder that appears after its target was journaled", async () => {
    const created = await createWorkspace({ repoRoot });
    await writeFile(path.join(created.path, "README.md"), "# changed\n");
    await archiveWorkspace({
      workspaceId: created.workspaceId,
      stashUncommitted: true,
    });
    const archived = getWorkspace(created.workspaceId);
    beginWorkspaceLifecycle({
      workspaceId: archived.id,
      operation: "restore",
      phase: "prepared",
      sourcePath: archived.path,
      targetPath: archived.path,
      sourceBranch: archived.branch,
      targetBranch: archived.branch,
      createFrom: null,
      archiveSnapshot: archived.archiveSnapshot ?? null,
      archivedHead: archived.archivedHead ?? null,
      adaptations: [],
      payload: {},
      includeBranch: false,
      startedAt: Date.now(),
    });

    // This is the TOCTOU seam: target selection is durable, then another
    // process creates a plain folder before restore mutates Git.
    await mkdir(archived.path, { recursive: true });
    await writeFile(path.join(archived.path, "external.txt"), "untouched\n");

    const restored = await restoreWorkspace(archived.id);
    expect(restored.path).toBe(`${archived.path}-2`);
    expect(
      await readFile(path.join(archived.path, "external.txt"), "utf8"),
    ).toBe("untouched\n");
    expect(await readFile(path.join(restored.path, "README.md"), "utf8")).toBe(
      "# changed\n",
    );
  });

  it("forks a fresh path AND rebinds chats when a LIVE worktree holds the original path", async () => {
    const created = await createWorkspace({ repoRoot });
    // A chat anchored at the worktree folder — what a real agent chat looks like.
    // (No resolver wired in this test → workspace_id stays null; we assert the
    // load-bearing part: the chat's FOLDER follows the worktree to its new path,
    // which is what keeps its agent spawns from failing the cwd-exists gate.)
    const chat: ChatRow = {
      id: "chat_rebind",
      folder: created.path,
      agentId: "codex",
      agentName: "Codex",
      model: null,
      effort: "",
      permissionMode: "default",
      lastModeId: null,
      prePlanModeId: null,
      fast: false,
      additionalDirectories: [],
      title: "rebind me",
      createdAt: 1,
      updatedAt: 1,
      sessionId: null,
      pinned: false,
      archived: false,
      sourceChatId: null,
      kind: "chat",
    };
    upsertChat(chat);
    await archiveWorkspace({
      workspaceId: created.workspaceId,
      stashUncommitted: true,
    });
    // Occupy the EXACT original path with a DIFFERENT live, registered worktree.
    await execFileAsync("git", ["-C", repoRoot, "branch", "squatter-branch"]);
    await execFileAsync("git", [
      "-C",
      repoRoot,
      "worktree",
      "add",
      created.path,
      "squatter-branch",
    ]);

    const restored = await restoreWorkspace(created.workspaceId);
    expect(restored.path).not.toBe(created.path); // forked to a fresh sibling
    expect(restored.adaptations.length).toBeGreaterThan(0);
    expect(existsSync(restored.path)).toBe(true);
    // The chat FOLLOWED the worktree to its new path — without this its agent
    // would spawn against the old (squatter-owned) folder and fail.
    expect(getChat("chat_rebind")?.folder).toBe(restored.path);
    expect(getChat("chat_rebind")?.updatedAt).toBeGreaterThan(chat.updatedAt);
    // The squatter worktree is left intact at the original path.
    expect(existsSync(path.join(created.path, ".git"))).toBe(true);
  });

  it("retires a missing adopted worktree without mutating its Git registration", async () => {
    const checkout = path.join(workdir, "external-checkout");
    const branch = "feature/external";
    await execFileAsync("git", ["worktree", "add", "-b", branch, checkout], { cwd: repoRoot });
    const { workspaceId } = await adoptExistingWorktree({ repoRoot, worktreePath: checkout, branchName: branch });
    const moved = `${checkout}-moved`;
    await rename(checkout, moved);
    expect(await getWorkspaceRecoveryInfo(workspaceId)).toMatchObject({ action: "none", deletable: true });
    await expect(deleteWorkspace({ workspaceId, includeBranch: false, missingOnly: true })).resolves.toBeUndefined();
    expect(() => getWorkspace(workspaceId)).toThrow();
    await rename(moved, checkout);
    await expect(execFileAsync("git", ["branch", "--show-current"], { cwd: checkout }))
      .resolves.toMatchObject({ stdout: `${branch}\n` });
  });

  it("does not offer missing-only deletion for an unverified external checkout", async () => {
    const { workspaceId, branch } = await createWorkspace({ repoRoot, runRepoScripts: false });
    updateWorkspace(workspaceId, { path: path.join(workdir, "unverified-external-checkout") });
    await expect(getWorkspaceRecoveryInfo(workspaceId)).resolves.toMatchObject({ action: "none", deletable: false });
    await expect(deleteWorkspace({ workspaceId, includeBranch: false, missingOnly: true }))
      .rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(getWorkspace(workspaceId).branch).toBe(branch);
  });

  it("preserves a missing workspace when its source exists but recovery cannot be verified", async () => {
    const { workspaceId, path: checkout } = await createWorkspace({ repoRoot, runRepoScripts: false });
    await rename(checkout, `${checkout}-offline`);
    await rename(path.join(repoRoot, ".git"), path.join(repoRoot, ".git-hidden"));
    await expect(getWorkspaceRecoveryInfo(workspaceId)).rejects.toThrow();
    await expect(deleteWorkspace({ workspaceId, includeBranch: false, missingOnly: true })).rejects.toThrow();
    expect(getWorkspace(workspaceId).path).toBe(checkout);
  });

  it("offers a verified archive snapshot when worktree registration lookup fails", async () => {
    const created = await createWorkspace({ repoRoot });
    await archiveWorkspace({ workspaceId: created.workspaceId, stashUncommitted: true });
    await restoreWorkspace(created.workspaceId);
    await rename(created.path, `${created.path}-offline`);
    const runGit = gitCommands.runGit;
    const git = vi.spyOn(gitCommands, "runGit").mockImplementation((cwd, args, options) => {
      if (args[0] === "worktree" && args[1] === "list")
        return Promise.reject(new Error("worktree registration unavailable"));
      return runGit(cwd, args, options);
    });
    try {
      await expect(getWorkspaceRecoveryInfo(created.workspaceId)).resolves.toMatchObject({ action: "restore" });
    } finally {
      git.mockRestore();
    }
  });

  it("keeps a checkout that reappears after a missing-folder delete is offered", async () => {
    const created = await createWorkspace({ repoRoot, runRepoScripts: false });
    const workspace = getWorkspace(created.workspaceId);
    const pendingFile = path.join(workspace.path, "pending.txt");
    await writeFile(pendingFile, "uncommitted changes\n");
    const chat: ChatRow = {
      id: "chat_reconnected_checkout",
      folder: workspace.path,
      agentId: null,
      agentName: null,
      model: null,
      effort: "",
      permissionMode: "default",
      lastModeId: null,
      prePlanModeId: null,
      fast: false,
      additionalDirectories: [],
      title: "Keep me",
      createdAt: 1,
      updatedAt: 1,
      sessionId: null,
      pinned: false,
      archived: false,
      sourceChatId: null,
      kind: "chat",
    };
    upsertChat(chat);
    const offlineRepo = `${repoRoot}-offline`;
    const offlineCheckout = `${workspace.path}-offline`;
    await rename(repoRoot, offlineRepo);
    await rename(workspace.path, offlineCheckout);
    expect(await getWorkspaceRecoveryInfo(workspace.id)).toMatchObject({ action: "none" });
    await rename(offlineRepo, repoRoot);
    await rename(offlineCheckout, workspace.path);

    const deleteMissing = { workspaceId: workspace.id, includeBranch: false, missingOnly: true };
    const reap = vi.fn();
    await expect(deleteWorkspace(deleteMissing, reap)).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(reap).not.toHaveBeenCalled();
    expect(await readFile(pendingFile, "utf8")).toBe("uncommitted changes\n");
    expect(getWorkspace(workspace.id).path).toBe(workspace.path);
    expect(getChat(chat.id)).toMatchObject({ folder: workspace.path, title: chat.title });
    await expect(execFileAsync("git", ["show-ref", "--verify", `refs/heads/${workspace.branch}`], {
      cwd: repoRoot,
    })).resolves.toMatchObject({ stdout: expect.any(String) });

    await rename(repoRoot, offlineRepo);
    await rename(workspace.path, offlineCheckout);
    await expect(deleteWorkspace(deleteMissing, reap)).resolves.toBeUndefined();
    expect(() => getWorkspace(workspace.id)).toThrow();
    expect(getChat(chat.id)).toMatchObject({ folder: workspace.path, title: chat.title });
    expect(reap).not.toHaveBeenCalled();
  });

  it("commits an adapted chat rebind and workspace publication atomically", async () => {
    const created = await createWorkspace({ repoRoot });
    const workspace = getWorkspace(created.workspaceId);
    const targetPath = `${workspace.path}-restored`;
    const chat: ChatRow = {
      id: "chat_atomic_rebind",
      folder: workspace.path,
      agentId: null,
      agentName: null,
      model: null,
      effort: "",
      permissionMode: "default",
      lastModeId: null,
      prePlanModeId: null,
      fast: false,
      additionalDirectories: [],
      title: "atomic rebind",
      createdAt: 1,
      updatedAt: 1,
      sessionId: null,
      pinned: false,
      archived: false,
      sourceChatId: null,
      kind: "chat",
    };
    upsertChat(chat);
    beginWorkspaceLifecycle({
      workspaceId: workspace.id,
      operation: "restore",
      phase: "work-applied",
      sourcePath: workspace.path,
      targetPath,
      sourceBranch: workspace.branch,
      targetBranch: workspace.branch,
      createFrom: null,
      archiveSnapshot: null,
      archivedHead: null,
      adaptations: [],
      payload: {},
      includeBranch: false,
      startedAt: Date.now(),
    });

    expect(() =>
      finishWorkspaceLifecycle(workspace.id, { path: targetPath }, () => {
        rebindChatsFolder(workspace.path, targetPath, workspace.id);
        throw new Error("simulated stop before publication");
      }),
    ).toThrow("simulated stop");

    expect(getChat(chat.id)?.folder).toBe(workspace.path);
    expect(getWorkspace(workspace.id).path).toBe(workspace.path);
    expect(getWorkspaceLifecycle(workspace.id)?.phase).toBe("work-applied");
  });

  it("restore forks a new branch when the original is checked out elsewhere", async () => {
    const created = await createWorkspace({ repoRoot });
    await archiveWorkspace({
      workspaceId: created.workspaceId,
      stashUncommitted: true,
    });
    // Check the archived branch out in a separate worktree — git won't let the
    // same branch be checked out twice, so restore must fork.
    const otherWt = path.join(workdir, "other-wt");
    await execFileAsync("git", [
      "-C",
      repoRoot,
      "worktree",
      "add",
      otherWt,
      created.branch,
    ]);

    const restored = await restoreWorkspace(created.workspaceId);
    expect(restored.adaptations.length).toBeGreaterThan(0);
    expect(restored.branch).not.toBe(created.branch);
    expect(restored.branch).toContain("restored");
    expect(existsSync(restored.path)).toBe(true);
    // DB reflects the new branch, and the worktree is actually on it.
    expect(getWorkspace(created.workspaceId).branch).toBe(restored.branch);
    const { stdout } = await execFileAsync("git", [
      "-C",
      restored.path,
      "rev-parse",
      "--abbrev-ref",
      "HEAD",
    ]);
    expect(stdout.trim()).toBe(restored.branch);
    // The original branch still exists, checked out at the other worktree.
    const { stdout: branches } = await execFileAsync("git", [
      "-C",
      repoRoot,
      "branch",
      "--list",
      created.branch,
    ]);
    expect(branches.includes(created.branch)).toBe(true);
  });

  it("re-adapts when the source branch is checked out after restore was journaled", async () => {
    const created = await createWorkspace({ repoRoot });
    await archiveWorkspace({
      workspaceId: created.workspaceId,
      stashUncommitted: true,
    });
    const archived = getWorkspace(created.workspaceId);
    beginWorkspaceLifecycle({
      workspaceId: archived.id,
      operation: "restore",
      phase: "prepared",
      sourcePath: archived.path,
      targetPath: archived.path,
      sourceBranch: archived.branch,
      targetBranch: archived.branch,
      createFrom: null,
      archiveSnapshot: archived.archiveSnapshot ?? null,
      archivedHead: archived.archivedHead ?? null,
      adaptations: [],
      payload: {},
      includeBranch: false,
      startedAt: Date.now(),
    });
    const other = path.join(workdir, "late-branch-owner");
    await execFileAsync("git", [
      "-C",
      repoRoot,
      "worktree",
      "add",
      other,
      archived.branch,
    ]);

    const restored = await restoreWorkspace(archived.id);
    expect(restored.branch).not.toBe(archived.branch);
    expect(restored.branch).toContain("restored");
    expect(restored.adaptations.join(" ")).toContain(
      "became checked out elsewhere",
    );
    expect(existsSync(path.join(other, ".git"))).toBe(true);
  });

  it("does not adopt an unrelated branch that appears after a missing-branch restore was journaled", async () => {
    const created = await createWorkspace({ repoRoot });
    await writeFile(path.join(created.path, "saved-commit.txt"), "saved\n");
    await execFileAsync("git", ["-C", created.path, "add", "saved-commit.txt"]);
    await execFileAsync("git", [
      "-C",
      created.path,
      "-c",
      "user.email=t@t",
      "-c",
      "user.name=t",
      "commit",
      "-q",
      "-m",
      "saved branch tip",
    ]);
    await archiveWorkspace({
      workspaceId: created.workspaceId,
      stashUncommitted: true,
    });
    const archived = getWorkspace(created.workspaceId);
    await execFileAsync("git", [
      "-C",
      repoRoot,
      "branch",
      "-D",
      archived.branch,
    ]);
    beginWorkspaceLifecycle({
      workspaceId: archived.id,
      operation: "restore",
      phase: "prepared",
      sourcePath: archived.path,
      targetPath: archived.path,
      sourceBranch: archived.branch,
      targetBranch: archived.branch,
      createFrom: archived.archivedHead ?? null,
      archiveSnapshot: archived.archiveSnapshot ?? null,
      archivedHead: archived.archivedHead ?? null,
      adaptations: [
        `Branch "${archived.branch}" was missing, so it was scheduled for recreation.`,
      ],
      payload: {},
      includeBranch: false,
      startedAt: Date.now(),
    });
    // Another process takes the original name at main after the durable choice.
    await execFileAsync("git", [
      "-C",
      repoRoot,
      "branch",
      archived.branch,
      "main",
    ]);

    const restored = await restoreWorkspace(archived.id);
    expect(restored.branch).not.toBe(archived.branch);
    expect(restored.branch).toContain("restored");
    expect(
      await readFile(path.join(restored.path, "saved-commit.txt"), "utf8"),
    ).toBe("saved\n");
    expect(restored.adaptations.join(" ")).toContain("became occupied");
  });

  it("resumes a restore-owned branch created before its phase write", async () => {
    const created = await createWorkspace({ repoRoot });
    await writeFile(path.join(created.path, "saved.txt"), "saved\n");
    await archiveWorkspace({
      workspaceId: created.workspaceId,
      stashUncommitted: true,
    });
    const archived = getWorkspace(created.workspaceId);
    await execFileAsync("git", [
      "-C",
      repoRoot,
      "branch",
      "-D",
      archived.branch,
    ]);
    beginWorkspaceLifecycle({
      workspaceId: archived.id,
      operation: "restore",
      phase: "prepared",
      sourcePath: archived.path,
      targetPath: archived.path,
      sourceBranch: archived.branch,
      targetBranch: archived.branch,
      createFrom: archived.archivedHead ?? null,
      archiveSnapshot: archived.archiveSnapshot ?? null,
      archivedHead: archived.archivedHead ?? null,
      adaptations: [],
      payload: {},
      includeBranch: false,
      startedAt: Date.now(),
    });
    // Exact crash seam: the branch+proof transaction committed, but SQLite
    // still says prepared and no worktree was added yet.
    await execFileAsync("git", [
      "-C",
      repoRoot,
      "branch",
      archived.branch,
      archived.archivedHead as string,
    ]);
    await execFileAsync("git", [
      "-C",
      repoRoot,
      "update-ref",
      `refs/zeros/restore/${archived.id}`,
      archived.archivedHead as string,
    ]);

    const restored = await restoreWorkspace(archived.id);
    expect(restored.branch).toBe(archived.branch);
    expect(restored.adaptations.join(" ")).not.toContain("became occupied");
    expect(await readFile(path.join(restored.path, "saved.txt"), "utf8")).toBe(
      "saved\n",
    );
  });

  it("restore recreates a deleted branch from the saved commit anchor", async () => {
    const created = await createWorkspace({ repoRoot });
    await execFileAsync("git", [
      "-C",
      created.path,
      "config",
      "user.email",
      "t@t",
    ]);
    await execFileAsync("git", [
      "-C",
      created.path,
      "config",
      "user.name",
      "t",
    ]);
    // Commit work so the branch has a distinct tip we can verify is recovered.
    await writeFile(path.join(created.path, "feature.txt"), "feature work\n");
    await execFileAsync("git", ["-C", created.path, "add", "."]);
    await execFileAsync("git", [
      "-C",
      created.path,
      "commit",
      "-q",
      "-m",
      "feature commit",
    ]);
    const { stdout: tipBefore } = await execFileAsync("git", [
      "-C",
      created.path,
      "rev-parse",
      "HEAD",
    ]);

    await archiveWorkspace({
      workspaceId: created.workspaceId,
      stashUncommitted: true,
    });
    // archived_head must hold the branch tip we captured at archive time.
    expect(getWorkspace(created.workspaceId).archivedHead).toBe(
      tipBefore.trim(),
    );
    // Delete the branch out-of-band (external `git branch -D`).
    await execFileAsync("git", [
      "-C",
      repoRoot,
      "branch",
      "-D",
      created.branch,
    ]);

    const restored = await restoreWorkspace(created.workspaceId);
    expect(restored.adaptations.some((a) => a.includes("missing"))).toBe(true);
    expect(existsSync(restored.path)).toBe(true);
    // Branch recreated at the exact archived tip → the committed file is back.
    expect(existsSync(path.join(restored.path, "feature.txt"))).toBe(true);
    const { stdout: tipAfter } = await execFileAsync("git", [
      "-C",
      restored.path,
      "rev-parse",
      "HEAD",
    ]);
    expect(tipAfter.trim()).toBe(tipBefore.trim());
    expect(getWorkspace(created.workspaceId).status).toBe("in-progress");
    await expect(
      execFileAsync("git", [
        "-C",
        repoRoot,
        "show-ref",
        "--verify",
        `refs/zeros/restore/${created.workspaceId}`,
      ]),
    ).rejects.toBeTruthy();
  });

  it("keeps the deleted branch anchor reachable through aggressive git gc", async () => {
    const created = await createWorkspace({ repoRoot });
    await execFileAsync("git", [
      "-C",
      created.path,
      "config",
      "user.email",
      "t@t",
    ]);
    await execFileAsync("git", [
      "-C",
      created.path,
      "config",
      "user.name",
      "t",
    ]);
    await writeFile(path.join(created.path, "pinned.txt"), "keep commit\n");
    await execFileAsync("git", ["-C", created.path, "add", "pinned.txt"]);
    await execFileAsync("git", [
      "-C",
      created.path,
      "commit",
      "-q",
      "-m",
      "archive-only tip",
    ]);
    const tip = (
      await execFileAsync("git", ["-C", created.path, "rev-parse", "HEAD"])
    ).stdout.trim();

    await archiveWorkspace({
      workspaceId: created.workspaceId,
      stashUncommitted: true,
    });
    await execFileAsync("git", [
      "-C",
      repoRoot,
      "branch",
      "-D",
      created.branch,
    ]);
    await execFileAsync("git", [
      "-C",
      repoRoot,
      "reflog",
      "expire",
      "--expire=now",
      "--all",
    ]);
    await execFileAsync("git", ["-C", repoRoot, "gc", "--prune=now"]);

    const restored = await restoreWorkspace(created.workspaceId);
    const restoredTip = (
      await execFileAsync("git", ["-C", restored.path, "rev-parse", "HEAD"])
    ).stdout.trim();
    expect(restoredTip).toBe(tip);
    expect(await readFile(path.join(restored.path, "pinned.txt"), "utf8")).toBe(
      "keep commit\n",
    );
  });

  it("deletes a workspace and optionally its branch", async () => {
    const created = await createWorkspace({ repoRoot });
    await deleteWorkspace({
      workspaceId: created.workspaceId,
      includeBranch: true,
    });
    // DB row gone.
    expect(() => getWorkspace(created.workspaceId)).toThrowError(
      /WORKSPACE_NOT_FOUND|not found/,
    );
    // Branch gone.
    const { stdout } = await execFileAsync("git", [
      "-C",
      repoRoot,
      "branch",
      "--list",
      created.branch,
    ]);
    expect(stdout.trim()).toBe("");
  });

  it("delete with includeBranch=false keeps the branch", async () => {
    const created = await createWorkspace({ repoRoot });
    await deleteWorkspace({
      workspaceId: created.workspaceId,
      includeBranch: false,
    });
    const { stdout } = await execFileAsync("git", [
      "-C",
      repoRoot,
      "branch",
      "--list",
      created.branch,
    ]);
    expect(stdout.includes(created.branch)).toBe(true);
  });

  it("deleting one missing workspace never prunes another missing worktree registration", async () => {
    const target = await createWorkspace({ repoRoot });
    const otherInstance = await createWorkspace({ repoRoot });
    await rm(target.path, { recursive: true, force: true });
    await rm(otherInstance.path, { recursive: true, force: true });

    await deleteWorkspace({
      workspaceId: target.workspaceId,
      includeBranch: false,
    });

    const { stdout } = await execFileAsync("git", [
      "-C",
      repoRoot,
      "worktree",
      "list",
      "--porcelain",
    ]);
    expect(stdout).not.toContain(`worktree ${target.path}\n`);
    expect(stdout).toContain(`worktree ${otherInstance.path}\n`);
    expect(getWorkspace(otherInstance.workspaceId).present).toBe(false);
    expect(() => getWorkspace(target.workspaceId)).toThrow(/not found/i);
  });

  it("finishes a delete interrupted after worktree removal", async () => {
    const created = await createWorkspace({ repoRoot });
    const row = getWorkspace(created.workspaceId);
    beginWorkspaceLifecycle({
      workspaceId: row.id,
      operation: "delete",
      phase: "prepared",
      sourcePath: row.path,
      targetPath: null,
      sourceBranch: row.branch,
      targetBranch: null,
      createFrom: null,
      archiveSnapshot: null,
      archivedHead: null,
      adaptations: [],
      payload: {},
      includeBranch: false,
      startedAt: Date.now(),
    });
    await execFileAsync("git", [
      "-C",
      repoRoot,
      "worktree",
      "remove",
      "--force",
      row.path,
    ]);
    updateWorkspaceLifecyclePhase(row.id, "worktree-removed");

    const recovery = await reconcileInterruptedWorkspaceLifecycles();
    expect(recovery).toEqual({ recovered: 1, failed: 0 });
    expect(() => getWorkspace(row.id)).toThrow(/not found/i);
    const { stdout } = await execFileAsync("git", [
      "-C",
      repoRoot,
      "branch",
      "--list",
      row.branch,
    ]);
    expect(stdout).toContain(row.branch);
  });

  it("removing a repo deletes its worktrees but never touches the source", async () => {
    // Mirrors the destructive core of the "Remove repository" flow: delete
    // EVERY Zeros worktree for a repo (includeBranch:false), and assert the
    // source checkout is left 100% intact — the user's "very important" rule.
    const a = await createWorkspace({ repoRoot });
    const b = await createWorkspace({ repoRoot });
    const slug = getWorkspace(a.workspaceId).repoSlug;

    // A user-authored file in the SOURCE repo that must survive untouched.
    const precious = path.join(repoRoot, "PRECIOUS.txt");
    await writeFile(precious, "do not delete me\n");

    expect(existsSync(a.path)).toBe(true);
    expect(existsSync(b.path)).toBe(true);
    // Worktrees live OUTSIDE the source tree (under the Zeros workspaces root).
    expect(a.path.startsWith(worktreesRoot())).toBe(true);
    expect(a.path.startsWith(repoRoot)).toBe(false);

    // Remove every worktree, exactly as the renderer's removal loop does.
    for (const ws of (await repositoryRemovalWorkspaces(repoRoot))!) {
      await deleteWorkspace({ workspaceId: ws.id, includeBranch: false, expectedRepoRoot: repoRoot });
    }

    // Worktree folders + DB rows are gone.
    expect(existsSync(a.path)).toBe(false);
    expect(existsSync(b.path)).toBe(false);
    expect(listWorkspaces({ repoSlug: slug })).toHaveLength(0);
    expect(() => getWorkspace(a.workspaceId)).toThrowError(
      /WORKSPACE_NOT_FOUND|not found/,
    );

    // The SOURCE checkout is completely untouched: the folder, its .git, the
    // original README, and the user's file all survive with content intact.
    expect(existsSync(repoRoot)).toBe(true);
    expect(existsSync(path.join(repoRoot, ".git"))).toBe(true);
    expect(await readFile(path.join(repoRoot, "README.md"), "utf8")).toBe(
      "# test\n",
    );
    expect(await readFile(precious, "utf8")).toBe("do not delete me\n");

    // includeBranch:false → the source repo's branches are left in place too.
    const { stdout } = await execFileAsync("git", [
      "-C",
      repoRoot,
      "branch",
      "--list",
      a.branch,
    ]);
    expect(stdout.includes(a.branch)).toBe(true);
  });

  it("resolves a setup script for background run + builds a scrubbed ZEROS_* env", async () => {
    const scriptPath = path.join(repoRoot, "setup-test.sh");
    await writeFile(scriptPath, "#!/usr/bin/env bash\necho hi\n", {
      mode: 0o755,
    });
    await execFileAsync("git", ["-C", repoRoot, "add", "setup-test.sh"]);
    await execFileAsync("git", [
      "-C",
      repoRoot,
      "commit",
      "-q",
      "-m",
      "add setup",
    ]);

    const created = await createWorkspace({
      repoRoot,
      setupScript: "setup-test.sh",
    });
    // Setup runs in the BACKGROUND now — create returns the resolved command
    // (the quoted script path) and marks the row "running"; it does NOT run the
    // script synchronously.
    expect(created.setupCommand).toContain("setup-test.sh");
    expect(getWorkspace(created.workspaceId).setupState).toBe("running");

    // The setup PTY env carries the ZEROS_* context + a real-terminal TERM, and
    // scrubs host secrets, which is the property the old synchronous test covered.
    process.env.ZEROS_TEST_SECRET = "leak-me";
    const releaseLink = setWorkspaceLinkResolver((folder) => (folder === created.path ? "zeros-dev://local/w/3" : null));
    try {
      const env = await buildSetupCommandEnv({
        workspaceId: created.workspaceId,
        worktreePath: created.path,
        repoRoot,
        baseBranch: "main",
      });
      expect(env.ZEROS_WORKSPACE_ID).toBe(created.workspaceId);
      expect(env.ZEROS_WORKTREE_PATH).toBe(created.path);
      expect(env.ZEROS_REPO_ROOT).toBe(repoRoot);
      expect(env.ZEROS_BASE_BRANCH).toBe("main");
      expect(env.ZEROS_WORKSPACE_URL).toBe("zeros-dev://local/w/3");
      expect(env.TERM).toBe("xterm-256color");
      expect(env.ZEROS_TEST_SECRET).toBeUndefined(); // scrubbed
    } finally {
      releaseLink();
      delete process.env.ZEROS_TEST_SECRET;
    }
  });

  it("a failing setup script does NOT roll the workspace back (background, non-fatal)", async () => {
    const scriptPath = path.join(repoRoot, "fail.sh");
    await writeFile(scriptPath, "#!/usr/bin/env bash\nexit 17\n", {
      mode: 0o755,
    });
    await execFileAsync("git", ["-C", repoRoot, "add", "fail.sh"]);
    await execFileAsync("git", [
      "-C",
      repoRoot,
      "commit",
      "-q",
      "-m",
      "add fail",
    ]);

    // A setup that would fail no longer aborts create — the worktree is kept and
    // the failure surfaces in the Setup tab (Rerun available).
    const created = await createWorkspace({ repoRoot, setupScript: "fail.sh" });
    expect(created.setupCommand).toContain("fail.sh");
    expect(listWorkspaces().length).toBe(1);
  });

  it("a failing copyPaths STILL rolls the workspace back (explicit, fatal)", async () => {
    // File provisioning the caller explicitly requested is still fatal: a
    // missing copyPaths source tears the half-created worktree + row down.
    await expect(
      createWorkspace({ repoRoot, copyPaths: ["definitely-missing.env"] }),
    ).rejects.toThrow();
    expect(listWorkspaces()).toEqual([]);
  });

  it("copyPaths survives archive even when it is outside current files-to-copy settings", async () => {
    await writeFile(path.join(repoRoot, ".gitignore"), "runtime.secret\n");
    await execFileAsync("git", ["-C", repoRoot, "add", ".gitignore"]);
    await execFileAsync("git", [
      "-C",
      repoRoot,
      "commit",
      "-q",
      "-m",
      "ignore explicit runtime secret",
    ]);
    await execFileAsync("git", ["-C", repoRoot, "push", "-q"]);
    await writeFile(path.join(repoRoot, "runtime.secret"), "source=value\n");
    const created = await createWorkspace({
      repoRoot,
      copyPaths: ["runtime.secret"],
    });
    expect(
      await readFile(path.join(created.path, "runtime.secret"), "utf8"),
    ).toBe("source=value\n");
    await writeFile(
      path.join(created.path, "runtime.secret"),
      "workspace=custom\n",
    );

    await archiveWorkspace({
      workspaceId: created.workspaceId,
      stashUncommitted: true,
    });
    await restoreWorkspace(created.workspaceId);

    expect(
      await readFile(path.join(created.path, "runtime.secret"), "utf8"),
    ).toBe("workspace=custom\n");
  });

  it("stamps present:false when the worktree folder is gone, true when it exists", async () => {
    const created = await createWorkspace({ repoRoot });

    // Freshly created — folder on disk, so both read paths see it present.
    expect(getWorkspace(created.workspaceId).present).toBe(true);
    expect(
      listWorkspaces().find((w) => w.id === created.workspaceId)?.present,
    ).toBe(true);

    // Out-of-band wipe (rm -rf / Finder trash / a parallel tool) that
    // does NOT go through deleteWorkspace — the DB row survives but the
    // folder is gone. This is exactly what `present` exists to surface.
    await rm(created.path, { recursive: true, force: true });

    expect(getWorkspace(created.workspaceId).present).toBe(false);
    expect(
      listWorkspaces().find((w) => w.id === created.workspaceId)?.present,
    ).toBe(false);
  });

  // ── Settings → Git: the branch name prefix ──────────────────────────────
  //
  // End-to-end rather than unit, because the whole point of these is that the
  // setting reaches `git branch` intact: the join rule, the fallbacks, and the
  // one shape that used to break creation outright.
  describe("branch name prefix", () => {
    /** Write the repo layer — it outranks the user layer, so these don't
     *  depend on whatever ~/.zeros/settings.toml the test machine has. */
    async function setPrefix(toml: string): Promise<void> {
      await mkdir(path.join(repoRoot, ".zeros"), { recursive: true });
      await writeFile(
        path.join(repoRoot, ".zeros", "settings.toml"),
        `[git]\n${toml}\n`,
      );
    }

    // The DEFAULT cases below assert what an EMPTY settings tree does, so the
    // user layer has to be redirected — a dev machine that has picked `None` in
    // Settings → Git would otherwise fail them. Scoped to this describe so the
    // rest of the suite keeps its ambient environment.
    let userSettingsDir: string;
    let prevUserSettingsDir: string | undefined;
    beforeEach(async () => {
      prevUserSettingsDir = process.env.ZEROS_USER_SETTINGS_DIR;
      userSettingsDir = await mkdtemp(
        path.join(tmpdir(), "zeros-ws-settings-"),
      );
      process.env.ZEROS_USER_SETTINGS_DIR = userSettingsDir;
    });
    afterEach(async () => {
      if (prevUserSettingsDir === undefined)
        delete process.env.ZEROS_USER_SETTINGS_DIR;
      else process.env.ZEROS_USER_SETTINGS_DIR = prevUserSettingsDir;
      await rm(userSettingsDir, { recursive: true, force: true });
    });

    // ── the default (nothing configured) ────────────────────────────────────
    //
    // 2026-08-03: unset means the connected GitHub login, not `zeros`. These go
    // through resolveNewBranchPrefix rather than createWorkspace because the
    // login it reads is the process-cached one (never primed in tests) — the
    // override parameter exists precisely so the signed-in path is testable
    // without a network call.

    it("defaults to the connected GitHub login when nothing is configured", async () => {
      expect(await resolveNewBranchPrefix(repoRoot, "jordan")).toBe("jordan");
    });

    it("falls back to zeros when the default type has no login to use", async () => {
      // The fresh-install-not-signed-in state, and the reason the default is
      // safe: a missing login degrades the NAME, it does not drop the namespace
      // and litter the repo with unprefixed branches.
      expect(await resolveNewBranchPrefix(repoRoot, null)).toBe("zeros");
      const ws = await createWorkspace({ repoRoot });
      expect(ws.branch).toMatch(/^zeros\//);
    });

    it("falls back to zeros when the login is not a usable ref", async () => {
      expect(await resolveNewBranchPrefix(repoRoot, "bad name")).toBe("zeros");
    });

    it("still honours an explicit zeros over a connected login", async () => {
      // The value the pane no longer offers as a row. A settings.toml or team
      // layer that pins it must keep winning, or someone's convention silently
      // changes under them.
      await setPrefix('branch_prefix_type = "zeros"');
      expect(await resolveNewBranchPrefix(repoRoot, "jordan")).toBe("zeros");
    });

    it("lets an explicit none beat a connected login", async () => {
      await setPrefix('branch_prefix_type = "none"');
      expect(await resolveNewBranchPrefix(repoRoot, "jordan")).toBeNull();
    });

    it("joins a custom prefix with exactly one slash", async () => {
      await setPrefix('branch_prefix_type = "custom"\nbranch_prefix = "hello"');
      const ws = await createWorkspace({ repoRoot });
      // The bug this pins: a bare `hello` used to be spliced in verbatim and
      // produced the flat `helloCream`, which nobody reads as a namespace.
      expect(ws.branch).toMatch(/^hello\/w-[1-9][0-9]*$/);
    });

    it("treats `hello`, `hello/` and `/hello/` as the same setting", async () => {
      for (const typed of ["hello", "hello/", "/hello/"]) {
        await setPrefix(
          `branch_prefix_type = "custom"\nbranch_prefix = "${typed}"`,
        );
        const ws = await createWorkspace({ repoRoot });
        expect(ws.branch, `for ${typed}`).toMatch(/^hello\/w-[1-9][0-9]*$/);
      }
    });

    it("supports a multi-segment namespace", async () => {
      await setPrefix(
        'branch_prefix_type = "custom"\nbranch_prefix = "team/squad"',
      );
      const ws = await createWorkspace({ repoRoot });
      expect(ws.branch).toMatch(/^team\/squad\/w-[1-9][0-9]*$/);
    });

    it("creates a bare branch for `none`, with no dangling separator", async () => {
      await setPrefix('branch_prefix_type = "none"');
      const ws = await createWorkspace({ repoRoot });
      expect(ws.branch).toMatch(/^w-[1-9][0-9]*$/);
      expect(ws.branch).not.toContain("/");
    });

    it("falls back to the default when the prefix is unusable", async () => {
      // A bad setting must degrade the NAME, never block creation.
      await setPrefix(
        'branch_prefix_type = "custom"\nbranch_prefix = "--upload-pack=evil"',
      );
      const ws = await createWorkspace({ repoRoot });
      expect(ws.branch).toMatch(/^zeros\//);
    });

    it("falls back when the namespace already exists as a branch", async () => {
      // Git stores loose refs as files, so `refs/heads/hello` being a file
      // makes `refs/heads/hello/Cream` impossible to create. Without the D/F
      // check this configuration failed EVERY workspace create with git's
      // "cannot lock ref … exists", from a setting made once, elsewhere.
      await execFileAsync("git", ["branch", "hello"], { cwd: repoRoot });
      await setPrefix('branch_prefix_type = "custom"\nbranch_prefix = "hello"');
      const ws = await createWorkspace({ repoRoot });
      expect(ws.branch).toMatch(/^zeros\//);
    });

    it("falls back through a blocked namespace in a parent segment", async () => {
      // `refs/heads/team` blocks `refs/heads/team/squad/Cream` just as surely
      // as `refs/heads/team/squad` would.
      await execFileAsync("git", ["branch", "team"], { cwd: repoRoot });
      await setPrefix(
        'branch_prefix_type = "custom"\nbranch_prefix = "team/squad"',
      );
      const ws = await createWorkspace({ repoRoot });
      expect(ws.branch).toMatch(/^zeros\//);
    });

    it("drops to no prefix when even the default namespace is blocked", async () => {
      await execFileAsync("git", ["branch", "hello"], { cwd: repoRoot });
      await execFileAsync("git", ["branch", "zeros"], { cwd: repoRoot });
      await setPrefix('branch_prefix_type = "custom"\nbranch_prefix = "hello"');
      const ws = await createWorkspace({ repoRoot });
      expect(ws.branch).toMatch(/^w-[1-9][0-9]*$/);
      expect(ws.branch).not.toContain("/");
    });

    it("does not hand out a name buried in someone else's ref path", async () => {
      // `refs/heads/<X>/w-1/wip` makes `refs/heads/<X>/w-1` a DIRECTORY, so
      // handing out `w-1` cannot create the ref — git fails with "cannot lock
      // ref". branchDisplayName can't see it (a `wip` tail isn't allocator-
      // shaped, so it returns the whole ref), which is why the used-name scan
      // reserves an allocator name found in ANY path component.
      await execFileAsync("git", ["branch", "hello/w-1/wip"], {
        cwd: repoRoot,
      });
      await setPrefix('branch_prefix_type = "custom"\nbranch_prefix = "hello"');
      const ws = await createWorkspace({ repoRoot });
      expect(ws.number).toBe(1);
      expect(ws.branch).toBe("hello/w-1-2");
    });

    it("does not hand out a bare name that already has children", async () => {
      // Same conflict from the other direction: with no prefix the branch IS
      // the bare name, so an unrelated `refs/heads/w-1/wip` blocks `w-1`.
      await execFileAsync("git", ["branch", "w-1/wip"], { cwd: repoRoot });
      await setPrefix('branch_prefix_type = "none"');
      const ws = await createWorkspace({ repoRoot });
      expect(ws.branch).toBe("w-1-2");
    });

    it("names the checkout folder after the workspace, not the namespace", async () => {
      await setPrefix(
        'branch_prefix_type = "custom"\nbranch_prefix = "team/squad"',
      );
      const ws = await createWorkspace({ repoRoot });
      // A prefix must not nest the worktree or leak into its folder name —
      // the whole namespace lives in the ref, and the directory stays flat.
      expect(path.basename(ws.path)).toBe(ws.branch.split("/").pop());
    });
  });
});
