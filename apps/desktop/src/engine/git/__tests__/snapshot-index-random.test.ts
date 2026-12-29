import { describe, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, chmod, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, truncate, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { mapBounded } from "../bounded-parallel";
import { runGit } from "../git-exec";
import { snapshotLimits } from "../snapshot-index";
import { snapshotWorkingTree } from "../turns-git";

/* Random work in a real repository. After each step the remembered copy has to be the same as one for which plain Git
 * commands read every file. To repeat a failure: ZEROS_COPY_SEED=<seed> ZEROS_COPY_RUNS=1. */
const RUNS = Number(process.env.ZEROS_COPY_RUNS ?? 6), FIRST = Number(process.env.ZEROS_COPY_SEED ?? 1);
const STEPS = Number(process.env.ZEROS_COPY_STEPS ?? 12);
const exec = promisify(execFile);
const FOLDERS = ["", "a", "a/deep", "b", "c", "c/deep"];
const RULES = ["* text=auto", "*.txt text eol=lf", "*.txt -text", "*.txt text=auto eol=crlf", "*.txt filter=loud", "*.txt working-tree-encoding=UTF-8 text", "[attr]mine text=auto\n*.txt mine"];

interface Counts { copies: number; reused: number; afterCommit: number; hidden: number; duringChange: number }

function random(seed: number) {
  let state = seed * 0x9e3779b9;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 2 ** 32;
  };
  return { chance: (part: number) => next() < part, below: (limit: number) => Math.floor(next() * limit), pick: <T>(items: readonly T[]) => items[Math.floor(next() * items.length)]! };
}

