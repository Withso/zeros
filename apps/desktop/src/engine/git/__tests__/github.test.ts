// GitHub integration. Tests use *ForTesting seams to inject
// a fake Octokit + in-memory token store. We don't hit github.com.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  closeState,
  createPr,
  createWorkspace,
  detectGhCli,
  getAuthStatus,
  getPr,
  getPrChecks,
  getRepositoryOwnerAvatar,
  getWorkspace,
  getWorkspaceRepoAccess,
  listPrs,
  markPrReady,
  mergePr,
  parseGitHubRemote,
  readGhCliCredential,
  resetBehindByCacheForTesting,
  setOctokitFactoryForTesting,
  setPrAutoMerge,
  setPushForTesting,
  setRunFileForTesting,
  setStateRootForTesting,
  setTokenStoreForTesting,
  updatePr,
  verifyGithubToken,
} from "..";
// Not on the barrel: the process-local login cache is an internal hint for
// branch prefixing, not part of the git layer's public surface.
import { canDeletePublishedBranch, getIssue, listIssues, listRepositoryBranches, listUserRepositories, cachedGithubLogin } from "../github";

const execFileAsync = promisify(execFile);

// ── Test doubles ─────────────────────────────────────────

function makeMemoryTokenStore() {
  let token: string | null = null;
  return {
    store: {
      async get() {
        return token;
      },
      async set(v: string) {
        token = v;
      },
      async clear() {
        token = null;
      },
    },
    setToken(v: string | null) {
      token = v;
    },
  };
}

function makeGithubError(
  status: number,
  message: string,
  headers: Record<string, string> = {},
): Error & {
  status: number;
  response: {
    status: number;
    data: { message: string };
    headers: Record<string, string>;
  };
} {
  return Object.assign(new Error(message), {
    status,
    response: {
      status,
      data: { message },
      headers,
    },
  });
}

interface PrPayload {
  number: number;
  html_url: string;
  state: "open" | "closed";
  draft?: boolean;
  title: string;
  body: string | null;
  user: { login: string } | null;
  base: { ref: string };
  head: { ref: string; label: string; sha: string; repo?: { full_name: string } | null };
  mergeable?: boolean | null;
  mergeable_state?: string;
  created_at: string;
  updated_at: string;
  merged_at?: string | null;
  merge_commit_sha?: string | null;
  node_id: string;
  additions?: number;
  deletions?: number;
  changed_files?: number;
  requested_reviewers?: Array<{ login: string; avatar_url?: string | null }>;
  assignees?: Array<{ login: string; avatar_url?: string | null }>;
  labels?: Array<{ name: string; color?: string }>;
}

function makeOctokitMock() {
  const calls: Array<{ method: string; args: unknown }> = [];
  const prs = new Map<number, PrPayload>();
  let nextPrNumber = 100;
  let user = { login: "test-user" };
  let userResponse: (() => unknown) | null = null;
  let repositoryOwner = {
    login: "Acme",
    type: "Organization",
    avatar_url: "https://avatars.githubusercontent.com/u/123?v=4",
  };
  let repoPermissions: Record<string, boolean> | undefined = {
    admin: false,
    push: true,
    pull: true,
  };
  let repoGetResponse: (() => unknown) | null = null;
  const behindBy = new Map<string, number>();

  const fake = {
    checks: {
      listForRef: vi.fn(async (): Promise<{ data: { check_runs: Array<{ name: string; status: string; conclusion: string }> } }> => ({
        data: { check_runs: [] },
      })),
    },
    users: {
      async getAuthenticated() {
        calls.push({ method: "users.getAuthenticated", args: {} });
        if (userResponse) return userResponse();
        return { data: user };
      },
      async getByUsername(args: { username: string }) {
        calls.push({ method: "users.getByUsername", args });
        return { data: repositoryOwner };
      },
    },
    pulls: {
      async create(args: {
        owner: string;
        repo: string;
        title: string;
        body: string;
        head: string;
        base: string;
        draft: boolean;
      }) {
        calls.push({ method: "pulls.create", args });
        const number = nextPrNumber++;
        const pr: PrPayload = {
          number,
          html_url: `https://github.com/${args.owner}/${args.repo}/pull/${number}`,
          state: "open",
          draft: args.draft,
          title: args.title,
          body: args.body,
          user: { login: "test-user" },
          base: { ref: args.base },
          head: {
            ref: args.head,
            label: `test-user:${args.head}`,
            sha: "a".repeat(40),
            repo: { full_name: "Acme/example" },
          },
          mergeable: true,
          mergeable_state: "clean",
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          node_id: `MDExOlB1bGxSZXF1ZXN0${number}`,
        };
        prs.set(number, pr);
        return { data: pr };
      },
      async update(args: {
        owner: string;
        repo: string;
        pull_number: number;
        title?: string;
        body?: string;
      }) {
        calls.push({ method: "pulls.update", args });
        const pr = prs.get(args.pull_number);
        if (!pr) throw Object.assign(new Error("Not Found"), { status: 404 });
        if (args.title !== undefined) pr.title = args.title;
        if (args.body !== undefined) pr.body = args.body;
        pr.updated_at = new Date().toISOString();
        return { data: pr };
      },
      async get(args: { owner: string; repo: string; pull_number: number }) {
        calls.push({ method: "pulls.get", args });
        const pr = prs.get(args.pull_number);
        if (!pr) throw Object.assign(new Error("Not Found"), { status: 404 });
        return { data: pr };
      },
      async list(args: { owner: string; repo: string; state?: string }) {
        calls.push({ method: "pulls.list", args });
        const all = Array.from(prs.values());
        const filtered =
          !args.state || args.state === "all"
            ? all
            : args.state === "open"
              ? all.filter((p) => p.state === "open")
              : all.filter((p) => p.state === "closed");
        return { data: filtered };
      },
      async merge(args: {
        owner: string;
        repo: string;
        pull_number: number;
        merge_method: string;
        sha?: string;
      }) {
        calls.push({ method: "pulls.merge", args });
        const pr = prs.get(args.pull_number);
        if (!pr) throw Object.assign(new Error("Not Found"), { status: 404 });
        if (args.sha !== undefined && args.sha !== pr.head.sha)
          throw Object.assign(new Error("Head branch was modified. Review and try the merge again."), {
            status: 409,
            response: { data: { message: "Head branch was modified. Review and try the merge again." } },
          });
        pr.state = "closed";
        pr.merged_at = new Date().toISOString();
        pr.merge_commit_sha = "0".repeat(40);
        return { data: { sha: "0".repeat(40) } };
      },
    },
    repos: {
      getBranch: vi.fn(async (): Promise<{ data: { protection?: { required_status_checks: { contexts: string[] } } } }> => ({ data: {} })),
      listCommitStatusesForRef: vi.fn(async (): Promise<{ data: Array<{ context: string; state: string }> }> => ({ data: [] })),
      async listBranches(args: { owner: string; repo: string; per_page: number; page: number }) {
        calls.push({ method: "repos.listBranches", args });
        return { data: [{ name: "main" }, { name: "feature/topic" }] };
      },
      async compareCommitsWithBasehead(args: {
        owner: string;
        repo: string;
        basehead: string;
        per_page: number;
      }) {
        calls.push({ method: "repos.compareCommitsWithBasehead", args });
        return { data: { behind_by: behindBy.get(args.basehead) ?? 0 } };
      },
      async get(args: { owner: string; repo: string }) {
        calls.push({ method: "repos.get", args });
        if (repoGetResponse) return repoGetResponse();
        return { data: { permissions: repoPermissions } };
      },
    },
    async graphql(_query: string, _vars: unknown) {
      calls.push({ method: "graphql", args: _vars });
      // markPullRequestReadyForReview — flip draft -> false on the PR.
      const v = _vars as { id: string };
      for (const pr of prs.values()) {
        if (pr.node_id === v.id) {
          pr.draft = false;
        }
      }
      return {} as unknown;
    },
  };

  return {
    octokit: fake,
    calls,
    setUser(u: { login: string; id?: number; avatar_url?: string | null }) {
      user = u;
    },
    setUserResponse(fn: (() => unknown) | null) {
      userResponse = fn;
    },
    setRepoOwner(owner: typeof repositoryOwner) {
      repositoryOwner = owner;
    },
    setRepoPermissions(permissions: Record<string, boolean> | undefined) {
      repoPermissions = permissions;
    },
    setRepoGetResponse(fn: (() => unknown) | null) {
      repoGetResponse = fn;
    },
    prCount() {
      return prs.size;
    },
    getPr(n: number) {
      return prs.get(n);
    },
    setBehindBy(basehead: string, count: number) {
      behindBy.set(basehead, count);
    },
  };
}

