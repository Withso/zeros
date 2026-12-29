import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import * as gitCommands from "../git-exec";
import { prepareSnapshotIndex, snapshotLimits } from "../snapshot-index";
import { snapshotWorkingTree } from "../turns-git";

const exec = promisify(execFile);
const limits = { ...snapshotLimits };
let base: string, root: string, copies = 0;
let lines: string[];

const git = async (...args: string[]) => (await exec("git", args, { cwd: root })).stdout.trim();
const put = async (file: string, content: string) => {
  await mkdir(path.dirname(path.join(root, file)), { recursive: true });
  await writeFile(path.join(root, file), content);
};
const commit = async (message = "work") => { await git("add", "-A"); await git("commit", "-q", "--allow-empty", "-m", message); };
/** The next copy: how it was made, and whether it is the same as when plain Git commands read every file. */
const copy = async (at = root) => {
  let reused = false;
  const made = await snapshotWorkingTree(at, `refs/zeros/turns/chat/${copies++}`, { largeFiles: [], onTiming: (timings) => { reused = timings.reusedIndex; } });
  expect(made).toBeTruthy();
  const env = { GIT_INDEX_FILE: path.join(base, "full-read") };
  await rm(env.GIT_INDEX_FILE, { force: true });
  await gitCommands.runGit(at, ["read-tree", "HEAD"], { env });
  await gitCommands.runGit(at, ["add", "-A"], { env });
  const full = (await gitCommands.runGit(at, ["write-tree"], { env })).stdout.trim();
  expect((await gitCommands.runGit(at, ["rev-parse", `${made}^{tree}`])).stdout.trim()).toBe(full);
  return { reused, made: made! };
};
const reused = async () => (await copy()).reused;
const show = (made: string, file: string) => git("show", `${made}:${file}`);

const repository = async (folder: string) => {
  root = folder;
  await mkdir(root, { recursive: true });
  await git("init", "-q", "-b", "main");
  await identify();
};
const identify = async () => {
  for (const [key, value] of [["user.name", "Test"], ["user.email", "test@example.test"], ["core.attributesFile", path.join(base, "personal-attributes")], ["core.excludesFile", path.join(base, "personal-ignore")]])
    await git("config", key!, value!);
};

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), "zeros-reuse-"));
  await repository(path.join(base, "project"));
  await put("a.txt", "one\n");
  await put("src/b.txt", "two\r\n");
  await commit("seed");
  lines = [];
  vi.spyOn(console, "log").mockImplementation((line: string) => { lines.push(line); });
});
afterEach(async () => {
  vi.restoreAllMocks();
  Object.assign(snapshotLimits, limits);
  await rm(base, { recursive: true, force: true });
});

