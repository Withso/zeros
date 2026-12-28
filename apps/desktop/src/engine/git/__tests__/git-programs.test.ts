import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runGit, runGitRead } from "../git-exec";
import * as programs from "../git-programs";
import { snapshotWorkingTree } from "../turns-git";

const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const user = ["-c", "user.name=T", "-c", "user.email=t@example.com"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", [...user, "-c", "protocol.file.allow=always", ...args], { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
let root: string, repo: string, marker: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "zeros-programs-")));
  marker = path.join(root, "applied");
  for (const name of ["inner", "library", "repo"]) {
    const directory = path.join(root, name);
    mkdirSync(directory);
    git(directory, "init", "-q", "-b", "main");
    writeFileSync(path.join(directory, "file"), "one\n");
    git(directory, "add", "file");
    if (name === "library") git(directory, "submodule", "--quiet", "add", path.join(root, "inner"), "deep");
    if (name === "repo") git(directory, "submodule", "--quiet", "add", path.join(root, "library"), "sub");
    git(directory, "commit", "-q", "-m", "first");
  }
  repo = path.join(root, "repo");
  git(repo, "submodule", "--quiet", "update", "--init", "--recursive");
  git(repo, "branch", "other");
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

/** Its Git data moves into the checkout, with settings of its own that must not apply. */
function ownData() {
  const sub = path.join(repo, "sub"), data = path.join(sub, ".git");
  rmSync(data);
  cpSync(path.join(repo, ".git", "modules", "sub"), data, { recursive: true });
  git(repo, "config", "--file", path.join(data, "config"), "--unset", "core.worktree");
  git(repo, "config", "--file", path.join(data, "config"), "filter.own.clean", `touch '${marker}'; cat`);
  writeFileSync(path.join(sub, ".gitattributes"), "file filter=own\n");
  writeFileSync(path.join(sub, "file"), "two\n");
  utimesSync(path.join(sub, "file"), 1, 1);
}
const status = async (cwd = repo) => (await runGitRead(cwd, ["status", "--porcelain=v1"])).stdout;

