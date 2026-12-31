// What a person has set for Git's list, and files that Git LFS keeps elsewhere, come through its refresh as they were.
import fs from "node:fs";
import { readdir, readFile, stat, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as gitCommands from "../git-exec";
import { checkout, git, indexOf, leftovers, refresh, repoRoot, run, sameSecond, untrusted, withoutChangeTime, workdir } from "./index-refresh-checkout";
import { hasGitLfs, lfsRepository, lfsServer, picture } from "./lfs-server";

vi.mock("../../agents/adapters/shared/login-shell-path", () => ({ getLoginShellPath: async () => "" }));

describe("a person's own Git settings", () => {
  /** The version of the list and which of the parts it has that stand for a setting. */
  const form = async (folder: string) => {
    const bytes = await readFile(await indexOf(folder));
    return [bytes.readUInt32BE(4), ...["link", "UNTR", "FSMN", "sdir"].filter(name => bytes.includes(name))];
  };
  const set = (folder: string, ...pairs: string[]) => Promise.all(pairs.map(pair => pair.split("=") as [string, string]).map(([key, value]) => git(folder, "config", key, value)));

  it("untracked cache and version 4 stay, and are not added either", async () => {
    const plain = await checkout("plain"), folder = await checkout("one");
    await set(folder, "core.untrackedCache=true", "index.version=4", "core.splitIndex=true");
    await git(folder, "-c", "core.splitIndex=false", "update-index", "--index-version", "4", "--untracked-cache");
    await sameSecond(folder);
    const plainBefore = await form(plain), before = await form(folder), flags = await git(folder, "ls-files", "-s", "-v");
    expect([plainBefore[0], plainBefore.includes("UNTR"), before[0], before.includes("UNTR")]).toEqual([2, false, 4, true]);
    await Promise.all([refresh(plain, "plain"), refresh(folder)]);
    expect([await form(plain), await form(folder), await git(folder, "ls-files", "-s", "-v")]).toEqual([plainBefore, before, flags]);
    expect([await untrusted(plain), await untrusted(folder), await leftovers()]).toEqual([0, 0, []]);
  });

  it.each([[], ["--sparse-index"]])("Working folders stay as they are %s", async (...option) => {
    const folder = await checkout();
    await git(folder, "sparse-checkout", "set", "--cone", ...option, "src");
    await sameSecond(folder);
    const before = await form(folder), flags = await git(folder, "ls-files", "-s", "-v");
    await refresh(folder);
    expect([await form(folder), await git(folder, "ls-files", "-s", "-v"), fs.existsSync(path.join(folder, "docs"))]).toEqual([before, flags, false]);
    expect([await untrusted(folder), await git(folder, "status", "--porcelain")]).toEqual([0, ""]);
  });

  it("a list in parts and one with a file watcher are left alone", async () => {
    const split = await checkout("split"), watched = await checkout("watched"), hook = path.join(workdir, "hook");
    await git(split, "update-index", "--split-index");
    await writeFile(hook, "#!/bin/sh\nprintf 'now\\0/\\0'\n", { mode: 0o755 });
    await git(repoRoot, "config", "core.fsmonitor", hook);
    await run("git", ["update-index", "--fsmonitor"], { cwd: watched });
    await run("git", ["status"], { cwd: watched });
    const lists = () => Promise.all([split, watched].map(async folder => (await readFile(await indexOf(folder))).toString("latin1")));
    const before = await lists();
    expect([(await form(split)).includes("link"), (await form(watched)).includes("FSMN")]).toEqual([true, true]);
    await Promise.all([refresh(split, "split"), refresh(watched, "watched")]);
    expect(await lists()).toEqual(before);
  });

  it.each(["", "group", "0640"])("the list gets the rights that Git gives it with core.sharedRepository=%s", async shared => {
    const before = process.umask(0o022);
    try {
      if (shared) await git(repoRoot, "config", "core.sharedRepository", shared);
      const [folder, theirs] = [await checkout(), await checkout("theirs")];
      await git(theirs, "update-index", "--force-write-index");
      await refresh(folder);
      const [ours, expected] = await Promise.all([folder, theirs].map(async at => stat(await indexOf(at))));
      expect([ours!.mode.toString(8), ours!.uid, ours!.gid]).toEqual([expected!.mode.toString(8), expected!.uid, expected!.gid]);
      expect(await untrusted(folder)).toBe(0);
    } finally { process.umask(before); }
  });

  it.each(["core.trustctime=false", "core.trustctime=", "core.trustctime=00", "core.checkStat=minimal"])("%s: the list is left alone, as nothing would show an edit whose old time was put back", async setting => {
    const folder = await checkout(), file = path.join(folder, "src/1.txt"), index = await indexOf(folder), { atime, mtime } = await stat(file);
    await set(folder, setting);
    const before = (await stat(index)).mtimeMs;
    await refresh(folder);
    await writeFile(file, "two 1\n");
    await utimes(file, atime, mtime);
    expect([(await stat(index)).mtimeMs === before, await git(folder, "status", "--porcelain")]).toEqual([true, " M src/1.txt\n"]);
  });

  it("a checkout that was made outside Zeros gets no part of a file watcher", async () => {
    const folder = path.join(workdir, "outside");
    await run("git", ["worktree", "add", "-q", "-b", "outside", folder], { cwd: repoRoot });
    await sameSecond(folder);
    const before = await form(folder);
    await refresh(folder);
    expect([await untrusted(folder), await form(folder), before.includes("FSMN")]).toEqual([0, before, false]);
  });

  it("an old Git, and one that names no version, are left out", async () => {
    const folder = await checkout(), real = gitCommands.runFile;
    for (const version of ["git version 2.29.3", "something else"]) {
      const spy = vi.spyOn(gitCommands, "runFile").mockImplementation(async (command, args, options) =>
        args[0] === "--version" ? { stdout: version, stderr: "" } : real(command, args, options));
      await refresh(folder);
      spy.mockRestore();
      expect(await untrusted(folder), version).toBeGreaterThan(0);
    }
    await refresh(folder);
    expect(await untrusted(folder)).toBe(0);
  });

  it("a clock that differs by more than two seconds leaves the list alone", async () => {
    const folder = await checkout(), index = await indexOf(folder), ahead = new Date(Math.floor(Date.now() / 1000) * 1000 + 60_000);
    await utimes(index, ahead, ahead);
    await refresh(folder);
    expect((await stat(index)).mtimeMs).toBe(ahead.getTime());
    await sameSecond(folder);
    const real = Date.now;
    vi.spyOn(Date, "now").mockImplementation(() => real() + 10_000);
    await refresh(folder);
    vi.restoreAllMocks();
    expect([await untrusted(folder) > 0, await leftovers()]).toEqual([true, []]);
  });
});

describe.skipIf(!hasGitLfs)("files that Git LFS keeps elsewhere", () => {
  it("a stand-in stays one, a real file is trusted, and an edit is still one", async () => {
    const server = await lfsServer(), at = await lfsRepository(server.url);
    vi.stubEnv("HOME", at.home);
    vi.stubEnv("XDG_CONFIG_HOME", path.join(at.home, "xdg"));
    try {
      await at.publish({ "a.png": picture(), "b.png": picture(), "c.png": picture() });
      await at.git(at.ours, "pull", "-q");
      const real = (name: string, folder = at.theirs) => readFile(path.join(folder, name));
      for (const name of ["a.png", "b.png"]) await writeFile(path.join(at.ours, name), await real(name));
      await at.git(at.ours, ...at.lfs, "add", "a.png", "b.png");
      const edited = await real("b.png");
      edited[100]! ^= 1;
      await git(at.ours, "update-index", "--force-write-index");
      await sameSecond(at.ours);
      const { mtime } = await stat(path.join(at.ours, ".git/index"));
      await writeFile(path.join(at.ours, "b.png"), edited);
      await utimes(path.join(at.ours, "b.png"), mtime, mtime);
      await withoutChangeTime(at.ours);
      const looks = () => Promise.all([at.git(at.ours, ...at.lfs, "status", "--porcelain"), gitCommands.runGitRead(at.ours, ["status", "--porcelain"]).then(result => result.stdout.trim())]);
      await refresh(at.ours);
      expect(await looks()).toEqual(["M b.png", "M b.png"]);
      expect((await real("c.png", at.ours)).toString()).toContain("git-lfs");
      // The real content comes later, and isn't taken for the stand-in that Git knows.
      await writeFile(path.join(at.ours, "c.png"), (await real("c.png")).subarray(1));
      expect((await looks()).map(look => look.includes("c.png"))).toEqual([true, true]);
      expect((await readdir(path.join(at.ours, ".git"))).filter(name => /zeros-|lock/.test(name))).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      await server.close();
      await at.remove();
    }
  }, 30_000);
});
