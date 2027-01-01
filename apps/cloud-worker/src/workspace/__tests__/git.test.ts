import { access, mkdir, readFile, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { GitService } from "../git";
import { WorkspaceScope } from "../scope";
import { repositoryFixture } from "./repository-fixture";
import { commandRunner, gitCommandError } from "../commands";

async function firstCommitFixture() {
  const { directory, git, scope } = await repositoryFixture();
  const bare = join(directory, "empty.git"), root = join(directory, "empty-checkout");
  await git("init", "--bare", "--initial-branch=main", bare);
  await git("clone", bare, root);
  const run = commandRunner(root);
  const checkout = (...args: string[]) => run("git", args);
  await checkout("symbolic-ref", "HEAD", "refs/heads/zeros/x");
  await checkout("config", "user.name", "Fixture");
  await checkout("config", "user.email", "fixture@example.invalid");
  const service = new GitService(new WorkspaceScope({
    ...scope.workspace, checkoutPath: root, baseBranch: "main",
  }));
  return { root, checkout, service };
}

it("lists the first commits from the requested ref in an empty remote checkout", async () => {
  const { root, checkout, service } = await firstCommitFixture();
  expect(await service.handle("git.log", { base: "main" })).toEqual({ commits: [] });
  await writeFile(join(root, "README.md"), "# First\n");
  await checkout("add", "README.md");
  await checkout("commit", "-m", "First");
  const first = expect.objectContaining({ message: "First\n", parents: [] });
  await checkout("branch", "first");
  await checkout("commit", "--allow-empty", "-m", "Second");
  expect(await service.handle("git.log", { base: "main" })).toEqual({
    commits: [expect.objectContaining({ message: "Second\n" }), first],
  });
  expect(await service.handle("git.log", { base: "main", ref: "first" })).toEqual({ commits: [first] });
});

it("includes the first committed README in All changes only", async () => {
  const { root, checkout, service } = await firstCommitFixture();
  await writeFile(join(root, "README.md"), "# First\n");
  await checkout("add", "README.md");
  await checkout("commit", "-m", "First");
  expect(await service.handle("git.diff", { mode: "worktree-vs-base", base: "main" }))
    .toMatchObject({ hunks: [{ filePath: "README.md" }] });
  expect(await service.handle("git.changeCounts", {}))
    .toEqual({ all: 1, uncommitted: 0, staged: 0, unstaged: 0 });
});

it("excludes established history when the unfetched base name is missing", async () => {
  const { scope, git } = await repositoryFixture();
  await git("branch", "-m", "main", "trunk");
  await git("remote", "add", "origin", "https://example.invalid/fixture.git");
  const service = new GitService(scope);
  const changes = () => service.handle("git.diff", { mode: "worktree-vs-base", base: "missing" });
  expect(await changes()).toMatchObject({ hunks: [] });
  expect(await service.handle("git.changeCounts", {})).toMatchObject({ all: 0 });

  // Another branch exists, but only tracks an unrelated root.
  await git("switch", "--orphan", "unrelated");
  await git("commit", "--allow-empty", "-m", "unrelated");
  await git("switch", "workspace/fixture");
  await git("branch", "-D", "trunk");
  expect(await changes()).toMatchObject({ hunks: [{ filePath: "readme.txt" }] });
});

it("returns no commits for a deleted base in a populated repository", async () => {
  const { scope, git } = await repositoryFixture();
  await git("update-ref", "refs/remotes/origin/main", "main");
  await git("branch", "deleted-base");
  await git("branch", "-D", "deleted-base");
  await git("commit", "--allow-empty", "-m", "Unrelated history");
  const service = new GitService(scope);
  expect(await service.handle("git.log", { base: "deleted-base" })).toEqual({ commits: [] });
  expect(await service.handle("git.log", { base: "deleted-base", ref: "workspace/fixture" })).toEqual({ commits: [] });
});

it("uses a remote-only base and keeps honoring explicit log refs", async () => {
  const { scope, git } = await repositoryFixture();
  await git("update-ref", "refs/remotes/origin/main", "main");
  await git("branch", "-D", "main");
  await git("commit", "--allow-empty", "-m", "Workspace change");
  const service = new GitService(scope);
  expect(await service.handle("git.log", { base: "main" }))
    .toEqual({ commits: [expect.objectContaining({ message: "Workspace change\n" })] });
  expect(await service.handle("git.log", { base: "main", ref: "origin/main" })).toEqual({ commits: [] });
});

it.each(["local", "remote-only"])("uses the %s base tip for an explicit non-HEAD log range", async source => {
  const { scope, git } = await repositoryFixture();
  await git("commit", "--allow-empty", "-m", "Workspace change");
  await git("switch", "main");
  await git("commit", "--allow-empty", "-m", "Base advance");
  await git("update-ref", "refs/remotes/origin/main", "main");
  await git("switch", "-c", "other");
  await git("commit", "--allow-empty", "-m", "Other change");
  await git("switch", "workspace/fixture");
  if (source === "remote-only") await git("branch", "-D", "main");

  const service = new GitService(scope);
  expect(await service.handle("git.log", { base: "main", ref: "HEAD" }))
    .toEqual({ commits: [expect.objectContaining({ message: "Workspace change\n" })] });
  expect(await service.handle("git.log", { base: "main", ref: "other" }))
    .toEqual({ commits: [expect.objectContaining({ message: "Other change\n" })] });
});

it("preserves an empty All comparison when the base is already HEAD without tracking refs", async () => {
  const { scope, git } = await repositoryFixture();
  await git("switch", "main");
  const service = new GitService(scope);
  expect(await service.handle("git.log", { base: "main" })).toEqual({ commits: [] });
  expect(await service.handle("git.diff", { mode: "worktree-vs-base", base: "main" }))
    .toMatchObject({ hunks: [] });
  expect(await service.handle("git.changeCounts", {})).toMatchObject({ all: 0 });
});

it("computes each Changes scope independently for staged-then-deleted files", async () => {
  const { root, scope, git } = await repositoryFixture(); const service = new GitService(scope);
  await writeFile(join(root, "added then deleted.txt"), "staged\n");
  await git("add", "--", "added then deleted.txt"); await rm(join(root, "added then deleted.txt"));
  expect(await service.handle("git.changeCounts", {})).toEqual({ all: 0, uncommitted: 0, staged: 1, unstaged: 1 });
  expect(await service.handle("git.changeLineCounts", {})).toEqual({ additions: 0, deletions: 0 });
  expect(await service.handle("git.hasChanges", {})).toEqual({ hasChanges: false });
  expect(await service.handle("git.status", {})).toMatchObject({ staged: [{ path: "added then deleted.txt", status: "added" }], unstaged: [{ path: "added then deleted.txt", status: "deleted" }], untracked: [], conflicted: [], conflictState: null, ahead: null, behind: null, upstream: null });
});

it("keeps Changes readable when Git reports an untracked directory beside a new file", async () => {
  const { root, scope, git } = await repositoryFixture();
  const service = new GitService(scope);
  await mkdir(join(root, "notes", "file"), { recursive: true });
  await writeFile(join(root, "notes", "file", "notes.txt"), "note\n");
  await git("init", "-q", "nested-repository");
  expect(await git("status", "--porcelain", "-uall")).toContain("?? nested-repository/");
  expect(await service.handle("git.status", {})).toMatchObject({ untracked: ["notes/file/notes.txt"] });
  expect(await service.handle("git.changeLineCounts", {})).toEqual({ additions: 1, deletions: 0 });
});

it("hides untracked .context files from Changes but keeps tracked ones and still discards them", async () => {
  const { root, scope, git } = await repositoryFixture();
  const service = new GitService(scope);
  await mkdir(join(root, ".context", "shared"), { recursive: true });
  await writeFile(join(root, ".context", "shared", "plan.md"), "v1\n");
  await git("add", ".context/shared/plan.md"); await git("commit", "-m", "share plan");
  await mkdir(join(root, ".context", "task"), { recursive: true });
  await writeFile(join(root, ".context", "task", "notes.md"), "notes\n");
  await writeFile(join(root, ".context", "shared", "plan.md"), "v2\n");
  expect(await service.handle("git.status", {})).toMatchObject({ untracked: [], unstaged: [{ path: ".context/shared/plan.md", status: "modified" }] });
  expect(await service.handle("git.status", { paths: [".context/task/notes.md"] })).toMatchObject({ untracked: [] });
  expect(await service.handle("git.changeCounts", {})).toMatchObject({ uncommitted: 1, unstaged: 1 });
  await service.handle("git.discard", { paths: [".context/task/notes.md"] });
  await expect(access(join(root, ".context", "task", "notes.md"))).rejects.toThrow();
});

it.each([false, true])("discards staged edits and additions with later edits %s", async later => {
  const { root, scope, git } = await repositoryFixture();
  const paths = ["readme.txt", "new.txt"];
  for (const path of paths) await writeFile(join(root, path), "staged\n");
  await git("add", "--", ...paths);
  if (later) for (const path of paths) await writeFile(join(root, path), "later\n");
  await new GitService(scope).handle("git.discard", { paths });
  expect(await readFile(join(root, "readme.txt"), "utf8")).toBe("initial\n");
  await expect(access(join(root, "new.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(await git("status", "--porcelain")).toBe("");
});

it("discards both sides of a staged rename and leaves unrelated work staged", async () => {
  const { root, scope, git } = await repositoryFixture();
  await git("mv", "readme.txt", "renamed.txt");
  await writeFile(join(root, "unrelated.txt"), "keep\n");
  await git("add", "--", "unrelated.txt");
  await new GitService(scope).handle("git.discard", { paths: ["readme.txt", "renamed.txt"] });
  expect(await readFile(join(root, "readme.txt"), "utf8")).toBe("initial\n");
  await expect(access(join(root, "renamed.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(await git("status", "--porcelain")).toBe("A  unrelated.txt");
});

async function expectRefusedDiscard(fixture: Awaited<ReturnType<typeof repositoryFixture>>, paths: string[]) {
  const { root, scope, git } = fixture;
  await writeFile(join(root, "selected.txt"), "keep too\n");
  const index = await git("ls-files", "--stage");
  const disk = await git("status", "--porcelain", "-uall");
  await expect(new GitService(scope).handle("git.discard", { paths: ["selected.txt", ...paths] })).rejects.toMatchObject({
    message: "Discarding could delete other files.",
  });
  expect(await git("ls-files", "--stage")).toBe(index);
  expect(await git("status", "--porcelain", "-uall")).toBe(disk);
  expect(await readFile(join(root, "selected.txt"), "utf8")).toBe("keep too\n");
}

it.each(["untracked child", "staged child", "index only", "empty folder"])(
  "refuses discard when a folder replaces the file (%s)", async scenario => {
    const fixture = await repositoryFixture();
    const { root, git } = fixture;
    const folder = join(root, "readme.txt"), other = "readme.txt/other.txt";
    await rm(folder);
    await mkdir(folder);
    if (scenario !== "empty folder") await writeFile(join(root, other), "keep\n");
    if (scenario === "staged child" || scenario === "index only") await git("add", "--", other);
    if (scenario === "index only") await rm(folder, { recursive: true });

    await expectRefusedDiscard(fixture, ["readme.txt"]);
    if (scenario === "index only") expect(await git("show", ":" + other)).toBe("keep");
    else if (scenario === "empty folder") expect((await stat(folder)).isDirectory()).toBe(true);
    else expect(await readFile(join(root, other), "utf8")).toBe("keep\n");
  },
);

it.each([true, false])("refuses discard when a rename source is reused (both names selected %s)", async both => {
  const fixture = await repositoryFixture();
  const { root, git } = fixture;
  await git("mv", "readme.txt", "renamed.txt");
  await writeFile(join(root, "readme.txt"), "keep\n");
  await expectRefusedDiscard(fixture, both ? ["readme.txt", "renamed.txt"] : ["readme.txt"]);
  expect(await readFile(join(root, "readme.txt"), "utf8")).toBe("keep\n");
  expect(await readFile(join(root, "renamed.txt"), "utf8")).toBe("initial\n");
});

it("cleans only explicitly selected untracked files", async () => {
  const { root, scope } = await repositoryFixture();
  await writeFile(join(root, "selected.txt"), "remove\n");
  await writeFile(join(root, "other.txt"), "keep\n");
  await new GitService(scope).handle("git.discard", { paths: ["selected.txt"] });
  await expect(access(join(root, "selected.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(join(root, "other.txt"), "utf8")).toBe("keep\n");
});

it("restores a staged deletion even when the path has been recreated", async () => {
  const { root, scope, git } = await repositoryFixture();
  await git("rm", "readme.txt");
  await writeFile(join(root, "readme.txt"), "later\n");
  await new GitService(scope).handle("git.discard", { paths: ["readme.txt"] });
  expect(await readFile(join(root, "readme.txt"), "utf8")).toBe("initial\n");
  expect(await git("status", "--porcelain")).toBe("");
});

it.each(["discard", "unstage then clean"])("removes a staged file before the first commit via %s", async operation => {
  const { root, checkout, service } = await firstCommitFixture();
  await writeFile(join(root, "new.txt"), "staged\n");
  await checkout("add", "new.txt");
  await writeFile(join(root, "new.txt"), "later\n");
  const paths = ["new.txt"];
  if (operation === "discard") await service.handle("git.discard", { paths });
  else {
    await service.handle("git.unstage", { paths });
    await service.handle("git.clean", { paths, confirm: true });
  }
  await expect(access(join(root, "new.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  expect((await checkout("status", "--porcelain")).stdout).toBe("");
});

it("commits both paths of a staged rename without including unrelated staged work", async () => {
  const { root, scope, git } = await repositoryFixture();
  const service = new GitService(scope);
  await git("mv", "readme.txt", "renamed.txt");
  await writeFile(join(root, "unrelated.txt"), "leave staged\n");
  await git("add", "--", "unrelated.txt");
  await service.handle("git.commit", { message: "Rename", files: ["readme.txt", "renamed.txt"] });
  expect(await git("ls-tree", "--name-only", "HEAD")).toBe("renamed.txt");
  expect(await git("status", "--porcelain")).toBe("A  unrelated.txt");
});

it("publishes only the verified default branch for an empty GitHub origin", async () => {
  const { root, scope, git } = await repositoryFixture();
  const destination = `https://github.com/${scope.workspace.repository}.git`;
  const gitCommand = commandRunner(root);
  await git("remote", "add", "origin", destination);
  let pushed = false;
  const service = new GitService(scope, { run: async (program, args, options) => {
    if (program === "gh") return { stdout: "trunk\n", code: 0 };
    if (args[0] === "remote" && args[1] === "get-url") return { stdout: destination + "\n", code: 0 };
    if (args[0] === "ls-remote") return { stdout: pushed ? "a\trefs/heads/trunk\n" : "", code: 0 };
    if (args[0] === "push") {
      expect(args).toEqual(["push", "--no-follow-tags", "--force-with-lease=refs/heads/trunk:", "--", destination,
        `${await git("rev-parse", "HEAD")}:refs/heads/trunk`]);
      pushed = true;
      return { stdout: "", code: 0 };
    }
    if (args[0] === "fetch") return { stdout: "", code: 0 };
    return gitCommand(program, args, options);
  } });
  expect(await service.handle("git.status", { includeFirstPush: true })).toMatchObject({ firstPush: { branch: "trunk", committed: true } });
  await expect(service.handle("git.push", {})).rejects.toThrow("Push the first commit to trunk first");
  await expect(service.handle("git.prepareGithub", { branch: await git("branch", "--show-current"),
    baseBranch: scope.workspace.baseBranch })).rejects.toThrow("Push the first commit to trunk first");
  await expect(service.handle("git.push", { firstCommitTo: "main" })).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  await writeFile(join(root, "staged-only.txt"), "keep this staged\n");
  await git("add", "--", "staged-only.txt");
  await rm(join(root, "staged-only.txt"));
  await writeFile(join(root, "publish.txt"), "include this\n");
  await service.handle("git.commit", { message: "Selected files", files: ["publish.txt"] });
  expect(await git("show", "HEAD:publish.txt")).toBe("include this");
  expect(await git("show", ":staged-only.txt")).toBe("keep this staged");
  await expect(git("show", "HEAD:staged-only.txt")).rejects.toThrow();
  await expect(service.handle("git.push", { firstCommitTo: "trunk" })).resolves.toMatchObject({ remoteRef: "origin/trunk" });
  await expect(service.handle("git.push", { firstCommitTo: "trunk" })).rejects.toMatchObject({ code: "FIRST_PUSH_RACE" });
});

it("determines whether first-push status needs a remote probe without contacting the remote", async () => {
  const { root, scope, git } = await repositoryFixture();
  const command = commandRunner(root);
  const run = vi.fn<typeof command>(async (program, args, options) => {
    if (args[0] === "remote" && args[1] === "get-url") return { stdout: await git("config", "--get", args.includes("--push") ? "remote.origin.pushurl" : "remote.origin.url").catch(() => url), code: 0 };
    return command(program, args, options);
  });
  const service = new GitService(scope, { run });
  const url = `https://github.com/${scope.workspace.repository}.git`;
  await git("remote", "add", "origin", url);
  const status = () => service.handle("git.status", { checkFirstPushLocally: true });
  expect(await status()).toMatchObject({ firstPushProbeNeeded: true });
  await git("update-ref", "refs/remotes/origin/trunk", "HEAD");
  expect(await status()).toMatchObject({ firstPushProbeNeeded: false });
  expect(await service.handle("git.status", { includeFirstPush: true }))
    .toMatchObject({ firstPushRequired: false, firstPushProbeUnavailable: false });
  await git("remote", "set-url", "--push", "origin", "https://github.com/example/mirror.git");
  expect(await status()).toMatchObject({ firstPushProbeNeeded: true });
  await git("remote", "set-url", "--push", "origin", url);
  await git("symbolic-ref", "HEAD", "refs/heads/unborn");
  expect(await status()).toMatchObject({ firstPushProbeNeeded: true });
  expect(run.mock.calls.some(([program, args]) => program === "gh" || args[0] === "ls-remote")).toBe(false);
});

it("finds the first-push branch through a configured GitHub SSH alias", async () => {
  const { root, scope } = await repositoryFixture();
  const destination = `git@github-work:${scope.workspace.repository}.git`;
  const commands = commandRunner(root);
  const resolveSshAlias = vi.fn(async () => `ssh://git@github.com/${scope.workspace.repository}.git`);
  const run = vi.fn<typeof commands>(async (program, args, options) => {
    if (program === "gh") return { stdout: "trunk\n", code: 0 };
    if (args[0] === "remote" && args[1] === "get-url") return { stdout: destination + "\n", code: 0 };
    if (args[0] === "ls-remote") return { stdout: "", code: 0 };
    return commands(program, args, options);
  });
  const service = new GitService(scope, { run, resolveSshAlias });
  expect(await service.handle("git.status", { includeFirstPush: true })).toMatchObject({
    firstPush: { branch: "trunk", committed: true },
  });
  expect(resolveSshAlias).toHaveBeenCalledWith(destination);
  expect(run).toHaveBeenCalledWith("git", ["ls-remote", "--", destination, "HEAD", "refs/heads/*"], expect.objectContaining({ timeout: 10_000 }));
});

it.each(["GH006", "GH013"])("explains when GitHub rejects the first push with %s", async code => {
  const { root, scope, git } = await repositoryFixture();
  const destination = `https://github.com/${scope.workspace.repository}.git`;
  await git("remote", "add", "origin", destination);
  const command = commandRunner(root);
  const run = vi.fn<typeof command>(async (program, args, options) => {
    if (program === "gh") return { stdout: "trunk\n", code: 0 };
    if (args[0] === "remote" && args[1] === "get-url") return { stdout: destination + "\n", code: 0 };
    if (args[0] === "ls-remote") return { stdout: "", code: 0 };
    if (args[0] === "push") throw gitCommandError(`remote: error: ${code}`, null);
    return command(program, args, options);
  });
  const service = new GitService(scope, { run });
  await expect(service.handle("git.push", { firstCommitTo: "trunk" })).rejects.toThrow("GitHub rules blocked the first push to trunk");
  expect(run.mock.calls.some(([, args]) => args[0] === "fetch")).toBe(false);
});

it.each(["verified", "unavailable"])("checks untracked destinations before an ordinary push (mirror %s)", async mirrorProbe => {
  const { root, scope, git } = await repositoryFixture();
  const origin = "https://github.com/fixture/repo.git", mirror = "https://github.com/fixture/mirror.git";
  const branch = await git("branch", "--show-current");
  await git("remote", "add", "origin", origin);
  await git("update-ref", "refs/remotes/origin/main", "HEAD");
  const command = commandRunner(root);
  const run = vi.fn<typeof command>(async (program, args, options) => {
    if (args[0] === "remote" && args[1] === "get-url")
      return { stdout: args.includes("--all") ? `${origin}\n${mirror}\n` : origin, code: 0 };
    if (args[0] === "ls-remote") {
      if (mirrorProbe === "unavailable" && args.includes(mirror)) throw gitCommandError("", { killed: true });
      return { stdout: "a\trefs/heads/main\n", code: 0 };
    }
    if (args[0] === "push") return { stdout: "", code: 0 };
    return command(program, args, options);
  });
  const service = new GitService(scope, { run });
  const push = service.handle("git.push", {});
  if (mirrorProbe === "unavailable") {
    await expect(push).rejects.toMatchObject({ code: "FIRST_PUSH_PROBE_UNAVAILABLE" });
    expect(run.mock.calls.some(([, args]) => args[0] === "push")).toBe(false);
  } else {
    await expect(push).resolves.toMatchObject({ remoteRef: `origin/${branch}` });
    expect(run).toHaveBeenCalledWith("git", ["push", "--porcelain", "-u", "origin", `refs/heads/${branch}`], expect.any(Object));
  }
  expect(run.mock.calls.filter(([, args]) => args[0] === "ls-remote"))
    .toEqual([["git", ["ls-remote", "--", mirror, "HEAD", "refs/heads/*"], { readOnly: true, timeout: 10_000 }]]);
});

it("names the action an operator can take when one of several push destinations is empty", async () => {
  const { root, scope, git } = await repositoryFixture();
  const origin = `https://github.com/${scope.workspace.repository}.git`, mirror = "https://github.com/fixture/mirror.git";
  await git("remote", "add", "origin", origin);
  await git("remote", "set-url", "--add", "--push", "origin", origin);
  await git("remote", "set-url", "--add", "--push", "origin", mirror);
  const command = commandRunner(root);
  const run = vi.fn<typeof command>(async (program, args, options) => {
    if (args[0] === "remote" && args[1] === "get-url")
      return { stdout: args.includes("--all") ? `${origin}\n${mirror}\n` : origin, code: 0 };
    if (args[0] === "ls-remote") return { stdout: args.includes(mirror) ? "" : "a\trefs/heads/main\n", code: 0 };
    if (args[0] === "push") throw new Error("Unexpected push to the fixture remote");
    return command(program, args, options);
  });
  const service = new GitService(scope, { run });
  await expect(service.handle("git.push", {})).rejects.toThrow("Seed each empty push destination's default branch or remove the empty mirror from this remote");
  expect(run.mock.calls.some(([, args]) => args[0] === "push")).toBe(false);
});

it("probes a GitHub SSH push alias when the tracking ref belongs to the fetch URL", async () => {
  const { root, scope, git } = await repositoryFixture();
  const destination = `git@github-work:${scope.workspace.repository}.git`;
  await git("remote", "add", "origin", "https://github.com/fixture/previous.git");
  await git("remote", "set-url", "--push", "origin", destination);
  await git("update-ref", "refs/remotes/origin/main", "HEAD");
  const command = commandRunner(root);
  const run = vi.fn<typeof command>(async (program, args, options) => {
    if (program === "gh") return { stdout: "trunk\n", code: 0 };
    if (args[0] === "ls-remote") return { stdout: "", code: 0 };
    if (args[0] === "push") throw new Error("Unexpected push to the fixture remote");
    return command(program, args, options);
  });
  const service = new GitService(scope, { run, resolveSshAlias: async () => `ssh://git@github.com/${scope.workspace.repository}.git` });
  const localStatus = await service.handle("git.status", { checkFirstPushLocally: true });
  const status = await service.handle("git.status", { includeFirstPush: true });
  await expect(service.handle("git.push", {})).rejects.toThrow("Push the first commit to trunk first");
  expect(localStatus).toMatchObject({ firstPushProbeNeeded: true });
  expect(status).toMatchObject({ firstPushRequired: true, firstPush: { branch: "trunk", committed: true } });
  expect(run.mock.calls.some(([, args]) => args[0] === "push")).toBe(false);
});

it.each(["a distinct push URL", "no tracking ref"])("waits for a branch probe with %s", async firstPushEvidence => {
  const { root, scope, git } = await repositoryFixture();
  const destination = `git@github-work:${scope.workspace.repository}.git`;
  if (firstPushEvidence === "a distinct push URL") {
    await git("remote", "add", "origin", "https://github.com/fixture/previous.git");
    await git("remote", "set-url", "--push", "origin", destination);
    await git("update-ref", "refs/remotes/origin/main", "HEAD");
  } else {
    await git("remote", "add", "origin", destination);
  }
  const branch = (await git("branch", "--show-current")).trim();
  const command = commandRunner(root);
  let probeTimesOut = true;
  const run = vi.fn<typeof command>(async (program, args, options) => {
    if (args[0] === "ls-remote") {
      if (probeTimesOut) throw gitCommandError("", { killed: true });
      return { stdout: "a\trefs/heads/main\n", code: 0 };
    }
    if (args[0] === "push") return { stdout: "", code: 0 };
    return command(program, args, options);
  });
  const service = new GitService(scope, { run, resolveSshAlias: async () => `ssh://git@github.com/${scope.workspace.repository}.git` });
  await expect(service.handle("git.push", {})).rejects.toMatchObject({
    code: "FIRST_PUSH_PROBE_UNAVAILABLE", message: "Couldn't check the repository. Try again.",
  });
  expect(run).toHaveBeenCalledWith("git", ["ls-remote", "--", destination, "HEAD", "refs/heads/*"], { readOnly: true, timeout: 10_000 });
  expect(run.mock.calls.some(([, args]) => args[0] === "push")).toBe(false);

  probeTimesOut = false;
  await expect(service.handle("git.push", {})).resolves.toMatchObject({ remoteRef: `origin/${branch}` });
  expect(run).toHaveBeenCalledWith("git", ["push", "--porcelain", "-u", "origin", `refs/heads/${branch}`], { timeout: 120_000 });
});

it("pushes to a large tracked repository even when listing its remote refs would time out", async () => {
  const { root, scope, git } = await repositoryFixture();
  await git("remote", "add", "origin", "https://github.com/fixture/large.git");
  await git("update-ref", "refs/remotes/origin/main", "HEAD");
  const branch = await git("branch", "--show-current");
  const command = commandRunner(root, { GIT_CONFIG_GLOBAL: "/dev/null" });
  const run = vi.fn<typeof command>(async (program, args, options) => {
    if (args[0] === "ls-remote") throw gitCommandError("", { killed: true });
    if (args[0] === "push") return { stdout: "", code: 0 };
    return command(program, args, options);
  });
  const service = new GitService(scope, { run });
  await expect(service.handle("git.push", {})).resolves.toMatchObject({ remoteRef: `origin/${branch}` });
  expect(run.mock.calls.some(([, args]) => args[0] === "ls-remote")).toBe(false);
  expect(run).toHaveBeenCalledWith("git", ["push", "--porcelain", "-u", "origin", `refs/heads/${branch}`], { timeout: 120_000 });
});

it("reuses evidence for a distinct rewritten push target only while its tracking ref and destination match", async () => {
  const { directory, root, scope, git } = await repositoryFixture();
  const fetchUrl = join(directory, "fetch.git"), pushUrl = join(directory, "push.git");
  await git("init", "--bare", fetchUrl);
  await git("init", "--bare", pushUrl);
  await git("remote", "add", "origin", fetchUrl);
  await git("push", "origin", "main");
  await git("config", `url.${pushUrl}.pushInsteadOf`, fetchUrl);
  const command = commandRunner(root);
  let rejectPush = false;
  const run = vi.fn<typeof command>(async (program, args, options) => {
    if (rejectPush && args[0] === "push") throw new Error("push rejected");
    return command(program, args, options);
  });
  const service = () => new GitService(scope, { run });
  await git("push", "--dry-run", "origin", "main");
  expect(await git("config", "--local", "--list")).not.toContain("zerospublished");
  await expect(service().handle("git.push", {})).rejects.toThrow("Push the first commit");
  await git("push", pushUrl, "main");
  rejectPush = true;
  await expect(service().handle("git.push", {})).rejects.toThrow("push rejected");
  expect(await git("config", "--local", "--list")).not.toContain("zerospublished");
  rejectPush = false;
  await service().handle("git.push", {});
  run.mockClear();
  await service().handle("git.push", {});
  expect(run.mock.calls.some(([, args]) => args[0] === "ls-remote")).toBe(false);
  const branch = await git("branch", "--show-current");
  await git("update-ref", "-d", `refs/remotes/origin/${branch}`);
  run.mockClear();
  await service().handle("git.push", {});
  expect(run.mock.calls.some(([, args]) => args[0] === "ls-remote")).toBe(true);
  // A custom fetch refspec leaves the conventional tracking ref at an unrelated commit.
  await git("config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/fetch-only/*");
  await git("commit", "--allow-empty", "-m", "unrelated tracking point");
  await git("update-ref", `refs/remotes/origin/${branch}`, "HEAD");
  await git("commit", "--allow-empty", "-m", "publish a different object");
  await service().handle("git.push", {});
  run.mockClear();
  await service().handle("git.push", {});
  expect(run.mock.calls.some(([, args]) => args[0] === "ls-remote")).toBe(true);
  const empty = join(directory, "empty.git");
  await git("init", "--bare", empty);
  await git("remote", "set-url", "--push", "origin", empty);
  await expect(service().handle("git.push", {})).rejects.toThrow("Push the first commit");
  await git("remote", "set-url", "--add", "--push", "origin", pushUrl);
  await expect(service().handle("git.push", {})).rejects.toThrow("Seed each empty push destination");
});

it.each(["the push URL differs", "the last tracking ref was pruned"])("rechecks a non-GitHub destination when %s", async firstPushEvidence => {
  const { directory, root, scope, git } = await repositoryFixture();
  const original = join(directory, "origin.git");
  const changedUrl = firstPushEvidence === "the push URL differs";
  const destination = changedUrl ? join(directory, "empty.git") : original;
  await git("init", "--bare", "--initial-branch=main", original);
  await git("remote", "add", "origin", original);
  await git("push", "origin", "main");
  if (changedUrl) {
    await git("init", "--bare", "--initial-branch=main", destination);
    await git("remote", "set-url", "--push", "origin", destination);
    expect(await git("rev-parse", "refs/remotes/origin/main")).toBe(await git("rev-parse", "HEAD"));
  } else {
    await git("--git-dir", original, "update-ref", "-d", "refs/heads/main");
    await git("fetch", "--prune", "origin");
  }
  const branch = await git("branch", "--show-current");
  expect(await git("ls-remote", "--", destination)).toBe("");

  const command = commandRunner(root);
  let probeTimesOut = true;
  const run = vi.fn<typeof command>(async (program, args, options) => {
    if (args[0] === "ls-remote" && probeTimesOut) throw gitCommandError("", { killed: true });
    return command(program, args, options);
  });
  const service = new GitService(scope, { run });
  await expect(service.handle("git.push", {})).rejects.toMatchObject({
    code: "FIRST_PUSH_PROBE_UNAVAILABLE", message: "Couldn't check the repository. Try again.",
  });
  expect(run).toHaveBeenCalledWith("git", ["ls-remote", "--", destination, "HEAD", "refs/heads/*"], { readOnly: true, timeout: 10_000 });
  expect(run.mock.calls.some(([, args]) => args[0] === "push")).toBe(false);

  probeTimesOut = false;
  await expect(service.handle("git.push", {})).rejects.toThrow("Push the first commit to the repository's default branch first");
  await git("push", "origin", "main");
  await expect(service.handle("git.push", {})).resolves.toMatchObject({ remoteRef: `origin/${branch}` });
  expect(await git("ls-remote", "--heads", destination, `refs/heads/${branch}`)).toContain(`refs/heads/${branch}`);
});

it("does not push when it cannot determine the configured push URLs", async () => {
  const { directory, root, scope, git } = await repositoryFixture();
  const destination = join(directory, "origin.git");
  await git("init", "--bare", "--initial-branch=main", destination);
  await git("remote", "add", "origin", destination);
  const command = commandRunner(root);
  const run = vi.fn<typeof command>(async (program, args, options) => {
    if (args[0] === "remote" && args[1] === "get-url") throw gitCommandError("", { killed: true });
    return command(program, args, options);
  });
  const service = new GitService(scope, { run });
  await expect(service.handle("git.push", {})).rejects.toMatchObject({ code: "FIRST_PUSH_PROBE_UNAVAILABLE" });
  expect(await git("ls-remote", "--", destination)).toBe("");
  expect(run.mock.calls.some(([, args]) => args[0] === "push")).toBe(false);
});

it("includes committed, worktree and untracked changes from the fork point", async () => {
  const { root, scope, git } = await repositoryFixture(); const service = new GitService(scope);
  await writeFile(join(root, "committed.txt"), "one\n"); await git("add", "."); await git("commit", "-m", "work");
  await writeFile(join(root, "readme.txt"), "initial\nworking\n"); await writeFile(join(root, "untracked.txt"), "new\n");
  expect(await service.handle("git.changeCounts", {})).toEqual({ all: 3, uncommitted: 2, staged: 0, unstaged: 2 });
  expect(await service.handle("git.changeLineCounts", {})).toEqual({ additions: 3, deletions: 0 });
  const diff = await service.handle("git.diff", { mode: "worktree-vs-base", rawPatch: true }) as { patch: string; hunks: Array<{ filePath: string }> };
  expect(diff.patch).toContain("+working"); expect(diff.patch).toContain("+one");
  expect(diff.hunks.map(hunk => hunk.filePath)).toContain("committed.txt");
  expect(await service.handle("git.diff", { mode: "worktree-vs-base", rawPatch: true, patchOnly: true }))
    .toMatchObject({ patch: diff.patch, hunks: [] });
  expect(await service.handle("git.diff", { mode: "worktree-vs-base", summaryLimit: 0 })).toMatchObject({ summary: true, hunks: [], files: expect.arrayContaining([{ path: "committed.txt", status: "added", additions: 1, deletions: 0, binary: false }]) });
});

it("returns metadata for an oversized comparison and the size error for its file", async () => {
  const { root, scope } = await repositoryFixture();
  const service = new GitService(scope);
  await writeFile(join(root, "readme.txt"), "x".repeat(999).concat("\n").repeat(8_500));
  const query = { mode: "worktree-vs-head", rawPatch: true, patchOnly: true };
  expect(await service.handle("git.diff", { ...query, summaryLimit: 100 })).toMatchObject({
    summary: true, files: [expect.objectContaining({ path: "readme.txt" })],
  });
  await expect(service.handle("git.diff", { ...query, filePath: "readme.txt" })).rejects.toMatchObject({
    code: "GIT_OUTPUT_TOO_LARGE", message: "This result is too large. Select a file to view its changes.",
  });
});

it("leaves whitespace-only edits out of a file's patch only when asked", async () => {
  const { root, scope } = await repositoryFixture(); const service = new GitService(scope);
  await writeFile(join(root, "readme.txt"), "  initial\n");
  const read = (extra: Record<string, unknown> = {}) => service.handle("git.diff", { mode: "worktree-vs-head", filePath: "readme.txt", rawPatch: true, ...extra }) as Promise<{ patch: string }>;
  expect((await read()).patch).toContain("+  initial");
  expect((await read({ ignoreWhitespace: true })).patch).toBe("");
  expect((await read({ ignoreWhitespace: true, fullContext: true })).patch).toBe("");
});

it("blames committed lines, leaves uncommitted ones out, and has nothing for a file without history", async () => {
  const { root, scope, git } = await repositoryFixture(); const service = new GitService(scope);
  const initial = await git("rev-parse", "HEAD");
  await writeFile(join(root, "readme.txt"), "initial\nsecond\n"); await git("add", "."); await git("commit", "-m", "Add a second line");
  const second = await git("rev-parse", "HEAD");
  await writeFile(join(root, "readme.txt"), "initial\nsecond\ndraft\n"); await writeFile(join(root, "untracked.txt"), "new\n");
  const blame = await service.handle("git.blame", { filePath: "readme.txt" }) as { commits: Record<string, { author: string; authorTime: number; summary: string }>; ranges: unknown[]; lines: number };
  expect(blame).toMatchObject({ ranges: [{ sha: initial, start: 1, count: 1 }, { sha: second, start: 2, count: 1 }], lines: 3 });
  expect(blame.commits[second]).toMatchObject({ summary: "Add a second line", authorTime: expect.any(Number) });
  expect(JSON.stringify(blame)).not.toContain("@");
  expect(await service.handle("git.blame", { filePath: "untracked.txt" })).toEqual({ commits: {}, ranges: [], lines: 0 });
  await expect(service.handle("git.blame", { filePath: "../outside" })).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  await expect(service.handle("git.blame", {})).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
});

it("uses literal paths so a magic-looking file stages only itself", async () => {
  const { root, scope } = await repositoryFixture(); const service = new GitService(scope);
  await writeFile(join(root, ":(glob)*.txt"), "literal\n"); await writeFile(join(root, "other.txt"), "other\n");
  await service.handle("git.stage", { paths: [":(glob)*.txt"] });
  expect(await service.handle("git.status", {})).toMatchObject({ staged: [{ path: ":(glob)*.txt", status: "added" }], untracked: ["other.txt"] });
  await expect(service.handle("git.stage", { paths: ["../outside"] })).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  await expect(service.handle("git.diff", { mode: "refs", base: "--output=/tmp/outside" })).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
});

it("serializes mutations, commits selected files, and publishes branch changes", async () => {
  const { root, scope, git } = await repositoryFixture(); const changes: string[] = [];
  const service = new GitService(scope, { changed: () => { changes.push("changed"); } });
  await writeFile(join(root, "one.txt"), "one\n"); await writeFile(join(root, "two.txt"), "two\n");
  await Promise.all([service.handle("git.stage", { paths: ["one.txt"] }), service.handle("git.stage", { paths: ["two.txt"] })]);
  const committed = await service.handle("git.commit", { message: "selected", files: ["one.txt"] });
  expect(committed).toMatchObject({ sha: expect.stringMatching(/^[a-f0-9]{40}$/), branch: "workspace/fixture" });
  expect(await git("diff", "--cached", "--name-only")).toBe("two.txt");
  expect(await service.handle("git.renameBranch", { newName: "workspace/renamed" })).toEqual({ ok: true, branch: "workspace/renamed" });
  expect(await service.handle("git.branches", {})).toMatchObject({ branches: expect.arrayContaining([expect.objectContaining({ name: "workspace/renamed", isCheckedOut: true })]) });
  expect(changes.length).toBe(4);
});

it("retains the current branch if the checkout changed after opening rename", async () => {
  const { scope, git } = await repositoryFixture();
  const service = new GitService(scope, {});
  await expect(service.handle("git.renameBranch", { newName: "renamed", expectedBranch: "workspace/other" }))
    .rejects.toMatchObject({ code: "VALIDATION_FAILED", message: "The checked-out branch changed." });
  expect(await git("symbolic-ref", "--short", "HEAD")).toBe("workspace/fixture");
});

it("names an unpushed branch after its task, never a pushed one", async () => {
  const { scope, git } = await repositoryFixture();
  const service = new GitService(scope, {});
  await git("remote", "add", "origin", "https://github.com/example/repo.git");
  await git("update-ref", "refs/remotes/origin/workspace/taken", "HEAD");
  await expect(service.handle("git.renameBranch", { newName: "taken", expectedBranch: "workspace/fixture", unpublishedOnly: true }))
    .rejects.toMatchObject({ code: "VALIDATION_FAILED", message: "A branch with that name already exists." });
  await git("update-ref", "refs/remotes/origin/workspace/fixture", "HEAD");
  await expect(service.handle("git.renameBranch", { newName: "fix-login", expectedBranch: "workspace/fixture", unpublishedOnly: true }))
    .rejects.toMatchObject({ code: "VALIDATION_FAILED", message: "The branch is already pushed." });
  await git("update-ref", "-d", "refs/remotes/origin/workspace/fixture");
  await git("config", "branch.workspace/fixture.remote", "origin");
  await expect(service.handle("git.renameBranch", { newName: "fix-login", expectedBranch: "workspace/fixture", unpublishedOnly: true }))
    .rejects.toMatchObject({ code: "VALIDATION_FAILED", message: "The branch is already pushed." });
  expect(await git("symbolic-ref", "--short", "HEAD")).toBe("workspace/fixture");
  await git("config", "--unset", "branch.workspace/fixture.remote");
  expect(await service.handle("git.renameBranch", { newName: "fix-login", expectedBranch: "workspace/fixture", unpublishedOnly: true }))
    .toEqual({ ok: true, branch: "workspace/fix-login" });
});

it("keeps target selection metadata-only with a dirty checkout", async () => {
  const { root, scope, git } = await repositoryFixture(); let target = scope.workspace.baseBranch;
  const service = new GitService(scope, { baseBranch: () => target, setBaseBranch: async value => { target = value; } });
  const before = await git("rev-parse", "HEAD");
  await writeFile(join(root, "readme.txt"), "dirty\n");
  expect(await service.handle("git.changeTarget", { newTarget: "release" })).toEqual({ baseBranch: "release", conflicts: [] });
  expect(target).toBe("release"); expect(await git("rev-parse", "HEAD")).toBe(before);
  expect(await git("diff", "--", "readme.txt")).toContain("+dirty");
  expect(await git("stash", "list")).toBe("");
});

it("uses the deepest local/remote base and preserves contributions after merge", async () => {
  const { root, scope, git } = await repositoryFixture(); const service = new GitService(scope);
  await git("switch", "-c", "upstream");
  await writeFile(join(root, "upstream.txt"), "upstream\n"); await git("add", "."); await git("commit", "-m", "upstream");
  await git("update-ref", "refs/remotes/origin/main", "HEAD");
  // Start a fresh feature at the newer remote base; the stale local main is
  // deliberately retained, exactly as a cloned Cloud Computer may contain it.
  await git("switch", "-c", "workspace/fresh");
  expect(await service.handle("git.changeCounts", {})).toMatchObject({ all: 0 });
  await writeFile(join(root, "feature.txt"), "feature\n"); await git("add", "."); await git("commit", "-m", "feature");
  expect(await service.handle("git.changeCounts", {})).toMatchObject({ all: 1 });
  await git("update-ref", "refs/heads/main", "HEAD");
  await git("update-ref", "refs/remotes/origin/main", "HEAD");
  expect(await service.handle("git.changeCounts", {})).toMatchObject({ all: 1 });
  await git("switch", "main");
  expect(await service.handle("git.changeCounts", {})).toMatchObject({ all: 0 });
});

it("does not block status reads behind a pending mutation", async () => {
  const { root, scope } = await repositoryFixture(); const actual = commandRunner(root);
  let release!: () => void, entered = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const service = new GitService(scope, { run: async (program, args, options) => {
    if (args[0] === "add") { entered = true; await gate; }
    return actual(program, args, options);
  } });
  await writeFile(join(root, "new.txt"), "new\n");
  const mutation = service.handle("git.stage", { paths: ["new.txt"] });
  await expect.poll(() => entered).toBe(true);
  expect(await service.handle("git.status", {})).toMatchObject({ untracked: ["new.txt"] });
  release(); await mutation;
});

it("includes an unresolved UU path in every Changes scope and hasChanges", async () => {
  const { root, scope, git } = await repositoryFixture();
  await git("switch", "main");
  await writeFile(join(root, "readme.txt"), "upstream\n");
  await git("add", "."); await git("commit", "-m", "upstream");
  await git("switch", "workspace/fixture");
  await writeFile(join(root, "readme.txt"), "feature\n");
  await git("add", "."); await git("commit", "-m", "feature");
  await expect(git("merge", "main")).rejects.toThrow();
  expect(await git("status", "--porcelain=v1")).toBe("UU readme.txt");
  const service = new GitService(scope);
  expect(await service.handle("git.changeCounts", {})).toEqual({ all: 1, uncommitted: 1, staged: 1, unstaged: 1 });
  expect(await service.handle("git.hasChanges", {})).toEqual({ hasChanges: true });
});

it("cleans only selected untracked paths, including a staged-new file after unstage", async () => {
  const { root, scope } = await repositoryFixture(); const service = new GitService(scope);
  await writeFile(join(root, "chosen.txt"), "new"); await writeFile(join(root, "keep.txt"), "keep");
  expect(await service.handle("git.clean", { paths: ["chosen.txt"], confirm: true })).toEqual({ removed: ["chosen.txt"] });
  await expect(access(join(root, "chosen.txt"))).rejects.toThrow();
  expect(await readFile(join(root, "keep.txt"), "utf8")).toBe("keep");
  await service.handle("git.stage", { paths: ["keep.txt"] });
  await expect(service.handle("git.clean", { paths: ["keep.txt"], confirm: true })).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  // Both requests arrive together: clean must follow unstage in the writer queue.
  const [, cleaned] = await Promise.all([service.handle("git.unstage", { paths: ["keep.txt"] }), service.handle("git.clean", { paths: ["keep.txt"], confirm: true })]);
  expect(cleaned).toEqual({ removed: ["keep.txt"] });
});

it("refuses escaped, tracked, directory and unconfirmed clean requests before deleting anything", async () => {
  const { directory, root, scope } = await repositoryFixture(); const service = new GitService(scope);
  await writeFile(join(root, "chosen.txt"), "new");
  await writeFile(join(directory, "outside.txt"), "outside");
  await mkdir(join(root, "nested")); await writeFile(join(root, "nested", "file"), "nested");
  await symlink(directory, join(root, "escape"));
  for (const path of ["../outside.txt", "escape/outside.txt", ".git/config", "readme.txt", "nested"])
    await expect(service.handle("git.clean", { paths: ["chosen.txt", path], confirm: true })).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  for (const params of [{ paths: ["chosen.txt"] }, { confirm: true }, { paths: [], confirm: true }])
    await expect(service.handle("git.clean", params)).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  expect(await readFile(join(root, "chosen.txt"), "utf8")).toBe("new");
  expect(await readFile(join(root, "readme.txt"), "utf8")).toBe("initial\n");
  expect(await readFile(join(directory, "outside.txt"), "utf8")).toBe("outside");
});

it("treats metacharacters as literal filenames during scoped clean", async () => {
  const { root, scope } = await repositoryFixture(); const service = new GitService(scope);
  await writeFile(join(root, "*.txt"), "literal"); await writeFile(join(root, "keep.txt"), "keep");
  expect(await service.handle("git.clean", { paths: ["*.txt"], confirm: true })).toEqual({ removed: ["*.txt"] });
  expect(await readFile(join(root, "keep.txt"), "utf8")).toBe("keep");
});

it("refuses a commit of Git LFS files when this VM has no LFS clean filter, and allows it when it does", async () => {
  const { root, scope, git } = await repositoryFixture(); const service = new GitService(scope);
  // Simulate a Cloud Computer without git-lfs even where the host configures it.
  for (const key of ["clean", "smudge", "process"]) await git("config", `filter.lfs.${key}`, "");
  await git("config", "filter.lfs.required", "false");
  await writeFile(join(root, ".gitattributes"), "assets/model.bin filter=lfs diff=lfs merge=lfs -text\n");
  await mkdir(join(root, "assets"));
  await writeFile(join(root, "assets", "model.bin"), "binary payload\n");
  await service.handle("git.stage", { paths: [".gitattributes", "assets/model.bin"] });
  const before = await git("rev-parse", "HEAD");
  await expect(service.handle("git.commit", { message: "add model" })).rejects.toMatchObject({
    code: "VALIDATION_FAILED", message: expect.stringMatching(/Git LFS/),
  });
  expect(await git("rev-parse", "HEAD")).toBe(before);
  await git("config", "filter.lfs.clean", "cat");
  await expect(service.handle("git.commit", { message: "add model" })).resolves.toMatchObject({ sha: expect.stringMatching(/^[a-f0-9]{40}$/) });
});

it("gives agents the Changes view's All comparison as text, including untracked files, bounded", async () => {
  const { root, scope, git } = await repositoryFixture(); const service = new GitService(scope);
  await writeFile(join(root, "committed.txt"), "one\n"); await git("add", "."); await git("commit", "-m", "work");
  await writeFile(join(root, "readme.txt"), "initial\nworking\n"); await writeFile(join(root, "untracked.txt"), "new\n");
  const all = await service.agentDiff({});
  expect(all.truncated).toBe(false);
  for (const text of ["+one", "+working", "untracked.txt", "+new"]) expect(all.text).toContain(text);
  const stat = await service.agentDiff({ stat: true });
  expect(stat.text.split("\n").filter(Boolean).sort()).toEqual(["A committed.txt +1 -0", "A untracked.txt (untracked)", "M readme.txt +1 -0"]);
  const one = await service.agentDiff({ file: "readme.txt" });
  expect(one.text).toContain("+working"); expect(one.text).not.toContain("committed.txt");
  expect((await service.agentDiff({ file: "untracked.txt" })).text).toContain("+new");
  await expect(service.agentDiff({ file: "../outside" })).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  await writeFile(join(root, "huge.txt"), "x".repeat(200) + "\n".repeat(1) + Array.from({ length: 5000 }, (_, i) => `line ${i} ${"y".repeat(80)}`).join("\n"));
  const bounded = await service.agentDiff({}, { maxBytes: 64 * 1024 });
  expect(bounded.truncated).toBe(true);
  expect(Buffer.byteLength(bounded.text)).toBeLessThanOrEqual(64 * 1024);
});

it("lists the changed files instead of an empty diff when the tracked patch is too large for Git's buffer", async () => {
  const { root, scope, git } = await repositoryFixture(); const service = new GitService(scope);
  await writeFile(join(root, "big.txt"), "seed\n"); await git("add", "."); await git("commit", "-m", "base big");
  await writeFile(join(root, "big.txt"), Array.from({ length: 2000 }, (_, i) => `changed line ${i}`).join("\n"));
  await writeFile(join(root, "readme.txt"), "initial\nsmall edit\n"); await writeFile(join(root, "new.txt"), "new\n");
  const result = await service.agentDiff({}, { gitBytes: 4 * 1024 });
  expect(result.truncated).toBe(true);
  expect(result.text).toContain("A big.txt +2000 -0");
  expect(result.text).toContain("M readme.txt +1 -0");
  expect(result.text).toContain("A new.txt (untracked)");
  expect(result.text).toContain("Ask for one file at a time");
  expect(result.text).not.toContain("+changed line");
});

it("explains a continued branch's push that another clone got to first, and pushes after a pull", async () => {
  const { directory, git, scope } = await repositoryFixture();
  const bare = join(directory, "remote.git"), other = join(directory, "other");
  await git("init", "--bare", "--initial-branch=main", bare);
  await git("remote", "add", "origin", bare);
  await git("switch", "-c", "feature/topic");
  await git("push", "-u", "origin", "main", "feature/topic");
  // Another workspace's VM holds the same branch and pushes first.
  const run = commandRunner(directory), elsewhere = (...args: string[]) => commandRunner(other)("git", args);
  await run("git", ["clone", "--branch", "feature/topic", bare, other]);
  await elsewhere("-c", "user.name=Other", "-c", "user.email=other@example.invalid", "commit", "--allow-empty", "-m", "theirs");
  await elsewhere("push");
  await git("commit", "--allow-empty", "-m", "mine");
  const continued = new GitService(new WorkspaceScope({ ...scope.workspace, branch: "feature/topic", baseBranch: "main", sourceExisting: true }));
  await expect(continued.handle("git.push", {})).rejects.toMatchObject({
    code: "GIT_COMMAND_FAILED", message: "Someone else pushed to feature/topic. Pull their changes, then push again.",
  });
  // The refusal refreshes the tracking ref, so status reports the new commit and Pull is offered at once.
  expect(await git("rev-list", "--count", "HEAD..origin/feature/topic")).toBe("1");
  await expect(continued.handle("git.pull", { strategy: "rebase" })).resolves.toMatchObject({ applied: true });
  await expect(continued.handle("git.push", {})).resolves.toMatchObject({ remoteRef: "origin/feature/topic", ahead: 0, behind: 0 });
});

it("pushes and pulls a branch that shares its name with a tag", async () => {
  const { directory, git, scope } = await repositoryFixture();
  const bare = join(directory, "remote.git"), other = join(directory, "other");
  await git("init", "--bare", "--initial-branch=main", bare);
  await git("remote", "add", "origin", bare);
  await git("switch", "-c", "release/1");
  await git("push", "-u", "origin", "main", "refs/heads/release/1:refs/heads/release/1");
  await git("tag", "release/1"); await git("push", "origin", "refs/tags/release/1");
  const service = new GitService(new WorkspaceScope({ ...scope.workspace, branch: "release/1", baseBranch: "main", sourceExisting: true }));
  await git("commit", "--allow-empty", "-m", "mine");
  await expect(service.handle("git.push", {})).resolves.toMatchObject({ remoteRef: "origin/release/1", ahead: 0, behind: 0 });
  const run = commandRunner(directory), elsewhere = (...args: string[]) => commandRunner(other)("git", args);
  await run("git", ["clone", "--branch", "release/1", bare, other]);
  await elsewhere("-c", "user.name=Other", "-c", "user.email=other@example.invalid", "commit", "--allow-empty", "-m", "theirs");
  await elsewhere("push", "origin", "refs/heads/release/1:refs/heads/release/1");
  const theirs = (await elsewhere("rev-parse", "HEAD")).stdout.trim();
  await expect(service.handle("git.pull", { strategy: "merge" })).resolves.toMatchObject({ applied: true });
  expect(await git("rev-parse", "HEAD")).toBe(theirs);
});

it.each([
  [undefined, 1],
  ["branch.topic.rebase=false", 2],
  ["pull.rebase=false", 2],
] as const)("pulls without a strategy by following Git's %s setting", async (setting, parents) => {
  const { directory, git, scope } = await repositoryFixture();
  const bare = join(directory, "remote.git"), other = join(directory, "other");
  await git("init", "--bare", "--initial-branch=main", bare);
  await git("remote", "add", "origin", bare);
  await git("switch", "-c", "topic");
  await git("push", "-u", "origin", "main", "topic");
  const service = new GitService(new WorkspaceScope({ ...scope.workspace, branch: "topic", baseBranch: "main", sourceExisting: true }));
  const run = commandRunner(directory), elsewhere = (...args: string[]) => commandRunner(other)("git", args);
  await run("git", ["clone", "--branch", "topic", bare, other]);
  await elsewhere("-c", "user.name=Other", "-c", "user.email=other@example.invalid", "commit", "--allow-empty", "-m", "theirs");
  await elsewhere("push", "origin", "topic");
  await git("commit", "--allow-empty", "-m", "mine");
  if (setting) { const [key, value] = setting.split("="); await git("config", key!, value!); }
  await expect(service.handle("git.pull", { autoStash: true })).resolves.toMatchObject({ applied: true, conflicts: [] });
  expect((await git("rev-list", "--parents", "-n", "1", "HEAD")).split(" ")).toHaveLength(parents + 1);
});

it("pushes a branch to the destination its remote's push mapping names", async () => {
  const { directory, git, scope } = await repositoryFixture();
  const bare = join(directory, "remote.git");
  await git("init", "--bare", "--initial-branch=main", bare);
  await git("remote", "add", "origin", bare);
  await git("push", "origin", "main");
  await git("switch", "-c", "topic");
  await git("config", "remote.origin.push", "refs/heads/topic:refs/heads/integration/topic");
  await git("commit", "--allow-empty", "-m", "mapped");
  const head = await git("rev-parse", "HEAD");
  await new GitService(scope).handle("git.push", {});
  const remote = (...args: string[]) => commandRunner(bare)("git", args);
  expect((await remote("rev-parse", "refs/heads/integration/topic")).stdout.trim()).toBe(head);
  await expect(remote("rev-parse", "--verify", "--quiet", "refs/heads/topic")).rejects.toThrow();
});

it("protects an intent-to-add rename source on discard", async () => {
  const fixture = await repositoryFixture();
  const { root, git } = fixture;
  await git("mv", "readme.txt", "renamed.txt");
  await writeFile(join(root, "readme.txt"), "keep");
  await git("add", "-N", "readme.txt");
  await expectRefusedDiscard(fixture, ["readme.txt", "renamed.txt"]);
  expect(await readFile(join(root, "readme.txt"), "utf8")).toBe("keep");
});

it.each(["untracked", "staged", "index only", "intent to add", "ignored", "symlink"])("protects a parent before discard (%s)", async kind => {
  const fixture = await repositoryFixture();
  const { root, git, directory } = fixture;
  const parent = join(root, "d");
  await mkdir(parent);
  await writeFile(join(parent, "b"), "base");
  await git("add", "d");
  await git("commit", "-m", "base");
  await rm(parent, { recursive: true });
  if (kind === "symlink") await symlink(directory, parent);
  else await writeFile(parent, "keep");
  if (kind === "ignored") await writeFile(join(root, ".git/info/exclude"), "/d\n");
  if (kind === "staged" || kind === "index only") await git("add", "d");
  if (kind === "intent to add") await git("add", "-N", "d");
  if (kind === "index only" || kind === "intent to add") await rm(parent);
  const index = join(root, ".git/index");
  const before = await readFile(index);
  await expect(new GitService(fixture.scope).handle("git.discard", { paths: ["readme.txt", "d/b"] })).rejects.toMatchObject({
    code: "GIT_STATE_CHANGED", message: "Discarding could delete other files.",
  });
  expect(await readFile(index)).toEqual(before);
  if (kind === "symlink") expect(await readlink(parent)).toBe(directory);
  else if (kind !== "index only" && kind !== "intent to add") expect(await readFile(parent, "utf8")).toBe("keep");
});
