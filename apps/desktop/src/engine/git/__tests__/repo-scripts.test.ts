// Repository lifecycle scripts (settings TOML scripts.setup / scripts.archive)
// run against a REAL worktree. Asserts the inline command from .zeros/settings.toml
// executes in the worktree on create, and the archive command runs before removal.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { openZerosDb } from "../../db";
import { deleteWorkspaceRow, getWorkspaceLifecycle, getWorkspaceMeta, setWorkspaceMeta } from "../state";
import { checkWorkspaceArchive, recoverWorkspaceLifecycleEntry } from "../worktree";
import type { ArchiveOptions } from "../types";
import type {
  BoundaryProcess,
  BoundarySpawnRequest,
  PreparedBoundary,
  RepoTaskBoundaryFactory,
} from "../../agents/containment/types";

import {
  archiveWorkspace,
  closeState,
  createWorkspace,
  getWorkspace,
  restoreWorkspace,
  setStateRootForTesting,
} from "..";

const execFileAsync = promisify(execFile);

/** The lifecycle suite tests hook semantics, not the platform sandbox. Keep a
 * structural boundary here so production's fail-closed factory requirement is
 * exercised without requiring Seatbelt/bwrap in the unit-test process. */
const testBoundaryFactory: RepoTaskBoundaryFactory = async () => {
  const processes = new Set<BoundaryProcess>();
  return {
    spawn: async (request: BoundarySpawnRequest) => {
      const child = spawn(request.command, [...request.args], {
        cwd: request.cwd,
        env: { ...request.env },
        stdio: ["pipe", "pipe", "pipe"],
        detached: true,
      });
      const exited = new Promise<{
        code: number | null;
        signal: string | null;
      }>((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", (code, signal) => resolve({ code, signal }));
      });
      const handle = {
        pid: child.pid!,
        child,
        stdin: child.stdin,
        stdout: child.stdout,
        stderr: child.stderr,
        wait: () => exited,
        signal: async (signal: NodeJS.Signals) => {
          child.kill(signal);
        },
        stopAndProve: async () => {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill("SIGKILL");
          }
          await exited;
        },
      } satisfies BoundaryProcess;
      processes.add(handle);
      void exited.finally(() => processes.delete(handle));
      return handle;
    },
    stopAndProve: async () => {
      await Promise.all(
        [...processes].map((process) => process.stopAndProve()),
      );
    },
  } as unknown as PreparedBoundary;
};

const teardownFailureBoundaryFactory: RepoTaskBoundaryFactory = async (
  request,
) => {
  const boundary = await testBoundaryFactory(request);
  return {
    ...boundary,
    stopAndProve: async () => {
      await boundary.stopAndProve();
      throw new Error("repository task process-domain teardown was not proven");
    },
  } as PreparedBoundary;
};

async function git(cwd: string, ...args: string[]): Promise<void> {
  await execFileAsync("git", args, { cwd });
}

async function initRepo(
  repoRoot: string,
  settingsToml?: string,
): Promise<void> {
  await mkdir(repoRoot, { recursive: true });
  await git(repoRoot, "init", "-q", "-b", "main");
  await git(
    repoRoot,
    "remote",
    "add",
    "origin",
    "https://example.com/t/scripts.git",
  );
  await git(repoRoot, "config", "user.email", "t@t");
  await git(repoRoot, "config", "user.name", "t");
  await writeFile(path.join(repoRoot, "README.md"), "# scripts test\n");
  if (settingsToml) {
    await mkdir(path.join(repoRoot, ".zeros"), { recursive: true });
    await writeFile(
      path.join(repoRoot, ".zeros", "settings.toml"),
      settingsToml,
    );
  }
  await git(repoRoot, "add", ".");
  await git(repoRoot, "commit", "-q", "-m", "initial");
}

