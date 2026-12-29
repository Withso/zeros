import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import { OFFLINE_GIT_ENV } from "../__fixtures__/offline-git.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

export function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", ...args], {
    cwd, encoding: "utf8", stdio: "pipe",
    env: { PATH: process.env.PATH, ...OFFLINE_GIT_ENV, GIT_ALLOW_PROTOCOL: "file", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  }).trim();
}
export function fixture() {
  const root = mkdtempSync(join(tmpdir(), "small-backup-"));
  roots.push(root);
  const main = join(root, "main"), second = join(root, "linked");
  git(root, "init", "-q", "-b", "main", main);
  writeFileSync(join(main, ".gitignore"), ".env\n.context/\n");
  writeFileSync(join(main, "file"), "base");
  writeFileSync(join(main, "removed"), "before");
  git(main, "add", ".");
  git(main, "commit", "-qm", "base");
  const base = git(main, "rev-parse", "HEAD");
  git(root, "clone", "-q", "--bare", "--no-local", main, "remote");
  git(main, "worktree", "add", "-q", "-b", "topic", second);
  const fresh = (name = "fresh") => {
    git(root, "clone", "-q", "--no-local", "remote", name);
    return join(root, name);
  };
  const source = { id: "repo", root: main, workspaceRoot: root, bases: [base] };
  return { root, main, second, base, source, fresh };
}
