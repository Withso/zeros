import { setDrivePlatform } from "../../__tests__/drive-platform";
// A fork is a second workspace with the first one's files as they are now. Every
// case runs real Git in a temporary repository with a local remote.

import { execFileSync } from "node:child_process";
import { truncateSync, chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  archiveWorkspace,
  changeCounts,
  changeLineCounts,
  checkWorkspaceFork,
  closeState,
  createWorkspace,
  diff,
  forkWorkspace,
  getWorkingDirectories,
  getWorkspace,
  listWorkspaces,
  prepareWorkspaceCreate,
  pruneOrphanWorkspaceBranchOwnershipRefs,
  reconcileInterruptedWorkspaceLifecycles,
  restoreWorkspace,
  setStateRootForTesting,
  setWorkingDirectories,
  status,
  updateWorkspace,
} from "..";
import { eraseNotedChat } from "../../db/chat-deletion";
import { upsertChat } from "../../db/chats";
import { openZerosDb } from "../../db/database";
import { allChangesFloor } from "../diff";
import { GitError } from "../errors";
import * as setupHooks from "../setup-hooks";
import { getWorkspaceLifecycle } from "../state";
import * as turnsGit from "../turns-git";

let workdir: string;
let repoRoot: string;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@test", ...args], {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });
const write = (root: string, file: string, text: string) => {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), text);
};

/** Every file of a folder with its content, link target and executable bit. Git's own data is left out. */
function tree(root: string, folder = ""): Record<string, string> {
  return Object.assign({}, ...readdirSync(path.join(root, folder)).filter((name) => folder || name !== ".git").map((name) => {
    const file = path.join(folder, name), at = lstatSync(path.join(root, file));
    if (at.isSymbolicLink()) return { [file]: `-> ${readlinkSync(path.join(root, file))}` };
    if (at.isDirectory()) return tree(root, file);
    return { [file]: `${at.mode & 0o111 ? "x " : ""}${readFileSync(path.join(root, file), "utf8")}` };
  })) as Record<string, string>;
}

/** Everything of a checkout a fork must leave alone. */
const evidence = (root: string) => ({
  files: tree(root),
  index: readFileSync(path.resolve(root, git(root, "rev-parse", "--git-path", "index").trim())).toString("base64"),
  head: git(root, "rev-parse", "HEAD"),
  branch: git(root, "symbolic-ref", "HEAD"),
  status: git(root, "--no-optional-locks", "status", "--porcelain=v2", "-z", "--untracked-files=all"),
  stash: git(root, "stash", "list"),
});
const refs = () => git(repoRoot, "for-each-ref", "--format=%(refname) %(objectname)");
/** What the Changes view says about a workspace, committed work included. A new file's text shows whether or not it is staged. */
const changes = async (workspaceId: string) => {
  const { patch } = await diff({ workspaceId, mode: "worktree-vs-base", rawPatch: true });
  return {
    files: (await changeCounts(workspaceId)).all,
    lines: await changeLineCounts(workspaceId),
    patch: patch!.split(/^(?=diff --git )/m).filter((file) => !file.includes("staged.txt")),
  };
};

async function source() {
  const created = await createWorkspace({ repoRoot });
  return getWorkspace(created.workspaceId);
}

beforeEach(() => {
  workdir = realpathSync(mkdtempSync(path.join(tmpdir(), "zeros-fork-")));
  repoRoot = path.join(workdir, "repo");
  setStateRootForTesting(path.join(workdir, "state"));
  mkdirSync(repoRoot);
  git(workdir, "init", "-q", "--bare", "-b", "main", "remote");
  git(repoRoot, "init", "-q", "-b", "main");
  git(repoRoot, "remote", "add", "origin", path.join(workdir, "remote"));
  write(repoRoot, ".gitignore", "dist/\n*.secret\n");
  write(repoRoot, "README.md", "# test\n");
  write(repoRoot, "src/app.ts", "one\ntwo\nthree\n");
  write(repoRoot, "src/old name.ts", "rename me\nplease\n");
  write(repoRoot, "src/gone.ts", "delete me\n");
  write(repoRoot, "docs/guide.md", "guide\n");
  write(repoRoot, "run.sh", "#!/bin/sh\n");
  git(repoRoot, "add", ".");
  git(repoRoot, "commit", "-qm", "init");
  git(repoRoot, "push", "-q", "-u", "origin", "main");
  git(repoRoot, "remote", "set-head", "origin", "main");
});

afterEach(() => {
  vi.restoreAllMocks();
  closeState();
  setStateRootForTesting(null);
  rmSync(workdir, { recursive: true, force: true });
});

