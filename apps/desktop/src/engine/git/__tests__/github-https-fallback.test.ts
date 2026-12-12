import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import {
  answerGithubHttpsOffer,
  githubHttpsOffer,
  githubHttpsRemembered,
  githubSshHttpsUrl,
  isSshConnectBlocked,
  setGithubHttpsStorePathForTesting,
} from "../github-https-fallback";
import { setGitCredentialSourceForTesting } from "../credential-broker";

const execFileAsync = promisify(execFile);
const git = (args: string[], cwd: string) => execFileAsync("git", ["-C", cwd, ...args]);

describe("GitHub SSH block detection", () => {
  it("offers on an SSH connect timeout or refusal", () => {
    for (const stderr of [
      "ssh: connect to host github.com port 22: Connection timed out\nfatal: Could not read from remote repository.",
      "ssh: connect to host github.com port 22: Operation timed out",
      "ssh: connect to host github.com port 22: Connection refused",
      "Connection timed out during banner exchange",
      "kex_exchange_identification: read: Connection reset by peer\nConnection reset by 140.82.112.3 port 22",
    ]) {
      expect(isSshConnectBlocked(stderr)).toBe(true);
    }
  });

  it("does not offer on authentication, host-key or offline failures", () => {
    for (const stderr of [
      "git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.",
      "Host key verification failed.\nfatal: Could not read from remote repository.",
      "ssh: Could not resolve hostname github.com: nodename nor servname provided",
      "ssh: connect to host github.com port 22: Network is unreachable",
      "fatal: unable to access 'https://github.com/o/r.git/': Failed to connect to github.com port 443",
    ]) {
      expect(isSshConnectBlocked(stderr)).toBe(false);
    }
  });

  it("recognizes only github.com SSH remotes", () => {
    expect(githubSshHttpsUrl("git@github.com:owner/repo.git")).toBe("https://github.com/owner/repo.git");
    expect(githubSshHttpsUrl("ssh://git@github.com/owner/repo")).toBe("https://github.com/owner/repo");
    expect(githubSshHttpsUrl("ssh://git@github.com:22/owner/repo.git")).toBe("https://github.com/owner/repo.git");
    expect(githubSshHttpsUrl("git@gitlab.com:owner/repo.git")).toBeNull();
    expect(githubSshHttpsUrl("git@github.example.com:owner/repo.git")).toBeNull();
    expect(githubSshHttpsUrl("ssh://git@github.com:2222/owner/repo.git")).toBeNull();
    expect(githubSshHttpsUrl("https://github.com/owner/repo.git")).toBeNull();
  });
});

describe("remembered HTTPS choice", () => {
  let dir: string;
  let store: string;

  async function repository(name: string, origin: string): Promise<string> {
    const repo = path.join(dir, name);
    await execFileAsync("git", ["init", "-q", repo]);
    await git(["remote", "add", "origin", origin], repo);
    return repo;
  }

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "zeros-github-https-"));
    store = path.join(dir, "store.json");
    setGithubHttpsStorePathForTesting(store);
    setGitCredentialSourceForTesting({
      supports: (request) => request.host === "github.com",
      getCredential: async () => ({ username: "x-access-token", password: "test-token" }),
    });
  });

  afterEach(async () => {
    setGithubHttpsStorePathForTesting(null);
    setGitCredentialSourceForTesting(null);
    await rm(dir, { recursive: true, force: true });
  });

  it("is kept per repository and cleared when the remote changes", async () => {
    const url = "git@github.com:owner/one.git";
    const first = await repository("first", url);
    const second = await repository("second", url);
    const offer = await githubHttpsOffer(first, { remote: "origin", sshUrl: url }, git);
    expect(offer).toEqual(expect.any(String));
    answerGithubHttpsOffer(offer!, "https");

    expect(await githubHttpsRemembered(first, url, git)).toBe(true);
    expect(await githubHttpsRemembered(second, url, git)).toBe(false);
    expect(await readFile(store, "utf8")).not.toMatch(/token/);

    // A linked worktree shares its repository's choice.
    const worktree = path.join(dir, "first-worktree");
    await git(["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "init"], first);
    await git(["worktree", "add", "-q", worktree], first);
    expect(await githubHttpsRemembered(worktree, url, git)).toBe(true);

    await git(["remote", "set-url", "origin", "git@github.com:owner/two.git"], first);
    expect(await githubHttpsRemembered(first, "git@github.com:owner/two.git", git)).toBe(false);
    await git(["remote", "set-url", "origin", url], first);
    expect(await githubHttpsRemembered(first, url, git)).toBe(false);
  });

  it("does not ask again this session after Not now", async () => {
    const url = "git@github.com:owner/one.git";
    const repo = await repository("repo", url);
    const offer = await githubHttpsOffer(repo, { remote: "origin", sshUrl: url }, git);
    answerGithubHttpsOffer(offer!, "not-now");
    expect(await githubHttpsOffer(repo, { remote: "origin", sshUrl: url }, git)).toBeNull();
    expect(await githubHttpsRemembered(repo, url, git)).toBe(false);
    expect(() => answerGithubHttpsOffer(offer!, "https")).toThrow(/expired/);
  });

  it("does not offer without a Zeros GitHub sign-in", async () => {
    const url = "git@github.com:owner/one.git";
    const repo = await repository("repo", url);
    setGitCredentialSourceForTesting({
      supports: (request) => request.host === "github.com",
      getCredential: async () => null,
    });
    expect(await githubHttpsOffer(repo, { remote: "origin", sshUrl: url }, git)).toBeNull();
    setGitCredentialSourceForTesting(null);
    expect(await githubHttpsOffer(repo, { remote: "origin", sshUrl: url }, git)).toBeNull();
  });

  it("does not offer when the person's own config would still route the remote elsewhere", async () => {
    const repo = await repository("repo", "https://github.com/owner/one.git");
    await git(["config", "url.git@github.com:.insteadOf", "https://github.com/"], repo);
    expect(
      await githubHttpsOffer(repo, { remote: "origin", sshUrl: "git@github.com:owner/one.git" }, git),
    ).toBeNull();
  });
});
