import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { remoteIdentityKey, remoteUrlsFromGitConfig, repositoryIdentityForRoot } from "../repo-identity";
import { githubRemoteRepository } from "../remote-identity-key";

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

  it("trims leading and trailing slashes, and rejects a long run of inner slashes in linear time", () => {
    expect(remoteIdentityKey("https://example.test//acme/widgets.git//")).toBe("example.test/acme/widgets");
    expect(remoteIdentityKey("https://example.test/acme/widgets/.git")).toBe("example.test/acme/widgets");
    const started = performance.now();
    expect(remoteIdentityKey(`https://example.test/a${"/".repeat(64_000)}x`)).toBeNull();
    expect(remoteIdentityKey(`git@example.test:a${"/".repeat(64_000)}x`)).toBeNull();
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe("githubRemoteRepository (D93)", () => {
  it("reads owner/repo from HTTPS, scp-like, ssh:// and github.com-<account> SSH alias remotes, in the remote's case", () => {
    for (const url of [
      "https://github.com/Acme/Web.git",
      "git@github.com:Acme/Web.git",
      "ssh://git@github.com/Acme/Web.git",
      "git@github.com-work:Acme/Web.git",
      "github.com-work:Acme/Web",
      "ssh://git@github.com-work/Acme/Web.git",
      "ssh://git@GitHub.com-Work:22/Acme/Web.git",
      "git+ssh://git@github.com-personal.2/Acme/Web",
    ])
      expect(githubRemoteRepository(url), url).toEqual({ owner: "Acme", repo: "Web" });
  });

  it("is null for another host, a lookalike host, an alias outside SSH and anything but owner/repo", () => {
    for (const url of [
      "git@github.company.com:acme/web.git",
      "https://github.company.com/acme/web.git",
      "git@github.com.evil.test:acme/web.git",
      "git@github.com-:acme/web.git",
      "git@notgithub.com-work:acme/web.git",
      "git@gitlab.com-work:acme/web.git",
      "https://github.com-work/acme/web.git",
      "git@github.com-work:acme/web/extra.git",
      "git@github.com-work:acme",
      "/srv/git/web.git",
      "",
    ])
      expect(githubRemoteRepository(url), url).toBeNull();
  });

  it("leaves the stored D54 identity of an alias remote as it was", () => {
    expect(remoteIdentityKey("git@github.com-work:acme/web.git")).toBe("github.com-work/acme/web");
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

  it("does not follow a symbolic link in place of the config file", () => {
    git(dir, "init", "-q");
    git(dir, "remote", "add", "origin", "https://github.com/acme/widgets.git");
    expect(repositoryIdentityForRoot(dir)).toBe("github.com/acme/widgets");
    const other = path.join(dir, "other-config");
    writeFileSync(other, '[remote "origin"]\n\turl = https://github.com/acme/gadgets.git\n');
    const config = path.join(dir, ".git", "config");
    renameSync(config, path.join(dir, ".git", "config.real"));
    symlinkSync(other, config);
    expect(repositoryIdentityForRoot(dir)).toBeNull();
  });

  it("does not follow a symbolic link in place of a worktree's .git file", () => {
    const real = path.join(dir, "real");
    git(dir, "init", "-q", real);
    git(real, "remote", "add", "origin", "https://github.com/acme/widgets.git");
    const linked = path.join(dir, "linked");
    git(dir, "init", "-q", linked);
    rmSync(path.join(linked, ".git"), { recursive: true, force: true });
    writeFileSync(path.join(dir, "pointer"), `gitdir: ${path.join(real, ".git")}\n`);
    symlinkSync(path.join(dir, "pointer"), path.join(linked, ".git"));
    expect(repositoryIdentityForRoot(linked)).toBeNull();
  });
});