it("keeps a new 51 MB file through both fork and archive/restore", async () => {
  const from = await source();
  const file = path.join(from.path, "movie.mov");
  writeFileSync(file, "video");
  truncateSync(file, 51_000_000);
  const expected = git(from.path, "hash-object", "movie.mov");
  const to = await forkWorkspace({ repoRoot }, { workspaceId: from.id });
  expect(git(to.path, "hash-object", "movie.mov")).toBe(expected);
  await archiveWorkspace({ workspaceId: from.id, stashUncommitted: true });
  await restoreWorkspace(from.id);
  expect(git(from.path, "hash-object", "movie.mov")).toBe(expected);
});

/** One commit of its own, then one change of every kind, part of it staged. */
function work(root: string) {
  write(root, "src/committed.ts", "on the branch\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "work");
  write(root, "src/app.ts", "one\nstaged\nthree\n");
  git(root, "add", "src/app.ts");
  write(root, "src/app.ts", "one\nstaged\nnot staged\n");
  rmSync(path.join(root, "src/gone.ts"));
  renameSync(path.join(root, "src/old name.ts"), path.join(root, "src/new naïve name.ts"));
  write(root, "new folder/überraschung \"1\".txt", "new\n");
  write(root, "staged.txt", "staged only\n");
  git(root, "add", "staged.txt");
  chmodSync(path.join(root, "run.sh"), 0o755);
  symlinkSync("src/app.ts", path.join(root, "link"));
  write(root, "big.bin", "0123456789abcdef".repeat(64 * 1024));
  write(root, ".context/notes/plan.md", "the plan\n");
}

describe("forking a workspace", () => {
  it("copies changed, deleted, renamed and new files, and leaves the first workspace alone", async () => {
    const from = await source();
    work(from.path);
    write(from.path, "dist/out.js", "ignored\n");
    const before = evidence(from.path), refsBefore = refs();
    const created = await forkWorkspace({ repoRoot }, { workspaceId: from.id });
    const to = getWorkspace(created.workspaceId);

    const { "dist/out.js": ignored, ...expected } = tree(from.path);
    expect(ignored).toBe("ignored\n");
    expect(tree(to.path)).toEqual(expected);
    expect(statSync(path.join(to.path, "run.sh")).mode & 0o111).not.toBe(0);
    expect(git(to.path, "rev-parse", "HEAD")).toBe(git(from.path, "rev-parse", "HEAD"));
    // Uncommitted, and nothing staged.
    expect(git(to.path, "diff", "--cached", "--name-only")).toBe("");

    expect(evidence(from.path)).toEqual(before);
    expect(refs().split("\n").filter((ref) => !ref.startsWith(`refs/heads/${to.branch} `))).toEqual(refsBefore.split("\n"));
    expect(to.branch).not.toBe(from.branch);
    expect(getWorkspaceLifecycle(to.id)).toBeNull();
  });

  it("compares with the same base branch and shows the same changes", async () => {
    const from = await source();
    updateWorkspace(from.id, { baseBranch: "main" });
    work(from.path);
    // The base moved on after the workspace was made.
    write(repoRoot, "later.txt", "later\n");
    git(repoRoot, "add", ".");
    git(repoRoot, "commit", "-qm", "later");
    git(repoRoot, "push", "-q");
    const to = getWorkspace((await forkWorkspace({ repoRoot }, { workspaceId: from.id })).workspaceId);
    expect(to.baseBranch).toBe("main");
    expect(to.prNumber).toBeNull();
    expect(await allChangesFloor(to)).toBe(await allChangesFloor(from));
    const expected = await changes(from.id);
    expect(expected.patch.join("")).toContain("b/src/committed.ts");
    expect(await changes(to.id)).toEqual(expected);
  });

  it("still shows the branch's work once the base has absorbed it", async () => {
    const from = await source();
    work(from.path);
    git(repoRoot, "merge", "-q", "--ff-only", from.branch);
    git(repoRoot, "push", "-q");
    const to = getWorkspace((await forkWorkspace({ repoRoot }, { workspaceId: from.id })).workspaceId);
    const expected = await changes(from.id);
    expect(expected.patch.join("")).toContain("b/src/committed.ts");
    expect(await changes(to.id)).toEqual(expected);
  });

  it("copies a clean workspace, a detached commit, and one workspace twice", async () => {
    const from = await source();
    git(from.path, "commit", "-q", "--allow-empty", "-m", "one");
    git(from.path, "commit", "-q", "--allow-empty", "-m", "two");
    git(from.path, "checkout", "-q", "--detach", "HEAD~1");
    const [one, two] = await Promise.all([1, 2].map(() => forkWorkspace({ repoRoot }, { workspaceId: from.id })));
    expect(one!.path).not.toBe(two!.path);
    expect(one!.branch).not.toBe(two!.branch);
    for (const fork of [one!, two!]) {
      expect(git(fork.path, "rev-parse", "HEAD")).toBe(git(from.path, "rev-parse", "HEAD"));
      expect(git(fork.path, "status", "--porcelain")).toBe("");
    }
  });

  it("takes files that Git ignores only when they are staged or in .context", async () => {
    const from = await source();
    writeFileSync(path.join(repoRoot, ".git/info/exclude"), ".context/\n");
    write(from.path, "local.secret", "private\n");
    write(from.path, "shared.secret", "staged on purpose\n");
    git(from.path, "add", "-f", "shared.secret");
    write(from.path, ".context/notes/plan.md", "the plan\n");
    const to = await forkWorkspace({ repoRoot }, { workspaceId: from.id });
    expect(existsSync(path.join(to.path, "local.secret"))).toBe(false);
    expect(readFileSync(path.join(to.path, "shared.secret"), "utf8")).toBe("staged on purpose\n");
    expect(readFileSync(path.join(to.path, ".context/notes/plan.md"), "utf8")).toBe("the plan\n");
  });

  it("keeps a file that Git ignores through archiving the fork that was given it", async () => {
    const from = await source();
    write(from.path, "shared.secret", "staged on purpose\n");
    git(from.path, "add", "-f", "shared.secret");
    const to = await forkWorkspace({ repoRoot }, { workspaceId: from.id });
    write(to.path, "shared.secret", "edited in the fork\n");
    await archiveWorkspace({ workspaceId: to.workspaceId, stashUncommitted: true });
    const restored = await restoreWorkspace(to.workspaceId);
    expect(tree(restored.path)["shared.secret"]).toBe("edited in the fork\n");
  });

  it("takes this workspace's own Files to copy, not the main checkout's", async () => {
    writeFileSync(path.join(repoRoot, ".git/info/exclude"), ".env*\n*.pem\n");
    write(repoRoot, ".worktreeinclude", ".env*\ncerts/*.pem\n");
    write(repoRoot, ".env", "PORT=3000\n");
    write(repoRoot, ".env.local", "FROM=main\n");
    write(repoRoot, "certs/dev.pem", "main\n");
    const from = await source();
    expect(readFileSync(path.join(from.path, ".env.local"), "utf8")).toBe("FROM=main\n");
    write(from.path, ".env", "PORT=4000\n");
    chmodSync(path.join(from.path, ".env"), 0o600);
    write(from.path, "apps/web/.env.local", "NEW=1\n");
    rmSync(path.join(from.path, ".env.local"));
    write(from.path, "certs/dev.pem", "edited\n");
    write(from.path, "other.pem", "not covered\n");
    write(from.path, "local.secret", "not covered\n");
    const before = evidence(from.path), objects = git(repoRoot, "cat-file", "--batch-all-objects", "--batch-check");
    const to = await forkWorkspace({ repoRoot }, { workspaceId: from.id });
    const { "other.pem": _pem, "local.secret": _secret, ...expected } = tree(from.path);
    expect(tree(to.path)).toEqual(expected);
    expect(expected).toMatchObject({ ".env": "PORT=4000\n", "apps/web/.env.local": "NEW=1\n", "certs/dev.pem": "edited\n" });
    expect(statSync(path.join(to.path, ".env")).mode & 0o777).toBe(0o600);
    expect(git(to.path, "status", "--porcelain")).toBe("");
    // Their text never enters the repository's objects.
    expect(git(repoRoot, "cat-file", "--batch-all-objects", "--batch-check").split("\n").filter((row) => !objects.includes(row)).map((row) => row.split(" ")[1])).not.toContain("blob");
    expect(evidence(from.path)).toEqual(before);
    // Later forks of the fork keep them too.
    const again = await forkWorkspace({ repoRoot }, { workspaceId: to.workspaceId });
    expect(tree(again.path)).toEqual(expected);
  });

  it("leaves behind a file that Files to copy no longer names, as any new workspace does", async () => {
    writeFileSync(path.join(repoRoot, ".git/info/exclude"), "*.local\n");
    write(repoRoot, ".worktreeinclude", ".env.local\nsample.local\n");
    write(repoRoot, ".env.local", "FROM=main\n");
    write(repoRoot, "sample.local", "main\n");
    const from = await source();
    write(from.path, "sample.local", "edited\n");
    write(repoRoot, ".worktreeinclude", ".env.local\n");

    const created = await source();
    const to = await forkWorkspace({ repoRoot }, { workspaceId: from.id });
    expect(tree(created.path)).toMatchObject({ ".env.local": "FROM=main\n" });
    expect(tree(to.path)).toEqual(tree(created.path));

    // The original was given the file, so archiving it still keeps the edit.
    expect(readFileSync(path.join(from.path, "sample.local"), "utf8")).toBe("edited\n");
    await archiveWorkspace({ workspaceId: from.id, stashUncommitted: true });
    expect(existsSync(from.path)).toBe(false);
    const restored = await restoreWorkspace(from.id);
    expect(readFileSync(path.join(restored.path, "sample.local"), "utf8")).toBe("edited\n");
  });

  it("keeps the same working folders", async () => {
    const from = await source();
    await setWorkingDirectories(from.path, ["src"]);
    write(from.path, "src/app.ts", "changed\n");
    const to = await forkWorkspace({ repoRoot }, { workspaceId: from.id });
    expect(tree(to.path)).toEqual(tree(from.path));
    expect(existsSync(path.join(to.path, "docs"))).toBe(false);
    expect((await getWorkingDirectories(to.path)).included).toEqual(["src"]);
    expect(git(to.path, "status", "--porcelain").trim()).toBe("M src/app.ts");
  });

  // Git LFS, and a filter that keeps files encrypted in Git and readable on disk.
  it.each(["lfs", "crypt"])("keeps unchanged files under the %s filter out of the changes", async (filter) => {
    write(repoRoot, ".gitattributes", `vault/* filter=${filter} diff=${filter} -text\n`);
    write(repoRoot, "vault/same", "stored form\n");
    write(repoRoot, "vault/edited", "stored form of edited\n");
    git(repoRoot, "add", ".");
    git(repoRoot, "commit", "-qm", "filtered files");
    git(repoRoot, "push", "-q");
    const from = await source();
    // What the filter leaves: the real content on disk, and an index that calls it unchanged.
    write(from.path, "vault/same", "the real content\n");
    utimesSync(path.join(from.path, "vault/same"), 1_700_000_000, 1_700_000_000);
    git(from.path, "-c", `filter.${filter}.clean=printf 'stored form\\n'`, "add", "vault/same");
    write(from.path, "vault/edited", "new content\n");
    const shown = async (workspaceId: string) => (await status(workspaceId)).unstaged.map((file) => file.path);
    expect(await shown(from.id)).toEqual(["vault/edited"]);
    const to = await forkWorkspace({ repoRoot }, { workspaceId: from.id });
    expect(await shown(to.workspaceId)).toEqual(["vault/edited"]);
    expect(readFileSync(path.join(to.path, "vault/same"), "utf8")).toBe("stored form\n");
    // A changed one arrives as it reads here, for the person's own Git to store.
    expect(readFileSync(path.join(to.path, "vault/edited"), "utf8")).toBe("new content\n");
  });
});

describe("a separate Git repository inside the workspace", () => {
  const repository = (root: string, name: string, commit: boolean) => {
    write(root, `${name}/file.txt`, "separate\n");
    git(path.join(root, name), "init", "-q");
    if (!commit) return;
    git(path.join(root, name), "add", ".");
    git(path.join(root, name), "commit", "-qm", "own");
  };

  it("is named first, and left behind once agreed, with or without a commit", async () => {
    const from = await source();
    writeFileSync(path.join(repoRoot, ".git/info/exclude"), ".context/\n");
    repository(from.path, "empty one", false);
    repository(from.path, "vendor/lib", true);
    repository(from.path, ".context/notes/clone", false);
    write(from.path, "vendor/own.txt", "ours\n");
    write(from.path, ".context/notes/plan.md", "the plan\n");
    const { repositories } = await checkWorkspaceFork(from.id);
    expect(repositories).toEqual([".context/notes/clone", "empty one", "vendor/lib"]);
    const before = listWorkspaces({}).length;
    await expect(forkWorkspace({ repoRoot }, { workspaceId: from.id, leaveBehind: ["vendor/lib"] })).rejects.toThrow(/separate Git repository.*empty one/);
    expect(listWorkspaces({})).toHaveLength(before);

    const to = await forkWorkspace({ repoRoot }, { workspaceId: from.id, leaveBehind: repositories });
    expect(existsSync(path.join(to.path, "empty one"))).toBe(false);
    expect(existsSync(path.join(to.path, "vendor/lib"))).toBe(false);
    expect(existsSync(path.join(to.path, ".context/notes/clone"))).toBe(false);
    expect(readFileSync(path.join(to.path, "vendor/own.txt"), "utf8")).toBe("ours\n");
    expect(readFileSync(path.join(to.path, ".context/notes/plan.md"), "utf8")).toBe("the plan\n");
    expect(existsSync(path.join(from.path, "empty one/file.txt"))).toBe(true);
  });

  it("names a submodule only when it has changes", async () => {
    git(workdir, "init", "-q", "-b", "main", "module");
    git(path.join(workdir, "module"), "commit", "-q", "--allow-empty", "-m", "first");
    const from = await source();
    git(from.path, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", path.join(workdir, "module"), "lib");
    expect((await checkWorkspaceFork(from.id)).repositories).toEqual(["lib"]);
    git(from.path, "commit", "-qm", "add lib");
    expect((await checkWorkspaceFork(from.id)).repositories).toEqual([]);
    write(from.path, "lib/new.txt", "only here\n");
    expect((await checkWorkspaceFork(from.id)).repositories).toEqual(["lib"]);
    rmSync(path.join(from.path, "lib/new.txt"));
    git(path.join(from.path, "lib"), "commit", "-q", "--allow-empty", "-m", "second");
    expect((await checkWorkspaceFork(from.id)).repositories).toEqual(["lib"]);
  });
});

describe("refusing a fork", () => {
  it.each(["merge", "rebase", "cherry-pick"])("does not copy an unfinished %s", async (operation) => {
    const from = await source();
    git(from.path, "checkout", "-qb", "other");
    write(from.path, "src/app.ts", "theirs\n");
    git(from.path, "commit", "-qam", "theirs");
    git(from.path, "checkout", "-q", from.branch);
    write(from.path, "src/app.ts", "ours\n");
    git(from.path, "commit", "-qam", "ours");
    expect(() => git(from.path, operation, "other")).toThrow();
    const before = evidence2(from.path);
    await expect(checkWorkspaceFork(from.id)).rejects.toThrow(`A ${operation} is in progress`);
    await expect(forkWorkspace({ repoRoot }, { workspaceId: from.id })).rejects.toThrow(`A ${operation} is in progress`);
    expect(evidence2(from.path)).toEqual(before);
    expect(listWorkspaces({})).toHaveLength(1);
  });

  it("does not copy conflicts a stash left", async () => {
    const from = await source();
    write(from.path, "src/app.ts", "stashed\n");
    git(from.path, "stash", "-q");
    write(from.path, "src/app.ts", "committed\n");
    git(from.path, "commit", "-qam", "committed");
    expect(() => git(from.path, "stash", "pop")).toThrow();
    await expect(checkWorkspaceFork(from.id)).rejects.toThrow("unresolved conflicts");
  });

  it("needs a live Code workspace of this computer, in the same repository", async () => {
    const from = await source();
    await expect(checkWorkspaceFork("cloud://org/ws_1")).rejects.toMatchObject({ code: "WORKSPACE_NOT_FOUND" });
    await expect(forkWorkspace({ repoRoot, organizationId: "org_1" }, { workspaceId: from.id })).rejects.toThrow();
    await expect(forkWorkspace({ repoRoot, placement: "cloud" }, { workspaceId: from.id })).rejects.toThrow();
    git(workdir, "clone", "-q", path.join(workdir, "remote"), "elsewhere");
    await expect(forkWorkspace({ repoRoot: path.join(workdir, "elsewhere") }, { workspaceId: from.id })).rejects.toThrow("same repository");
    updateWorkspace(from.id, { kind: "design" });
    await expect(checkWorkspaceFork(from.id)).rejects.toThrow("Design");
    updateWorkspace(from.id, { kind: "code", archivedAt: Date.now() });
    await expect(checkWorkspaceFork(from.id)).rejects.toThrow("not available");
    expect(listWorkspaces({})).toHaveLength(1);
  });

  it("makes a Personal workspace from a historical organization-owned one", async () => {
    const from = await source();
    openZerosDb().prepare("UPDATE workspaces SET organization_id = 'org_old' WHERE id = ?").run(from.id);
    const to = await forkWorkspace({ repoRoot }, { workspaceId: from.id });
    expect(getWorkspace(to.workspaceId).organizationId).toBeNull();
  });
});

describe("a fork that fails or is cut short", () => {
  /** No folder, row, branch, journal or hidden ref of a second workspace. */
  const nothingLeft = (before: { refs: string; workspaces: string[] }) => {
    expect(refs()).toBe(before.refs);
    expect(readdirSync(path.dirname(listWorkspaces({})[0]!.path))).toEqual(before.workspaces);
    expect(listWorkspaces({})).toHaveLength(1);
    expect(git(repoRoot, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(2);
  };
  const state = () => ({ refs: refs(), workspaces: readdirSync(path.dirname(listWorkspaces({})[0]!.path)) });

  it("removes the new workspace and says why when the files can't be saved", async () => {
    const from = await source();
    work(from.path);
    // A ref by this name leaves Git no place for the one that holds the files.
    git(repoRoot, "update-ref", "refs/zeros/fork", "HEAD");
    const before = state(), untouched = evidence(from.path);
    await expect(forkWorkspace({ repoRoot }, { workspaceId: from.id })).rejects.toThrow(/couldn't be copied: .*'refs\/zeros\/fork' exists/);
    expect(evidence(from.path)).toEqual(untouched);
    nothingLeft(before);
  });

  it.each([
    { cause: new Error("unable to create file"), says: "This workspace's files couldn't be copied: unable to create file" },
    // Git gave no reason: a sentence, not the command.
    { cause: new GitError({ code: "GIT_COMMAND_FAILED", message: "git read-tree --reset -u failed" }), says: "This workspace's files couldn't be copied." },
  ])("removes the new workspace and says why when the files can't be laid out: $says", async ({ cause, says }) => {
    const from = await source();
    work(from.path);
    const before = state(), untouched = evidence(from.path);
    vi.spyOn(turnsGit, "restoreWorktreeFromSnapshot").mockImplementation(async (_cwd, _commit, onError) => {
      onError?.(cause);
      return false;
    });
    await expect(forkWorkspace({ repoRoot }, { workspaceId: from.id })).rejects.toMatchObject({ message: says });
    nothingLeft(before);
    expect(evidence(from.path)).toEqual(untouched);
  });

  it("lets every copy settle before it removes the workspace, and names the file as in the workspace", async () => {
    writeFileSync(path.join(repoRoot, ".git/info/exclude"), ".env*\n");
    const from = await source();
    for (let n = 0; n < 40; n += 1) write(from.path, `apps/web/.env.${n}`, `${n}\n`);
    const before = state(), untouched = evidence(from.path);
    const real = setupHooks.copyFromRepo;
    let running = 0, most = 0, calls = 0;
    vi.spyOn(setupHooks, "copyFromRepo").mockImplementation(async (root, to, file, options) => {
      most = Math.max(most, ++running);
      // A folder in the third file's place: the system itself refuses that copy, while the others are slow.
      if (++calls === 3) mkdirSync(path.join(to, file), { recursive: true });
      else await new Promise((resolve) => setTimeout(resolve, 50));
      await real(root, to, file, options).finally(() => { running -= 1; });
    });
    await expect(forkWorkspace({ repoRoot }, { workspaceId: from.id })).rejects.toMatchObject({
      message: expect.stringMatching(/^This workspace's files couldn't be copied: E[A-Z]+: [^/]+, \w+ 'apps\/web\/\.env\.\d+'$/),
    });
    expect(running).toBe(0);
    expect(most).toBe(8);
    expect(calls).toBeLessThan(40);
    nothingLeft(before);
    expect(evidence(from.path)).toEqual(untouched);
  });

  it("refuses when the workspace moves to another commit while it is copied", async () => {
    const from = await source();
    const before = state();
    const real = turnsGit.snapshotWorkingTree;
    vi.spyOn(turnsGit, "snapshotWorkingTree").mockImplementation(async (...args) => {
      const saved = await real(...args);
      git(from.path, "commit", "-q", "--allow-empty", "-m", "meanwhile");
      return saved;
    });
    await expect(forkWorkspace({ repoRoot }, { workspaceId: from.id })).rejects.toThrow("moved to another commit");
    nothingLeft({ ...before, refs: refs() });
  });

  it.each(["files saved", "folder made"])("leaves no half workspace when Zeros quits with its %s", async (at) => {
    const from = await source();
    work(from.path);
    const before = state();
    const prepared = await prepareWorkspaceCreate({ repoRoot });
    const quit = new Promise<never>(() => {});
    const saved = turnsGit.snapshotWorkingTree;
    let reached!: () => void;
    const stopped = new Promise<void>((resolve) => { reached = resolve; });
    if (at === "files saved") {
      vi.spyOn(turnsGit, "snapshotWorkingTree").mockImplementation(async (...args) => {
        await saved(...args);
        reached();
        return quit;
      });
    } else {
      vi.spyOn(turnsGit, "restoreWorktreeFromSnapshot").mockImplementation(() => {
        reached();
        return quit;
      });
    }
    void forkWorkspace({ repoRoot, repoSlug: prepared.repoSlug, preparedId: prepared.workspaceId, preparedBranch: prepared.branch }, { workspaceId: from.id });
    await stopped;
    expect(refs()).toContain(`refs/zeros/fork/${prepared.workspaceId}`);
    // Not listed meanwhile, and gone after the next start.
    expect(listWorkspaces({}).map((workspace) => workspace.id)).toEqual([from.id]);
    vi.restoreAllMocks();
    expect(await reconcileInterruptedWorkspaceLifecycles()).toEqual({ recovered: 1, failed: 0 });
    nothingLeft(before);
  });

  it("clears a hidden ref that a finished fork left", async () => {
    const from = await source();
    const real = turnsGit.deleteForkSnapshotRef;
    vi.spyOn(turnsGit, "deleteForkSnapshotRef").mockResolvedValue(undefined);
    const to = await forkWorkspace({ repoRoot }, { workspaceId: from.id });
    vi.mocked(turnsGit.deleteForkSnapshotRef).mockImplementation(real);
    expect(refs()).toContain(`refs/zeros/fork/${to.workspaceId}`);
    await pruneOrphanWorkspaceBranchOwnershipRefs();
    expect(refs()).not.toContain("refs/zeros/fork/");
  });
});

/** As `evidence`, for a checkout in the middle of an operation: it may have no branch. */
function evidence2(root: string) {
  return {
    files: tree(root),
    head: git(root, "rev-parse", "HEAD"),
    status: git(root, "--no-optional-locks", "status", "--porcelain=v2", "-z", "--untracked-files=all"),
  };
}

it.each([true, false])(
  "archives, forks and restores only the right Drive contents, enabled=%s",
  async (enabled) => {
    setDrivePlatform(enabled ? "darwin" : "linux");
    try {
      const { driveFolders } = await import("../../drive/folders");
      const { upsertRepoByRoot } = await import("../../db/projects");
      const { deleteWorkspace } = await import("..");
      upsertRepoByRoot({ repoRoot });
      const from = await source();
      const dir = ".context/drive/";
      const note = dir + "memo";
      const refused = dir + "secret.pem";
      write(from.path, note, "one");
      write(from.path, refused, "private");
      const fork = await forkWorkspace({ repoRoot }, { workspaceId: from.id });
      expect(tree(fork.path)[note]).toBe("one");
      expect(tree(fork.path)[refused]).toBe("private");
      const archived = await archiveWorkspace({ workspaceId: from.id, stashUncommitted: true });
      const paths = git(repoRoot, "ls-tree", "-r", "--name-only", archived.archiveSnapshot!);
      expect(paths.includes(note)).toBe(!enabled);
      expect(paths).toContain(refused);
      const visible = tree(path.join(workdir, "state/archived-contexts"));
      expect(Object.keys(visible).some((p) => p.endsWith("drive/memo"))).toBe(!enabled);
      expect(Object.values(visible)).toContain("private");
      const copies = (id: string) =>
        openZerosDb().prepare("SELECT count(*) FROM drive_copies WHERE place=?").pluck().get(id);
      expect(copies(from.id)).toBe(0);
      write(fork.path, note, "newer");
      await driveFolders()?.open(fork.workspaceId, fork.path, { end: true });
      const restored = await restoreWorkspace(from.id);
      expect(tree(restored.path)[note]).toBe(enabled ? "newer" : "one");
      expect(tree(restored.path)[refused]).toBe("private");
      expect(copies(from.id)).toBe(enabled ? 1 : 0);
      // The chat goes for good with its workspace. What it wrote belongs to the project and stays.
      upsertChat({
        id: "writer", folder: fork.path, agentId: "claude", agentName: "Claude", model: null, effort: "", permissionMode: "default",
        lastModeId: null, prePlanModeId: null, fast: false, additionalDirectories: [], title: "writer", createdAt: 1, updatedAt: 1,
        sessionId: null, pinned: false, archived: false, sourceChatId: null, kind: "chat",
      });
      await driveFolders()?.begin(fork.workspaceId, fork.path, { chatId: "writer" });
      write(fork.path, note, "final");
      await deleteWorkspace({ workspaceId: fork.workspaceId, includeBranch: true, eraseChats: { keep: [] } });
      expect(eraseNotedChat("writer")).toMatchObject({ chatId: "writer" });
      expect(copies(fork.workspaceId)).toBe(0);
      const written = openZerosDb().prepare("SELECT count(*) FROM drive_versions WHERE chat_id='writer'").pluck().get();
      expect(written).toBe(enabled ? 1 : 0);
      await driveFolders()?.open(from.id, restored.path);
      expect(tree(restored.path)[note]).toBe(enabled ? "final" : "one");
    } finally {
      vi.unstubAllEnvs();
    }
  },
  30000,
);

it("shares live local worktrees and skips another organization, Cloud and idle checkouts", async () => {
  setDrivePlatform("darwin");
  try {
    const { driveFolders } = await import("../../drive/folders");
    const { upsertRepoByRoot } = await import("../../db/projects");
    upsertRepoByRoot({ repoRoot });
    const from = await source(),
      other = await source(),
      idle = await source();
    // New organization workspaces can only be created in Cloud. Model a
    // pre-existing owner and a Cloud mirror in the actual workspace registry.
    const org = await createWorkspace({ repoRoot });
    const cloud = await createWorkspace({ repoRoot });
    openZerosDb()
      .prepare("UPDATE workspaces SET organization_id='org',placement=? WHERE id=?")
      .run("local", org.workspaceId);
    openZerosDb()
      .prepare("UPDATE workspaces SET organization_id='org',placement=? WHERE id=?")
      .run("cloud", cloud.workspaceId);
    const sync = driveFolders()!;
    await sync.open(from.id);
    await sync.open(idle.id);
    const finish = await sync.begin(other.id, other.path, { chatId: "review" });
    write(from.path, ".context/drive/note", "first");
    await sync.open(from.id, from.path, { end: true });
    expect(tree(other.path)[".context/drive/note"]).toBe("first");
    expect(tree(idle.path)[".context/drive/note"]).toBeUndefined();
    await sync.open(org.workspaceId, org.path);
    await sync.open(cloud.workspaceId, cloud.path);
    for (const target of [org, cloud]) expect(tree(target.path)[".context/drive/note"]).toBeUndefined();
    await finish!();
    await sync.open(idle.id);
    expect(tree(idle.path)[".context/drive/note"]).toBe("first");
  } finally {
    vi.unstubAllEnvs();
  }
}, 30000);

it("archives a private Drive folder even when both intake attempts fail", async () => {
  setDrivePlatform("darwin");
  try {
    const { driveFolders } = await import("../../drive/folders");
    const { upsertRepoByRoot } = await import("../../db/projects");
    const io = await import("../../drive/folder-io");
    upsertRepoByRoot({ repoRoot });
    const from = await source();
    await driveFolders()!.open(from.id);
    const file = ".context/drive/last";
    write(from.path, file, "unsaved");
    const failure = vi.spyOn(io, "inspect").mockRejectedValue(new Error("disk unavailable"));
    const archived = await archiveWorkspace({ workspaceId: from.id, stashUncommitted: true });
    expect(failure.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(git(repoRoot, "show", archived.archiveSnapshot + ":" + file)).toBe("unsaved");
    expect(Object.values(tree(path.join(workdir, "state/archived-contexts")))).toContain("unsaved");
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
}, 30000);

it.each(["now unsupported", "folder of another app", "own folder, look fails at the start"])("forks and archives preserve private Drive files without a receipt, %s", async (how) => {
  setDrivePlatform("darwin");
  try {
    const { driveFolders } = await import("../../drive/folders");
    const { upsertRepoByRoot } = await import("../../db/projects");
    upsertRepoByRoot({ repoRoot });
    const from = await source();
    await driveFolders()!.open(from.id);
    const file = ".context/drive/last";
    write(from.path, file, "unsaved");
    if (how === "now unsupported") setDrivePlatform("linux");
    if (how === "folder of another app") write(from.path, ".context/drive/.zeros-drive", "another");
    if (how.startsWith("own")) {
      const { openDriveStore } = await import("../../drive/store");
      vi.spyOn(openDriveStore()!, "project").mockRejectedValue(new Error("database is locked"));
    }
    const fork = await forkWorkspace({ repoRoot }, { workspaceId: from.id });
    expect.soft(tree(fork.path)[file]).toBe("unsaved");
    const archived = await archiveWorkspace({ workspaceId: from.id, stashUncommitted: true });
    const inSnapshot = git(repoRoot, "ls-tree", "-r", "--name-only", archived.archiveSnapshot!).includes(file);
    const inCopy = Object.values(tree(path.join(workdir, "state/archived-contexts"))).includes("unsaved");
    const restored = await restoreWorkspace(from.id);
    const back = tree(restored.path)[file];
    expect.soft(inSnapshot).toBe(true);
    expect.soft(inCopy).toBe(true);
    expect(back).toBe("unsaved");
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
}, 30000);