describe("repo lifecycle scripts", () => {
  let workdir: string;
  let repoRoot: string;
  let userDir: string;

  beforeEach(async () => {
    workdir = await mkdtemp(path.join(tmpdir(), "zeros-scripts-"));
    repoRoot = path.join(workdir, "repo");
    userDir = path.join(workdir, "user-settings");
    await mkdir(userDir, { recursive: true });
    process.env.ZEROS_USER_SETTINGS_DIR = userDir;
    setStateRootForTesting(path.join(workdir, "state"));
  });

  afterEach(async () => {
    delete process.env.ZEROS_USER_SETTINGS_DIR;
    closeState();
    setStateRootForTesting(null);
    try {
      await rm(workdir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  });

  it("resolves scripts.setup for a background run on create (not synchronous)", async () => {
    await initRepo(repoRoot, `[scripts]\nsetup = "touch setup-ran.txt"\n`);
    const created = await createWorkspace({ repoRoot });
    const wsPath = getWorkspace(created.workspaceId).path;
    // Setup now runs in the BACKGROUND (a PTY spawned by the engine), NOT
    // synchronously inside createWorkspace — so the marker is NOT created here.
    expect(existsSync(path.join(wsPath, "setup-ran.txt"))).toBe(false);
    // Instead, create returns the resolved command + marks the row "running".
    expect(created.setupCommand).toBe("touch setup-ran.txt");
    expect(getWorkspace(created.workspaceId).setupState).toBe("running");
  });

  it("a failing scripts.setup does NOT roll the workspace back (background, non-fatal)", async () => {
    await initRepo(repoRoot, `[scripts]\nsetup = "exit 7"\n`);
    // A setup that would fail no longer aborts create — the worktree is kept and
    // the failure surfaces in the Setup tab (where the user can Rerun).
    const created = await createWorkspace({ repoRoot });
    expect(created.setupCommand).toBe("exit 7");
    expect(getWorkspace(created.workspaceId).setupState).toBe("running");
  });

  it("no scripts.setup → create still succeeds", async () => {
    await initRepo(repoRoot); // no settings
    const created = await createWorkspace({ repoRoot });
    expect(getWorkspace(created.workspaceId).path).toBeTruthy();
  });

  it("runRepoScripts:false (the REMOTE create path) does NOT run scripts.setup", async () => {
    await initRepo(repoRoot, `[scripts]\nsetup = "touch setup-ran.txt"\n`);
    const created = await createWorkspace({ repoRoot, runRepoScripts: false });
    const wsPath = getWorkspace(created.workspaceId).path;
    expect(existsSync(path.join(wsPath, "setup-ran.txt"))).toBe(false);
  });

  it("runs scripts.archive before the worktree is removed", async () => {
    // The archive command writes a marker into a stable location (the repo
    // root, via $ZEROS_REPO_ROOT) since the worktree is about to be deleted.
    await initRepo(
      repoRoot,
      `[scripts]\narchive = "touch \\"$ZEROS_REPO_ROOT/archived-ran.txt\\""\n`,
    );
    const created = await createWorkspace({ repoRoot });
    await archiveWorkspace(
      {
        workspaceId: created.workspaceId,
        stashUncommitted: false,
      },
      undefined,
      undefined,
      testBoundaryFactory,
    );
    expect(existsSync(path.join(repoRoot, "archived-ran.txt"))).toBe(true);
    expect(getWorkspace(created.workspaceId).archivedAt).not.toBeNull();
  });

  const receipt = "archive.script-question.v1";
  const script = (word: string) => `[scripts]\narchive = 'echo ${word} >> "$ZEROS_REPO_ROOT/runs"; git init -q backend; echo work > backend/new'\n`;
  async function withScript() {
    await initRepo(repoRoot);
    await writeFile(path.join(userDir, "settings.toml"), script("run"));
    const { workspaceId } = await createWorkspace({ repoRoot });
    const folder = getWorkspace(workspaceId).path;
    const args = { workspaceId, stashUncommitted: true };
    const answer = (files = 1) => ({ ...args, confirmedSubmodules: ["backend"],
      confirmedLoss: { files, commits: 0, unchecked: 0, unreadable: 0 } });
    const archive = (options: ArchiveOptions) => archiveWorkspace(options, undefined, undefined, testBoundaryFactory);
    const runs = () => readFile(path.join(repoRoot, "runs"), "utf8");
    return { workspaceId, folder, args, answer, archive, runs };
  }

  const question = (files: number) => ({ context: { unsavedSubmodules: ["backend"], archiveLoss: { files } } });

  it("keeps a completed archive script across an engine restart until the answer", async () => {
    const w = await withScript();
    await expect(w.archive(w.args)).rejects.toMatchObject(question(1));
    expect(getWorkspaceLifecycle(w.workspaceId)).toBeNull();
    closeState();
    vi.resetModules();
    const next = await import("../worktree"), state = await import("../state");
    state.setStateRootForTesting(path.join(workdir, "state"));
    try {
      await next.checkWorkspaceArchive(w.answer());
      await next.archiveWorkspace(w.answer(), undefined, undefined, testBoundaryFactory);
      expect(await w.runs()).toBe("run\n");
      expect(state.getWorkspaceMeta(w.workspaceId, receipt)).toBeNull();
    } finally {
      state.closeState();
      state.setStateRootForTesting(null);
    }
  });

  it.each(["check", "archive", "wrong count", "wrong name", "missing counts", "damaged note", "changed command"])(
    "runs the archive script again after %s instead of the original answer", async change => {
      const w = await withScript();
      await expect(w.archive(w.args)).rejects.toMatchObject(question(1));
      if (change === "changed command") await writeFile(path.join(userDir, "settings.toml"), script("changed"));
      else if (change === "damaged note") setWorkspaceMeta(w.workspaceId, receipt, "broken");
      else if (change === "wrong name") await expect(checkWorkspaceArchive({ ...w.answer(), confirmedSubmodules: ["other"] })).rejects.toMatchObject(question(1));
      else if (change === "missing counts") await checkWorkspaceArchive({ ...w.args, confirmedSubmodules: ["backend"] });
      else if (change === "wrong count") await checkWorkspaceArchive(w.answer(2));
      else await expect(change === "check" ? checkWorkspaceArchive(w.args) : w.archive(w.args)).rejects.toMatchObject(question(1));
      await w.archive(w.answer());
      expect(await w.runs()).toBe(change === "changed command" ? "run\nchanged\n" : "run\nrun\n");
      expect(getWorkspaceMeta(w.workspaceId, receipt)).toBeNull();
    },
  );

  it("asks about more work after the script and keeps its completion for the new question", async () => {
    const w = await withScript();
    await expect(w.archive(w.args)).rejects.toMatchObject(question(1));
    const first = getWorkspaceMeta(w.workspaceId, receipt);
    expect(first).toMatch(/^[a-f0-9]{64}:[a-f0-9]{64}$/);
    await writeFile(path.join(w.folder, "backend", "more"), "work");
    await expect(checkWorkspaceArchive(w.answer())).rejects.toMatchObject(question(2));
    expect(getWorkspaceMeta(w.workspaceId, receipt)).not.toBe(first);
    await checkWorkspaceArchive(w.answer(2));
    await w.archive(w.answer(2));
    expect(await w.runs()).toBe("run\n");
  });

  it("asks about work arriving during shutdown without repeating the completed script", async () => {
    const w = await withScript();
    await expect(w.archive(w.args)).rejects.toMatchObject(question(1));
    await expect(archiveWorkspace(w.answer(), async () => {
      await writeFile(path.join(w.folder, "backend", "late"), "last write");
    }, undefined, testBoundaryFactory)).rejects.toMatchObject(question(2));
    await w.archive(w.answer(2));
    expect(await w.runs()).toBe("run\n");
  });

  it("recovers an accepted question if interrupted before sealing the checkpoint", async () => {
    const w = await withScript();
    await expect(w.archive(w.args)).rejects.toMatchObject(question(1));
    openZerosDb().exec(`CREATE TRIGGER before_seal BEFORE UPDATE ON workspace_lifecycle_journal
      WHEN NEW.phase = 'archive-script-finished' BEGIN SELECT RAISE(ABORT, 'interrupted'); END;`);
    await expect(w.archive(w.answer())).rejects.toThrow("interrupted");
    openZerosDb().exec("DROP TRIGGER before_seal");
    const pending = getWorkspaceLifecycle(w.workspaceId)!;
    expect(pending.phase).toBe("prepared");
    await recoverWorkspaceLifecycleEntry(pending, getWorkspace(w.workspaceId), testBoundaryFactory);
    expect(await w.runs()).toBe("run\n");
  });

  it("keeps the journal if saving the script note fails", async () => {
    const w = await withScript();
    openZerosDb().exec(`CREATE TRIGGER refuse_note BEFORE INSERT ON workspace_meta
      WHEN NEW.key = '${receipt}' BEGIN SELECT RAISE(ABORT, 'no space for note'); END;`);
    await expect(w.archive(w.args)).rejects.toThrow("no space for note");
    expect(getWorkspaceLifecycle(w.workspaceId)?.payload.archiveHookCompleted).toBe(true);
    expect(existsSync(w.folder)).toBe(true);
    expect(await w.runs()).toBe("run\n");
  });

  it("forgets a stale script note on restore and on removal", async () => {
    const w = await withScript();
    await expect(w.archive(w.args)).rejects.toMatchObject(question(1));
    const note = getWorkspaceMeta(w.workspaceId, receipt)!;
    await w.archive(w.answer());
    expect(getWorkspaceMeta(w.workspaceId, receipt)).toBeNull();
    setWorkspaceMeta(w.workspaceId, receipt, note);
    await restoreWorkspace(w.workspaceId);
    expect(getWorkspaceMeta(w.workspaceId, receipt)).toBeNull();
    setWorkspaceMeta(w.workspaceId, receipt, note);
    deleteWorkspaceRow(w.workspaceId);
    expect(getWorkspaceMeta(w.workspaceId, receipt)).toBeNull();
  });

  it("archives normally with an unrecognized script note in workspace metadata", async () => {
    const w = await withScript();
    setWorkspaceMeta(w.workspaceId, receipt, "a".repeat(64) + ":" + "b".repeat(64));
    await expect(w.archive(w.args)).rejects.toMatchObject(question(1));
    await w.archive(w.answer());
    expect(await w.runs()).toBe("run\n");
    expect(getWorkspace(w.workspaceId).archivedAt).not.toBeNull();
  });

  it("restores work created by scripts.archive from the final checkpoint", async () => {
    await initRepo(
      repoRoot,
      `[scripts]\narchive = "printf hook-state > archive-hook.txt"\n`,
    );
    const created = await createWorkspace({ repoRoot });
    await archiveWorkspace(
      {
        workspaceId: created.workspaceId,
        stashUncommitted: false,
      },
      undefined,
      undefined,
      testBoundaryFactory,
    );
    const restored = await restoreWorkspace(created.workspaceId);
    expect(
      await readFile(path.join(restored.path, "archive-hook.txt"), "utf8"),
    ).toBe("hook-state");
  });

  it("a failing scripts.archive does NOT block archiving", async () => {
    await initRepo(repoRoot, `[scripts]\narchive = "exit 3"\n`);
    const created = await createWorkspace({ repoRoot });
    await archiveWorkspace(
      {
        workspaceId: created.workspaceId,
        stashUncommitted: false,
      },
      undefined,
      undefined,
      testBoundaryFactory,
    );
    expect(getWorkspace(created.workspaceId).archivedAt).not.toBeNull();
  });

  it("keeps required cleanup retryable and pins the command across settings edits", async () => {
    await initRepo(repoRoot, `[scripts]\narchive_required = true\narchive_timeout_seconds = 1200\narchive = 'test -f "$ZEROS_REPO_ROOT/cleanup-ready" && printf cleaned > "$ZEROS_REPO_ROOT/cleanup-result"'\n`);
    const created = await createWorkspace({ repoRoot });
    const args = { workspaceId: created.workspaceId, stashUncommitted: false };
    const workspacePath = getWorkspace(created.workspaceId).path;
    await expect(archiveWorkspace(args, undefined, undefined, testBoundaryFactory)).rejects.toThrow(/Archive script failed/);
    expect(existsSync(workspacePath)).toBe(true);
    expect(getWorkspace(created.workspaceId).archivedAt).toBeNull();
    expect(getWorkspaceLifecycle(created.workspaceId)?.phase).toBe("archive-script-started");
    // A restart or settings change must not turn incomplete required cleanup
    // into the old skip-on-retry behavior.
    await writeFile(path.join(repoRoot, ".zeros/settings.local.toml"), '[scripts]\narchive = "true"\narchive_required = false\n');
    await expect(archiveWorkspace(args, undefined, undefined, testBoundaryFactory)).rejects.toThrow(/Archive script failed/);
    await writeFile(path.join(repoRoot, "cleanup-ready"), "ready");
    await archiveWorkspace(args, undefined, undefined, testBoundaryFactory);
    expect(await readFile(path.join(repoRoot, "cleanup-result"), "utf8")).toBe("cleaned");
    expect(getWorkspace(created.workspaceId).archivedAt).not.toBeNull();
  });

  it("does not interpret a malformed archive settings file as no cleanup", async () => {
    await initRepo(repoRoot, '[scripts]\narchive = "true"\narchive_required = true\n');
    const created = await createWorkspace({ repoRoot });
    await writeFile(path.join(repoRoot, ".zeros/settings.local.toml"), '[scripts\narchive_required = true\n');
    await expect(archiveWorkspace({ workspaceId: created.workspaceId, stashUncommitted: false }, undefined, undefined, testBoundaryFactory)).rejects.toThrow(/archive script settings/i);
    expect(getWorkspace(created.workspaceId).archivedAt).toBeNull();
    expect(existsSync(getWorkspace(created.workspaceId).path)).toBe(true);
  });

  it("refuses to remove the worktree when archive-script containment teardown is not proven", async () => {
    await initRepo(repoRoot, `[scripts]\narchive = "true"\n`);
    const created = await createWorkspace({ repoRoot });
    const workspacePath = getWorkspace(created.workspaceId).path;

    await expect(
      archiveWorkspace(
        {
          workspaceId: created.workspaceId,
          stashUncommitted: false,
        },
        undefined,
        undefined,
        teardownFailureBoundaryFactory,
      ),
    ).rejects.toThrow(/containment teardown was not proven/i);

    expect(existsSync(workspacePath)).toBe(true);
    expect(getWorkspace(created.workspaceId).archivedAt).toBeNull();
  });
});
