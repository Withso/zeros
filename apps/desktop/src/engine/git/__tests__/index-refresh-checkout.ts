// A repository whose checkouts carry the same second as Git's list of them, as they do when they were just made.
import { execFile } from "node:child_process";
import fs from "node:fs";
import { mkdir, mkdtemp, realpath, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { closeState, setStateRootForTesting } from "..";
import * as gitCommands from "../git-exec";
import { indexRefreshSettled, refreshIndexLater, startIndexRefreshes, stopIndexRefreshes } from "../index-refresh";
import { sleep } from "./lfs-server";

export const run = promisify(execFile);
// As Zeros' own Git: before Git 2.36 this setting names a program, and such a Git then writes a watcher's part into every list.
export const git = async (cwd: string, ...args: string[]) => (await run("git", ["-c", "core.fsmonitor=false", ...args], { cwd, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } })).stdout;
export const second = (ms: number) => Math.floor(ms / 1_000);

/** The files that Git reads again at every look, because their time isn't older than its list. */
export async function untrusted(checkout: string): Promise<number> {
  const listed = second((await stat(await indexOf(checkout))).mtimeMs);
  return [...(await git(checkout, "ls-files", "--debug")).matchAll(/^ {2}mtime: (\d+):/gm)].filter(found => Number(found[1]) >= listed).length;
}
export async function indexOf(checkout: string): Promise<string> {
  return path.resolve(checkout, (await git(checkout, "rev-parse", "--git-path", "index")).trim());
}
/** Early in a second, so that a small checkout and its list are written in the same one. */
export const early = async () => { if (Date.now() % 1_000 > 300) await sleep(1_010 - Date.now() % 1_000); };

export let workdir: string, repoRoot: string;
export const common = () => path.join(repoRoot, ".git");
export const leftovers = async () => (await fs.promises.readdir(common(), { recursive: true })).filter(name => /zeros-index|index\.lock|sharedindex/.test(name));

beforeEach(async () => {
  workdir = await realpath(await mkdtemp(path.join(tmpdir(), "zeros-index-refresh-")));
  repoRoot = path.join(workdir, "repo");
  setStateRootForTesting(path.join(workdir, "state"));
  startIndexRefreshes();
  await run("git", ["init", "-q", "--bare", "-b", "main", path.join(workdir, "remote")]);
  await run("git", ["init", "-q", "-b", "main", repoRoot]);
  await git(repoRoot, "config", "user.email", "test@example.test");
  await git(repoRoot, "config", "user.name", "test");
  await mkdir(path.join(repoRoot, "src"));
  await mkdir(path.join(repoRoot, "docs"));
  for (let at = 0; at < 40; at++) await writeFile(path.join(repoRoot, at % 2 ? "src" : "docs", `${at}.txt`), `one ${at}\n`);
  await git(repoRoot, "add", ".");
  await git(repoRoot, "commit", "-q", "-m", "init");
  await git(repoRoot, "remote", "add", "origin", path.join(workdir, "remote"));
  await git(repoRoot, "push", "-q", "-u", "origin", "main");
  await git(repoRoot, "remote", "set-head", "origin", "main");
});
afterEach(async () => {
  await stopIndexRefreshes();
  vi.restoreAllMocks();
  closeState();
  setStateRootForTesting(null);
  await rm(workdir, { recursive: true, force: true, maxRetries: 3 });
});

/** A checkout by Git alone, whose list carries the same second as every file. */
export async function checkout(name = "one", ...config: string[]): Promise<string> {
  const folder = path.join(workdir, name);
  await git(repoRoot, ...config, "worktree", "add", "-q", "-b", name, folder);
  return sameSecond(folder);
}
/** One after the other, as Zeros' own are: Git can fail when it adds two to a repository at the same time. */
export async function checkouts(...names: string[]): Promise<string[]> {
  const folders: string[] = [];
  for (const name of names) folders.push(await checkout(name));
  return folders;
}
export async function sameSecond(folder: string): Promise<string> {
  const newest = Math.max(...[...(await git(folder, "ls-files", "--debug")).matchAll(/^ {2}mtime: (\d+):/gm)].map(found => Number(found[1])));
  await utimes(await indexOf(folder), newest, newest);
  return folder;
}
/** An edit in the second of the checkout has the change time that Git knows, too. Here Git is told not to look at it instead, and Zeros isn't told. */
export const withoutChangeTime = async (folder: string) => {
  await git(folder, "config", "core.trustctime", "false");
  const real = gitCommands.accountGitSetting;
  vi.spyOn(gitCommands, "accountGitSetting").mockImplementation(async (cwd, key, options) => key === "core.trustctime" ? "true" : real(cwd, key, options));
};
export const refresh = async (folder: string, id = "one") => { refreshIndexLater(id, folder); await indexRefreshSettled(id); };
/** Runs something at the moment when the copy is renewed and about to take the list's place, or before that. */
export const around = (when: "before" | "after", then: () => unknown) => {
  const real = gitCommands.runGit;
  let ran = 0;
  vi.spyOn(gitCommands, "runGit").mockImplementation(async (cwd, args, options) => {
    if (!args.includes("--refresh") || when === "before") {
      if (args.includes("--refresh")) { ran++; await then(); }
      return real(cwd, args, options);
    }
    const result = await real(cwd, args, options);
    ran++;
    await then();
    return result;
  });
  return () => expect(ran).toBe(1);
};