describe.skipIf(process.platform === "win32")("Git and submodules", () => {
  it.each(["the repository", "a linked worktree"])("shows changes in a fetched submodule as Git itself does, in %s", async where => {
    let cwd = repo;
    if (where === "a linked worktree") {
      cwd = path.join(root, "linked");
      git(repo, "worktree", "add", "-q", cwd, "other");
      git(cwd, "submodule", "--quiet", "update", "--init", "--recursive");
    }
    const same = async (expected: string) => {
      expect(await status(cwd)).toBe(expected);
      expect(git(cwd, "status", "--porcelain=v1")).toBe(expected);
      for (const args of [["status", "--porcelain=v2"], ["diff"], ["diff", "--name-status", "HEAD"]])
        expect((await runGitRead(cwd, args)).stdout).toBe(git(cwd, ...args));
    };
    await same("");
    appendFileSync(path.join(cwd, "sub", "file"), "more\n");
    await same(" M sub\n");
    git(path.join(cwd, "sub"), "checkout", "-q", "file");
    writeFileSync(path.join(cwd, "sub", "new"), "new\n");
    await same(" M sub\n");
    rmSync(path.join(cwd, "sub", "new"));
    appendFileSync(path.join(cwd, "sub", "deep", "file"), "more\n");
    await same(" M sub\n");
    git(path.join(cwd, "sub", "deep"), "checkout", "-q", "file");
    git(path.join(cwd, "sub"), "commit", "-q", "--allow-empty", "-m", "second");
    await same(" M sub\n");
  });

  it("lets Git start its own helpers in the checkout, as for a push over HTTPS", async () => {
    // Nothing listens there: what counts is that Git's helper runs and says so.
    await expect(runGit(repo, ["ls-remote", "http://127.0.0.1:9/none.git"])).rejects.toMatchObject({ context: { stderr: expect.stringContaining("127.0.0.1") } });
    git(repo, "remote", "add", "copy", path.join(root, "copy.git"));
    git(root, "init", "-q", "--bare", "copy.git");
    await runGit(repo, ["push", "-q", "copy", "main"]);
    await runGit(repo, ["fetch", "-q", "copy"]);
  });

  it("starts each of Git's programs where it is, so that it finds the settings that came with it", async () => {
    const folder = vi.spyOn(programs, "gitProgramFolder");
    await status();
    const own = realpathSync(git(repo, "--exec-path").trim()), made = (await folder.mock.results[0]!.value)!;
    // Git puts it into the PATH of what it starts, and not every script can take a space there.
    expect(path.dirname(path.dirname(made))).toBe(path.join(realpathSync(homedir()), ".zeros-run"));
    expect(readdirSync(made).sort()).toEqual([...new Set([...readdirSync(own), "git"])].sort());
    expect(readFileSync(path.join(made, "git-remote-http"), "utf8")).toBe(`#!/bin/sh\nexec '${own}/git-remote-http' "$@"\n`);
    // Git's own scripts read this one in, so it can't be a starter.
    expect(realpathSync(path.join(made, "git-sh-setup"))).toBe(path.join(own, "git-sh-setup"));
  });

  it("works with a Git that is itself a script and needs the person's environment", async () => {
    const bin = path.join(root, "bin"), real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    mkdirSync(bin);
    writeFileSync(path.join(bin, "git"), '#!/bin/sh\nexec "${TEST_REAL_GIT:?}" "$@"\n', { mode: 0o755 });
    vi.stubEnv("TEST_REAL_GIT", real);
    vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH}`);
    const folder = vi.spyOn(programs, "gitProgramFolder");
    expect(await status()).toBe("");
    expect(await folder.mock.results[0]!.value).toMatch(/programs$/);
  });

  it.runIf(existsSync(process.cwd().toUpperCase()))("works with a path in another case where the file system takes one", async () => {
    const typed = path.join(path.dirname(root), path.basename(root).toUpperCase(), "repo");
    appendFileSync(path.join(repo, "sub", "file"), "more\n");
    expect(await status(typed)).toBe(" M sub\n");
    await expect(runGit(typed, ["ls-remote", "http://127.0.0.1:9/none.git"])).rejects.toMatchObject({ context: { stderr: expect.stringContaining("127.0.0.1") } });
  });

  it("works with a submodule that was never fetched", async () => {
    git(repo, "submodule", "--quiet", "deinit", "--all", "--force");
    expect(readdirSync(path.join(repo, "sub"))).toEqual([]);
    expect(await status()).toBe("");
    await runGit(repo, ["add", "-A"]);
    expect(await status()).toBe("");
  });

  it("keeps the settings of a submodule's own Git data out of every command", async () => {
    ownData();
    git(repo, "status");
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);
    appendFileSync(path.join(repo, "file"), "more\n");
    expect(await status()).toBe(" M file\n");
    for (const args of [["diff", "--name-only"], ["diff", "HEAD", "--name-only"], ["add", "-A"], ["reset", "-q"], ["stash", "create"],
      [...user, "stash", "push"], [...user, "stash", "pop"], ["checkout", "other"], ["checkout", "main"], [...user, "commit", "-q", "-m", "all", "-a"],
      ["checkout", "other"], [...user, "commit", "-q", "--allow-empty", "-m", "on other"], [...user, "merge", "--no-ff", "main", "-m", "merged"]]) {
      await runGit(repo, args);
      expect(existsSync(marker), args.join(" ")).toBe(false);
    }
    await expect(runGit(repo, [...user, "commit", "-m", "nothing"])).rejects.toThrow();
    appendFileSync(path.join(repo, "file"), "again\n");
    expect(await snapshotWorkingTree(repo, "refs/zeros/test", { largeFiles: [] })).toMatch(/^[0-9a-f]{40}$/);
    expect(existsSync(marker)).toBe(false);
    // A new commit in it still shows.
    git(path.join(repo, "sub"), "-c", "filter.own.clean=", "commit", "-q", "--allow-empty", "-m", "second");
    rmSync(marker, { force: true });
    expect(await status()).toContain(" M sub\n");
    expect(existsSync(marker)).toBe(false);
  });
});

// Windows never has a program folder, so this is its only way.
describe("Git and submodules without a program folder", () => {
  it("runs fewer commands beside such a submodule where Git has no program folder", async () => {
    vi.spyOn(programs, "gitProgramFolder").mockResolvedValue(null);
    appendFileSync(path.join(repo, "sub", "file"), "more\n");
    expect(await status()).toBe(" M sub\n");
    await runGit(repo, ["add", "-A"]);
    git(path.join(repo, "sub"), "checkout", "-q", "file");
    ownData();
    appendFileSync(path.join(repo, "file"), "more\n");
    expect(await status()).toBe(" M file\n");
    expect((await runGitRead(repo, ["diff", "--name-only"])).stdout).toBe("file\n");
    await expect(runGit(repo, ["add", "-A"])).rejects.toThrow("a Git folder of its own");
    // Commands that don't look into a submodule go on.
    for (const args of [["worktree", "list"], ["log", "-1", "-p"], ["branch", "new"], ["reset", "-q"], ["restore", "--", "file"]]) await runGit(repo, args);
    expect((await runGitRead(repo, ["rev-parse", "HEAD"])).stdout).toMatch(/^[0-9a-f]{40}\n$/);
    expect(existsSync(marker)).toBe(false);
  });

  it("shows a submodule's new commit as its number, whatever the repository's settings ask for", async () => {
    const sub = path.join(repo, "sub"), numbers = () => git(repo, "rev-parse", "HEAD~1:sub", "HEAD:sub").trim().split("\n");
    git(repo, "config", "diff.submodule", "diff");
    ownData();
    git(repo, "config", "--file", path.join(sub, ".git", "config"), "diff.own.command", `touch '${marker}'`);
    writeFileSync(path.join(sub, ".gitattributes"), "file diff=own\n");
    git(sub, "add", ".");
    git(sub, "commit", "-q", "-m", "second");
    git(repo, "add", "sub");
    git(repo, "commit", "-q", "-m", "names it");
    git(repo, "show");
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);
    const seen = [];
    for (const folder of [undefined, null]) {
      if (folder === null) vi.spyOn(programs, "gitProgramFolder").mockResolvedValue(null);
      for (const args of [["show"], ["log", "-1", "-p"], ["diff", "HEAD~1", "HEAD"]]) seen.push((await runGitRead(repo, args)).stdout);
    }
    for (const text of seen) for (const number of numbers()) expect(text).toContain(`Subproject commit ${number}`);
    expect(existsSync(marker)).toBe(false);
  });

  it.skipIf(process.platform === "win32")("passes by a pipe where a .git would be", async () => {
    const folder = path.join(repo, "folder"), pipe = path.join(folder, ".git");
    mkdirSync(folder);
    execFileSync("mkfifo", [pipe]);
    // Whoever reads it waits for this, and then finds nothing.
    execFileSync("sh", ["-c", `(sleep 3; timeout 1 sh -c ": > '${pipe}'") > /dev/null 2>&1 &`]);
    const started = performance.now();
    expect(programs.checkoutOf(folder)?.root).toBe(repo);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it.skipIf(process.platform === "win32")("runs Git beside such a pipe without waiting for it", async () => {
    const folder = path.join(repo, "folder"), pipe = path.join(folder, ".git");
    mkdirSync(folder);
    expect(await status(folder)).toBe("");
    execFileSync("mkfifo", [pipe]);
    execFileSync("sh", ["-c", `(sleep 8; timeout 1 sh -c ": > '${pipe}'") > /dev/null 2>&1 &`]);
    const started = performance.now(), answer = await status(folder).catch((error: { context?: { stderr?: string } }) => error.context?.stderr ?? String(error));
    // Git 2.56 refuses it, older ones pass it by.
    expect(answer).toMatch(/^$|not a regular file/);
    expect(performance.now() - started).toBeLessThan(6_000);
  });

  it("works from a folder of the checkout", async () => {
    const folder = path.join(repo, "folder");
    mkdirSync(folder);
    ownData();
    expect(await status(folder)).toBe("");
    vi.spyOn(programs, "gitProgramFolder").mockResolvedValue(null);
    await expect(runGit(folder, ["add", "-A"])).rejects.toThrow("a Git folder of its own");
    expect(existsSync(marker)).toBe(false);
  });
});
