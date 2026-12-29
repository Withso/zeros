import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hideChatsForErasure } from "../../db/chat-deletion";
import { getChat, listChats, upsertChat, type ChatRow } from "../../db/chats";
import { openZerosDb } from "../../db/database";
import { searchMessages, upsertChatMessage, windowChatMessages } from "../../db/messages";
import { upsertRepoByRoot } from "../../db/projects";
import { listTurnsForChat, startTurn } from "../../db/turns";
import {
  archiveWorkspace, closeState, createWorkspace, deleteWorkspace, getWorkspace, GitError, setStateRootForTesting,
} from "../../git";
import { beginWorkspaceLifecycle, getWorkspaceById } from "../../git/state";
import * as turnsGit from "../../git/turns-git";
import { reconcileInterruptedWorkspaceLifecycles } from "../../git/worktree";
import { WorkspaceService } from "../service";

const exec = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await exec("git", args, { cwd })).stdout.trim();

const row = (id: string, folder: string, over: Partial<ChatRow> = {}): ChatRow => ({
  id, folder, agentId: "claude", agentName: "Claude", model: null, effort: "", permissionMode: "default", lastModeId: null,
  prePlanModeId: null, fast: false, additionalDirectories: [], title: id, createdAt: 1, updatedAt: 1, sessionId: null,
  pinned: false, archived: false, sourceChatId: null, kind: "chat", ...over,
});
const text = (id: string, value: string) => ({
  msgId: id, kind: "text", createdAt: 1, payload: JSON.stringify({ id, kind: "text", role: "user", text: value, createdAt: 1 }),
});

