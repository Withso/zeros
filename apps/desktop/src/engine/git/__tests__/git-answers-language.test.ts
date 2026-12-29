// Zeros recognizes what Git says by its English words, so Git answers Zeros in English on a computer in any language.

import { execFile, execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { engineGitBinary, isGitLockContention, runGit, runGitProbeSync } from "../git-exec";
import { isPushRejected } from "../push-target";

const run = promisify(execFile);
const KEYS = ["PATH", "LANG", "LANGUAGE", "LC_ALL", "LC_MESSAGES"] as const;
const before = Object.fromEntries(KEYS.map(key => [key, process.env[key]]));

/** A computer in German. macOS always has the locale; elsewhere LANGUAGE is enough beside any locale that isn't "C". */
const GERMAN: Record<string, string> = process.platform === "darwin" ? { LANG: "de_DE.UTF-8" } : { LANG: "C.UTF-8", LANGUAGE: "de" };
function speak(language: Record<string, string>): void {
  for (const key of KEYS) if (key !== "PATH") delete process.env[key];
  Object.assign(process.env, language);
}
afterEach(() => {
  for (const key of KEYS) {
    if (before[key] === undefined) delete process.env[key];
    else process.env[key] = before[key];
  }
});

/** Not every computer has a Git with its translations: Apple's own may lack them. */
const translated = (() => {
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(LANG|LANGUAGE|LC_)/.test(key)));
    execFileSync(engineGitBinary(), ["rev-parse", "--git-dir"], { cwd: path.parse(tmpdir()).root, env: { ...env, ...GERMAN }, stdio: ["ignore", "ignore", "pipe"] });
    return false;
  } catch (error) {
    const said = String((error as { stderr?: Buffer }).stderr ?? "");
    return said !== "" && !said.includes("not a git repository");
  }
})();

let root: string, checkout: string;
const git = async (cwd: string, ...args: string[]) => (await run("git", args, { cwd, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.test",
  GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.test" } })).stdout.trim();
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "zeros-git-language-"));
  checkout = path.join(root, "checkout");
});
afterEach(() => rm(root, { recursive: true, force: true }));

describe.skipIf(process.platform === "win32")("the language Zeros asks Git for", () => {
  it("is English for messages only, in operations and in probes", async () => {
    const bin = path.join(root, "bin"), log = path.join(root, "log");
    await mkdir(bin);
    await mkdir(checkout);
    await git(checkout, "init", "-q");
    await writeFile(path.join(bin, "git"), `#!/bin/sh\nprintf '%s|%s\\n' "\${LC_ALL:-$LANGUAGE}" "$LANG" >> '${log}'\nexec '${engineGitBinary()}' "$@"\n`);
    await chmod(path.join(bin, "git"), 0o755);
    speak({ LANG: "de_DE.UTF-8", LANGUAGE: "de:en" });
    process.env.PATH = `${bin}:${process.env.PATH}`;
    await runGit(checkout, ["status", "--porcelain=v1"]);
    runGitProbeSync(checkout, "rev_parse", ["rev-parse", "--git-dir"]);
    const seen = (await readFile(log, "utf8")).trim().split("\n");
    expect(seen.length).toBeGreaterThan(2);
    // The other language settings stay: Git needs them for file names, and a program it starts may too.
    expect(new Set(seen)).toEqual(new Set(["C|de_DE.UTF-8"]));
    expect(process.env.LANGUAGE).toBe("de:en");
  });
});

describe.skipIf(!translated)("a Git that speaks German", () => {
  const env = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.test" };
  const refused = (args: string[]) => runGit(checkout, args, { env }).then(() => "", error => String(error.context?.stderr));

  beforeEach(async () => {
    const remote = path.join(root, "remote");
    await mkdir(remote);
    await git(remote, "init", "-q", "-b", "main");
    await writeFile(path.join(remote, "a.txt"), "one\n");
    await git(remote, "add", ".");
    await git(remote, "commit", "-q", "-m", "first");
    await git(root, "clone", "-q", remote, checkout);
    await writeFile(path.join(remote, "a.txt"), "theirs\n");
    await git(remote, "commit", "-q", "-a", "-m", "theirs");
    await writeFile(path.join(checkout, "a.txt"), "ours\n");
    await git(checkout, "commit", "-q", "-a", "-m", "ours");
    await git(checkout, "fetch", "-q");
    speak(GERMAN);
  });

  it.each([["merge"], ["rebase"], ["cherry-pick"]])("tells Zeros about a conflict in %s", async command => {
    const result = await runGit(checkout, [command, "origin/main"], { env, treatAsExpected: ["conflict"] });
    expect(result.expectedError).toBe("conflict");
  });

  it("tells Zeros that there is nothing to commit", async () => {
    expect((await runGit(checkout, ["commit", "-m", "x"], { env, treatAsExpected: ["nothing-to-do"] })).expectedError).toBe("nothing-to-do");
  });

  it("tells Zeros about a refused push, a branch with unmerged work and a branch open elsewhere", async () => {
    expect(isPushRejected(await refused(["push", "origin", "main:main"]))).toBe(true);
    await git(checkout, "branch", "side", "HEAD");
    await git(checkout, "reset", "-q", "--hard", "HEAD~1");
    expect(await refused(["branch", "-d", "side"])).toMatch(/not fully merged/i);
    await git(checkout, "worktree", "add", "-q", path.join(root, "other"), "side");
    expect(await refused(["checkout", "side"])).toMatch(/already used by worktree|is already checked out/i);
  });

  it("tells Zeros that another Git holds the index", async () => {
    await writeFile(path.join(checkout, ".git", "index.lock"), "");
    expect(isGitLockContention(await refused(["add", "a.txt"]))).toBe(true);
  });

  it("keeps answering a person in German", async () => {
    await expect(run(engineGitBinary(), ["rev-parse", "--git-dir"], { cwd: path.parse(tmpdir()).root })).rejects.not.toThrow(/not a git repository/);
  });
});