async function run(seed: number, counts: Counts): Promise<void> {
  const { chance, below, pick } = random(seed);
  const root = await mkdtemp(path.join(tmpdir(), `zeros-copy-${seed}-`)), at = (file: string) => path.join(root, file);
  const log: string[] = [];
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = async (...args: string[]) => (await exec("git", args, { cwd: root, env })).stdout;
  // A person's command may well fail, for example a switch with unsaved work in the way.
  const attempt = async (...args: string[]) => { log.push(`git ${args.join(" ")}`); await git(...args).catch(() => log.push("  (failed)")); };
  const put = async (file: string, content: string) => {
    log.push(`write ${file} ${JSON.stringify(content)}`);
    await mkdir(path.dirname(at(file)), { recursive: true });
    if ((await lstat(at(file)).catch(() => null))?.isSymbolicLink()) await rm(at(file));
    await writeFile(at(file), content);
  };
  const folders = seed % 3 === 1 ? "cone" : seed % 3 === 2 ? "no-cone" : null;
  // The full read below can't name such a file, so not together with hidden ones.
  const otherBytes = seed % 12 === 3 && process.platform !== "darwin", odd = Buffer.concat([Buffer.from(at("c/")), Buffer.from([0xe9])]);
  const choose = async (options: string[] = []) => {
    const kept = ["a", "b", "c"].filter(() => chance(0.6));
    await (folders === "cone" ? attempt(...options, "sparse-checkout", "set", "--cone", ...kept)
      : attempt(...options, "sparse-checkout", "set", "--no-cone", "/*", ...["a", "b", "c", "a/deep"].filter((name) => !kept.includes(name)).map((name) => `!/${name}/`)));
  };
  const files = async () => {
    const found: string[] = [];
    const walk = async (folder: string) => {
      for (const entry of await readdir(at(folder), { withFileTypes: true })) {
        const name = folder ? `${folder}/${entry.name}` : entry.name;
        if (entry.name === ".git" || entry.name.startsWith(".gita") || entry.name.startsWith("large") || name.includes("\uFFFD")) continue;
        if (entry.isDirectory()) await walk(name);
        else found.push(name);
      }
    };
    await walk("");
    return found.sort();
  };
  const text = () => { const end = pick(["\n", "\r\n"]); return Array.from({ length: 1 + below(4) }, () => `${pick(["one", "two", "six"])}${chance(0.1) ? "\n" : end}`).join(""); };
  const name = () => `${pick([...FOLDERS, "new", "new/deep"])}/${pick(["x", "y", "z", "skip"])}${below(3)}.${pick(["txt", "txt", "md", "log"])}`.replace(/^\//, "");
  let committed = false;

  /** A copy in the middle of something. Whether it is right shows in the next one. */
  const between = async () => { log.push("  (copy)"); await copy(false); if (chance(0.3)) { await attempt("commit", "-qam", "between"); committed = true; } };
  const actions: Array<() => Promise<unknown>> = [
    () => put(name(), text()), () => put(name(), text()), () => put(name(), text()),
    async () => { const file = pick(await files()); if (file && (await lstat(at(file))).isFile()) { log.push(`append ${file}`); await appendFile(at(file), text()); } },
    async () => { // the same length and the same moment, sometimes with the old time put back
      const file = pick(await files());
      if (!file || !(await lstat(at(file))).isFile()) return;
      const before = await lstat(at(file)), content = await readFile(at(file), "latin1");
      await put(file, content.replace(/one|two|six/g, () => pick(["one", "two", "six"])));
      if (chance(0.5)) await utimes(at(file), before.atime, before.mtime);
    },
    async () => { const file = pick(await files()); if (file) { log.push(`delete ${file}`); await rm(at(file)); } },
    async () => { const file = pick(await files()); if (file) { log.push(`chmod ${file}`); if ((await lstat(at(file))).isFile()) await chmod(at(file), chance(0.5) ? 0o755 : 0o644); } },
    async () => {
      const file = pick(await files()), to = name();
      if (!file || existsSync(at(to))) return;
      log.push(`rename ${file} ${to}`);
      await mkdir(path.dirname(at(to)), { recursive: true });
      await rename(at(file), at(to));
    },
    async () => { const file = name(); if (!existsSync(at(file))) { log.push(`link ${file}`); await mkdir(path.dirname(at(file)), { recursive: true }); await rm(at(file), { force: true }); await symlink(pick(["a", "nowhere", "../b"]), at(file)); } },
    async () => { await attempt("add", "-A"); await attempt("commit", "-qm", "work"); committed = true; },
    async () => { await attempt("add", "-A"); await attempt("commit", "-qm", "work"); committed = true; },
    async () => { await attempt("commit", "-qam", "work"); committed = true; },
    async () => { await attempt("add", "-A"); await attempt("commit", "-q", "--amend", "-m", "amended"); committed = true; },
    async () => { await attempt("switch", "-q", ...(chance(0.5) ? ["-f"] : []), pick(["main", "side"])); committed = true; },
    async () => { await attempt("reset", "-q", pick(["--hard", "--mixed", "--soft"]), pick(["HEAD", "HEAD~1"])); committed = true; },
    () => put(path.posix.join(pick([...FOLDERS, "new"]), ".gitattributes"), `${pick(RULES)}\n`),
    () => put(path.posix.join(pick([...FOLDERS, "new"]), ".gitattributes"), `${pick(RULES)}\n`),
    async () => { const file = path.posix.join(pick(FOLDERS), ".gitattributes"); log.push(`delete ${file}`); await rm(at(file), { force: true }); },
    async () => { // a rule that is only in the commit
      const file = path.posix.join(pick(FOLDERS), ".gitattributes");
      await put(file, `${pick(RULES)}\n`);
      await attempt("add", "-f", "--sparse", file); await attempt("commit", "-qm", "rule");
      log.push(`delete ${file}`); await rm(at(file)); committed = true;
    },
    () => put(path.posix.join(pick(FOLDERS), ".gitignore"), pick(["*.log\n", "skip*\n", "new/\n", ""])),
    () => put(`.git/${pick(["info/attributes", "info/exclude", "personal-rules"])}`, pick(["", "*.txt text=auto\n", "*.md -text\n"])),
    async () => { // an edit of the same length that puts the old time back
      const file = pick(["old.txt", "a/old.txt"]);
      for (const again of [false, true]) {
        await put(file, `${below(9)}\n`);
        await utimes(at(file), 1_600_000_000, 1_600_000_000);
        log.push("  (with its old time)");
        if (!again) await between();
      }
    },
    async () => { // a link that becomes an ordinary file
      const file = pick(["kind.txt", "a/kind.txt", "x0.txt"]);
      if (chance(0.7)) await attempt("config", pick(["core.symlinks", "core.fileMode"]), pick(["true", "false", "false"]));
      if (chance(0.3)) { await put(file, text()); await chmod(at(file), 0o755); await attempt("add", "-A"); await attempt("commit", "-qm", "a program"); }
      await mkdir(path.dirname(at(file)), { recursive: true });
      await rm(at(file), { force: true });
      log.push(`link ${file}`);
      await symlink("x0.txt", at(file));
      await between();
      await rm(at(file));
      await put(file, text());
    },
    () => attempt("config", "core.autocrlf", pick(["true", "input", "false"])),
    () => attempt("config", ...pick([["core.eol", "lf"], ["core.eol", "crlf"], ["core.attributesFile", ".git/no-rules"], ["core.attributesFile", ".git/personal-rules"], ["core.fileMode", "false"],
      ["core.fileMode", "true"], ["filter.loud.clean", "tr a-z A-Z"], ["anything.else", `${below(9)}`]])),
    () => attempt("config", pick(["branch.main.remote", "remote.origin.url", "branch.side.merge"]), pick(["origin", "elsewhere"])),
    async () => { // a folder that becomes a repository, or one that stops being it
      const folder = pick(["new", "new/deep", "c/deep"]);
      if (existsSync(at(`${folder}/.git`))) { log.push(`no longer a repository: ${folder}`); return rm(at(`${folder}/.git`), { recursive: true }); }
      if (!existsSync(at(folder))) return;
      log.push(`repository: ${folder}`);
      await exec("git", ["init", "-q"], { cwd: at(folder), env });
      await exec("git", ["-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "-q", "--allow-empty", "-m", "inner"], { cwd: at(folder), env });
    },
    async () => { const file = `${pick(["", "a/", "new/"])}large.bin`; log.push(`large ${file}`); await mkdir(path.dirname(at(file)), { recursive: true }); await writeFile(at(file), ""); await truncate(at(file), 50_000_001); },
    () => put(`.context/${pick(["note", "plan"])}.md`, text()),
    ...(folders ? [() => choose(), () => choose()] : []),
    ...(otherBytes ? [async () => { await between(); log.push("rule in a folder with other bytes"); await writeFile(Buffer.concat([odd, Buffer.from("/.gitattributes")]), `${pick(RULES)}\n`); }] : []),
  ];
  /** The work during a slow change of the folders. Git runs this hook when the files are gone and the choice isn't written yet. */
  const slowChange = async <T>(work: () => Promise<T>) => {
    const hooks = at(".git/slow-hooks"), lock = at(".git/info/sparse-checkout.lock"), wait = pick([0, 0.2, 0.8]);
    log.push(`folders change slowly, ${wait} s`);
    await mkdir(hooks, { recursive: true });
    await writeFile(path.join(hooks, "post-index-change"), `#!/bin/sh\nsleep ${wait}\n`, { mode: 0o755 });
    let done = false;
    const change = choose(["-c", `core.hooksPath=${hooks}`]).finally(() => { done = true; });
    while (!done && !existsSync(lock)) await new Promise((resolve) => setTimeout(resolve, 1));
    await new Promise((resolve) => setTimeout(resolve, below(30)));
    const made = await work();
    await change;
    return made;
  };

  /** The same copy by plain Git commands from an empty list, with the hidden files found by Git's own rule check.
   * `chosenFirst` takes the chosen folders before the others, with a list of that age: from an old one Git reads a file again. */
  const chosenFiles = async (tracked: string[]) => new Set((await runGit(root, ["sparse-checkout", "check-rules", "-z"], { input: `${tracked.join("\0")}\0` })).stdout.split("\0").filter(Boolean));
  const fullRead = async (archive: boolean, chosenFirst?: "old" | "new", chosenBefore?: Set<string>) => {
    const indexEnv = { GIT_INDEX_FILE: at(".git/full-read") }, names = (out: string) => out.split("\0").filter(Boolean);
    await rm(indexEnv.GIT_INDEX_FILE, { force: true });
    const g = async (args: string[], input?: string) => (await runGit(root, args, { env: indexEnv, input })).stdout;
    await g(["read-tree", "HEAD"]);
    if (folders) {
      const tracked = names(await g(["ls-files", "-z"])), chosen = await chosenFiles(tracked);
      const missing: string[] = [];
      for (const file of tracked) if ((!chosen.has(file) || chosenBefore?.has(file) === false) && !await lstat(at(file)).catch(() => null)) missing.push(file);
      if (missing.length) await g(["update-index", "--skip-worktree", "-z", "--stdin"], `${missing.join("\0")}\0`);
      counts.hidden += missing.length;
    }
    const own = names((await runGit(root, ["ls-files", "-z"])).stdout), left: string[] = [];
    for (const file of names((await runGit(root, ["ls-files", "--others", "--exclude-standard", "-z"])).stdout))
      if (!archive && !file.endsWith("/") && (await lstat(at(file))).size > 50_000_000) left.push(`:(exclude,literal)${file}`);
    // It ends with an error for a new file outside the chosen folders, after adding all the others.
    const age = () => { const time = chosenFirst === "old" ? 1 : Date.now() / 1_000 + 60; return utimes(indexEnv.GIT_INDEX_FILE, time, time); };
    if (chosenFirst) { await age(); await g(["add", "-A", "--", ".", ...left]).catch(() => {}); await age(); }
    await g(["add", ...(folders ? ["--sparse"] : []), "-A", "--", ".", ...left]);
    if (archive && existsSync(at(".private.log"))) await g(["add", ...(folders ? ["--sparse"] : []), "-f", "--", ".private.log"]);
    const context = names(await g(["ls-files", "-z", "--", ".context"])).filter((file) => !own.includes(file));
    if (context.length) await g(["update-index", "--force-remove", "-z", "--stdin"], `${context.join("\0")}\0`);
    return (await g(["write-tree"])).trim();
  };

  /** All that Git itself could make of the files as they are now. Without a rule file that the commit has, the order in
   * which it reads them decides for each file whether the rule still counts. */
  const readings = async (archive: boolean, chosenBefore?: Set<string>) => {
    const full = await fullRead(archive, undefined, chosenBefore);
    if (!folders || !await git("diff-tree", "-r", "--name-only", "--diff-filter=D", "HEAD", full, "--", ":(glob)**/.gitattributes")) return [full];
    return [full, await fullRead(archive, "old", chosenBefore), await fullRead(archive, "new", chosenBefore)];
  };
  /** Each file, and each one that isn't there, is as in one of these. */
  const isOneOf = async (tree: string, right: string[]) => {
    if (right.includes(tree)) return true;
    if (right.length === 1) return false;
    const list = async (of: string) => new Map((await git("ls-tree", "-r", "-z", of)).split("\0").map((line) => [line.slice(line.indexOf("\t") + 1), line]));
    const made = await list(tree), others = await Promise.all([...new Set(right)].map(list));
    return [made, ...others].every((files) => [...files.keys()].every((file) => others.some((other) => other.get(file) === made.get(file))));
  };

  let copies = 0;
  const copy = async (archive: boolean) => {
    let reused = false, reason: unknown;
    const commit = await snapshotWorkingTree(root, `refs/zeros/${archive ? "archive" : "turns/chat"}/${copies++}`, {
      ...(archive ? { largeFiles: "keep", forceAddPaths: [".private.log"] } : { largeFiles: [] }),
      onTiming: (timings) => { reused = timings.reusedIndex; }, onError: (error) => { reason = error; },
    });
    if (!commit && String(reason).includes("kept changing")) return null;
    if (!commit) throw new Error("no copy", { cause: reason });
    return { tree: (await git("rev-parse", `${commit}^{tree}`)).trim(), reused };
  };

  try {
    await git("init", "-q", "-b", "main");
    for (const [key, value] of [["user.name", "T"], ["user.email", "t@example.test"], ["core.attributesFile", ".git/personal-rules"], ["gc.auto", "0"]]) await git("config", key, value);
    for (const folder of FOLDERS) await put(path.posix.join(folder, "x0.txt"), text());
    await put(".private.log", "private\n");
    await put(".gitignore", "*.log\n");
    if (otherBytes) {
      await mkdir(odd);
      for (const file of ["x0.txt", ".gitattributes"]) await writeFile(Buffer.concat([odd, Buffer.from(`/${file}`)]), file === "x0.txt" ? text() : "*.md text\n");
    }
    await git("-c", "core.autocrlf=false", "add", "-A");
    await git("commit", "-qm", "seed");
    await git("branch", "side");
    if (folders) await choose();
    for (let step = 0; step < STEPS; step++) {
      committed = false;
      log.push(`-- step ${step}`);
      if (step) for (let left = 1 + below(3); left > 0; left--) await pick(actions)();
      if (folders && step && chance(0.08)) {
        // Git shows a folder before it writes the choice, and a file that the person deleted counts as hidden once its folder
        // is. So a file may be as before, as after, or as in between. One that the change hid is never gone.
        const before = await readings(false), chosenBefore = await chosenFiles((await git("ls-tree", "-r", "-z", "--name-only", "HEAD")).split("\0").filter(Boolean));
        const made = await slowChange(() => copy(false));
        if (made) counts.duringChange++;
        if (made && !await isOneOf(made.tree, [...before, ...await readings(false), ...await readings(false, chosenBefore)]))
          throw new Error(`the copy during a change of folders is wrong:\n${await git("diff-tree", "-r", before[0]!, made.tree)}`);
      }
      const archive = chance(0.15);
      log.push(archive ? "archive copy" : "copy");
      const both = await Promise.all(chance(0.2) ? [copy(archive), copy(archive)] : [copy(archive)]), right = await readings(archive);
      for (const one of both) {
        if (!one) throw new Error("no copy");
        const { tree, reused } = one;
        counts.copies++;
        if (reused) { counts.reused++; if (committed) counts.afterCommit++; }
        if (!await isOneOf(tree, reused ? right.slice(0, 1) : right)) throw new Error(`the ${reused ? "remembered" : "new"} copy differs from a full read:\n${await git("diff-tree", "-r", right[0]!, tree)}`);
      }
    }
  } catch (error) {
    const cause = (error as Error).cause as { context?: unknown } | undefined;
    throw new Error(`seed ${seed}: ${(error as Error).message} ${JSON.stringify(cause?.context ?? cause?.toString() ?? "")}\n${log.join("\n")}`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("a remembered copy", () => {
  it("is the same as a full read after any work in the repository", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    // With the usual 3 s nearly every file here would be read again, and nothing would show.
    Object.assign(snapshotLimits, { lockWaitMs: 100, doubtMs: 10 });
    const counts: Counts = { copies: 0, reused: 0, afterCommit: 0, hidden: 0, duringChange: 0 };
    await mapBounded(Array.from({ length: RUNS }, (_, index) => FIRST + index), 3, (seed) => run(seed, counts));
    process.stdout.write(`random copies ${JSON.stringify({ runs: RUNS, first: FIRST, ...counts })}\n`);
    expect(counts.reused).toBeGreaterThan(0);
    expect(counts.afterCommit).toBeGreaterThan(0);
    expect(counts.hidden).toBeGreaterThan(0);
  }, Math.max(60_000, RUNS * 20_000));
});
