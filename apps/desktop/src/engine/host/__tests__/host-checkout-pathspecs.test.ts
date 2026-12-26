import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { runGit, runGitRead } from "../../git/git-exec";
import { stageArguments } from "../checkout";
import { listFiles } from "../checkout-merge";
import { PATHSPEC_ARGUMENT_BUDGET, pathspecBatches } from "../checkout-pathspecs";

// Records every Git command line while running the real one.
vi.mock("../../git/git-exec", async load => {
  const real = await load<typeof import("../../git/git-exec")>();
  return { ...real, runGitRead: vi.fn(real.runGitRead), runGit: vi.fn(real.runGit) };
});

// Windows refuses a command line over 32,767 characters, executable and quoting included.
const WINDOWS_LIMIT = 32_000;
const commandLength = (args: readonly string[]) => args.reduce((sum, arg) => sum + arg.length + 3, 0);

function repository(paths: string[]) {
  const folder = realpathSync.native(mkdtempSync(join(tmpdir(), "ps-")));
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  // Git for Windows skips such paths without it. The engine's own Git below has it by itself.
  const git = (...args: string[]) => execFileSync("git", ["-c", "core.longpaths=true", ...args], { cwd: folder, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  for (const file of paths) {
    mkdirSync(join(folder, dirname(file)), { recursive: true });
    writeFileSync(join(folder, file), "a\n");
  }
  git("add", "-A");
  git("-c", "user.name=T", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "seed");
  return folder;
}

/** `count` distinct paths of exactly `length` characters, in folders of at most 200. */
function longPaths(count: number, length: number) {
  return Array.from({ length: count }, (_, i) => {
    const name = `f${String(i).padStart(4, "0")}-`;
    let path = "";
    while (path.length + name.length < length) path += "d".repeat(Math.min(200, length - name.length - path.length - 1)) + "/";
    return (path + name).padEnd(length, "x");
  });
}

beforeEach(() => {
  vi.mocked(runGitRead).mockClear();
  vi.mocked(runGit).mockClear();
});

it("batches pathspecs by length, in order, with a longer one alone", () => {
  expect(pathspecBatches([])).toEqual([]);
  expect(pathspecBatches(["a", "b", "c"], 8)).toEqual([["a", "b"], ["c"]]);
  expect(pathspecBatches(["long one", "a"], 4)).toEqual([["long one"], ["a"]]);
  const specs = longPaths(600, 120);
  const batches = pathspecBatches(specs);
  expect(batches.flat()).toEqual(specs);
  for (const batch of batches) expect(commandLength(batch)).toBeLessThanOrEqual(PATHSPEC_ARGUMENT_BUDGET);
});

it("lists hundreds of long paths in command lines Windows accepts", async () => {
  const paths = longPaths(600, 120);
  const root = repository(paths);
  const listed = await listFiles(root, [], paths, true);
  expect(listed.sort()).toEqual([...paths].sort());
  const calls = vi.mocked(runGitRead).mock.calls.filter(([, args]) => args[0] === "ls-files");
  expect(calls.length).toBeGreaterThan(1);
  for (const [, args] of calls) expect(commandLength(args)).toBeLessThan(WINDOWS_LIMIT);
});

it("stages and unstages the longest paths a request may carry through stdin, reading them in short command lines", async () => {
  // A request carries up to 50 paths of up to 2,048 characters.
  const paths = longPaths(50, 1_000);
  const root = repository(paths);
  for (const file of paths) writeFileSync(join(root, file), "b\n");
  for (const stage of [true, false]) {
    const write = await stageArguments(root, paths, stage);
    expect(write).not.toBeNull();
    expect(commandLength(write!.args)).toBeLessThan(200);
    await runGit(root, write!.args, { input: write!.input });
    const staged = execFileSync("git", ["diff", "--cached", "--name-only", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
    expect(staged.sort()).toEqual(stage ? [...paths].sort() : []);
  }
  for (const [, args] of vi.mocked(runGitRead).mock.calls) expect(commandLength(args)).toBeLessThan(WINDOWS_LIMIT);
});