describe("chats of a removed repository or workspace", () => {
  let base: string, repoRoot: string, service: WorkspaceService;

  async function repository(name: string) {
    const root = path.join(base, name);
    await mkdir(root, { recursive: true });
    await git(root, "init", "-q", "-b", "main");
    await git(root, "config", "user.email", "test@test");
    await git(root, "config", "user.name", "test");
    await writeFile(path.join(root, "README.md"), "# test\n");
    await git(root, "add", ".");
    await git(root, "commit", "-q", "-m", "init");
    const remote = path.join(base, "remotes", name);
    await git(root, "clone", "-q", "--bare", root, remote);
    await git(root, "remote", "add", "origin", remote);
    await git(root, "fetch", "-q");
    await git(root, "remote", "set-head", "origin", "main");
    upsertRepoByRoot({ repoRoot: root });
    return root;
  }
  /** A chat with a message, a turn and a hidden copy of the files before that turn. */
  async function used(id: string, folder: string, over: Partial<ChatRow> = {}) {
    upsertChat(row(id, folder, over));
    upsertChatMessage(id, text(`${id}-1`, `zebrafish in ${id}`));
    const top = await git(folder, "rev-parse", "--show-toplevel");
    const snapshot = await turnsGit.snapshotWorkingTree(top, turnsGit.snapshotRef(id, `${id}-1`, "pre"), { largeFiles: [] });
    startTurn({ chatId: id, turnId: `${id}-1`, workspaceId: getChat(id) ? openZerosDb().prepare<[string], { w: string | null }>("SELECT workspace_id w FROM chats WHERE id = ?").get(id)!.w : null,
      folder: top, agentId: "claude", summary: null, startedAt: 1, preSnapshot: snapshot });
  }
  const copies = async (root: string) => (await git(root, "for-each-ref", "--format=%(refname)", "refs/zeros/turns/"))
    .split("\n").filter(Boolean).map(ref => ref.split("/")[3]).sort();
  const found = () => searchMessages("zebrafish").map(hit => hit.chatId).sort();
  const notes = () => (openZerosDb().prepare("SELECT count(*) n FROM janitor_state WHERE key LIKE 'chat-erasure:%'").get() as { n: number }).n;
  const settled = () => service.chatErasures.start();
  const reviews = () => (openZerosDb().prepare("SELECT workspace_id w FROM code_review_threads ORDER BY w").all() as { w: string }[]).map(item => item.w);
  const review = (workspaceId: string) => {
    const db = openZerosDb();
    db.prepare("INSERT INTO code_review_threads (id, workspace_id, file_path, anchor_json, created_at, updated_at) VALUES (?, ?, 'README.md', '{}', 1, 1)").run(`t-${workspaceId}`, workspaceId);
    db.prepare("INSERT INTO code_review_comments (id, thread_id, seq, author_json, body, created_at) VALUES (?, ?, 1, '{}', 'zebrafish comment', 1)").run(`c-${workspaceId}`, `t-${workspaceId}`);
  };
  const remove = (workspaceId: string, over: Record<string, unknown> = {}, opts = {}) => service.handle("workspace.deleteFromRepository",
    { workspaceId, expectedRepoRoot: repoRoot, expectedUncommitted: 0, ...over }, opts);

  beforeEach(async () => {
    base = await realpath(await mkdtemp(path.join(tmpdir(), "zeros-chat-erasure-")));
    setStateRootForTesting(path.join(base, "state"));
    repoRoot = await repository("repo");
    service = new WorkspaceService(repoRoot);
  });
  afterEach(async () => {
    await service.chatErasures.stop();
    vi.restoreAllMocks();
    closeState();
    setStateRootForTesting(null);
    await rm(base, { recursive: true, force: true });
  });

  it("deletes the messages, turns, file copies and review comments of a removed workspace, and nothing of its neighbour", async () => {
    const gone = await createWorkspace({ repoRoot }), kept = await createWorkspace({ repoRoot });
    await mkdir(path.join(gone.path, "packages"));
    await writeFile(path.join(gone.path, "packages", "a.txt"), "a");
    await used("gone", gone.path);
    await used("nested", path.join(gone.path, "packages"));
    await used("kept", kept.path);
    review(gone.workspaceId);
    review(kept.workspaceId);
    expect(await copies(repoRoot)).toEqual(["gone", "kept", "nested"]);
    expect(await remove(gone.workspaceId, { expectedUncommitted: 1 })).toMatchObject({ ok: true, chats: 2 });
    expect(listChats().map(chat => chat.id)).toEqual(["kept"]);
    await settled();
    expect(found()).toEqual(["kept"]);
    expect(await copies(repoRoot)).toEqual(["kept"]);
    expect(listTurnsForChat("gone")).toEqual([]);
    expect(listTurnsForChat("kept")).toHaveLength(1);
    expect(reviews()).toEqual([kept.workspaceId]);
    expect(openZerosDb().prepare("SELECT count(*) n FROM code_review_comments").get()).toEqual({ n: 1 });
    expect(notes()).toBe(0);
  });

  it("stops an agent that still works there, and refuses what it still sends", async () => {
    const ws = await createWorkspace({ repoRoot });
    await used("gone", ws.path);
    const steps: string[] = [];
    const withConversationMutation = async <T>(chatId: string, apply: (retire: () => Promise<void>) => Promise<T>) => apply(async () => {
      steps.push(`stop ${chatId} with ${windowChatMessages(chatId, 9).length} message`);
    });
    await remove(ws.workspaceId, {}, { withConversationMutation });
    upsertChatMessage("gone", text("late", "zebrafish late"));
    await settled();
    upsertChatMessage("gone", text("later", "zebrafish later"));
    startTurn({ chatId: "gone", turnId: "late", workspaceId: null, folder: null, agentId: null, summary: null, startedAt: 2, preSnapshot: null });
    expect(steps).toEqual(["stop gone with 1 message"]);
    expect(found()).toEqual([]);
    expect(listTurnsForChat("gone")).toEqual([]);
  });

  it("deletes nothing when the agent cannot be stopped", async () => {
    const ws = await createWorkspace({ repoRoot });
    await used("gone", ws.path);
    const withConversationMutation = async () => { throw new Error("still running"); };
    await expect(remove(ws.workspaceId, {}, { withConversationMutation })).rejects.toThrow("still running");
    await settled();
    expect(getWorkspaceById(ws.workspaceId)).not.toBeNull();
    expect(existsSync(ws.path)).toBe(true);
    expect(found()).toEqual(["gone"]);
  });

  it("keeps what the window still shows and what belongs to another workspace", async () => {
    const ws = await createWorkspace({ repoRoot }), other = await createWorkspace({ repoRoot });
    await used("gone", ws.path);
    await used("shown", ws.path);
    await used("moved", other.path);
    openZerosDb().prepare("UPDATE chats SET folder = ? WHERE id = 'moved'").run(path.join(ws.path, "earlier"));
    await remove(ws.workspaceId, { keepChats: ["shown"] });
    await settled();
    expect(found()).toEqual(["moved", "shown"]);
  });

  it("deletes the notes copied when a workspace was archived, by its record and not by its folder name", async () => {
    const ws = await createWorkspace({ repoRoot });
    await mkdir(path.join(ws.path, ".context"), { recursive: true });
    await writeFile(path.join(ws.path, ".context", "notes.md"), "zebrafish notes");
    await used("gone", ws.path, { archived: true });
    await archiveWorkspace({ workspaceId: ws.workspaceId, stashUncommitted: true });
    const notes = path.join(base, "state", "archived-contexts"), [repository] = (await readdir(notes)).filter(name => !name.startsWith("."));
    const saved = path.join(notes, repository, path.basename(ws.path)), stranger = path.join(notes, repository, "another");
    expect(existsSync(path.join(saved, "notes.md"))).toBe(true);
    await mkdir(stranger);
    const { uncommitted } = await service.handle("project.removalChanges", { workspaceId: ws.workspaceId, repoRoot }) as { uncommitted: number };
    await remove(ws.workspaceId, { expectedUncommitted: uncommitted });
    await settled();
    expect(existsSync(saved)).toBe(false);
    expect(await readdir(path.join(notes, ".records"))).toEqual([]);
    expect(existsSync(stranger)).toBe(true);
    expect(found()).toEqual([]);
  });

  it("deletes the chats of a workspace whose folder is missing", async () => {
    const ws = await createWorkspace({ repoRoot });
    await used("gone", ws.path);
    await rm(ws.path, { recursive: true });
    await git(repoRoot, "worktree", "prune");
    const stopped = vi.fn(async (_id: string, apply: (retire: () => Promise<void>) => Promise<unknown>) => apply(async () => {}));
    await service.handle("workspace.deleteMissing", { workspaceId: ws.workspaceId }, { withConversationMutation: stopped as never });
    await settled();
    expect(stopped).toHaveBeenCalledOnce();
    expect(getWorkspaceById(ws.workspaceId)).toBeNull();
    expect(found()).toEqual([]);
    expect(await copies(repoRoot)).toEqual([]);
  });

  it("finishes after a quit in the middle of the removal", async () => {
    const ws = await createWorkspace({ repoRoot });
    await used("gone", ws.path);
    review(ws.workspaceId);
    const workspace = getWorkspace(ws.workspaceId);
    beginWorkspaceLifecycle({ workspaceId: ws.workspaceId, operation: "delete", phase: "prepared", sourcePath: ws.path, targetPath: null,
      sourceBranch: workspace.branch, targetBranch: null, createFrom: null, archiveSnapshot: null, archivedHead: null, adaptations: [],
      payload: { eraseChats: { keep: [] } }, includeBranch: false, startedAt: Date.now() });
    await reconcileInterruptedWorkspaceLifecycles();
    expect(getWorkspaceById(ws.workspaceId)).toBeNull();
    expect(listChats()).toEqual([]);
    expect(reviews()).toEqual([]);
    // The next start of the engine.
    await new WorkspaceService(repoRoot).chatErasures.start();
    expect(found()).toEqual([]);
    expect(await copies(repoRoot)).toEqual([]);
  });

  it("records the wish before the folder goes, so that a quit cannot leave the chats behind", async () => {
    const ws = await createWorkspace({ repoRoot });
    await used("gone", ws.path);
    openZerosDb().exec("CREATE TEMP TRIGGER quit BEFORE DELETE ON main.workspaces BEGIN SELECT RAISE(ABORT, 'quit'); END");
    await expect(remove(ws.workspaceId)).rejects.toThrow("quit");
    expect(getChat("gone")).not.toBeNull();
    openZerosDb().exec("DROP TRIGGER quit");
    await reconcileInterruptedWorkspaceLifecycles();
    await settled();
    expect(getWorkspaceById(ws.workspaceId)).toBeNull();
    expect(found()).toEqual([]);
  });

  it("still deletes the text when the repository is gone from disk", async () => {
    const ws = await createWorkspace({ repoRoot });
    await used("gone", ws.path);
    await rm(ws.path, { recursive: true });
    await rm(repoRoot, { recursive: true });
    await service.handle("workspace.deleteMissing", { workspaceId: ws.workspaceId }).catch(() => remove(ws.workspaceId, { expectedUncommitted: null }));
    await settled();
    expect(found()).toEqual([]);
    // As long as Zeros lists the repository, it can be found again in another folder.
    expect(notes()).toBe(1);
    await service.handle("project.remove", { repoRoot });
    await settled();
    expect(notes()).toBe(0);
  });

  it("keeps the chats when the owner removes a workspace on another computer", async () => {
    const ws = await createWorkspace({ repoRoot });
    await used("kept", ws.path);
    await deleteWorkspace({ workspaceId: ws.workspaceId, includeBranch: false });
    await settled();
    expect(found()).toEqual(["kept"]);
    expect(getChat("kept")).not.toBeNull();
  });

  describe("in the repository's own folder", () => {
    const removeRepository = (root: string, over: Record<string, unknown> = {}, opts = {}) =>
      service.handle("project.remove", { repoRoot: root, deleteChats: true, ...over }, opts);

    it("deletes them with the repository, and nothing of a nested or a second repository", async () => {
      const second = await repository("elsewhere/repo"), nested = await repository("repo/vendor/lib");
      await mkdir(path.join(repoRoot, "docs"));
      const ws = await createWorkspace({ repoRoot: second });
      await used("gone", repoRoot);
      await used("subfolder", path.join(repoRoot, "docs"));
      await used("nested", nested);
      await used("second", second);
      await used("worktree", ws.path);
      review(repoRoot);
      review(second);
      expect(await removeRepository(repoRoot)).toMatchObject({ ok: true, chats: 2 });
      await settled();
      expect(found()).toEqual(["nested", "second", "worktree"]);
      expect(await copies(repoRoot)).toEqual([]);
      expect(await copies(second)).toEqual(["second", "worktree"]);
      expect(reviews()).toEqual([second]);
      // Only Git's own hidden copies are removed; the repository itself is left as it was.
      expect(existsSync(path.join(repoRoot, "README.md"))).toBe(true);
    });

    it("only takes the entry out of the list when the chats are not part of the request", async () => {
      await used("kept", repoRoot);
      review(repoRoot);
      await service.handle("project.remove", { repoRoot });
      await service.handle("project.remove", { repoRoot, deleteChats: true }, { remote: true });
      await settled();
      expect(found()).toEqual(["kept"]);
      expect(reviews()).toEqual([repoRoot]);
    });

    it("finds the chats of a folder that was opened under another name", async () => {
      await used("gone", repoRoot);
      openZerosDb().prepare("UPDATE chats SET folder = '/opened/as/link', workspace_id = NULL WHERE id = 'gone'").run();
      await removeRepository(repoRoot, { chatFolder: "/opened/as/link" });
      await settled();
      expect(found()).toEqual([]);
      expect(await copies(repoRoot)).toEqual([]);
    });

    it("stops the agents before the chats leave", async () => {
      await used("gone", repoRoot);
      const steps: string[] = [];
      await removeRepository(repoRoot, {}, { withConversationMutation: async <T>(id: string, apply: (retire: () => Promise<void>) => Promise<T>) => {
        const result = await apply(async () => { steps.push(`stopped ${id}: ${!!getChat(id)}`); });
        steps.push(`released: ${!!getChat(id)}`);
        return result;
      } });
      expect(steps).toEqual(["stopped gone: true", "released: false"]);
    });

    it("stops the agent of a chat that came while the others were being stopped", async () => {
      const ws = await createWorkspace({ repoRoot });
      for (const [folder, removal] of [[ws.path, (opts: object) => remove(ws.workspaceId, {}, opts)], [repoRoot, (opts: object) => removeRepository(repoRoot, {}, opts)]] as const) {
        await used("first", folder);
        const steps: string[] = [];
        await removal({ withConversationMutation: async <T>(id: string, apply: (retire: () => Promise<void>) => Promise<T>) => apply(async () => {
          if (id === "first") upsertChat(row("late", folder));
          steps.push(`stopped ${id}: ${!!getChat(id)}`);
        }) });
        expect(steps).toEqual(["stopped first: true", "stopped late: true"]);
        expect(listChats()).toEqual([]);
        await settled();
        openZerosDb().exec("DELETE FROM sync_tombstones");
      }
    });

    it("refuses new agents in the folder while it is removed, and only there and then", async () => {
      const nested = await repository("repo/vendor/lib"), ws = await createWorkspace({ repoRoot });
      await used("first", repoRoot);
      const folders = [repoRoot, path.join(repoRoot, "docs"), "/opened/as/link", nested, ws.path, base];
      const refused = () => folders.map(folder => service.isBeingRemoved(() => folder));
      expect(refused()).toEqual([false, false, false, false, false, false]);
      const during: boolean[][] = [];
      const withConversationMutation = async () => { during.push(refused()); throw new Error("still running"); };
      await expect(removeRepository(repoRoot, { chatFolder: "/opened/as/link" }, { withConversationMutation })).rejects.toThrow("still running");
      expect(during).toEqual([[true, true, true, false, false, false]]);
      expect(refused()).toEqual([false, false, false, false, false, false]);
      expect(getChat("first")).not.toBeNull();
    });

    it("answers before the texts of many chats are gone, and goes on after a restart", async () => {
      for (let i = 0; i < 40; i++) {
        upsertChat(row(`c${i}`, repoRoot));
        upsertChatMessage(`c${i}`, text(`c${i}-1`, "zebrafish"));
      }
      await removeRepository(repoRoot);
      expect(listChats()).toEqual([]);
      await service.chatErasures.stop();
      const left = found().length;
      expect(left).toBeGreaterThan(0);
      await new WorkspaceService(repoRoot).chatErasures.start();
      expect(found()).toEqual([]);
    });
  });

  it("tries the file copies again at the next start when Git refuses", async () => {
    const ws = await createWorkspace({ repoRoot });
    await used("gone", ws.path);
    const lock = path.join(repoRoot, ".git", "refs", "zeros", "turns", "gone", "gone-1__pre.lock");
    await writeFile(lock, "");
    await remove(ws.workspaceId);
    await settled();
    expect(found()).toEqual([]);
    expect(await copies(repoRoot)).toEqual(["gone"]);
    await rm(lock);
    await new WorkspaceService(repoRoot).chatErasures.start();
    expect(await copies(repoRoot)).toEqual([]);
  });

  it.each([
    ["its settings", "config", "[broken"],
    ["the repository", "HEAD", ""],
  ])("tries again when Git cannot read %s for a moment", async (_name, name, damage) => {
    const file = path.join(repoRoot, ".git", name), healthy = await readFile(file, "utf8");
    await used("gone", repoRoot);
    await writeFile(file, damage);
    await service.handle("project.remove", { repoRoot, deleteChats: true });
    await settled();
    expect(found()).toEqual([]);
    expect(notes()).toBe(1);
    await writeFile(file, healthy);
    expect(await copies(repoRoot)).toEqual(["gone"]);
    await new WorkspaceService(repoRoot).chatErasures.start();
    expect(await copies(repoRoot)).toEqual([]);
    expect(notes()).toBe(0);
  });

  it.each([
    ["its settings", "config", "[broken", false],
    ["the repository", "HEAD", "", false],
    ["the repository behind a link", "HEAD", "", true],
  ])("tries again for a chat in a subfolder when Git cannot read %s for a moment", async (_name, name, damage, linked) => {
    const file = path.join(repoRoot, ".git", name), healthy = await readFile(file, "utf8");
    const docs = path.join(repoRoot, "docs"), link = path.join(base, "link");
    await mkdir(docs);
    await symlink(docs, link);
    await used("gone", docs);
    // After a reset no turn names the repository any more, and the note knows only the subfolder.
    openZerosDb().exec("DELETE FROM turns");
    hideChatsForErasure([{ chatId: "gone", roots: [linked ? link : docs] }]);
    await writeFile(file, damage);
    await settled();
    expect(found()).toEqual([]);
    expect(notes()).toBe(1);
    await writeFile(file, healthy);
    expect(await copies(repoRoot)).toEqual(["gone"]);
    await new WorkspaceService(repoRoot).chatErasures.start();
    expect(await copies(repoRoot)).toEqual([]);
    expect(notes()).toBe(0);
  });

  describe("when the repository was moved to another folder", () => {
    let moved: string;
    /** As a person does it: the folder first, then its new place in Zeros. */
    async function move() { await rename(repoRoot, moved = path.join(base, "moved")); }
    const reconnect = async (workspaceId: string) =>
      expect(await service.handle("workspace.reconnectRepository", { workspaceId, path: moved })).toMatchObject({ status: "repaired" });

    it.each([["is new in Zeros", false], ["was added before", true]])("deletes everything with it when that folder %s", async (_name, added) => {
      const ws = await createWorkspace({ repoRoot });
      await used("main", repoRoot);
      await used("work", ws.path);
      review(repoRoot);
      const other = await repository("other");
      review(other);
      await move();
      if (added) upsertRepoByRoot({ repoRoot: moved });
      await reconnect(ws.workspaceId);
      expect(await copies(moved)).toEqual(["main", "work"]);
      await service.handle("workspace.deleteFromRepository", { workspaceId: ws.workspaceId, expectedRepoRoot: moved });
      await service.handle("project.remove", { repoRoot: moved, deleteChats: true });
      await settled();
      expect(listChats()).toEqual([]);
      expect(found()).toEqual([]);
      expect(reviews()).toEqual([other]);
      expect(await copies(moved)).toEqual([]);
      expect(notes()).toBe(0);
    });

    it("keeps the review comments of a repository that is at the old place now", async () => {
      const ws = await createWorkspace({ repoRoot });
      await move();
      await reconnect(ws.workspaceId);
      await repository("repo-again");
      await rename(path.join(base, "repo-again"), repoRoot);
      upsertRepoByRoot({ repoRoot });
      review(repoRoot);
      await service.handle("project.remove", { repoRoot: moved, deleteChats: true });
      expect(reviews()).toEqual([repoRoot]);
    });

    it("deletes the file copies once it is found again", async () => {
      const ws = await createWorkspace({ repoRoot }), gone = await createWorkspace({ repoRoot });
      await used("gone", gone.path);
      await used("kept", ws.path);
      // The app is quit in between.
      await service.chatErasures.stop();
      await remove(gone.workspaceId);
      await move();
      service = new WorkspaceService(repoRoot);
      await settled();
      expect(found()).toEqual(["kept"]);
      expect(await copies(moved)).toEqual(["gone", "kept"]);
      expect(notes()).toBe(1);
      await reconnect(ws.workspaceId);
      await settled();
      expect(await copies(moved)).toEqual(["kept"]);
      expect(notes()).toBe(0);
    });

    it("deletes the notes copied when a workspace was archived", async () => {
      const ws = await createWorkspace({ repoRoot }), archived = await createWorkspace({ repoRoot });
      await mkdir(path.join(archived.path, ".context"), { recursive: true });
      await writeFile(path.join(archived.path, ".context", "notes.md"), "zebrafish");
      await archiveWorkspace({ workspaceId: archived.workspaceId, stashUncommitted: true });
      const copied = async () => (await readdir(path.join(base, "state", "archived-contexts"), { recursive: true }).catch(() => [])).filter(name => name.endsWith("notes.md"));
      expect(await copied()).toHaveLength(1);
      await move();
      await reconnect(ws.workspaceId);
      const { uncommitted } = await service.handle("project.removalChanges", { workspaceId: archived.workspaceId, repoRoot: moved }) as { uncommitted: number };
      await remove(archived.workspaceId, { expectedRepoRoot: moved, expectedUncommitted: uncommitted });
      expect(await copied()).toEqual([]);
    });
  });

  it("is done for a worktree inside another repository when its own repository is gone", async () => {
    const worktree = path.join(repoRoot, "worktrees", "old");
    await mkdir(worktree, { recursive: true });
    await writeFile(path.join(worktree, ".git"), `gitdir: ${path.join(base, "gone", ".git", "worktrees", "old")}\n`);
    upsertChat(row("gone", worktree));
    upsertChatMessage("gone", text("gone-1", "zebrafish"));
    hideChatsForErasure([{ chatId: "gone", roots: [worktree] }]);
    await settled();
    expect(found()).toEqual([]);
    expect(notes()).toBe(0);
  });

  it("is done with the words that a newer Git has for this, unless there is a repository after all", async () => {
    vi.spyOn(turnsGit, "deleteChatsSnapshotRefs").mockImplementation(async root => {
      throw new GitError({ code: "GIT_COMMAND_FAILED", message: "git for-each-ref failed",
        context: { stderr: `fatal: gitfile does not point to a valid repository: ${path.join(root, ".git")}\n`, exitCode: 128 } });
    });
    const worktree = path.join(repoRoot, "worktrees", "old");
    await mkdir(worktree, { recursive: true });
    await writeFile(path.join(worktree, ".git"), `gitdir: ${path.join(base, "gone", ".git", "worktrees", "old")}\n`);
    hideChatsForErasure([{ chatId: "gone", roots: [worktree] }]);
    await settled();
    expect(notes()).toBe(0);
    hideChatsForErasure([{ chatId: "still-there", roots: [repoRoot] }]);
    await settled();
    expect(notes()).toBe(1);
  });

  it("is done when the folder is no repository any more", async () => {
    await used("gone", repoRoot);
    const ws = await createWorkspace({ repoRoot });
    await used("worktree", ws.path);
    openZerosDb().prepare("UPDATE chats SET folder = ?, workspace_id = NULL WHERE id = 'worktree'").run(repoRoot);
    // Its other folder still points to the repository that is gone.
    await rm(path.join(repoRoot, ".git"), { recursive: true });
    await service.handle("project.remove", { repoRoot, deleteChats: true });
    await settled();
    expect(found()).toEqual([]);
    expect(notes()).toBe(0);
  });

  it("deletes nothing of a chat that an older version saved again while the others are deleted", async () => {
    for (const id of ["first", "back"]) await used(id, repoRoot);
    const chats = openZerosDb().prepare("SELECT * FROM chats WHERE id = 'back'").get() as Record<string, unknown>;
    await service.handle("project.remove", { repoRoot, deleteChats: true });
    expect(found()).toEqual(["back", "first"]);
    // After the list of what is to be done was read, before it is this chat's turn.
    await vi.waitFor(() => expect(found()).toEqual(["back"]), { interval: 1 });
    openZerosDb().prepare(`INSERT INTO chats (${Object.keys(chats).join(", ")}) VALUES (${Object.keys(chats).map(() => "?").join(", ")})`).run(...Object.values(chats) as string[]);
    openZerosDb().prepare("DELETE FROM sync_tombstones WHERE kind = 'chat' AND id = 'back'").run();
    await settled();
    expect(found()).toEqual(["back"]);
    expect(listTurnsForChat("back")).toHaveLength(1);
    expect(await copies(repoRoot)).toEqual(["back"]);
    expect(notes()).toBe(0);
  });

  it("closes a tab that was never used, and archives one that was", async () => {
    for (const id of ["empty", "draft"]) upsertChat(row(id, repoRoot));
    await used("written", repoRoot);
    expect(await service.handle("chats.delete", { id: "empty", ifUnused: true })).toEqual({ ok: true });
    expect(await service.handle("chats.delete", { id: "written", ifUnused: true })).toEqual({ ok: true, archived: true });
    expect(await service.handle("chats.delete", { id: "draft", ifUnused: true, draft: true })).toEqual({ ok: true, archived: true });
    expect(listChats().map(chat => [chat.id, chat.archived]).sort()).toEqual([["draft", true], ["written", true]]);
    expect(found()).toEqual(["written"]);
    expect(await copies(repoRoot)).toEqual(["written"]);
  });

  it("leaves the text where it is when an older window or a paired device deletes a chat", async () => {
    await used("old", repoRoot);
    await service.handle("chats.delete", { id: "old" });
    await settled();
    expect(getChat("old")).toBeNull();
    expect(found()).toEqual(["old"]);
  });
});
