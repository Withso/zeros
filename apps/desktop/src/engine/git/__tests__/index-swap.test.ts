// A renewed copy of Git's list takes the list's place under Git's own lock, and what a killed Zeros left behind goes at the next start.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearLeftIndexFolders, createIndexFolder, readIndex, removeIndexFolder, swapIndex } from "../index-swap";

let common: string, index: string;
const lock = () => `${index}.lock`;
const text = (file: string) => readFile(file, "utf8").catch(() => null);
const patched = <K extends "linkSync" | "renameSync" | "rmSync" | "statSync">(name: K, by: (real: (typeof fs)[K]) => unknown) => {
  const real = fs[name], change = (to: unknown) => { (fs as unknown as Record<string, unknown>)[name] = to; syncBuiltinESMExports(); };
  change(by(real));
  return () => change(real);
};
let restore: Array<() => void> = [];

beforeEach(async () => {
  common = await mkdtemp(path.join(tmpdir(), "zeros-index-swap-"));
  index = path.join(common, "worktrees", "one", "index");
  await mkdir(path.dirname(index), { recursive: true });
  await writeFile(index, "before");
});
afterEach(async () => {
  for (const end of restore) end();
  restore = [];
  await rm(common, { recursive: true, force: true });
});

const renewed = async (content = "after") => {
  const folder = await createIndexFolder(common, "zeros-index-"), copy = path.join(folder, "index");
  await writeFile(copy, content);
  return { folder, copy };
};

describe("swapping Git's list", () => {
  it("puts the copy in place and keeps no second name for it", async () => {
    const { copy, folder } = await renewed();
    expect(swapIndex(index, await readIndex(index), copy)).toBe(true);
    expect([await text(index), await text(lock()), await text(copy)]).toEqual(["after", null, null]);
    expect((await stat(index)).nlink).toBe(1);
    await removeIndexFolder(folder);
    expect(await readdir(common)).toEqual(["worktrees"]);
  });

  it("leaves a list alone that changed since it was read", async () => {
    const before = await readIndex(index), { copy } = await renewed();
    await writeFile(`${index}.new`, "staged");
    await fs.promises.rename(`${index}.new`, index);
    expect(swapIndex(index, before, copy)).toBe(false);
    expect([await text(index), await text(lock()), await text(copy)]).toEqual(["staged", null, "after"]);
  });

  it("leaves a list alone that another Git replaced just before the lock was there", async () => {
    const before = await readIndex(index), { copy } = await renewed();
    restore.push(patched("linkSync", real => (from: string, to: string) => {
      fs.writeFileSync(`${index}.new`, "staged");
      fs.renameSync(`${index}.new`, index);
      real(from, to);
    }));
    expect(swapIndex(index, before, copy)).toBe(false);
    expect([await text(index), await text(lock()), await text(copy)]).toEqual(["staged", null, "after"]);
  });

  it("compares the content under the lock where a disk keeps only whole seconds", async () => {
    // There a file that Git made in the same second can have the same number and the same times.
    restore.push(patched("statSync", real => (file: string, options: { bigint: true }) => {
      const info = real(file, options) as fs.BigIntStats;
      return Object.assign(info, { ino: 7n, mtimeNs: 5_000_000_000n, ctimeNs: 5_000_000_000n });
    }));
    const read = await readIndex(index), stat = fs.statSync(index, { bigint: true });
    const { copy } = await renewed();
    restore.push(patched("linkSync", real => (from: string, to: string) => {
      fs.writeFileSync(index, "staged");
      real(from, to);
    }));
    expect(swapIndex(index, { ...read, stat }, copy)).toBe(false);
    expect([await text(index), await text(lock())]).toEqual(["staged", null]);
  });

  it("never touches another command's lock", async () => {
    const before = await readIndex(index), { copy } = await renewed();
    await writeFile(lock(), "theirs");
    expect(swapIndex(index, before, copy)).toBe(false);
    expect([await text(index), await text(lock())]).toEqual(["before", "theirs"]);
  });

  it("leaves the list alone where a disk has no hard links, unless the caller can't do without", async () => {
    restore.push(patched("linkSync", () => () => { throw Object.assign(new Error("not supported"), { code: "ENOTSUP" }); }));
    const { copy } = await renewed();
    expect(swapIndex(index, await readIndex(index), copy)).toBe(false);
    expect([await text(index), await text(lock())]).toEqual(["before", null]);
    expect(swapIndex(index, await readIndex(index), copy, { withoutLinks: true })).toBe(true);
    expect([await text(index), await text(lock()), await text(copy)]).toEqual(["after", null, null]);
  });
});