describe("after a commit", () => {
  it("reads only what changed after a commit, an amended one, a branch switch and a reset", async () => {
    expect(await reused()).toBe(false);
    await put("a.txt", "three\n");
    await put("new/c.txt", "new\n");
    await commit();
    expect(await reused()).toBe(true);
    await put("a.txt", "four\n");
    await git("commit", "-qa", "--amend", "-m", "amended");
    expect(await reused()).toBe(true);
    await git("switch", "-qc", "side");
    await git("rm", "-q", "src/b.txt");
    await git("commit", "-qm", "less");
    expect(await reused()).toBe(true);
    await git("switch", "-q", "main");
    expect(await reused()).toBe(true);
    await git("reset", "-q", "--hard", "HEAD~1");
    expect(await reused()).toBe(true);
    expect(lines).toEqual([]);
  });

  it("sees an edit of the same length in the same second", async () => {
    for (let round = 0; round < 8; round++) {
      await put("a.txt", `edit ${round}\n`);
      await copy();
      const before = await stat(path.join(root, "a.txt"));
      await git("commit", "-qam", "work");
      await put("a.txt", `EDIT ${round}\n`);
      // The clock of a disk that counts whole seconds.
      const second = Math.floor(before.mtimeMs / 1_000);
      await utimes(path.join(root, "a.txt"), second, second);
      const { made, reused } = await copy();
      expect(reused).toBe(true);
      expect(await show(made, "a.txt")).toBe(`EDIT ${round}`);
    }
  });

  it("reads what changed just before a copy once more, because clocks differ", async () => {
    await put("a.txt", "new\n");
    const runGit = gitCommands.runGit, sizes: number[] = [];
    vi.spyOn(gitCommands, "runGit").mockImplementation(async (cwd, args, opts) => {
      if (args[0] === "add" && opts?.env?.GIT_INDEX_FILE?.includes("zeros-turns-index")) sizes.push(Number(/size: (\d+)/.exec((await runGit(cwd, ["ls-files", "--debug", "a.txt"], opts)).stdout)![1]));
      return runGit(cwd, args, opts);
    });
    for (const wait of [1_500, 0, 2_600, 0]) { await new Promise((resolve) => setTimeout(resolve, wait)); await copy(); }
    // Without its size Git reads a file again.
    expect(sizes).toEqual([0, 0, 0, 4]);
  });

  it.each([["and a commit", true], ["without a commit", false], ["in a list of version 4", true, "index.version=4"], ["in a SHA-256 repository", true, "sha256"]])(
    "sees an edit in the second of a copy that puts the old time back, %s", async (_name, commits, kind = "") => {
    if (kind === "sha256") {
      await rm(path.join(root, ".git"), { recursive: true });
      await git("init", "-q", "-b", "main", "--object-format=sha256");
      await identify();
      await commit();
    } else if (kind) await git("config", ...kind.split("="));
    const old = async (content: string) => { await put("a.txt", content); await utimes(path.join(root, "a.txt"), 1_600_000_000, 1_600_000_000); };
    for (let round = 0; round < (kind ? 1 : 2); round++) {
      // Early in a second, so that both edits and the copy fit into it.
      await new Promise((resolve) => setTimeout(resolve, 1_020 - Date.now() % 1_000));
      await old(`edit ${round}\n`);
      await copy();
      if (commits) await git("commit", "-qam", "work");
      await old(`EDIT ${round}\n`);
      const { made, reused } = await copy();
      expect(reused).toBe(true);
      expect(await show(made, "a.txt")).toBe(`EDIT ${round}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    await copy();
    expect(await reused()).toBe(true);
  });

  it.each([
    ["adds a rule in a folder that didn't exist", async () => { await put("fresh/deep/.gitattributes", "*.txt text\n"); await put("fresh/deep/c.txt", "c\r\n"); }, async () => {}],
    ["removes the last rule", async () => { await rm(path.join(root, ".gitattributes")); }, async () => { await put(".gitattributes", "*.txt -text\n"); }],
  ])("reads everything when a commit %s", async (_name, change, prepare) => {
    await prepare();
    await commit();
    await copy();
    expect(await reused()).toBe(true);
    await change();
    await commit();
    expect(await reused()).toBe(false);
    expect(await reused()).toBe(true);
  });

  it("reads everything when a switch brings rules that aren't on disk", async () => {
    await git("switch", "-qc", "side");
    await put("src/.gitattributes", "*.txt text\n");
    await commit();
    await git("switch", "-q", "main");
    await copy();
    await git("symbolic-ref", "HEAD", "refs/heads/side");
    expect(await reused()).toBe(false);
    // Which files a missing rule still counts for depends on the order in which Git reads them.
    expect(await reused()).toBe(false);
    expect(lines).toContain("[git] project: read every file for the Undo copy, because a commit changed the line-ending rules");
    expect(lines).toContain("[git] project: read every file for the Undo copy, because a committed rule file is missing on disk");
  });

  it("reads everything when the commit of the last copy is gone", async () => {
    await put("a.txt", "three\n");
    await commit();
    const last = await git("rev-parse", "HEAD");
    await copy();
    await git("commit", "-q", "--amend", "-m", "amended");
    await rm(path.join(root, ".git/objects", last.slice(0, 2), last.slice(2)));
    expect(await reused()).toBe(false);
    expect(lines).toEqual(["[git] project: read every file for the Undo copy, because the commit of the last copy can't be compared"]);
    expect(await reused()).toBe(true);
  });

  it.each([["a setting", () => git("config", "color.ui", "always")], ["a rule file", () => put(".git/info/attributes", "*.txt text\n")]])(
    "starts again when %s changes during a copy", async (_name, change) => {
    await copy();
    await commit();
    const runGit = gitCommands.runGit;
    let changed = false;
    vi.spyOn(gitCommands, "runGit").mockImplementation(async (cwd, args, opts) => {
      if (!changed && args[0] === "add" && opts?.env?.GIT_INDEX_FILE?.includes("zeros-turns-index")) { changed = true; await change(); }
      return runGit(cwd, args, opts);
    });
    expect(await reused()).toBe(false);
    expect(await reused()).toBe(true);
  });

  it("keeps a copy during which someone commits", async () => {
    await copy();
    const runGit = gitCommands.runGit;
    vi.spyOn(gitCommands, "runGit").mockImplementation(async (cwd, args, opts) => {
      if (args[0] === "add" && opts?.env?.GIT_INDEX_FILE?.includes("zeros-turns-index")) await git("commit", "-q", "--allow-empty", "-m", "meanwhile");
      return runGit(cwd, args, opts);
    });
    expect(await reused()).toBe(true);
    vi.mocked(gitCommands.runGit).mockImplementation(runGit);
    expect(await reused()).toBe(true);
  });
});

describe("Git settings", () => {
  it("ignores where branches are pushed to and who commits", async () => {
    await copy();
    for (const [key, value] of [["remote.origin.url", "https://example.test/project"], ["branch.main.remote", "origin"], ["branch.main.merge", "refs/heads/main"], ["user.name", "Other"], ["push.default", "current"], ["pull.rebase", "true"]])
      await git("config", key!, value!);
    expect(await reused()).toBe(true);
  });

  it.each([
    ["core.autocrlf", "input"], ["core.eol", "crlf"], ["core.safecrlf", "false"], ["core.fileMode", "false"], ["core.symlinks", "false"], ["core.ignoreCase", "true"],
    ["core.precomposeUnicode", "true"], ["filter.loud.clean", "tr a-z A-Z"], ["lfs.url", "https://example.test"], ["submodule.inner.ignore", "all"], ["a.setting", "nobody knows"],
  ])("reads everything once after %s changes", async (key, value) => {
    await copy();
    await git("config", key, value);
    expect(await reused()).toBe(false);
    expect(await reused()).toBe(true);
    expect(lines).toEqual(["[git] project: read every file for the Undo copy, because a Git setting changed"]);
  });

  it("sees a setting that comes with the branch", async () => {
    await writeFile(path.join(base, "side-settings"), "[core]\n\tautocrlf = input\n");
    await git("config", "includeIf.onbranch:side.path", path.join(base, "side-settings"));
    await copy();
    await git("switch", "-qc", "side");
    expect(await reused()).toBe(false);
  });

  it.each([["core.trustctime", "false"], ["core.trustctime", ""], ["core.trustctime", "00"], ["core.checkStat", "minimal"], ["core.ignoreStat", "true"], ["core.splitIndex", "true"], ["index.sparse", "true"], ["attr.tree", "HEAD"], ["core.attributesFile", ":(optional)~/rules"]])(
    "always reads everything with %s=%s", async (key, value) => {
      await git("config", key, value);
      const made = async () => {
        let again = true;
        expect(await snapshotWorkingTree(root, `refs/zeros/turns/chat/${copies++}`, { largeFiles: [], onTiming: (timings) => { again = timings.reusedIndex; } })).toBeTruthy();
        return again;
      };
      expect([await made(), await made(), await made()]).toEqual([false, false, false]);
      // Once for each reason, however many messages follow, and without the path.
      expect(lines).toHaveLength(1);
      expect(lines[0]).not.toContain(base);
    });
});

describe("rule files", () => {
  it.skipIf(process.platform === "darwin")("reads everything when the name of a committed folder isn't valid text", async () => {
    const folder = Buffer.concat([Buffer.from(`${root}/src/`), Buffer.from([0xe9, 0x74, 0xe9])]), inside = (file: string) => Buffer.concat([folder, Buffer.from(`/${file}`)]);
    await writeFile(path.join(root, ".git/info/exclude"), ".gitattributes\n");
    await mkdir(folder);
    await writeFile(inside("c.txt"), "c\r\n");
    await commit();
    await copy();
    await writeFile(inside(".gitattributes"), "*.txt text\n");
    expect(await reused()).toBe(false);
    expect(lines).toEqual(["[git] project: read every file for the Undo copy, because the name of a folder isn't valid text"]);
  });

  it("follows a link to a person's own rules and counts where it leads", async () => {
    const own = path.join(base, "personal-ignore");
    await writeFile(path.join(base, "first"), "*.log\n");
    await writeFile(path.join(base, "second"), "*.log\n");
    await symlink(path.join(base, "first"), own);
    await put("new.txt", "new\n");
    await copy();
    expect(await reused()).toBe(true);
    await writeFile(path.join(base, "first"), "new.txt\n");
    expect(await git("ls-tree", "--name-only", (await copy()).made)).not.toContain("new.txt");
    await rm(own);
    await symlink(path.join(base, "second"), own);
    expect(await git("ls-tree", "--name-only", (await copy()).made)).toContain("new.txt");
  });

  it.each([["a folder", () => mkdir(path.join(base, "target"))], ["a very large file", () => writeFile(path.join(base, "target"), "#".repeat(1024 * 1024 + 1))]])(
    "reads everything when the link leads to %s", async (_name, make) => {
      await make();
      await symlink(path.join(base, "target"), path.join(base, "personal-attributes"));
      await copy();
      expect(await reused()).toBe(false);
      expect(lines).toEqual(["[git] project: read every file for the Undo copy, because a rule file is very large or not a normal file"]);
    });
});

describe("what starting from the last copy must not hide", () => {
  it("stores CRLF again in a file that was committed with it", async () => {
    await put(".gitattributes", "*.txt text=auto\n");
    await git("add", ".gitattributes");
    await git("commit", "-qm", "rule");
    await copy();
    await put("src/b.txt", "changed\n");
    await copy();
    await put("src/b.txt", "changed again\r\n");
    const { made, reused } = await copy();
    expect(reused).toBe(true);
    expect((await exec("git", ["show", `${made}:src/b.txt`], { cwd: root })).stdout).toBe("changed again\r\n");
  });

  it.each([["core.symlinks", "a link"], ["core.fileMode", "a link in place of a program"]])("looks again at the kind of a file with %s=false that was %s", async (key) => {
    await put("tool.sh", "#!\n");
    await chmod(path.join(root, "tool.sh"), 0o755);
    await commit();
    await git("config", key, "false");
    for (const file of ["tool.sh", "fresh"]) {
      await rm(path.join(root, file), { force: true });
      await symlink("a.txt", path.join(root, file));
      await copy();
      await rm(path.join(root, file));
      await put(file, "an ordinary file\n");
      expect(await reused()).toBe(true);
    }
  });

  it("looks again at a folder that becomes a repository and at one that no longer is", async () => {
    await put("inner/file.txt", "inner\n");
    await copy();
    expect(await reused()).toBe(true);
    await git("init", "-q", "inner");
    await git("-C", "inner", "-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "-q", "--allow-empty", "-m", "inner");
    expect(await reused()).toBe(true);
    await rm(path.join(root, "inner/.git"), { recursive: true });
    expect(await show((await copy()).made, "inner/file.txt")).toBe("inner");
  });
});

// Most Macs have a disk that ignores case, so CI runs these on macOS too.
describe("names that differ only in case", () => {
  it("takes the new name of a new file", async () => {
    await put("draft.txt", "draft\n");
    await copy();
    await rename(path.join(root, "draft.txt"), path.join(root, "Draft.txt"));
    expect(await git("ls-tree", "--name-only", (await copy()).made)).toContain("Draft.txt");
  });

  it("reads everything when a commit renames a rule file that way", async () => {
    await put(".gitattributes", "*.txt -text\n");
    await commit();
    await copy();
    expect(await reused()).toBe(true);
    await git("mv", "-f", ".gitattributes", ".GitAttributes");
    await commit();
    expect(await reused()).toBe(false);
    expect(await reused()).toBe(true);
  });
});

describe("what is remembered", () => {
  it("covers a project with 5,000 folders and reads everything above the limit", async () => {
    await Promise.all(Array.from({ length: 5_000 }, (_, index) => put(`many/${index % 50}/${index}/file.txt`, `${index}\n`)));
    await commit();
    await copy();
    expect(await reused()).toBe(true);
    snapshotLimits.folders = 5_000;
    expect(await reused()).toBe(false);
    expect(lines).toEqual(["[git] project: read every file for the Undo copy, because the project has too many folders"]);
  }, 60_000);

  it("counts only the folders that still exist, and still copies when new ones pass the limit", async () => {
    for (let index = 0; index < 10; index++) await put(`many/${index}/file.txt`, `${index}\n`);
    await commit();
    snapshotLimits.folders = 20;
    await copy();
    await git("mv", "many", "other");
    await commit();
    await copy();
    expect(await reused()).toBe(true);
    for (let index = 0; index < 10; index++) await put(`more/${index}/file.txt`, `${index}\n`);
    expect(await reused()).toBe(false);
    expect(lines).toEqual(["[git] project: read every file for the Undo copy, because the project has too many folders"]);
  });

  it("reads everything when the list is over its limit", async () => {
    snapshotLimits.indexBytes = 100;
    await copy();
    expect(await reused()).toBe(false);
    expect(lines).toEqual(["[git] project: read every file for the Undo copy, because the project has too many files"]);
  });

  it("drops the checkout with the oldest copy first, also while that one is being copied", async () => {
    const first = root, second = path.join(base, "second"), third = path.join(base, "third");
    for (const folder of [first, second, third]) {
      await repository(folder);
      await Promise.all(Array.from({ length: 200 }, (_, index) => put(`file-with-a-long-name-${index}.txt`, `${index}\n`)));
      await commit();
    }
    root = first;
    await copy(first);
    // Beside a list of 200 files the names of the few folders hardly count.
    const list = (await stat(path.join(first, ".git/index"))).size;
    snapshotLimits.cacheBytes = 0;
    await copy(second);
    expect((await copy(second)).reused).toBe(false);
    snapshotLimits.cacheBytes = 2.5 * list;
    await copy(first);
    await copy(second);
    const runGit = gitCommands.runGit;
    let dropped = false;
    vi.spyOn(gitCommands, "runGit").mockImplementation(async (cwd, args, opts) => {
      if (!dropped && args[0] === "read-tree" && args[1] === "--reset" && cwd === first) {
        dropped = true;
        snapshotLimits.cacheBytes = 1.5 * list;
        expect(await snapshotWorkingTree(third, "refs/zeros/turns/chat/third", { largeFiles: [] })).toBeTruthy();
        snapshotLimits.cacheBytes = 2.5 * list;
      }
      return runGit(cwd, args, opts);
    });
    await put("a.txt", "edited during the change\n");
    const { made, reused: again } = await copy(first);
    expect(again).toBe(true);
    expect(await show(made, "a.txt")).toBe("edited during the change");
    expect((await copy(second)).reused).toBe(false);
    expect(lines).toContain("[git] second: read every file for the Undo copy, because other projects needed the memory");
  });

  it("does not take anything over from a last copy when told not to", async () => {
    await copy();
    const scratch = path.join(root, ".git/scratch"), gitDir = path.join(root, ".git");
    const listing = Promise.resolve({ tracked: ["a.txt", "src/b.txt"], others: [] });
    expect((await prepareSnapshotIndex(root, gitDir, scratch, {}, listing, true)).reused).toBe(false);
    expect(existsSync(scratch)).toBe(false);
    expect((await prepareSnapshotIndex(root, gitDir, scratch, {}, listing)).reused).toBe(true);
  });
});
