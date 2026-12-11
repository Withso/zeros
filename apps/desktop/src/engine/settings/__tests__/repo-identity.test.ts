import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { remoteIdentityKey, remoteUrlsFromGitConfig, repositoryIdentityForRoot } from "../repo-identity";

describe("remoteIdentityKey", () => {
  it("gives SSH, scp-style and HTTPS spellings of one repository the same key", () => {
    const expected = "github.com/acme/widgets";
    for (const url of [
      "git@github.com:Acme/widgets.git",
      "https://github.com/Acme/widgets.git",
      "https://user@github.com/acme/widgets/",
      "ssh://git@GitHub.com:22/acme/widgets.git",
      "git+ssh://git@github.com/acme/widgets",
    ])
      expect(remoteIdentityKey(url), url).toBe(expected);
  });

  it("returns null for local remotes and unusable values", () => {
    for (const url of ["", "/srv/git/widgets.git", "../widgets", "file:///srv/git/widgets.git", "https://github.com/"])
      expect(remoteIdentityKey(url), url).toBeNull();
  });
});

describe("remoteUrlsFromGitConfig", () => {
  it("reads each remote's first url and ignores other sections and comments", () => {
    const text = [
      "[core]",
      "\turl = not-a-remote",
      '[remote "origin"]',
      '\turl = "git@github.com:acme/widgets.git" ; fetch',
      "\turl = https://mirror.example/acme/widgets.git",
      '[remote "upstream"]',
      "# url = commented",
      "\tURL = https://github.com/upstream/widgets",
    ].join("\n");
    expect([...remoteUrlsFromGitConfig(text)]).toEqual([
      ["origin", "git@github.com:acme/widgets.git"],
      ["upstream", "https://github.com/upstream/widgets"],
    ]);
  });
});

describe("repositoryIdentityForRoot", () => {
  let dir: string;
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "zeros-repo-identity-")));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("follows origin, else the only remote, and is null without a remote or Git metadata", () => {
    expect(repositoryIdentityForRoot(dir)).toBeNull();
    git(dir, "init", "-q");
    expect(repositoryIdentityForRoot(dir)).toBeNull();
    git(dir, "remote", "add", "upstream", "https://github.com/upstream/widgets.git");
    expect(repositoryIdentityForRoot(dir)).toBe("github.com/upstream/widgets");
    git(dir, "remote", "add", "origin", "git@github.com:acme/widgets.git");
    expect(repositoryIdentityForRoot(dir)).toBe("github.com/acme/widgets");
    git(dir, "remote", "remove", "origin");
    git(dir, "remote", "add", "fork", "https://github.com/someone/widgets.git");
    expect(repositoryIdentityForRoot(dir)).toBeNull();
  });

  it("reads a linked worktree's identity from the shared config", () => {
    git(dir, "init", "-q");
    git(dir, "remote", "add", "origin", "https://github.com/acme/widgets.git");
    git(dir, "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "init");
    const linked = path.join(dir, "linked");
    git(dir, "worktree", "add", "-q", linked);
    expect(repositoryIdentityForRoot(linked)).toBe("github.com/acme/widgets");
  });
});