describe("what a Zeros that is gone left behind", () => {
  const modules = pathToFileURL(path.resolve(__dirname, "../index-swap.ts")).href;
  /** Runs the real swap in a process of its own that is killed at the moment when it has the lock. */
  const killedWithLock = (prefix = "zeros-index-") => {
    const program = `
      import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module"; import path from "node:path";
      const swap = await import(${JSON.stringify(modules)});
      const folder = await swap.createIndexFolder(${JSON.stringify(common)}, ${JSON.stringify(prefix)}), copy = path.join(folder, "index");
      fs.writeFileSync(copy, "after");
      const before = await swap.readIndex(${JSON.stringify(index)});
      fs.renameSync = () => process.kill(process.pid, "SIGKILL");
      syncBuiltinESMExports();
      swap.swapIndex(${JSON.stringify(index)}, before, copy);`;
    const ended = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", program], { encoding: "utf8" });
    expect([ended.signal, ended.stderr]).toEqual(["SIGKILL", ""]);
  };

  it.each(["zeros-index-", "zeros-lfs-"])("removes the lock and the copy in a %s folder", async prefix => {
    killedWithLock(prefix);
    expect(await text(lock())).toBe("after");
    await clearLeftIndexFolders(common);
    expect([await text(index), await text(lock()), await readdir(common)]).toEqual(["before", null, ["worktrees"]]);
  });

  it("finds the lock of a repository's own checkout too", async () => {
    index = path.join(common, "index");
    await writeFile(index, "before");
    killedWithLock();
    await clearLeftIndexFolders(common);
    expect([await text(index), (await readdir(common)).sort()]).toEqual(["before", ["index", "worktrees"]]);
  });

  it("keeps a lock that somebody else made since", async () => {
    killedWithLock();
    await rm(lock());
    await writeFile(lock(), "after");
    await clearLeftIndexFolders(common);
    expect([await text(lock()), await readdir(common)]).toEqual(["after", ["worktrees"]]);
  });

  it("removes a copy without a lock, and one that is in place already", async () => {
    killedWithLock();
    await fs.promises.rename(lock(), index);
    await clearLeftIndexFolders(common);
    expect([await text(index), await text(lock()), await readdir(common)]).toEqual(["after", null, ["worktrees"]]);
  });

  it("never removes what another Zeros on this computer uses, until that one is gone", async () => {
    const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const gone = new Promise(resolve => other.once("exit", resolve));
    try {
      const { folder } = await renewed(), theirs = folder.replace(`-${process.pid}-`, `-${other.pid}-`);
      await fs.promises.rename(folder, theirs);
      await removeIndexFolder(folder);
      await fs.promises.link(path.join(theirs, "index"), lock());
      await clearLeftIndexFolders(common);
      expect([await text(lock()), await text(path.join(theirs, "index"))]).toEqual(["after", "after"]);
      other.kill("SIGKILL");
      await gone;
      await clearLeftIndexFolders(common);
      expect([await text(lock()), await readdir(common)]).toEqual([null, ["worktrees"]]);
    } finally { other.kill("SIGKILL"); }
  });

  /** The same clean-up in another Zeros. With `dies` that one is killed instead of removing the lock. */
  const another = (dies = false) => spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const { rmSync } = fs;
    fs.rmSync = (file, options) => ${dies} && file === ${JSON.stringify(lock())} ? process.kill(process.pid, "SIGKILL") : rmSync(file, options);
    syncBuiltinESMExports();
    const { clearLeftIndexFolders } = await import(${JSON.stringify(modules)});
    await clearLeftIndexFolders(${JSON.stringify(common)});`], { encoding: "utf8" });
  const left = async () => {
    const folder = path.join(common, "zeros-index-999999999-abcdef");
    await mkdir(folder);
    await writeFile(path.join(folder, "index"), "copy");
    await fs.promises.link(path.join(folder, "index"), lock());
  };

  it.each(["moves the copy", "removes the lock"])("two Zeros at once: another one cleans up just before the first %s, and somebody's Git then wants the lock", async when => {
    await left();
    let theirs: boolean | undefined;
    const meanwhile = () => {
      if (theirs !== undefined) return;
      const { status, stderr } = another();
      expect([status, stderr]).toEqual([0, ""]);
      try { fs.writeFileSync(lock(), "theirs", { flag: "wx" }); theirs = true; } catch { theirs = false; }
    };
    restore.push(patched("renameSync", real => (from: string, to: string) => { if (when === "moves the copy") meanwhile(); real(from, to); }),
      patched("rmSync", real => (file: string, options: fs.RmOptions) => { if (when === "removes the lock" && file === lock()) meanwhile(); real(file, options); }));
    await clearLeftIndexFolders(common);
    expect(theirs).toBeDefined();
    expect([await text(lock()), await readdir(common)]).toEqual([theirs ? "theirs" : null, ["worktrees"]]);
  });

  it.each([
    ["the lock", fs.promises, "lstat", lock],
    ["the lock, after the copy moved", fs, "lstatSync", lock],
    ["where the list is", fs.promises, "realpath", () => index],
    ["the workspaces", fs.promises, "readdir", () => path.join(common, "worktrees")],
  ] as const)("a read error at %s isn't taken for a missing lock: the proof whose lock it is stays for the next start", async (_what, owner, name, broken) => {
    await left();
    const real = (owner as Record<string, unknown>)[name] as (...args: unknown[]) => unknown, change = (to: unknown) => { (owner as Record<string, unknown>)[name] = to; syncBuiltinESMExports(); };
    let failed = 0;
    change((...args: unknown[]) => {
      if (args[0] !== broken()) return real(...args);
      failed++;
      const error = Object.assign(new Error("read error"), { code: "EIO" });
      if (name === "lstatSync") throw error;
      return Promise.reject(error);
    });
    try { await clearLeftIndexFolders(common); } finally { change(real); }
    expect([failed, await text(lock()), (await readdir(common)).some(entry => entry.startsWith("zeros-index-"))]).toEqual([1, "copy", true]);
    // Its own folder is this process's until it has quit.
    for (const entry of await readdir(common)) if (entry.startsWith(`zeros-index-${process.pid}-`)) await fs.promises.rename(path.join(common, entry), path.join(common, "zeros-index-999999998-abcdef"));
    expect(another().status).toBe(0);
    expect([await text(lock()), await readdir(common)]).toEqual([null, ["worktrees"]]);
  });

  it("a Zeros that dies while it cleans up leaves what the next one needs for it", async () => {
    await left();
    expect(another(true).signal).toBe("SIGKILL");
    expect([await text(lock()), (await readdir(common)).filter(name => name.startsWith("zeros-index-")).length > 0]).toEqual(["copy", true]);
    await clearLeftIndexFolders(common);
    expect([await text(lock()), await readdir(common)]).toEqual([null, ["worktrees"]]);
  });

  it("never removes what this Zeros uses, but does for an earlier one that had the same number", async () => {
    const { folder, copy } = await renewed();
    await clearLeftIndexFolders(common);
    expect(await text(copy)).toBe("after");
    const earlier = path.join(common, `${path.basename(folder).slice(0, -6)}Older1`);
    await mkdir(earlier);
    await clearLeftIndexFolders(common);
    expect((await readdir(common)).sort()).toEqual(["worktrees", path.basename(folder)].sort());
  });

  it("leaves a folder from another computer for a day, as its processes can't be seen from here", async () => {
    const here = createHash("sha256").update(hostname()).digest("hex").slice(0, 8), there = here === "00000000" ? "11111111" : "00000000";
    const folder = path.join(common, `zeros-index-999999999-${there}-abcdef`);
    await mkdir(folder);
    await clearLeftIndexFolders(common);
    expect(await readdir(common)).toContain(path.basename(folder));
    const old = new Date(Date.now() - 25 * 3_600_000);
    await utimes(folder, old, old);
    await clearLeftIndexFolders(common);
    expect(await readdir(common)).toEqual(["worktrees"]);
  });

  it("doesn't take a number for its owner that was given out again after the computer started", async () => {
    const { folder } = await renewed(), theirs = folder.replace(`-${process.pid}-`, "-1-");
    await fs.promises.rename(folder, theirs);
    await removeIndexFolder(folder);
    const old = new Date(Date.now() - 10 * 365 * 86_400_000);
    await utimes(theirs, old, old);
    await clearLeftIndexFolders(common);
    expect(await readdir(common)).toEqual(["worktrees"]);
  });
});
