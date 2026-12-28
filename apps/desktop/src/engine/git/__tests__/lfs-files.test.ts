// The files that Git LFS keeps elsewhere, fetched and put in place without Git's filters for anything else.
import { chmod, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeGitCredentialBrokerForTesting } from "../credential-broker";
import * as gitCommands from "../git-exec";
import { fetchLfsFiles, lfsFilesSettled, lfsFileState, lfsLimits, usesLfs } from "../lfs-files";
import { hasGitLfs, lfsRepository, lfsServer, picture, sleep } from "./lfs-server";

vi.mock("../../agents/adapters/shared/login-shell-path", () => ({ getLoginShellPath: async () => "" }));
const { runGit } = gitCommands;

describe.skipIf(!hasGitLfs)("Git LFS files", () => {
  let server: Awaited<ReturnType<typeof lfsServer>>, at: Awaited<ReturnType<typeof lfsRepository>>, root: string;
  const open = async (rules?: Record<string, string>) => {
    at = await lfsRepository(server.url, rules);
    root = at.ours;
    vi.stubEnv("HOME", at.home);
    vi.stubEnv("XDG_CONFIG_HOME", path.join(at.home, "xdg"));
  };
  beforeEach(async () => { server = await lfsServer(); });
  afterEach(async () => {
    server.at.delay = 0;
    await lfsFilesSettled(root);
    await closeGitCredentialBrokerForTesting();
    vi.unstubAllEnvs();
    await server.close();
    await at.remove();
  });
  /** What a pull does: files written by a Git without filters, and then the step. */
  const pull = async () => {
    const since = Date.now();
    await runGit(root, ["fetch", "-q", "origin"]);
    await runGit(root, ["reset", "-q", "--hard", "origin/main"]);
    fetchLfsFiles(root, { since, left: true });
  };
  const file = (name: string) => readFile(path.join(root, name));
  const isReal = async (name: string, content: Buffer) => (await file(name)).equals(content);
  const isStandIn = async (name: string) => (await file(name)).toString().startsWith("version https://git-lfs");
  const listed = async () => (await runGit(root, ["status", "--porcelain", "-z"], { readOnly: true })).stdout;
  const staged = async () => (await runGit(root, ["diff", "--cached", "--name-only"], { readOnly: true })).stdout;

  it("gets files with any name, also by a rule in a subfolder, with one request", async () => {
    await open({ ".gitattributes": "*.png filter=lfs -text\n", "art/.gitattributes": "*.bin filter=lfs -text\n" });
    const names = ["a, b.png", "[x]*.png", "über.png", ":(top)c.png", "art/deep/d.bin", "e'\"f.png", ...Array.from({ length: 20 }, (_, index) => `many/${index}.png`)];
    const files = Object.fromEntries(names.map(name => [name, picture()]));
    await at.publish({ ...files, "plain.bin": "plain\n" });
    server.at.batches = 0;
    await pull();
    await lfsFilesSettled(root);
    for (const name of names) expect(await isReal(name, files[name]!), name).toBe(true);
    expect(server.at.batches).toBe(1);
    expect([await listed(), await staged()]).toEqual(["", ""]);
    // Also for a Git that has Git LFS, and in a later second.
    await sleep(1_100);
    expect(await at.git(root, ...at.lfs, "status", "--porcelain")).toBe("");
    expect(await listed()).toBe("");
    expect((await readdir(path.join(root, ".git"))).filter(name => name.includes("zeros-lfs"))).toEqual([]);
  }, 30_000);

  it("gives up on a server that never answers, but not on a slow one", async () => {
    await open();
    const quiet = lfsLimits.quietMs, slow = picture();
    lfsLimits.quietMs = 1_500;
    try {
      await at.publish({ "slow.png": slow });
      server.at.trickle = 4_000;
      await pull();
      await lfsFilesSettled(root);
      expect(await isReal("slow.png", slow)).toBe(true);
      await at.publish({ "silent.png": picture() });
      server.at.delay = 30_000;
      const start = Date.now();
      await pull();
      await lfsFilesSettled(root);
      expect(Date.now() - start).toBeLessThan(8_000);
      expect(await isStandIn("silent.png")).toBe(true);
    } finally { lfsLimits.quietMs = quiet; }
  }, 25_000);

  it("puts files in place while a conflict waits", async () => {
    await open();
    const own = picture(), warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    await writeFile(path.join(root, "readme.md"), "ours\n");
    await at.git(root, "commit", "-qam", "ours");
    await at.publish({ "own.png": own, "readme.md": "theirs\n" });
    const since = Date.now();
    await runGit(root, ["fetch", "-q", "origin"]);
    await expect(runGit(root, ["merge", "origin/main"])).rejects.toThrow();
    fetchLfsFiles(root, { since });
    await lfsFilesSettled(root);
    expect(await isReal("own.png", own)).toBe(true);
    expect(await listed()).toBe("A  own.png\0UU readme.md\0");
    expect(warned).not.toHaveBeenCalled();
    warned.mockRestore();
  }, 30_000);

  it("never replaces what someone wrote during the download", async () => {
    await open();
    const kept = picture(), other = picture();
    await at.publish({ "written.png": picture(), "deleted.png": picture(), "linked.png": picture(), "other.png": other });
    server.at.delay = 700;
    await pull();
    await vi.waitFor(() => expect(server.at.downloads).toBeGreaterThan(0), { timeout: 5_000 });
    await writeFile(path.join(root, "written.png"), kept);
    await rm(path.join(root, "deleted.png"));
    await rm(path.join(root, "linked.png"));
    await symlink("readme.md", path.join(root, "linked.png"));
    await lfsFilesSettled(root);
    expect(await isReal("written.png", kept)).toBe(true);
    await expect(stat(path.join(root, "deleted.png"))).rejects.toThrow();
    expect((await file("linked.png")).toString()).toBe("one\n");
    expect(await isReal("other.png", other)).toBe(true);
    expect((await listed()).split("\0").filter(Boolean).sort()).toEqual([" D deleted.png", " M written.png", " T linked.png"]);
    expect(await staged()).toBe("");
  }, 30_000);

  it("lets the next pull run during a slow download, and ends with the newest picture", async () => {
    await open();
    const old = picture(), other = picture(), newest = picture();
    await at.publish({ "a.png": old, "b.png": other });
    server.at.delay = 1_500;
    await pull();
    await vi.waitFor(() => expect(server.at.downloads).toBeGreaterThan(0), { timeout: 5_000 });
    await at.publish({ "a.png": newest });
    const from = Date.now();
    await pull();
    expect(Date.now() - from).toBeLessThan(1_000);
    expect(await isStandIn("a.png")).toBe(true);
    // One step at a time: the second has not asked for anything yet.
    expect(server.at.downloads).toBeLessThanOrEqual(2);
    await lfsFilesSettled(root);
    expect(await isReal("a.png", newest)).toBe(true);
    expect(await isReal("b.png", other)).toBe(true);
    expect(await listed()).toBe("");
  }, 30_000);

  it("gets what is left with the next pull, also after a restart", async () => {
    await open();
    const first = picture(), second = picture();
    await at.publish({ "a.png": first });
    server.at.down = 503;
    await pull();
    await lfsFilesSettled(root);
    expect(await isStandIn("a.png")).toBe(true);
    expect(await listed()).toBe("");
    // An operation in between keeps the note.
    fetchLfsFiles(root, { since: Date.now() + 10_000 });
    await lfsFilesSettled(root);
    // As left by a Zeros that is gone.
    const old = path.join(root, ".git", "zeros-lfs-999999999-old");
    await mkdir(old);
    server.at.down = 0;
    vi.resetModules();
    const { fetchLfsFiles: again, lfsFilesSettled: settled } = await import("../lfs-files");
    const since = Date.now() + 10_000;
    again(root, { since, left: true });
    await settled(root);
    expect(await isReal("a.png", first)).toBe(true);
    expect((await readdir(path.join(root, ".git"))).filter(name => name.includes("zeros-lfs"))).toEqual([]);
    await at.publish({ "b.png": second });
    await pull();
    await lfsFilesSettled(root);
    expect(await isReal("b.png", second)).toBe(true);
  }, 30_000);

  it("gets the others when the server lacks one", async () => {
    await open();
    const files = Object.fromEntries(Array.from({ length: 9 }, (_, index) => [`${index}.png`, picture()]));
    await at.publish(files);
    const lost = /sha256:(\w+)/.exec((await at.git(at.theirs, "show", "HEAD:4.png")))![1]!;
    server.at.missing.add(lost);
    await pull();
    await lfsFilesSettled(root);
    for (const [name, content] of Object.entries(files)) expect(name === "4.png" ? await isStandIn(name) : await isReal(name, content), name).toBe(true);
    expect(await listed()).toBe("");
  }, 30_000);

  it("gets the files of both sides of a conflict and settles nothing there", async () => {
    await open();
    await at.publish({ "a.png": picture() });
    await runGit(root, ["pull", "-q", "--ff-only", "origin", "main"]);
    const theirs = picture();
    await at.publish({ "a.png": theirs, "b.png": theirs });
    await writeFile(path.join(root, "a.png"), "ours\n");
    await at.git(root, "commit", "-q", "-am", "ours");
    const since = Date.now();
    await runGit(root, ["pull", "-q", "--no-rebase", "origin", "main"], { treatAsExpected: ["conflict"], env: { GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.test" } });
    await runGit(root, ["checkout", "--theirs", "--", "a.png"]);
    const before = await listed();
    fetchLfsFiles(root, { since });
    await lfsFilesSettled(root);
    expect([await isReal("a.png", theirs), await isReal("b.png", theirs)]).toEqual([true, true]);
    expect(await listed()).toBe(before);
    expect(before).toContain("a.png");
  }, 30_000);

  it("signs in as the person's own Git does", async () => {
    await open();
    const own = picture();
    await at.publish({ "a.png": own });
    await writeFile(path.join(at.home, ".gitconfig"), `[credential "${new URL(server.url).origin}"]\n\thelper = "!f() { echo username=me; echo password=secret; }; f"\n`);
    server.at.signIn = "me:secret";
    server.at.seen.length = 0;
    await pull();
    await lfsFilesSettled(root);
    expect(await isReal("a.png", own)).toBe(true);
    expect(new Set(server.at.seen)).toEqual(new Set(["", "me:secret"]));
  }, 30_000);

  it("runs no program that the repository names", async () => {
    await open();
    const own = picture(), mark = path.join(at.folder, "ran"), planted = path.join(at.folder, "planted");
    await writeFile(planted, `#!/bin/sh\necho "$0 $*" >> '${mark}'\nexit 1\n`);
    await chmod(planted, 0o755);
    await at.publish({ "a.png": own });
    for (const [key, value] of Object.entries({ "filter.lfs.process": planted, "filter.lfs.smudge": planted, "lfs.standalonetransferagent": "own", "lfs.customtransfer.own.path": planted,
      "lfs.customtransfer.basic.path": planted, "lfs.extension.own.smudge": planted, "lfs.extension.own.clean": planted, "core.fsmonitor": planted, "core.hooksPath": at.folder,
      [`lfs.${server.url}.standalonetransferagent`]: "own" })) await at.git(root, "config", key, value);
    await pull();
    await lfsFilesSettled(root);
    expect(await isReal("a.png", own)).toBe(true);
    await expect(stat(mark)).rejects.toThrow();
  }, 30_000);

  it("starts no process after an operation in a repository without Git LFS", async () => {
    await open({ ".gitattributes": "*.md text\n" });
    expect(await usesLfs(root)).toBe(false);
    await runGit(root, ["fetch", "-q", "origin"]);
    const calls = [vi.spyOn(gitCommands, "runGit"), vi.spyOn(gitCommands, "runGitRead"), vi.spyOn(gitCommands, "runFile")];
    try {
      await at.publish({ "more/new.md": "new\n" });
      await at.git(root, "pull", "-q", "--ff-only");
      for (const left of [false, true]) {
        fetchLfsFiles(root, { since: 0, left });
        await lfsFilesSettled(root);
      }
      expect(calls.flatMap(call => call.mock.calls)).toEqual([]);
    } finally { for (const call of calls) call.mockRestore(); }
    // A new rule in any folder counts from the next operation on.
    const own = picture();
    await at.publish({ "more/deep/.gitattributes": "*.png filter=lfs -text\n" });
    await at.publish({ "more/deep/a.png": own });
    await pull();
    await lfsFilesSettled(root);
    expect(await isReal("more/deep/a.png", own)).toBe(true);
    await at.publish({ "more/deep/.gitattributes": "*.png -text\n" });
    await runGit(root, ["pull", "-q", "--ff-only", "origin", "main"]);
    expect(await usesLfs(root)).toBe(false);
  }, 30_000);

  it("says what a picture waits for, and starts one download by itself", async () => {
    await open();
    const own = picture();
    await at.publish({ "a.png": own, "note.txt": "version https://git-lfs.github.com/spec/v1\noid sha256:0\nsize 1\n" });
    await runGit(root, ["pull", "-q", "--ff-only", "origin", "main"]);
    expect(await lfsFileState(root, "readme.md", false)).toBe("ready");
    expect(await lfsFileState(root, "note.txt", false)).toBe("ready");
    expect(await lfsFileState(root, "gone.png", false)).toBe("ready");
    const program = vi.spyOn(gitCommands, "engineLfsBinary").mockReturnValue(null);
    expect(await lfsFileState(root, "a.png", false)).toBe("missing");
    program.mockRestore();
    server.at.down = 503;
    expect(await lfsFileState(root, "a.png", false)).toBe("failed");
    const { batches } = server.at;
    expect(await lfsFileState(root, "a.png", false)).toBe("failed");
    expect(server.at.batches).toBe(batches);
    server.at.down = 0;
    server.at.delay = 5_500;
    expect(await lfsFileState(root, "a.png", true)).toBe("pending");
    expect(await lfsFileState(root, "a.png", false)).toBe("ready");
    expect(await isReal("a.png", own)).toBe(true);
    expect(await listed()).toBe("");
  }, 40_000);
});