// ── Setup ────────────────────────────────────────────────

describe("github", () => {
  let workdir: string;
  let repoRoot: string;
  let stateRoot: string;
  let workspaceId: string;
  let store: ReturnType<typeof makeMemoryTokenStore>;
  let mock: ReturnType<typeof makeOctokitMock>;

  beforeEach(async () => {
    workdir = await mkdtemp(path.join(tmpdir(), "zeros-gh-test-"));
    repoRoot = path.join(workdir, "repo");
    stateRoot = path.join(workdir, "state");
    setStateRootForTesting(stateRoot);

    await mkdir(repoRoot, { recursive: true });
    await execFileAsync("git", ["init", "-q", "-b", "main"], { cwd: repoRoot });
    await execFileAsync(
      "git",
      ["remote", "add", "origin", "git@github.com:Acme/example.git"],
      { cwd: repoRoot },
    );
    await execFileAsync("git", ["config", "user.email", "t@t"], {
      cwd: repoRoot,
    });
    await execFileAsync("git", ["config", "user.name", "t"], { cwd: repoRoot });
    await writeFile(path.join(repoRoot, "README.md"), "# x\n");
    await execFileAsync("git", ["add", "."], { cwd: repoRoot });
    await execFileAsync("git", ["commit", "-q", "-m", "init"], {
      cwd: repoRoot,
    });

    // This suite exercises GitHub API behavior, not remote fetching. An
    // explicit local base preserves the GitHub-shaped origin used by parsing
    // assertions while guaranteeing setup never contacts github.com.
    const created = await createWorkspace({ repoRoot, baseBranch: "main" });
    workspaceId = created.workspaceId;

    store = makeMemoryTokenStore();
    setTokenStoreForTesting(store.store);
    mock = makeOctokitMock();
    setOctokitFactoryForTesting((_token) => mock.octokit as never);
    // createPr now pushes the head branch before opening the PR — stub it so
    // tests don't make a real network push to the fake github.com origin.
    setPushForTesting(async () => ({
      remoteRef: "origin/test",
      ahead: 0,
      behind: 0,
    }));
  });

  afterEach(async () => {
    closeState();
    setStateRootForTesting(null);
    setTokenStoreForTesting(null);
    setOctokitFactoryForTesting(null);
    setPushForTesting(null);
    setRunFileForTesting(null);
    resetBehindByCacheForTesting();
    try {
      await rm(workdir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  });

  describe("parseGitHubRemote", () => {
    it("parses ssh-style URLs", () => {
      const r = parseGitHubRemote("git@github.com:Acme/example.git");
      expect(r.owner).toBe("Acme");
      expect(r.repo).toBe("example");
    });

    it("parses userless scp-style remotes", () => {
      expect(parseGitHubRemote("github.com:Acme/example.git")).toEqual({
        owner: "Acme",
        repo: "example",
      });
    });

    it("parses https URLs", () => {
      const r = parseGitHubRemote("https://github.com/Acme/example");
      expect(r.owner).toBe("Acme");
      expect(r.repo).toBe("example");
    });

    it("parses URL-style SSH remotes and normalizes the GitHub host", () => {
      expect(
        parseGitHubRemote("ssh://git@SSH.GITHUB.COM:443/Acme/example.git"),
      ).toEqual({ owner: "Acme", repo: "example" });
    });

    it("rejects lookalike hosts and extra path segments", () => {
      expect(() =>
        parseGitHubRemote("https://github.com.example/Acme/example.git"),
      ).toThrow();
      expect(() =>
        parseGitHubRemote("https://github.com/group/Acme/example.git"),
      ).toThrow();
    });

    it("never echoes an embedded remote credential in validation errors", () => {
      const secret = "embedded-super-secret";
      let thrown: unknown;
      try {
        parseGitHubRemote(
          `https://legacy-user:${secret}@github.com/Acme/example.git`,
        );
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toMatchObject({ code: "VALIDATION_FAILED" });
      expect(JSON.stringify(thrown)).not.toContain(secret);
      expect((thrown as Error).message).toMatch(/embedded credential/i);
    });

    it("rejects non-github URLs", () => {
      expect(() =>
        parseGitHubRemote("https://gitlab.com/Acme/example"),
      ).toThrow();
    });
  });

  describe("detectGhCli", () => {
    it("borrows the stored github.com login instead of inherited token overrides", async () => {
      const originalGhToken = process.env.GH_TOKEN;
      const originalGithubToken = process.env.GITHUB_TOKEN;
      process.env.GH_TOKEN = "stale-launcher-token";
      process.env.GITHUB_TOKEN = "another-launcher-token";
      const invocation = vi.fn(
        async (
          _command: string,
          _args: string[],
          _options?: { env?: Record<string, string | undefined> },
        ) => ({
          stdout: "stored-gh-token\n",
          stderr: "",
        }),
      );
      setRunFileForTesting(invocation);

      try {
        await detectGhCli();
      } finally {
        if (originalGhToken === undefined) delete process.env.GH_TOKEN;
        else process.env.GH_TOKEN = originalGhToken;
        if (originalGithubToken === undefined) delete process.env.GITHUB_TOKEN;
        else process.env.GITHUB_TOKEN = originalGithubToken;
      }

      expect(invocation).toHaveBeenCalledWith(
        "gh",
        ["auth", "token", "--hostname", "github.com"],
        expect.objectContaining({
          env: expect.not.objectContaining({
            GH_TOKEN: expect.anything(),
            GITHUB_TOKEN: expect.anything(),
          }),
        }),
      );
    });

    it("is a pure probe and does not replace the active token", async () => {
      store.setToken("existing-pat");
      setRunFileForTesting(async () => ({
        stdout: "borrowed-gh-token\n",
        stderr: "",
      }));
      mock.setUser({ login: "cli-user" });

      await expect(detectGhCli()).resolves.toEqual({
        available: true,
        authenticated: true,
        configured: true,
        health: "connected",
        login: "cli-user",
      });
      expect(await store.store.get()).toBe("existing-pat");
    });

    it("distinguishes a missing binary from a signed-out CLI", async () => {
      setRunFileForTesting(async () => {
        throw Object.assign(new Error("missing"), { code: "ENOENT" });
      });
      await expect(readGhCliCredential({ requireAnswer: true })).resolves.toBeNull();
      await expect(detectGhCli()).resolves.toEqual({
        available: false,
        authenticated: false,
        configured: false,
        health: "not-connected",
      });

      setRunFileForTesting(async () => {
        throw Object.assign(new Error("not logged in"), { code: 1 });
      });
      await expect(readGhCliCredential({ requireAnswer: true })).resolves.toBeNull();
      await expect(detectGhCli()).resolves.toEqual({
        available: true,
        authenticated: false,
        configured: false,
        health: "not-connected",
      });
    });

    it("does not treat an empty successful CLI reply as proof of a signed-out login", async () => {
      setRunFileForTesting(async () => ({ stdout: "  ", stderr: "" }));
      await expect(readGhCliCredential({ requireAnswer: true })).rejects.toThrow("could not be checked");
      await expect(readGhCliCredential()).resolves.toBeNull();
    });

    it("distinguishes an unreadable login from a first install without prompting or checking GitHub", async () => {
      const run = vi.fn(async () => { throw new Error("temporarily unavailable"); });
      setRunFileForTesting(run);
      await expect(readGhCliCredential()).resolves.toBeNull();
      await expect(readGhCliCredential({ requireAnswer: true })).rejects.toThrow("could not be checked");
      expect(run).toHaveBeenCalledWith("gh", ["auth", "token", "--hostname", "github.com"],
        expect.objectContaining({ env: expect.objectContaining({ GH_PROMPT_DISABLED: "1" }) }));
    });

    it("retains a CLI-owned token when its GitHub health probe is transient", async () => {
      setRunFileForTesting(async () => ({
        stdout: "borrowed-gh-token\n",
        stderr: "",
      }));
      mock.setUserResponse(() => {
        throw makeGithubError(503, "Service unavailable");
      });

      await expect(detectGhCli()).resolves.toMatchObject({
        available: true,
        authenticated: false,
        configured: true,
        health: "unavailable",
      });
      await expect(readGhCliCredential()).resolves.toMatchObject({
        method: "gh-cli",
        accessToken: "borrowed-gh-token",
      });
    });

    it("rejects a CLI-owned token only after an explicit credential failure", async () => {
      setRunFileForTesting(async () => ({
        stdout: "revoked-gh-token\n",
        stderr: "",
      }));
      mock.setUserResponse(() => {
        throw makeGithubError(401, "Bad credentials");
      });

      await expect(detectGhCli()).resolves.toMatchObject({
        available: true,
        authenticated: false,
        configured: true,
        health: "invalid",
      });
      // The private broker path does not add a `/user` request before every
      // Git operation. A rejected token is disconnected by the operation's
      // one-shot authentication-failure path.
      await expect(readGhCliCredential()).resolves.toMatchObject({
        method: "gh-cli",
        accessToken: "revoked-gh-token",
      });
    });
  });

  describe("verifyGithubToken", () => {
    it("validates a candidate without replacing the active credential", async () => {
      store.setToken("existing-token");
      mock.setUser({ login: "candidate-user", id: 12345 });

      await expect(verifyGithubToken("candidate-token")).resolves.toEqual({
        githubUserId: "12345",
        login: "candidate-user",
      });
      expect(await store.store.get()).toBe("existing-token");
    });
  });

  describe("getRepositoryOwnerAvatar", () => {
    it("loads the repository owner's organization avatar without requiring auth or repository visibility", async () => {
      await expect(
        getRepositoryOwnerAvatar("git@github.com:Acme/example.git"),
      ).resolves.toEqual({
        login: "Acme",
        type: "org",
        avatarUrl: "https://avatars.githubusercontent.com/u/123?v=4",
      });
      expect(mock.calls).toContainEqual({
        method: "users.getByUsername",
        args: { username: "Acme" },
      });
    });

    it("normalizes a user owner and rejects unsafe avatar URLs", async () => {
      mock.setRepoOwner({
        login: "octocat",
        type: "User",
        avatar_url: "https://avatars.githubusercontent.com/u/1",
      });
      await expect(
        getRepositoryOwnerAvatar("https://github.com/octocat/hello-world"),
      ).resolves.toMatchObject({ login: "octocat", type: "user" });

      mock.setRepoOwner({
        login: "octocat",
        type: "User",
        avatar_url: "http://avatars.githubusercontent.com/u/1",
      });
      await expect(
        getRepositoryOwnerAvatar("https://github.com/octocat/hello-world"),
      ).resolves.toBeNull();
    });
  });

  describe("getAuthStatus", () => {
    it("returns unauthenticated when no token is stored", async () => {
      const status = await getAuthStatus();
      expect(status.authenticated).toBe(false);
      expect(status.login).toBeUndefined();
    });

    it("returns authenticated + login when token works", async () => {
      store.setToken("ghp_test_token");
      mock.setUser({ login: "Acme" });
      const status = await getAuthStatus();
      expect(status.authenticated).toBe(true);
      expect(status.login).toBe("Acme");
    });

    it("returns the account's photo only when it is a plain https URL", async () => {
      store.setToken("ghp_test_token");
      mock.setUser({ login: "Acme", avatar_url: "https://avatars.githubusercontent.com/u/7" });
      expect((await getAuthStatus()).avatarUrl).toBe("https://avatars.githubusercontent.com/u/7");
      mock.setUser({ login: "Acme", avatar_url: "javascript:alert(1)" });
      expect(await getAuthStatus()).not.toHaveProperty("avatarUrl");
    });

    it("clears the token on 401", async () => {
      store.setToken("ghp_revoked");
      mock.setUserResponse(() => {
        throw Object.assign(new Error("Bad credentials"), { status: 401 });
      });
      const status = await getAuthStatus();
      expect(status.authenticated).toBe(false);
      expect(await store.store.get()).toBeNull();
    });

    it("preserves the token and classifies a primary rate limit", async () => {
      store.setToken("ghp_rate_limited");
      mock.setUserResponse(() => {
        throw makeGithubError(403, "API rate limit exceeded", {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": "1770000000",
        });
      });

      await expect(getAuthStatus()).rejects.toMatchObject({
        code: "GITHUB_RATE_LIMITED",
        context: {
          rateLimitRemaining: 0,
          rateLimitResetAt: "2026-02-02T02:40:00.000Z",
        },
      });
      expect(await store.store.get()).toBe("ghp_rate_limited");
    });

    it("preserves the token and carries SAML authorization details", async () => {
      store.setToken("github_pat_sso");
      mock.setUserResponse(() => {
        throw makeGithubError(
          403,
          "Resource protected by organization SAML enforcement.",
          {
            "x-github-sso":
              "required; url=https://github.com/orgs/acme/sso?authorization_request=abc",
          },
        );
      });

      await expect(getAuthStatus()).rejects.toMatchObject({
        code: "GITHUB_SSO_REQUIRED",
        context: {
          authorizeUrl:
            "https://github.com/orgs/acme/sso?authorization_request=abc",
        },
      });
      expect(await store.store.get()).toBe("github_pat_sso");
    });

    it("preserves the token and exposes accepted GitHub permissions", async () => {
      store.setToken("github_pat_narrow");
      mock.setUserResponse(() => {
        throw makeGithubError(
          403,
          "Resource not accessible by personal access token",
          {
            "x-accepted-github-permissions":
              "pull_requests=write, contents=read",
          },
        );
      });

      await expect(getAuthStatus()).rejects.toMatchObject({
        code: "GITHUB_FORBIDDEN_SCOPE",
        context: {
          acceptedPermissions: {
            pull_requests: "write",
            contents: "read",
          },
        },
      });
      expect(await store.store.get()).toBe("github_pat_narrow");
    });

    it("clears a 403 only when GitHub explicitly says the credential is bad", async () => {
      store.setToken("ghp_bad");
      mock.setUserResponse(() => {
        throw makeGithubError(403, "Bad credentials");
      });

      await expect(getAuthStatus()).resolves.toEqual({
        authenticated: false,
      });
      expect(await store.store.get()).toBeNull();
    });

    it("retains a successful identity when GitHub reports partial SSO results", async () => {
      store.setToken("github_pat_partial_sso");
      mock.setUserResponse(() => ({
        data: { login: "Acme" },
        headers: {
          "x-github-sso": "partial-results; organizations=21955855,20582480",
        },
      }));

      await expect(getAuthStatus()).resolves.toEqual({
        authenticated: true,
        login: "Acme",
        warning: {
          code: "GITHUB_SSO_REQUIRED",
          context: {
            partialResults: true,
            organizationIds: ["21955855", "20582480"],
          },
        },
      });
      expect(await store.store.get()).toBe("github_pat_partial_sso");
    });
  });

  // The preflight the Create PR control runs before it refuses for any other
  // reason, and before it spends an agent turn. Its whole job is to separate
  // "not signed in" from "signed in, but this repository is out of reach" —
  // two states GitHub reports identically.
  it("retains a published branch used as the base of an open stacked PR", async () => {
    store.setToken("fixture");
    mock.setRepoGetResponse(() => ({ data: { fork: false, default_branch: "main" } }));
    const list = vi.spyOn(mock.octokit.pulls, "list").mockResolvedValueOnce({ data: [] })
      .mockResolvedValueOnce({ data: [Object.create(null)] });
    expect(await canDeletePublishedBranch("https://github.com/Acme/example", "parent")).toBe(false);
    expect(list.mock.calls.map(([args]) => args)).toEqual([
      expect.objectContaining({ head: "Acme:parent", state: "open" }),
      expect.objectContaining({ base: "parent", state: "open" }),
    ]);
  });

  describe("getWorkspaceRepoAccess", () => {
    it("confirms a repository the connection can push to", async () => {
      store.setToken("ghp_test_token");
      await expect(getWorkspaceRepoAccess(workspaceId)).resolves.toEqual({
        state: "ok",
        connected: true,
      });
    });

    it("blocks with connected=false when nothing is signed in", async () => {
      store.setToken(null);
      await expect(getWorkspaceRepoAccess(workspaceId)).resolves.toMatchObject({
        state: "blocked",
        connected: false,
        code: "NOT_AUTHENTICATED",
      });
    });

    // The reported case: a GitHub App whose installation covers some other
    // repository. GitHub answers 404, and the caller must be able to say so
    // rather than ask an already-connected user to connect GitHub.
    it("reports a repository outside the connection's reach as connected", async () => {
      store.setToken("ghp_test_token");
      mock.setRepoGetResponse(() => {
        throw makeGithubError(404, "Not Found");
      });
      await expect(getWorkspaceRepoAccess(workspaceId)).resolves.toMatchObject({
        state: "blocked",
        connected: true,
        code: "GITHUB_REPO_NOT_INSTALLED",
      });
    });

    it("blocks read-only access, which cannot push a PR branch", async () => {
      store.setToken("ghp_test_token");
      mock.setRepoPermissions({ admin: false, push: false, pull: true });
      await expect(getWorkspaceRepoAccess(workspaceId)).resolves.toMatchObject({
        state: "blocked",
        connected: true,
        code: "GITHUB_FORBIDDEN_SCOPE",
      });
    });

    // `push: true` is not a guarantee (an App installation can hold narrower
    // `contents` permission than the user who authorized it), and a probe that
    // may only remove a WRONG message must never remove a possible PR.
    it("never blocks on an absent permissions block", async () => {
      store.setToken("ghp_test_token");
      mock.setRepoPermissions(undefined);
      await expect(getWorkspaceRepoAccess(workspaceId)).resolves.toMatchObject({
        state: "ok",
      });
    });

    it("stays indeterminate when the probe itself fails", async () => {
      store.setToken("ghp_test_token");
      for (const failure of [
        () => {
          throw makeGithubError(403, "API rate limit exceeded");
        },
        () => {
          throw makeGithubError(500, "Server Error");
        },
        () => {
          throw Object.assign(new Error("getaddrinfo ENOTFOUND"), {
            code: "ENOTFOUND",
          });
        },
      ]) {
        mock.setRepoGetResponse(failure);
        await expect(
          getWorkspaceRepoAccess(workspaceId),
        ).resolves.toMatchObject({ state: "unknown", connected: true });
      }
    });

    it("blocks on a repository with no GitHub remote at all", async () => {
      store.setToken("ghp_test_token");
      await execFileAsync("git", ["remote", "remove", "origin"], {
        cwd: repoRoot,
      });
      const access = await getWorkspaceRepoAccess(workspaceId);
      expect(access).toMatchObject({
        state: "blocked",
        connected: true,
        code: "VALIDATION_FAILED",
      });
      // Reconnecting GitHub cannot fix a missing remote, so the caller must be
      // able to tell this apart from the credential-shaped refusals.
      expect(access.code).not.toBe("NOT_AUTHENTICATED");
    });
  });

  describe("createPr", () => {
    beforeEach(() => {
      store.setToken("ghp_test_token");
    });

    it("creates a draft PR and updates the workspace row", async () => {
      const ws = getWorkspace(workspaceId);
      const pr = await createPr({
        workspaceId,
        title: "test PR",
        body: "test body",
      });
      expect(pr.number).toBeGreaterThan(0);
      expect(pr.state).toBe("draft");
      expect(pr.url).toMatch(
        /^https:\/\/github\.com\/Acme\/example\/pull\/\d+$/,
      );
      expect(pr.baseBranch).toBe(ws.baseBranch);
      expect(pr.headBranch).toBe(ws.branch);
      expect(pr.headRepository).toBe("Acme/example");

      const refreshed = getWorkspace(workspaceId);
      expect(refreshed.status).toBe("in-review");
      expect(refreshed.prNumber).toBe(pr.number);
      expect(refreshed.prState).toBe("draft");
      expect(refreshed.prUrl).toBe(pr.url);
    });

    it("network failure surfaces NETWORK_ERROR with cause preserved", async () => {
      const original = mock.octokit.pulls.create;
      mock.octokit.pulls.create = async () => {
        throw Object.assign(new Error("getaddrinfo ENOTFOUND"), {
          code: "ENOTFOUND",
        });
      };
      await expect(
        createPr({ workspaceId, title: "t", body: "b" }),
      ).rejects.toMatchObject({ code: "NETWORK_ERROR" });
      mock.octokit.pulls.create = original;
    });

    it("does not expose repository or branch names from GitHub validation errors", async () => {
      const original = mock.octokit.pulls.create;
      mock.octokit.pulls.create = async () => {
        throw Object.assign(
          new Error(
            "Validation Failed: No commits between main and customer-secret-branch",
          ),
          {
            status: 422,
            response: {
              status: 422,
              data: {
                message: "Validation Failed",
                errors: [
                  {
                    message:
                      "No commits between Acme/private-customer-repo/main and customer-secret-branch",
                  },
                ],
              },
              headers: {},
            },
          },
        );
      };

      let thrown: unknown;
      try {
        await createPr({ workspaceId, title: "t", body: "b" });
      } catch (error) {
        thrown = error;
      } finally {
        mock.octokit.pulls.create = original;
      }

      expect(thrown).toMatchObject({
        code: "GITHUB_API_ERROR",
        message: "This branch has no commits beyond its base.",
      });
      const rendererPayload = JSON.stringify(thrown);
      expect(rendererPayload).not.toContain("private-customer-repo");
      expect(rendererPayload).not.toContain("customer-secret-branch");
    });

    it("pushes the head branch before opening the PR", async () => {
      // The worktree branch is local-only by default; createPr must push it to
      // origin first, else GitHub 422s ("head sha can't be found").
      let pushedFor: string | null = null;
      setPushForTesting(async (args) => {
        pushedFor = args.workspaceId;
        return { remoteRef: "origin/test", ahead: 0, behind: 0 };
      });
      await createPr({ workspaceId, title: "t", body: "b" });
      expect(pushedFor).toBe(workspaceId);
    });

    it("retries as a non-draft PR when drafts are unsupported", async () => {
      // GitHub 422 for plans/repos that reject draft PRs.
      const original = mock.octokit.pulls.create;
      let attempts = 0;
      mock.octokit.pulls.create = async (args) => {
        attempts += 1;
        if (args.draft) {
          throw Object.assign(
            new Error(
              "Draft pull requests are not supported in this repository.",
            ),
            { status: 422 },
          );
        }
        return original(args);
      };
      const pr = await createPr({
        workspaceId,
        title: "t",
        body: "b",
        draft: true,
      });
      expect(attempts).toBe(2); // draft attempt 422'd, then retried as non-draft
      expect(pr.number).toBeGreaterThan(0);
      mock.octokit.pulls.create = original;
    });
  });

  describe("markPrReady", () => {
    beforeEach(() => {
      store.setToken("ghp_test_token");
    });

    it("transitions a draft PR to ready", async () => {
      const draft = await createPr({
        workspaceId,
        title: "draft",
        body: "",
        draft: true,
      });
      expect(draft.state).toBe("draft");
      const ready = await markPrReady({
        workspaceId,
        prNumber: draft.number,
      });
      expect(ready.state).toBe("ready");
      const refreshed = getWorkspace(workspaceId);
      expect(refreshed.prState).toBe("ready");
    });
  });

  describe("updatePr", () => {
    beforeEach(() => {
      store.setToken("ghp_test_token");
    });

    it("updates title and body", async () => {
      const pr = await createPr({
        workspaceId,
        title: "before",
        body: "old",
      });
      const after = await updatePr({
        workspaceId,
        prNumber: pr.number,
        title: "after",
        body: "new",
      });
      expect(after.title).toBe("after");
      expect(after.body).toBe("new");
    });
  });

  describe("the account's repositories", () => {
    beforeEach(() => { store.setToken("test-read-credential"); });
    it("asks GitHub for the most recently pushed first and leaves out archived and disabled ones", async () => {
      const calls: unknown[] = [];
      (mock.octokit.repos as Record<string, unknown>).listForAuthenticatedUser = async (args: unknown) => {
        calls.push(args);
        return { data: [
          { owner: { login: "acme" }, name: "atlas", private: true, archived: false, disabled: false, pushed_at: "2026-12-15T10:00:00Z" },
          { owner: { login: "acme" }, name: "old", private: false, archived: true, disabled: false, pushed_at: "2020-01-01T00:00:00Z" },
          { owner: { login: "ada" }, name: "dotfiles", private: false, archived: false, disabled: false, pushed_at: null },
        ] };
      };
      expect(await listUserRepositories()).toEqual([
        { owner: "acme", name: "atlas", private: true, pushedAt: "2026-12-15T10:00:00Z" },
        { owner: "ada", name: "dotfiles", private: false, pushedAt: null },
      ]);
      expect(calls).toEqual([{ sort: "pushed", direction: "desc", per_page: 100, page: 1 }]);
    });
  });

  describe("a repository's issues", () => {
    const row = (number: number) => ({ number, title: `Issue ${number}`, html_url: `https://github.com/acme/atlas/issues/${number}`, state: "open", created_at: "2026-12-20T10:00:00Z", user: { login: "mira" }, body: "It fails.", comments: 0, labels: [] });
    let asked: string[];
    const answer = (reply: (path: string) => unknown) => { Object.assign(mock.octokit, { request: async (path: string) => { asked.push(path); return { data: reply(path) }; } }); };
    beforeEach(() => {
      asked = [];
      store.setToken("test-read-credential");
      // It was renamed since: GitHub answers with its current name.
      mock.setRepoGetResponse(() => ({ data: { full_name: "acme/atlas", has_issues: true } }));
    });
    it("lists, searches and reads them under the repository's current name", async () => {
      answer(path => path.includes("/search/") ? { total_count: 1, items: [row(4)] } : path.endsWith("/9") ? row(9) : [row(9), { ...row(8), pull_request: {} }]);
      expect((await listIssues({ owner: "acme", repo: "former" })).issues.map(issue => issue.number)).toEqual([9]);
      expect((await listIssues({ owner: "acme", repo: "former", search: "login :x {y}" })).issues.map(issue => issue.number)).toEqual([4]);
      expect(await getIssue({ owner: "acme", repo: "former", number: 9 })).toMatchObject({ number: 9, author: "mira", body: "It fails." });
      expect(asked).toEqual(["GET /repos/acme/atlas/issues?state=open&sort=created&direction=desc&per_page=100&page=1", expect.stringMatching(/^GET \/search\/issues\?q=repo%3Aacme%2Fatlas\+is%3Aissue[^:{}]*$/), "GET /repos/acme/atlas/issues/9"]);
    });
    it("says that they are off, that one is gone, and that the connection may not read them", async () => {
      answer(() => ({ ...row(9), pull_request: {} }));
      await expect(getIssue({ owner: "acme", repo: "atlas", number: 9 })).rejects.toMatchObject({ message: "This issue is no longer in this repository." });
      for (const status of [404, 410]) {
        Object.assign(mock.octokit, { request: async () => { throw makeGithubError(status, "Gone"); } });
        await expect(getIssue({ owner: "acme", repo: "atlas", number: 9 })).rejects.toMatchObject({ message: "This issue is no longer in this repository." });
      }
      Object.assign(mock.octokit, { request: async () => { throw makeGithubError(403, "Resource not accessible by integration"); } });
      await expect(listIssues({ owner: "acme", repo: "atlas" })).rejects.toMatchObject({ code: "GITHUB_FORBIDDEN_SCOPE" });
      mock.setRepoGetResponse(() => ({ data: { full_name: "acme/atlas", has_issues: false } }));
      expect(await listIssues({ owner: "acme", repo: "atlas" })).toEqual({ issues: [], off: true });
    });
  });

  describe("remote repository branches", () => {
    beforeEach(() => { store.setToken("test-read-credential"); });
    it("returns GitHub names with the actual remote default and a bounded first page", async () => {
      mock.setRepoGetResponse(() => ({ data: { default_branch: "main" } }));
      expect(await listRepositoryBranches({ owner: "Acme", repo: "example" })).toEqual([
        { name: "main", isDefault: true }, { name: "feature/topic", isDefault: false },
      ]);
      expect(mock.calls).toContainEqual({ method: "repos.listBranches", args: { owner: "Acme", repo: "example", per_page: 100, page: 1 } });
      mock.octokit.repos.listBranches = async () => ({ data: Array.from({ length: 150 }, (_, i) => ({ name: `branch-${i}` })) });
      expect(await listRepositoryBranches({ owner: "Acme", repo: "example" })).toHaveLength(100);
    });
    it.each([[404, "GITHUB_REPO_NOT_INSTALLED"], [403, "GITHUB_API_ERROR"], [429, "GITHUB_RATE_LIMITED"]])(
      "maps a GitHub %s through the shared read error handling", async (status, code) => {
        mock.octokit.repos.listBranches = async () => { throw makeGithubError(status as number, "Unavailable"); };
        await expect(listRepositoryBranches({ owner: "Acme", repo: "example" })).rejects.toMatchObject({ code });
      },
    );
    it("rejects malformed repository identity before accessing GitHub", async () => {
      await expect(listRepositoryBranches({ owner: "../other", repo: "project" })).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
      expect(mock.calls).toEqual([]);
    });
  });
  describe("getPr / listPrs", () => {
    beforeEach(() => {
      store.setToken("ghp_test_token");
    });

    it("getPr round-trips", async () => {
      const pr = await createPr({ workspaceId, title: "t", body: "b" });
      const got = await getPr({ workspaceId, prNumber: pr.number });
      expect(got.number).toBe(pr.number);
      expect(got.title).toBe("t");
      expect(got.headSha).toBe("a".repeat(40));
    });

    it("reads GitHub's review decision and merge queue entry, which REST does not report", async () => {
      const pr = await createPr({ workspaceId, title: "t", body: "b" });
      Object.assign(mock.getPr(pr.number)!, { draft: false, mergeable_state: "blocked" });
      const original = mock.octokit.graphql;
      const reply = (pullRequest: unknown) => async (query: string, vars: unknown) =>
        query.includes("mergeQueueEntry") ? { repository: { pullRequest } } : original(query, vars);
      try {
        mock.octokit.graphql = reply({ reviewDecision: "REVIEW_REQUIRED", mergeQueueEntry: { position: 2 } });
        await expect(getPr({ workspaceId, prNumber: pr.number })).resolves.toMatchObject({
          reviewDecision: "review_required",
          mergeQueue: { position: 2 },
        });
        mock.octokit.graphql = reply({ reviewDecision: null, mergeQueueEntry: null });
        await expect(getPr({ workspaceId, prNumber: pr.number })).resolves.toMatchObject({
          reviewDecision: null,
          mergeQueue: null,
        });
        // A token refused merge queue access: GitHub nulls that field and reports an error beside the data.
        mock.octokit.graphql = async () => {
          throw Object.assign(new Error("Resource not accessible by integration"), {
            data: { repository: { pullRequest: { reviewDecision: "APPROVED", mergeQueueEntry: null } } },
          });
        };
        await expect(getPr({ workspaceId, prNumber: pr.number })).resolves.toMatchObject({
          reviewDecision: "approved",
          mergeQueue: null,
        });
        // A failed read leaves both unknown without failing the PR read.
        mock.octokit.graphql = async () => {
          throw new Error("GraphQL unavailable");
        };
        const unknown = await getPr({ workspaceId, prNumber: pr.number });
        expect(unknown).not.toHaveProperty("reviewDecision");
        expect(unknown).not.toHaveProperty("mergeQueue");
      } finally {
        mock.octokit.graphql = original;
      }
    });

    it("reads the auto-merge GitHub has armed and whether it may be turned on or off", async () => {
      const pr = await createPr({ workspaceId, title: "t", body: "b" });
      Object.assign(mock.getPr(pr.number)!, { draft: false, mergeable_state: "blocked" });
      const original = mock.octokit.graphql;
      try {
        mock.octokit.graphql = async (query: string, vars: unknown) => query.includes("autoMergeRequest")
          ? { repository: { pullRequest: { reviewDecision: null, mergeQueueEntry: null,
            autoMergeRequest: { mergeMethod: "SQUASH", enabledAt: "2026-01-03T00:00:00Z" },
            viewerCanEnableAutoMerge: false, viewerCanDisableAutoMerge: true } } }
          : original(query, vars);
        await expect(getPr({ workspaceId, prNumber: pr.number })).resolves.toMatchObject({
          autoMerge: { method: "squash", enabledAt: Date.parse("2026-01-03T00:00:00Z") },
          canEnableAutoMerge: false,
          canDisableAutoMerge: true,
        });
      } finally {
        mock.octokit.graphql = original;
      }
    });

    describe("setPrAutoMerge", () => {
      it("turns auto-merge on with the method for the head the person saw, and off", async () => {
        const pr = await createPr({ workspaceId, title: "t", body: "b" });
        const original = mock.octokit.graphql;
        const sent: Array<{ query: string; vars: Record<string, unknown> }> = [];
        try {
          mock.octokit.graphql = async (query: string, vars: unknown) => {
            sent.push({ query, vars: vars as Record<string, unknown> });
            return query.includes("enablePullRequestAutoMerge")
              ? { enablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: { mergeMethod: "MERGE", enabledAt: null } } } }
              : { disablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: null } } };
          };
          await expect(setPrAutoMerge({ workspaceId, prNumber: pr.number, enable: true, method: "merge", expectedHeadSha: pr.headSha }))
            .resolves.toEqual({ autoMerge: { method: "merge", enabledAt: null } });
          expect(sent[0]?.vars).toEqual({ id: mock.getPr(pr.number)!.node_id, method: "MERGE", head: pr.headSha });
          await expect(setPrAutoMerge({ workspaceId, prNumber: pr.number, enable: false })).resolves.toEqual({ autoMerge: null });
          expect(sent[1]?.query).toContain("disablePullRequestAutoMerge");
        } finally {
          mock.octokit.graphql = original;
        }
      });

      it("says plainly why GitHub refused", async () => {
        const pr = await createPr({ workspaceId, title: "t", body: "b" });
        const original = mock.octokit.graphql;
        try {
          mock.octokit.graphql = async () => {
            throw Object.assign(new Error("Request failed"), { errors: [{ message: "Pull request Auto merge is not allowed for this repository" }] });
          };
          await expect(setPrAutoMerge({ workspaceId, prNumber: pr.number, enable: true, method: "squash" }))
            .rejects.toMatchObject({ code: "GITHUB_API_ERROR", message: "Auto-merge is turned off for this repository." });
        } finally {
          mock.octokit.graphql = original;
        }
      });

      it("refuses a PR that moved past the head the person saw", async () => {
        const pr = await createPr({ workspaceId, title: "t", body: "b" });
        await expect(setPrAutoMerge({ workspaceId, prNumber: pr.number, enable: true, method: "squash", expectedHeadSha: "b".repeat(40) }))
          .rejects.toMatchObject({ code: "PR_CHANGED" });
      });
    });

    it("reports the base repository's allowed merge method and the connected user's permission", async () => {
      const pr = await createPr({ workspaceId, title: "t", body: "b" });
      Object.assign(mock.getPr(pr.number)!, {
        draft: false,
        mergeable: true,
        mergeable_state: "clean",
      });
      mock.setRepoGetResponse(() => ({ data: {
        allow_squash_merge: false,
        allow_merge_commit: false,
        allow_rebase_merge: true,
        permissions: { push: false, admin: false, pull: true },
      } }));
      await expect(getPr({ workspaceId, prNumber: pr.number })).resolves.toMatchObject({
        allowedMergeMethods: ["rebase"],
        canMerge: false,
      });
      expect(mock.calls).toContainEqual({ method: "repos.get", args: { owner: "Acme", repo: "example" } });
    });

    it("reads unknown PRs and caches settings by repository without inventing missing methods", async () => {
      const pr = await createPr({ workspaceId, title: "t", body: "b" });
      Object.assign(mock.getPr(pr.number)!, { draft: false, mergeable_state: "unknown" });
      mock.setRepoGetResponse(() => ({ data: { permissions: { push: false, pull: true } } }));
      const args = { workspaceId, prNumber: pr.number };
      for (let read = 0; read < 2; read++) {
        const result = await getPr(args);
        expect(result).toMatchObject({ canMerge: false });
        expect(result.allowedMergeMethods).toBeUndefined();
      }
      expect(mock.calls.filter(({ method }) => method === "repos.get")).toHaveLength(1);
    });

    it("refreshes repository settings after their cache expires", async () => {
      const pr = await createPr({ workspaceId, title: "t", body: "b" });
      const args = { workspaceId, prNumber: pr.number };
      const clock = vi.spyOn(Date, "now");
      try {
        clock.mockReturnValue(100);
        mock.setRepoGetResponse(() => ({ data: { private: false, allow_rebase_merge: true } }));
        await expect(getPr(args)).resolves.toMatchObject({
          baseRepositoryPrivate: false, allowedMergeMethods: ["rebase"],
        });
        mock.setRepoGetResponse(() => ({ data: { private: true, allow_merge_commit: true } }));
        clock.mockReturnValue(60_100);
        await expect(getPr(args)).resolves.toMatchObject({ allowedMergeMethods: ["rebase"] });
        clock.mockReturnValue(120_100);
        await expect(getPr(args)).resolves.toMatchObject({
          baseRepositoryPrivate: true, allowedMergeMethods: ["merge"],
        });
      } finally {
        clock.mockRestore();
      }
    });

    it("counts required deployment statuses while retaining the deployment cards", async () => {
      const pr = await createPr({ workspaceId, title: "t", body: "b" });
      mock.octokit.repos.getBranch.mockResolvedValueOnce({
        data: { protection: { required_status_checks: { contexts: ["Preview deployment", "Required deployment"] } } },
      });
      mock.octokit.repos.listCommitStatusesForRef.mockResolvedValueOnce({ data: [
        { context: "Preview deployment", state: "success" },
        { context: "Required deployment", state: "failure" },
        { context: "Optional deployment", state: "success" },
      ] });
      const result = await getPrChecks({ workspaceId, prNumber: pr.number });
      expect(result.deployments).toHaveLength(3);
      expect(result.expected).toEqual([]);
      expect(result.checks).toMatchObject([
        { name: "Preview deployment", required: true, conclusion: "success" },
        { name: "Required deployment", required: true, conclusion: "failure" },
      ]);
      expect(result).toMatchObject({ total: 2, passed: 1, failed: 1, pending: 0 });
    });

    it("counts all failing check conclusions in the Local summary", async () => {
      const pr = await createPr({ workspaceId, title: "t", body: "b" });
      mock.octokit.checks.listForRef.mockResolvedValueOnce({ data: { check_runs:
        ["action_required", "startup_failure", "stale"].map((conclusion) => ({
          name: conclusion, status: "completed", conclusion,
        })),
      } });
      await expect(getPrChecks({ workspaceId, prNumber: pr.number })).resolves.toMatchObject({
        total: 3, passed: 0, failed: 3, pending: 0,
      });
    });

    it("carries the pull request's totals, reviewers, assignees and labels", async () => {
      const pr = await createPr({ workspaceId, title: "rail", body: "" });
      Object.assign(mock.getPr(pr.number)!, {
        user: { login: "test-user", avatar_url: "https://avatars.githubusercontent.com/u/9" },
        additions: 39,
        deletions: 47,
        changed_files: 4,
        requested_reviewers: [{ login: "priya" }],
        assignees: [{ login: "alex", avatar_url: null }],
        labels: [{ name: "bug", color: "d73a4a" }, { name: "odd", color: "zz" }],
      });
      await expect(getPr({ workspaceId, prNumber: pr.number })).resolves.toMatchObject({
        additions: 39,
        deletions: 47,
        changedFiles: 4,
        authorAvatarUrl: "https://avatars.githubusercontent.com/u/9",
        requestedReviewers: [{ login: "priya", avatarUrl: null }],
        assignees: [{ login: "alex", avatarUrl: null }],
        labels: [
          { name: "bug", color: "d73a4a" },
          { name: "odd", color: null },
        ],
      });
    });

    it("recomputes behindBy when the PR base changes without a head push", async () => {
      const pr = await createPr({ workspaceId, title: "behind", body: "" });
      const payload = mock.getPr(pr.number)!;
      payload.mergeable_state = "behind";
      mock.setBehindBy(`main...${payload.head.label}`, 2);

      await expect(
        getPr({ workspaceId, prNumber: pr.number }),
      ).resolves.toMatchObject({ behindBy: 2 });

      payload.base.ref = "release";
      mock.setBehindBy(`release...${payload.head.label}`, 5);
      await expect(
        getPr({ workspaceId, prNumber: pr.number }),
      ).resolves.toMatchObject({ behindBy: 5 });

      expect(
        mock.calls.filter(
          (call) => call.method === "repos.compareCommitsWithBasehead",
        ),
      ).toHaveLength(2);
    });

    it("listPrs returns open PRs", async () => {
      await createPr({ workspaceId, title: "a", body: "" });
      await createPr({ workspaceId, title: "b", body: "" });
      const list = await listPrs({
        owner: "Acme",
        repo: "example",
        state: "open",
      });
      expect(list.length).toBe(2);
    });

    it("retries one transient 401 before clearing the credential", async () => {
      let attempts = 0;
      const original = mock.octokit.pulls.list;
      mock.octokit.pulls.list = async (args) => {
        attempts += 1;
        if (attempts === 1) {
          throw makeGithubError(401, "Bad credentials");
        }
        return original(args);
      };

      await expect(
        listPrs({ owner: "Acme", repo: "example", state: "open" }),
      ).resolves.toEqual([]);
      expect(attempts).toBe(2);
      expect(await store.store.get()).toBe("ghp_test_token");
      mock.octokit.pulls.list = original;
    });

    it("classifies a repository 404 without clearing the credential", async () => {
      const original = mock.octokit.pulls.list;
      mock.octokit.pulls.list = async () => {
        throw makeGithubError(404, "Not Found");
      };

      await expect(
        listPrs({ owner: "Acme", repo: "missing", state: "open" }),
      ).rejects.toMatchObject({
        code: "GITHUB_REPO_NOT_INSTALLED",
        message: expect.stringContaining("not available"),
      });
      expect(await store.store.get()).toBe("ghp_test_token");
      mock.octokit.pulls.list = original;
    });

    it("rotates a rejected App token before retrying the API call", async () => {
      let token: string | null = "rejected-app-token";
      let attempts = 0;
      const clear = vi.fn(async () => {
        token = null;
      });
      const refreshAfterRejection = vi.fn(async (rejectedToken: string) => {
        expect(rejectedToken).toBe("rejected-app-token");
        token = "rotated-app-token";
        return token;
      });
      setTokenStoreForTesting({
        async get() {
          return token;
        },
        async set(value) {
          token = value;
        },
        clear,
        refreshAfterRejection,
      });
      setOctokitFactoryForTesting(
        (factoryToken) =>
          ({
            ...mock.octokit,
            pulls: {
              ...mock.octokit.pulls,
              async list(args: {
                owner: string;
                repo: string;
                state?: string;
              }) {
                attempts += 1;
                if (factoryToken === "rejected-app-token") {
                  throw makeGithubError(401, "Bad credentials");
                }
                return mock.octokit.pulls.list(args);
              },
            },
          }) as never,
      );

      await expect(
        listPrs({ owner: "Acme", repo: "example", state: "open" }),
      ).resolves.toEqual([]);
      expect(attempts).toBe(2);
      expect(refreshAfterRejection).toHaveBeenCalledOnce();
      expect(clear).not.toHaveBeenCalled();
      expect(token).toBe("rotated-app-token");
    });

    it("does not clear a newer reconnect that races with the rejected retry", async () => {
      let token: string | null = "rejected-app-token";
      const clearAfterRejection = vi.fn(async (rejectedToken: string) => {
        if (token !== rejectedToken) return false;
        token = null;
        return true;
      });
      setTokenStoreForTesting({
        async get() {
          return token;
        },
        async set(value) {
          token = value;
        },
        async clear() {
          token = null;
        },
        async refreshAfterRejection() {
          token = "rotated-app-token";
          return token;
        },
        clearAfterRejection,
      });
      setOctokitFactoryForTesting(
        (factoryToken) =>
          ({
            ...mock.octokit,
            pulls: {
              ...mock.octokit.pulls,
              async list() {
                if (factoryToken === "rotated-app-token") {
                  // A user reconnect wins while this already-started retry is
                  // still in flight.
                  token = "newly-connected-token";
                }
                throw makeGithubError(401, "Bad credentials");
              },
            },
          }) as never,
      );

      await expect(
        listPrs({ owner: "Acme", repo: "example", state: "open" }),
      ).rejects.toMatchObject({ code: "NOT_AUTHENTICATED" });
      expect(clearAfterRejection).toHaveBeenCalledWith("rotated-app-token");
      expect(token).toBe("newly-connected-token");
    });

    it("preserves a rotating pair when rejected-token refresh is unavailable", async () => {
      let token: string | null = "rejected-app-token";
      const clear = vi.fn(async () => {
        token = null;
      });
      const refreshAfterRejection = vi.fn(async () => null);
      setTokenStoreForTesting({
        async get() {
          return token;
        },
        async set(value) {
          token = value;
        },
        clear,
        refreshAfterRejection,
      });
      setOctokitFactoryForTesting(
        () =>
          ({
            ...mock.octokit,
            pulls: {
              ...mock.octokit.pulls,
              async list() {
                throw makeGithubError(401, "Bad credentials");
              },
            },
          }) as never,
      );

      await expect(
        listPrs({ owner: "Acme", repo: "example", state: "open" }),
      ).rejects.toMatchObject({ code: "NOT_AUTHENTICATED" });
      expect(refreshAfterRejection).toHaveBeenCalledOnce();
      expect(clear).not.toHaveBeenCalled();
      expect(token).toBe("rejected-app-token");
    });

    // The remembered login is what resolveNewBranchPrefix stamps onto every
    // new workspace branch under `branch_prefix_type = "github"`. A background
    // gh.* call is the only credential clear most users ever hit, so leaving
    // the login behind means every workspace created after a revoked token
    // carries a disconnected account's name — and a created branch is
    // permanent, where falling back to `zeros/` is not.
    it("forgets the remembered login when a background call's credential is rejected", async () => {
      store.setToken("ghp_will_be_revoked");
      mock.setUser({ login: "octo-user" });
      await getAuthStatus();
      expect(cachedGithubLogin()).toBe("octo-user");

      setOctokitFactoryForTesting(
        () =>
          ({
            ...mock.octokit,
            pulls: {
              ...mock.octokit.pulls,
              async list() {
                throw makeGithubError(401, "Bad credentials");
              },
            },
          }) as never,
      );

      await expect(
        listPrs({ owner: "Acme", repo: "example", state: "open" }),
      ).rejects.toMatchObject({ code: "NOT_AUTHENTICATED" });
      expect(await store.store.get()).toBeNull();
      expect(cachedGithubLogin()).toBeNull();
    });
  });

  describe("mergePr", () => {
    beforeEach(() => {
      store.setToken("ghp_test_token");
    });

    it("merges and bumps workspace status to done", async () => {
      const pr = await createPr({
        workspaceId,
        title: "ready to merge",
        body: "",
      });
      const result = await mergePr({
        workspaceId,
        prNumber: pr.number,
        method: "squash",
      });
      expect(result.sha).toMatch(/^[0-9a-f]{40}$/);
      const merged = await getPr({ workspaceId, prNumber: pr.number });
      expect(merged.mergeCommitSha).toBe(result.sha);
      const refreshed = getWorkspace(workspaceId);
      expect(refreshed.status).toBe("done");
      expect(refreshed.prState).toBe("merged");
    });

    it("sends the reviewed head so GitHub merges only those commits", async () => {
      const pr = await createPr({ workspaceId, title: "fenced", body: "" });
      await mergePr({ workspaceId, prNumber: pr.number, method: "squash", expectedHeadSha: pr.headSha });
      expect(mock.calls).toContainEqual({
        method: "pulls.merge",
        args: expect.objectContaining({ pull_number: pr.number, sha: pr.headSha }),
      });
    });

    it("explains a refusal when the PR moved past the reviewed head", async () => {
      const pr = await createPr({ workspaceId, title: "moved", body: "" });
      await expect(
        mergePr({ workspaceId, prNumber: pr.number, method: "squash", expectedHeadSha: "b".repeat(40) }),
      ).rejects.toMatchObject({
        code: "PR_CHANGED",
        message: "The pull request changed on GitHub.",
      });
      expect(getWorkspace(workspaceId).prState).not.toBe("merged");
    });

    describe("deleteBranch", () => {
      function headBranch(data: { protected?: boolean; sha?: string }) {
        const pr = mock.getPr(100);
        vi.mocked(mock.octokit.repos.getBranch).mockResolvedValue({
          data: { protected: data.protected ?? false, commit: { sha: data.sha ?? pr?.head.sha } },
        } as never);
      }
      function deleteRef(impl: () => Promise<unknown> = async () => ({ status: 204 })) {
        const fn = vi.fn(impl);
        (mock.octokit as unknown as { git: unknown }).git = { deleteRef: fn };
        return fn;
      }

      it("deletes the merged head branch on GitHub", async () => {
        const pr = await createPr({ workspaceId, title: "clean up", body: "" });
        headBranch({});
        const remove = deleteRef();
        const result = await mergePr({ workspaceId, prNumber: pr.number, method: "squash", deleteBranch: true });
        expect(remove).toHaveBeenCalledWith({ owner: "Acme", repo: "example", ref: `heads/${pr.headBranch}` });
        expect(result.branchDeletion).toEqual({ status: "deleted", branch: pr.headBranch });
      });

      it("leaves the branch to a repository that deletes head branches itself", async () => {
        const pr = await createPr({ workspaceId, title: "auto", body: "" });
        mock.setRepoGetResponse(() => ({ data: { permissions: { push: true }, delete_branch_on_merge: true } }));
        const remove = deleteRef();
        const result = await mergePr({ workspaceId, prNumber: pr.number, method: "squash", deleteBranch: true });
        expect(remove).not.toHaveBeenCalled();
        expect(result.branchDeletion).toMatchObject({ status: "skipped", reason: "repository" });
      });

      it("keeps a protected branch, a moved branch and one another open PR uses", async () => {
        const pr = await createPr({ workspaceId, title: "kept", body: "" });
        const remove = deleteRef();
        headBranch({ protected: true });
        const merged = await mergePr({ workspaceId, prNumber: pr.number, method: "squash", deleteBranch: true });
        expect(merged.branchDeletion).toMatchObject({ status: "skipped", reason: "protected" });

        const second = await createPr({ workspaceId, title: "moved", body: "" });
        vi.mocked(mock.octokit.repos.getBranch).mockResolvedValue({ data: { protected: false, commit: { sha: "c".repeat(40) } } } as never);
        expect((await mergePr({ workspaceId, prNumber: second.number, method: "squash", deleteBranch: true })).branchDeletion)
          .toMatchObject({ status: "skipped", reason: "moved" });

        const third = await createPr({ workspaceId, title: "stacked", body: "" });
        await createPr({ workspaceId, title: "still open", body: "" });
        headBranch({ sha: mock.getPr(third.number)?.head.sha });
        expect((await mergePr({ workspaceId, prNumber: third.number, method: "squash", deleteBranch: true })).branchDeletion)
          .toMatchObject({ status: "skipped", reason: "open-pull-requests" });
        expect(remove).not.toHaveBeenCalled();
      });

      it("keeps a fork's head branch", async () => {
        const pr = await createPr({ workspaceId, title: "fork", body: "" });
        mock.getPr(pr.number)!.head.repo = { full_name: "contributor/example" };
        const remove = deleteRef();
        const result = await mergePr({ workspaceId, prNumber: pr.number, method: "squash", deleteBranch: true });
        expect(result.branchDeletion).toMatchObject({ status: "skipped", reason: "fork" });
        expect(remove).not.toHaveBeenCalled();
      });

      it("reports a refused deletion without failing the merge", async () => {
        const pr = await createPr({ workspaceId, title: "refused", body: "" });
        headBranch({});
        deleteRef(async () => { throw makeGithubError(403, "Resource not accessible by integration"); });
        const result = await mergePr({ workspaceId, prNumber: pr.number, method: "squash", deleteBranch: true });
        expect(result.sha).toMatch(/^[0-9a-f]{40}$/);
        expect(result.branchDeletion?.status).toBe("failed");
        expect(getWorkspace(workspaceId).prState).toBe("merged");
      });

      it("reads nothing more when the merge does not ask", async () => {
        const pr = await createPr({ workspaceId, title: "plain", body: "" });
        const result = await mergePr({ workspaceId, prNumber: pr.number, method: "squash" });
        expect(result.branchDeletion).toBeUndefined();
        expect(mock.octokit.repos.getBranch).not.toHaveBeenCalled();
      });
    });
  });

  describe("auth fallthrough", () => {
    it("createPr without a token throws NOT_AUTHENTICATED", async () => {
      // Token is null at start of test.
      await expect(
        createPr({ workspaceId, title: "t", body: "b" }),
      ).rejects.toMatchObject({ code: "NOT_AUTHENTICATED" });
    });
  });
});
