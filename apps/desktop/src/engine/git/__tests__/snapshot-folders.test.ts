import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import * as gitCommands from "../git-exec";
import { applyTurnSpanReset, snapshotWorkingTree, undoTurnReset } from "../turns-git";

const exec = promisify(execFile);
let root: string, copies = 0;
let lines: string[], errors: string[];

const git = async (...args: string[]) => (await exec("git", args, { cwd: root })).stdout.trim();
const put = async (file: string, content: string) => {
  await mkdir(path.dirname(path.join(root, file)), { recursive: true });
  await writeFile(path.join(root, file), content);
};
const read = (file: string) => readFile(path.join(root, file), "utf8").catch(() => null);
const choose = async (kind: string, ...folders: string[]) => {
  await (kind === "cone" ? git("sparse-checkout", "set", "--cone", ...folders)
    : git("sparse-checkout", "set", "--no-cone", "/*", ...["a", "b", "c"].filter((name) => !folders.includes(name)).map((name) => `!/${name}/`)));
};
const copy = async (opts: Partial<Parameters<typeof snapshotWorkingTree>[2]> = {}, ref = `refs/zeros/turns/chat/${copies++}`) => {
  let reused = false;
  const made = await snapshotWorkingTree(root, ref, { largeFiles: [], onTiming: (timings) => { reused = timings.reusedIndex; }, onError: (error) => { errors.push((error as Error).message); }, ...opts });
  const files: Record<string, string> = {};
  if (made) for (const file of (await git("ls-tree", "-r", "-z", "--name-only", made)).split("\0").filter(Boolean)) files[file] = await git("show", `${made}:${file}`);
  return { made, reused, files };
};
const committed = { "a/f": "a", "b/f": "b", "b/other": "other", "c/f": "c", "top.txt": "top" };

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "zeros-folders-"));
  await git("init", "-q", "-b", "main");
  for (const [key, value] of [["user.name", "Test"], ["user.email", "test@example.test"], ["core.attributesFile", path.join(root, ".git/none")], ["core.excludesFile", path.join(root, ".git/none")]])
    await git("config", key!, value!);
  for (const [file, content] of Object.entries(committed)) await put(file, `${content}\n`);
  await git("add", "-A");
  await git("commit", "-qm", "seed");
  lines = [];
  errors = [];
  vi.spyOn(console, "log").mockImplementation((line: string) => { lines.push(line); });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

describe.each(["cone", "no cone"])("Working folders with %s", (kind) => {
  it("remembers a copy, also after a commit, and keeps the hidden files", async () => {
    await choose(kind, "a");
    expect(existsSync(path.join(root, "b"))).toBe(false);
    expect(await copy()).toMatchObject({ reused: false, files: committed });
    await put("a/f", "edited\n");
    expect(await copy()).toMatchObject({ reused: true, files: { ...committed, "a/f": "edited" } });
    await git("commit", "-qam", "work");
    await rm(path.join(root, "top.txt"));
    const { "top.txt": _, ...left } = committed;
    const last = await copy();
    expect(last.reused).toBe(true);
    expect(last.files).toEqual({ ...left, "a/f": "edited" });
    expect(lines).toEqual([]);
  });

  it("reads everything once after other folders were chosen", async () => {
    await choose(kind, "a", "b");
    await copy();
    await choose(kind, "a");
    expect(await copy()).toMatchObject({ reused: false, files: committed });
    await choose(kind, "a", "c");
    expect(await copy()).toMatchObject({ reused: false, files: committed });
    expect(await copy()).toMatchObject({ reused: true, files: committed });
    expect(lines).toEqual([expect.stringContaining("because the choice of folders changed")]);
    await git("sparse-checkout", "disable");
    expect(await copy()).toMatchObject({ reused: false, files: committed });
  });

  it("takes what is on disk in a hidden folder and leaves the rest as committed", async () => {
    await choose(kind, "a");
    await put("b/f", "edited\n");
    await put("b/new", "new\n");
    await put("b/deep/new", "deep\n");
    await put("a/g", "beside\n");
    await put("fresh/file", "a new folder\n");
    const files = { ...committed, "b/f": "edited", "b/new": "new", "b/deep/new": "deep", "a/g": "beside", "fresh/file": "a new folder" };
    expect((await copy()).files).toEqual(files);
    expect(await copy()).toMatchObject({ reused: true, files });
    await rm(path.join(root, "b"), { recursive: true });
    await rm(path.join(root, "fresh"), { recursive: true });
    expect((await copy()).files).toEqual({ ...committed, "a/g": "beside" });
    expect(await git("status", "--porcelain")).toBe("?? a/g");
  });

  it("keeps a hidden file whose name isn't valid text", async () => {
    const name = Buffer.from([0x62, 0x2f, 0xff, 0x2e, 0x74, 0x78, 0x74]);
    const blob = await git("hash-object", "-w", "a/f");
    await gitCommands.runGit(root, ["update-index", "-z", "--index-info"], { input: Buffer.concat([Buffer.from(`100644 ${blob}\t`), name, Buffer.from([0])]) });
    await git("commit", "-qm", "odd name");
    await choose(kind, "a");
    await put("b/new", "new\n");
    const made = await snapshotWorkingTree(root, "refs/zeros/turns/chat/odd", { largeFiles: [] });
    const { bytes } = await gitCommands.runGit(root, ["ls-tree", "-r", "-z", "--name-only", made!], { binary: true });
    expect(bytes!.includes(name)).toBe(true);
    expect(bytes!.includes("b/new")).toBe(true);
  });

  it("keeps edited and private hidden files in an archive", async () => {
    await put(".gitignore", "*.secret\n");
    await git("add", ".gitignore");
    await git("commit", "-qm", "ignore");
    await choose(kind, "a");
    await put("b/f", "edited\n");
    await put("b/key.secret", "private\n");
    const { files } = await copy({ largeFiles: "keep", forceAddPaths: ["b/key.secret"] }, "refs/zeros/archive/work");
    expect(files).toEqual({ ...committed, ".gitignore": "*.secret", "b/f": "edited", "b/key.secret": "private" });
  });
});

it("copies hidden folders with a Git that can't add in them on request", async () => {
  await choose("cone", "a");
  await put("b/new", "new\n");
  const runGit = gitCommands.runGit;
  vi.spyOn(gitCommands, "runGit").mockImplementation(async (cwd, args, opts) => {
    if (args[0] !== "add") return runGit(cwd, args, opts);
    if (args.includes("--sparse")) throw new Error("error: unknown option `sparse'");
    return runGit(cwd, ["add", "--sparse", ...args.slice(1)], opts); // what such a Git does by itself
  });
  for (const ref of ["refs/zeros/archive/work", undefined, undefined])
    expect(await copy({ largeFiles: "keep", forceAddPaths: ["b/new"] }, ref)).toMatchObject({ reused: false, files: { "a/f": "a", "b/new": "new" } });
  expect(lines).toEqual([expect.stringContaining("this Git can't add files in hidden folders")]);
});

describe("other folders are chosen during a copy", () => {
  /** As Git does it: a folder's files go first, and the choice is written last. In between, the copy looks at the files. */
  const hideDuringCopies = (...choices: string[][]) => {
    const runGit = gitCommands.runGit;
    vi.spyOn(gitCommands, "runGit").mockImplementation(async (cwd, args, opts) => {
      const copying = args[0] === "add" && args[1] === "-A" && opts?.env?.GIT_INDEX_FILE?.includes("zeros-turns-index");
      const choice = copying ? choices.shift() : undefined;
      if (!choice) return runGit(cwd, args, opts);
      for (const folder of ["a", "b", "c"]) if (!choice.includes(folder)) await rm(path.join(root, folder), { recursive: true, force: true });
      const result = await runGit(cwd, args, opts);
      await choose("cone", ...choice);
      return result;
    });
  };

  it.each([true, false])("reads everything once more (remembered: %s)", async (remembered) => {
    await choose("cone", "a", "b");
    if (remembered) await copy();
    hideDuringCopies(["a"]);
    expect(await copy()).toMatchObject({ reused: false, files: committed });
    expect(errors).toEqual([]);
  });

  it("takes no copy when files keep disappearing", async () => {
    await choose("cone", "a", "b", "c");
    hideDuringCopies(["a", "b"], ["a"]);
    expect(await copy()).toMatchObject({ made: null });
    expect(errors).toEqual(["The choice of folders kept changing during the copy."]);
    vi.mocked(gitCommands.runGit).mockRestore();
    expect((await copy()).files).toEqual(committed);
  });

  it.each(["off", "on"])("reads everything once more when they are turned %s", async (turned) => {
    if (turned === "off") await choose("cone", "a");
    await copy();
    const runGit = gitCommands.runGit;
    let done = false;
    vi.spyOn(gitCommands, "runGit").mockImplementation(async (cwd, args, opts) => {
      const result = await runGit(cwd, args, opts);
      if (!done && args[0] === "add" && opts?.env?.GIT_INDEX_FILE?.includes("zeros-turns-index")) {
        done = true;
        await (turned === "off" ? git("sparse-checkout", "disable") : choose("cone", "a"));
      }
      return result;
    });
    expect(await copy()).toMatchObject({ reused: false, files: committed });
    expect(errors).toEqual([]);
  });

  it("still copies the second time when the same files stay away", async () => {
    await choose("cone", "a", "b");
    await rm(path.join(root, "a/f"));
    hideDuringCopies(["a", "b"], ["a", "b"]);
    const { "a/f": _, ...left } = committed;
    expect((await copy()).files).toEqual(left);
    expect(errors).toEqual([]);
  });

  it("takes no copy without the files while Git still holds its lock", async () => {
    await choose("cone", "a", "b");
    const lock = path.join(root, ".git/info/sparse-checkout.lock");
    // As when Git is slow: the files are gone, and the choice isn't written yet.
    await writeFile(lock, "");
    await rm(path.join(root, "b"), { recursive: true });
    expect(await copy()).toMatchObject({ made: null });
    expect(errors).toEqual(["The choice of folders kept changing during the copy."]);
    // It ends just after the second try has looked at the files.
    const runGit = gitCommands.runGit;
    let tries = 0;
    vi.spyOn(gitCommands, "runGit").mockImplementation(async (cwd, args, opts) => {
      const result = await runGit(cwd, args, opts);
      if (args[0] === "add" && args[1] === "-A" && opts?.env?.GIT_INDEX_FILE?.includes("zeros-turns-index") && ++tries === 2) { await rm(lock); await choose("cone", "a"); }
      return result;
    });
    expect(await copy()).toMatchObject({ made: null });
    vi.mocked(gitCommands.runGit).mockImplementation(runGit);
    expect(await copy()).toMatchObject({ files: committed });
  }, 20_000);

  it("waits for a lock whose time lies ahead", async () => {
    await choose("cone", "a", "b");
    const lock = path.join(root, ".git/info/sparse-checkout.lock"), ahead = new Date(Date.now() + 11 * 60_000);
    await writeFile(lock, "");
    await utimes(lock, ahead, ahead);
    await rm(path.join(root, "b"), { recursive: true });
    expect(await copy()).toMatchObject({ made: null });
  });

  it("isn't held up by a lock that was left behind", async () => {
    await choose("cone", "a");
    const lock = path.join(root, ".git/info/sparse-checkout.lock");
    await writeFile(lock, "");
    const start = Date.now();
    expect(await copy()).toMatchObject({ files: committed });
    expect(await copy()).toMatchObject({ reused: true, files: committed });
    await rm(path.join(root, "a/f"));
    const before = new Date(Date.now() - 11 * 60_000);
    await utimes(lock, before, before);
    const { "a/f": _, ...left } = committed;
    expect(await copy()).toMatchObject({ reused: true, files: left });
    expect(Date.now() - start).toBeLessThan(2_500);
    expect(errors).toEqual([]);
  });
});

describe("Undo in a hidden folder", () => {
  it.each([
    ["gives back a hidden file the person had edited", "b/f", "mine\n", "agent\n"],
    ["removes a new file of the agent", "b/new", null, "agent\n"],
    ["gives back a new file of the person that the agent changed", "b/new", "mine\n", "agent\n"],
    ["gives back a new file of the person that the agent deleted", "b/new", "mine\n", null],
  ])("%s", async (_name, file, person, agent) => {
    await choose("cone", "a");
    if (person) await put(file, person);
    const { made: pre } = await copy();
    await (agent ? put(file, agent) : rm(path.join(root, file)));
    const { made: post } = await copy({ preSnapshot: pre! });
    const reset = await applyTurnSpanReset(root, "chat", [{ paths: [file], preSnapshot: pre, postSnapshot: post }]);
    expect(await read(file)).toBe(person);
    for (const other of ["b/other", "c/f", ...(file === "b/f" ? [] : ["b/f"])]) expect(await read(other)).toBe(null);
    await undoTurnReset(root, reset.preResetSnapshot!, reset.undoPaths ?? [], reset.postResetSnapshot);
    expect(await read(file)).toBe(agent);
  });
});
