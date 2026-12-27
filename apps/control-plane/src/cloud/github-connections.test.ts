import { describe, expect, it, vi } from "vitest";
import { CloudGithubConnections, cloudGithubCredentialRetirement } from "./github-connections.js";
import { sealGithubCredential } from "./github-credential-envelope.js";
import type {
  CloudGithubConnectionStore,
  CloudGithubCredentialSnapshot,
} from "./github-connections-store.js";
import type { GithubBackendConfig } from "../config.js";
import { HttpError } from "../authz.js";
import { createHash, randomUUID } from "node:crypto";

const scope = {
  organizationId: "00000000-0000-4000-8000-000000000001",
  userId: "00000000-0000-4000-8000-000000000002",
};
const identity = { id: "12", login: "contributor" };
const repository = {
  id: 42,
  name: "project",
  owner: { login: "owner" },
  default_branch: "main",
  private: true,
  archived: false,
  permissions: { pull: true, push: true },
};
const config = {
  appId: 99,
  apiBaseUrl: "https://api.github.com",
  webBaseUrl: "https://github.com",
  appSlug: "zeros-test",
  clientId: "test-client",
  clientSecret: "synthetic-client-secret",
  oauthCallbackUrl: "https://api.example.test/v1/github/oauth/callback",
} as GithubBackendConfig;
function fixture(method: "pat" | "github-app" = "pat") {
  const assertCurrent = vi.fn(async () => {});
  const snapshot: CloudGithubCredentialSnapshot = {
    generation: "g1",
    identity,
    assertCurrent,
    material:
      method === "pat"
        ? { method, accessToken: "synthetic-personal-token", expiresAt: null }
        : {
            method,
            accessToken: "synthetic-app-token",
            refreshToken: "synthetic-refresh-token",
            expiresAt: Date.now() + 3_600_000,
            refreshExpiresAt: Date.now() + 86_400_000,
          },
  };
  const store = {
    credential: vi.fn(async () => snapshot),
    selectedIdentity: vi.fn(async () => ({ identity, assertCurrent })),
    assertCurrent: vi.fn(async () => {}),
    save: vi.fn(async () => {}),
    patSaveGuard: vi.fn(async () => async () => {}),
    fingerprint: vi.fn(async () => "g1"),
    status: vi.fn(),
    statusCredential: vi.fn(async (scope: unknown) => {
      const status = await store.status(scope);
      return { status, credential: status?.selectedMethod ? snapshot : null };
    }),
    beginOauth: vi.fn(async () => "g2"),
    consumeOauth: vi.fn(),
    cancelOauth: vi.fn(),
    lockCurrent: vi.fn(async () => {}),
  };
  const fetcher = vi.fn(async (url: string | URL | Request) => {
    const path = new URL(String(url)).pathname;
    return Response.json(
      path === "/user"
        ? { id: 12, login: "contributor" }
        : path.endsWith("/branches")
          ? []
          : repository,
    );
  });
  const service = new CloudGithubConnections(
    store as unknown as CloudGithubConnectionStore,
    config,
    fetcher as typeof fetch,
  );
  return { service, store, fetcher, snapshot, assertCurrent };
}
describe("selected cloud GitHub credentials", () => {
  it("recovers one typed identity 401 through the selected credential lease", async () => {
    const f = fixture("github-app"), fresh = { ...f.snapshot, material: { ...f.snapshot.material, accessToken: "synthetic-fresh-user" } };
    f.store.credential.mockResolvedValueOnce(f.snapshot).mockResolvedValueOnce(fresh);
    f.fetcher.mockResolvedValueOnce(new Response(null, { status: 401 }));
    expect((await f.service.access(scope)).material.accessToken).toBe("synthetic-fresh-user");
    expect(f.store.credential).toHaveBeenCalledTimes(2);
    expect(f.store.credential).toHaveBeenLastCalledWith(scope, expect.objectContaining({ exchange: expect.any(Function) }), createHash("sha256").update(f.snapshot.material.accessToken).digest("hex"));
    expect(f.fetcher).toHaveBeenCalledTimes(2);
  });
  it("passes on the profile photo only when it is a plain https URL", async () => {
    const f = fixture("github-app");
    f.fetcher.mockResolvedValueOnce(Response.json({ id: 12, login: "contributor", avatar_url: "https://avatars.githubusercontent.com/u/12" }));
    expect((await f.service.access(scope)).avatarUrl).toBe("https://avatars.githubusercontent.com/u/12");
    f.fetcher.mockResolvedValueOnce(Response.json({ id: 12, login: "contributor", avatar_url: "http://avatars.example/u/12" }));
    expect(await f.service.access(scope)).not.toHaveProperty("avatarUrl");
  });
  it.each([401, 403])("bounds identity recovery without replaying a mutation on HTTP %s", async status => {
    const f = fixture("github-app");
    f.fetcher.mockImplementation(async () => new Response(null, { status }));
    await expect(f.service.access(scope)).rejects.toMatchObject({ code: status === 401 ? "github_authorization_expired" : "github_cloud_access_denied" });
    expect(f.store.credential).toHaveBeenCalledTimes(status === 401 ? 2 : 1);
    expect(f.fetcher.mock.calls.every(([url]) => new URL(String(url)).pathname === "/user")).toBe(true);
  });
  it.each(["pat", "github-app"] as const)("derives Git identity from the selected %s profile without new scopes", async method => {
    const f = fixture(method);
    f.fetcher.mockResolvedValue(Response.json({ id: 12, login: "renamed", name: "Fixture Contributor" }));
    expect(await f.service.gitIdentity(scope)).toEqual({ name: "Fixture Contributor", email: "12+renamed@users.noreply.github.com" });
    expect(f.fetcher.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(["/user"]);
    expect(f.assertCurrent).toHaveBeenCalled();
  });
  it.each([null, "", "bad\nname", "x".repeat(257)])("falls back to the verified login for an unusable profile name", async name => {
    const f = fixture();
    f.fetcher.mockResolvedValue(Response.json({ id: 12, login: "contributor", name }));
    expect(await f.service.gitIdentity(scope)).toEqual({ name: "contributor", email: "12+contributor@users.noreply.github.com" });
  });
  it("retains the selected identity during a profile outage so configuration can still withdraw provider credentials", async () => {
    const f = fixture();
    f.fetcher.mockResolvedValue(new Response(null, { status: 503 }));
    expect(await f.service.gitIdentity(scope)).toEqual({ name: "contributor", email: "12+contributor@users.noreply.github.com" });
    expect(f.store.selectedIdentity).toHaveBeenCalledWith(scope);
    f.assertCurrent.mockRejectedValue(new HttpError(409, "github_authorization_changed", "changed"));
    await expect(f.service.gitIdentity(scope)).rejects.toMatchObject({ code: "github_authorization_changed" });
  });
  it("distinguishes no connection from an unknown or replaced identity", async () => {
    const f = fixture();
    f.store.credential.mockRejectedValueOnce(new HttpError(403, "github_connection_required", "required"));
    expect(await f.service.gitIdentity(scope)).toBeNull();
    f.store.credential.mockRejectedValueOnce(new Error("private"));
    await expect(f.service.gitIdentity(scope)).rejects.toThrow("private");
    f.fetcher.mockResolvedValue(Response.json({ id: 77, login: "contributor" }));
    await expect(f.service.gitIdentity(scope)).rejects.toMatchObject({ code: "github_authorization_changed" });
  });
  it.each(["pat", "github-app"] as const)(
    "uses only the selected %s for user-attributed APIs",
    async (method) => {
      const { service, fetcher, snapshot } = fixture(method);
      const access = await service.access(scope);
      await access.api.repository({ repository: "owner/project" });
      expect(fetcher.mock.calls.map((call) => String(call[0]))).toEqual([
        "https://api.github.com/user",
        "https://api.github.com/repos/owner/project",
      ]);
      for (const call of fetcher.mock.calls as unknown as [
        string,
        RequestInit,
      ][])
        expect(new Headers(call[1].headers).get("authorization")).toBe(
          `Bearer ${snapshot.material.accessToken}`,
        );
    },
  );
  it("requires the immutable GitHub human, even if a login spelling matches", async () => {
    const { service, fetcher } = fixture();
    fetcher.mockResolvedValue(Response.json({ id: 77, login: "contributor" }));
    await expect(service.access(scope)).rejects.toMatchObject({
      code: "github_authorization_changed",
    });
  });
  it("pins configuration admission to the observed repository and generation through commit", async () => {
    const { service, store, fetcher } = fixture();
    const admitted = await service.authorizeRepositoryConfiguration(
      scope.organizationId,
      scope.userId,
      "owner/project",
    );
    expect(admitted.repositoryId).toBe("42");
    expect(
      fetcher.mock.calls.map(([url]) => new URL(String(url)).pathname),
    ).toEqual(["/user", "/repos/owner/project", "/repositories/42/branches"]);
    const tx = {} as Parameters<typeof admitted.assertCurrent>[0];
    await admitted.assertCurrent(tx);
    expect(store.lockCurrent).toHaveBeenCalledExactlyOnceWith(tx, scope, "g1");
    store.lockCurrent.mockRejectedValueOnce(new Error("connection changed"));
    await expect(admitted.assertCurrent(tx)).rejects.toThrow(
      "connection changed",
    );
  });
  it("does not fall back to another connection after expiry or revocation", async () => {
    const { service, store, fetcher } = fixture();
    store.credential.mockRejectedValue(
      new Error("selected connection unavailable"),
    );
    await expect(service.access(scope)).rejects.toThrow(
      "selected connection unavailable",
    );
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("proves Contents read instead of treating metadata-only access as source access", async () => {
    const { service, fetcher } = fixture();
    fetcher.mockImplementation(async (url) =>
      new URL(String(url)).pathname.endsWith("/branches")
        ? new Response(null, { status: 403 })
        : Response.json(
            new URL(String(url)).pathname === "/user"
              ? { id: 12, login: "contributor" }
              : repository,
          ),
    );
    await expect(
      service.check({
        ...scope,
        owner: "owner",
        repositories: ["project"],
        access: "read",
      }),
    ).rejects.toMatchObject({ code: "github_cloud_access_denied" });
  });
  it("offers only repositories this GitHub App can clone, not every repository the human can see", async () => {
    const { service, fetcher } = fixture("github-app");
    const reachable = { ...repository, id: 42, name: "project", owner: { login: "owner" } };
    const outside = { ...repository, id: 43, name: "public-elsewhere", owner: { login: "owner" }, private: false };
    fetcher.mockImplementation(async (url: string | URL | Request) => {
      const path = new URL(String(url)).pathname;
      if (path === "/user") return Response.json({ id: 12, login: "contributor" });
      if (path === "/user/installations") return Response.json({ total_count: 3, installations: [
        { id: 7, app_id: 99, account: { login: "owner" }, suspended_at: null },
        { id: 8, app_id: 123, account: { login: "owner" }, suspended_at: null },
        { id: 9, app_id: 99, account: { login: "paused" }, suspended_at: "2026-11-01T00:00:00Z" },
      ] });
      if (path === "/user/installations/7/repositories") return Response.json({ total_count: 1, repositories: [reachable] });
      if (path === "/user/repos") return Response.json([reachable, outside]);
      return Response.json({ message: "Not Found" }, { status: 404 });
    });
    const page = await service.repositories(scope, 1);
    expect(page.repositories.map(row => `${row.owner}/${row.name}`)).toEqual(["owner/project"]);
    expect(page).toMatchObject({ nextPage: null, complete: true });
    const paths = fetcher.mock.calls.map(([url]) => new URL(String(url)).pathname);
    expect(paths).not.toContain("/user/repos");
    expect(paths).not.toContain("/user/installations/8/repositories");
    expect(paths).not.toContain("/user/installations/9/repositories");
  });

  it("keeps offering every repository a personal access token can see", async () => {
    const { service, fetcher } = fixture("pat");
    const outside = { ...repository, id: 43, name: "public-elsewhere", private: false };
    fetcher.mockImplementation(async (url: string | URL | Request) =>
      Response.json(new URL(String(url)).pathname === "/user" ? { id: 12, login: "contributor" } : [repository, outside]));
    const page = await service.repositories(scope, 1);
    expect(page.repositories.map(row => row.name)).toEqual(["project", "public-elsewhere"]);
  });

  it("lists an App's repositories most recently pushed first, then by name", async () => {
    const { service, fetcher } = fixture("github-app");
    const row = (id: number, name: string, pushed_at: string | null) => ({ ...repository, id, name, owner: { login: "owner" }, pushed_at });
    fetcher.mockImplementation(async (url: string | URL | Request) => {
      const path = new URL(String(url)).pathname;
      if (path === "/user") return Response.json({ id: 12, login: "contributor" });
      if (path === "/user/installations") return Response.json({ total_count: 1, installations: [
        { id: 7, app_id: 99, account: { login: "owner" }, suspended_at: null },
      ] });
      if (path === "/user/installations/7/repositories") return Response.json({ total_count: 4, repositories: [
        row(1, "alpha", "2026-12-01T00:00:00Z"), row(2, "never", null), row(3, "zeta", "2026-12-15T00:00:00Z"), row(4, "beta", "2026-12-01T00:00:00Z"),
      ] });
      return Response.json({ message: "Not Found" }, { status: 404 });
    });
    const page = await service.repositories(scope, 1);
    expect(page.repositories.map(row => row.name)).toEqual(["zeta", "alpha", "beta", "never"]);
  });

  it("asks GitHub for a personal access token's repositories most recently pushed first", async () => {
    const { service, fetcher } = fixture("pat");
    fetcher.mockImplementation(async (url: string | URL | Request) =>
      Response.json(new URL(String(url)).pathname === "/user" ? { id: 12, login: "contributor" } : [repository]));
    await service.repositories(scope, 1);
    const listed = fetcher.mock.calls.map(([url]) => new URL(String(url))).find(url => url.pathname === "/user/repos");
    expect(listed?.searchParams.get("sort")).toBe("pushed");
    expect(listed?.searchParams.get("direction")).toBe("desc");
  });

  it("rejects requested writes for a read-only human", async () => {
    const { service, fetcher } = fixture();
    fetcher.mockImplementation(async (url) =>
      Response.json(
        new URL(String(url)).pathname === "/user"
          ? { id: 12, login: "contributor" }
          : { ...repository, permissions: { pull: true, push: false } },
      ),
    );
    await expect(
      service.check({
        ...scope,
        owner: "owner",
        repositories: ["project"],
        access: "write",
      }),
    ).rejects.toMatchObject({ code: "github_cloud_write_denied" });
  });
  it("fences the saved PAT against a reconnect while validation is in flight", async () => {
    const { service, store } = fixture();
    store.assertCurrent.mockRejectedValue(new Error("changed"));
    await expect(
      service.connectPat(scope, "g1", "synthetic-pat"),
    ).rejects.toThrow("changed");
    expect(store.save).not.toHaveBeenCalled();
  });
  it("keeps OAuth state, PKCE, and the selected generation together", async () => {
    const { service, store } = fixture();
    const result = await service.begin(scope, "g1");
    const url = new URL(result.url);
    expect(result.generation).toBe("g2");
    expect(url.origin).toBe("https://github.com");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("state")).toMatch(/^zcg_/);
    expect(store.beginOauth).toHaveBeenCalledWith(
      scope,
      "g1",
      url.searchParams.get("state"),
      expect.any(String),
    );
    expect(result).not.toHaveProperty("verifier");
  });
  it("starts an install-first attempt on GitHub's installation page, as Local does", async () => {
    const { service, store } = fixture();
    const result = await service.begin(scope, "g1", true);
    const url = new URL(result.url);
    expect(`${url.origin}${url.pathname}`).toBe("https://github.com/apps/zeros-test/installations/new");
    expect(url.searchParams.get("state")).toMatch(/^zcg_/);
    expect(url.searchParams.has("code_challenge")).toBe(false);
    expect(store.beginOauth).toHaveBeenCalledWith(scope, "g1", url.searchParams.get("state"), expect.stringMatching(/^install:/));
  });
  it("exchanges an install-first code without a PKCE verifier", async () => {
    const { service, store, fetcher } = fixture("github-app");
    store.consumeOauth.mockResolvedValue({ scope, expected: "g2", verifier: "install:synthetic-verifier" });
    let exchanged = "";
    fetcher.mockImplementation(async (url: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      if (path === "/login/oauth/access_token") {
        exchanged = String(init?.body);
        return Response.json({ access_token: "synthetic-app-token", expires_in: 28800, refresh_token: "synthetic-refresh-token", refresh_token_expires_in: 15897600 });
      }
      return Response.json({ id: 12, login: "contributor" });
    });
    await expect(service.callback("zcg_synthetic", "synthetic-code", false, "install")).resolves.toBe("connected");
    expect(new URLSearchParams(exchanged).get("code")).toBe("synthetic-code");
    expect(new URLSearchParams(exchanged).has("code_verifier")).toBe(false);
    expect(store.save).toHaveBeenCalledOnce();
  });
  it("ends an install-first attempt that only changed repository access, without exchanging", async () => {
    const { service, store, fetcher } = fixture();
    store.consumeOauth.mockResolvedValue({ scope, expected: "g2", verifier: "install:synthetic-verifier" });
    await expect(service.callback("zcg_synthetic", undefined, false, "update")).resolves.toBe("updated");
    expect(store.cancelOauth).toHaveBeenCalledExactlyOnceWith(scope, "g2");
    expect(store.save).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("keeps a sign-in attempt without a code cancelled even when GitHub reports a setup action", async () => {
    const { service, store } = fixture();
    store.consumeOauth.mockResolvedValue({ scope, expected: "g2", verifier: "synthetic-verifier" });
    await expect(service.callback("zcg_synthetic", undefined, false, "update")).rejects.toMatchObject({ code: "github_oauth_cancelled" });
    expect(store.save).not.toHaveBeenCalled();
  });
  it("retires a declined browser sign-in so Settings stops waiting for its consumed state", async () => {
    const { service, store, fetcher } = fixture();
    store.consumeOauth.mockResolvedValue({
      scope,
      expected: "g2",
      verifier: "synthetic-verifier",
    });
    await expect(
      service.callback("zcg_synthetic", undefined, true),
    ).rejects.toMatchObject({ code: "github_oauth_cancelled" });
    expect(store.cancelOauth).toHaveBeenCalledExactlyOnceWith(scope, "g2");
    expect(store.save).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("does not erase a newer attempt when retiring a failed callback", async () => {
    const { service, store } = fixture();
    store.consumeOauth.mockResolvedValue({
      scope,
      expected: "g2",
      verifier: "synthetic-verifier",
    });
    store.cancelOauth.mockRejectedValueOnce(new Error("newer generation"));
    await expect(
      service.callback("zcg_synthetic", undefined, true),
    ).rejects.toMatchObject({ code: "github_oauth_cancelled" });
    expect(store.cancelOauth).toHaveBeenCalledExactlyOnceWith(scope, "g2");
    expect(store.save).not.toHaveBeenCalled();
  });
  it("does not disclose another credential or an upstream error body", async () => {
    const { service, fetcher } = fixture();
    fetcher.mockResolvedValue(
      Response.json(
        { message: "synthetic-private-provider-detail" },
        { status: 401 },
      ),
    );
    const error = await service.access(scope).catch((value) => value);
    expect(error.code).toBe("github_authorization_expired");
    expect(JSON.stringify(error)).not.toContain(
      "synthetic-private-provider-detail",
    );
  });
  it("shows a verified GitHub login rename without changing the saved human identity", async () => {
    const { service, store, fetcher } = fixture();
    store.status.mockResolvedValue({
      generation: "g1",
      selectedMethod: "pat",
      methods: {
        pat: { configured: true, login: "old-login", health: "connected" },
        "github-app": { configured: false, health: "not-connected" },
      },
    });
    fetcher.mockResolvedValue(Response.json({ id: 12, login: "renamed-user" }));
    expect((await service.status(scope)).methods.pat.login).toBe(
      "renamed-user",
    );
    expect(store.save).not.toHaveBeenCalled();
  });
  it("reports the selected method's immutable GitHub account ID with its checked health", async () => {
    const { service, store, fetcher } = fixture();
    store.status.mockResolvedValue({
      generation: "g1",
      selectedMethod: "pat",
      methods: {
        pat: { configured: true, login: "contributor", health: "connected" },
        "github-app": { configured: false, health: "not-connected" },
      },
    });
    fetcher.mockResolvedValue(Response.json({ id: 12, login: "contributor" }));
    const status = await service.status(scope);
    expect(status.methods.pat).toMatchObject({ githubUserId: "12", health: "connected" });
    expect(status.methods["github-app"]).not.toHaveProperty("githubUserId");
  });
});

describe("cloud source lists through the selected cloud connection", () => {
  // Distinct people keep the module's conditional-response cache from carrying one test's reads into another.
  const person = () => ({ organizationId: scope.organizationId, userId: randomUUID() });
  const branch = (name: string) => ({ name, commit: { sha: "a".repeat(40) }, protected: false });
  const pull = (number: number, extra: Record<string, unknown> = {}) => ({
    number, title: `Change ${number}`, html_url: `https://github.com/owner/project/pull/${number}`, draft: false,
    head: { ref: `feature-${number}`, repo: { full_name: "fork/project" } }, base: { ref: "main" }, body: "private body", ...extra });
  function serve(fetcher: ReturnType<typeof fixture>["fetcher"], routes: Record<string, () => Response>) {
    fetcher.mockImplementation(async (url: string | URL | Request) => {
      const { pathname, search } = new URL(String(url));
      const route = routes[pathname + search] ?? routes[pathname];
      return route ? route() : Response.json({ message: "Not Found" }, { status: 404 });
    });
  }
  const paths = (fetcher: ReturnType<typeof fixture>["fetcher"]) => fetcher.mock.calls.map(([url]) => {
    const value = new URL(String(url)); return value.pathname + value.search; });

  it("lists the first 100 branches with the default marked, as the selected token, without a /user read or a write", async () => {
    const { service, store, fetcher } = fixture("github-app");
    serve(fetcher, {
      "/repos/owner/project": () => Response.json(repository),
      "/repositories/42/branches?per_page=100": () => Response.json([branch("feature"), branch("main")]),
    });
    const who = person();
    expect(await service.sources(who, "owner/project", "branches")).toEqual({
      branches: [{ name: "feature", isDefault: false }, { name: "main", isDefault: true }] });
    expect(paths(fetcher)).toEqual(["/repos/owner/project", "/repositories/42/branches?per_page=100"]);
    expect(fetcher.mock.calls.every(([, init]) => new Headers(init?.headers).get("authorization") === "Bearer synthetic-app-token")).toBe(true);
    expect(store.credential).toHaveBeenCalledExactlyOnceWith(who, expect.objectContaining({ exchange: expect.any(Function) }), undefined);
    expect(store.save).not.toHaveBeenCalled();
  });

  it("lists the 50 newest open pull requests in the Mac read's shape", async () => {
    const { service, fetcher } = fixture("pat");
    serve(fetcher, {
      "/repos/owner/project": () => Response.json(repository),
      "/repositories/42/pulls?state=open&sort=created&direction=desc&per_page=50": () => Response.json([
        pull(9, { draft: true, title: "x".repeat(1_200) }), pull(8, { head: { ref: "gone", repo: null } }),
        pull(7, { html_url: "javascript:alert(1)" })]),
    });
    const { pullRequests } = await service.sources(person(), "owner/project", "pulls");
    expect(pullRequests).toEqual([
      { number: 9, title: "x".repeat(1_000), url: "https://github.com/owner/project/pull/9", isDraft: true,
        headBranch: "feature-9", baseBranch: "main", headRepository: "fork/project" },
      { number: 8, title: "Change 8", url: "https://github.com/owner/project/pull/8", isDraft: false,
        headBranch: "gone", baseBranch: "main", headRepository: null },
    ]);
    expect(JSON.stringify(pullRequests)).not.toContain("private body");
  });

  const issueRow = (number: number, extra: Record<string, unknown> = {}) => ({ number, title: `Issue ${number}`, created_at: "2026-12-20T10:00:00Z",
    html_url: `https://github.com/owner/project/issues/${number}`, state: "open", user: { login: "mira" }, body: "It fails.", comments: 1, labels: [{ name: "bug" }], ...extra });
  const issuesPath = "/repositories/42/issues?state=open&sort=created&direction=desc&per_page=100&page=1";

  it("lists open issues, finds them by GitHub's current name of the repository and reads one with its comments", async () => {
    const { service, fetcher } = fixture("github-app"), who = person();
    serve(fetcher, {
      "/repos/former/project": () => Response.json(repository),
      [issuesPath]: () => Response.json([issueRow(9), issueRow(8, { pull_request: {} })]),
      "/search/issues": () => Response.json({ total_count: 1, incomplete_results: false, items: [issueRow(4)] }),
      "/repositories/42/issues/9": () => Response.json(issueRow(9)),
      "/repositories/42/issues/9/comments?per_page=60&page=1": () => Response.json([{ user: { login: "sam" }, created_at: "2026-12-21T10:00:00Z", body: "Here too." }]),
    });
    expect(await service.issues(who, "former/project", {})).toEqual({ issues: [{ number: 9, title: "Issue 9", createdAt: "2026-12-20T10:00:00Z" }] });
    expect(await service.issues(who, "former/project", { search: "login" })).toEqual({ issues: [{ number: 4, title: "Issue 4", createdAt: "2026-12-20T10:00:00Z" }] });
    expect(new URLSearchParams(paths(fetcher).find(path => path.startsWith("/search"))!.split("?")[1]).get("q")).toBe('repo:owner/project is:issue is:open in:title "login"');
    expect(await service.issues(who, "former/project", { number: 9 })).toMatchObject({ number: 9, author: "mira", labels: ["bug"], body: "It fails.",
      comments: [{ author: "sam", createdAt: "2026-12-21T10:00:00Z", body: "Here too." }], omittedComments: 0 });
  });

  it("asks for no issues where they are turned off", async () => {
    const { service, fetcher } = fixture("pat");
    serve(fetcher, { "/repos/owner/project": () => Response.json({ ...repository, has_issues: false }) });
    expect(await service.issues(person(), "owner/project", {})).toEqual({ issues: [], off: true });
    expect(paths(fetcher)).toEqual(["/repos/owner/project"]);
  });

  it("tells a connection without the right to read issues from one that can't see the repository", async () => {
    const { service, fetcher } = fixture("github-app");
    serve(fetcher, {
      "/repos/owner/project": () => Response.json(repository),
      [issuesPath]: () => Response.json({ message: "Resource not accessible by integration" }, { status: 403, headers: { "x-ratelimit-remaining": "4000" } }),
    });
    await expect(service.issues(person(), "owner/project", {})).rejects.toMatchObject({ status: 403, code: "github_issues_unavailable" });
    await expect(service.issues(person(), "owner/secret", {})).rejects.toMatchObject({ code: "github_repository_unavailable" });
  });

  it("says that an issue is gone when it was deleted, moved away or is a pull request, and that none could be read when GitHub is down", async () => {
    const answers = [Response.json(issueRow(9, { pull_request: {} })), new Response(null, { status: 404 }), new Response(null, { status: 410 }),
      new Response(null, { status: 301, headers: { location: "https://api.github.com/repositories/7/issues/3" } })];
    for (const answer of answers) {
      const { service, fetcher } = fixture("github-app");
      serve(fetcher, { "/repos/owner/project": () => Response.json(repository), "/repositories/42/issues/9": () => answer });
      await expect(service.issues(person(), "owner/project", { number: 9 })).rejects.toMatchObject({ status: 404, code: "github_issue_unavailable" });
      expect(paths(fetcher)).toEqual(["/repos/owner/project", "/repositories/42/issues/9"]);
    }
    const { service, fetcher } = fixture("github-app");
    serve(fetcher, { "/repos/owner/project": () => Response.json(repository), "/repositories/42/issues/9": () => new Response(null, { status: 502 }) });
    await expect(service.issues(person(), "owner/project", { number: 9 })).rejects.toMatchObject({ code: "github_unavailable" });
  });

  it("asks for less at a time where whole texts are too large, and fails instead of calling the list empty", async () => {
    const { service, fetcher } = fixture("pat"), who = person(), page = (size: number) => issuesPath.replace("per_page=100", `per_page=${size}`), large = () => new Response("[" + " ".repeat(2 * 1024 * 1024) + "]");
    serve(fetcher, { "/repos/owner/project": () => Response.json(repository), [issuesPath]: large, [page(20)]: () => Response.json([issueRow(9)]) });
    expect(await service.issues(who, "owner/project", {})).toMatchObject({ issues: [{ number: 9 }] });
    serve(fetcher, { "/repos/owner/project": () => Response.json(repository), [issuesPath]: large, [page(20)]: large });
    await expect(service.issues(who, "owner/project", {})).rejects.toMatchObject({ status: 503, code: "github_unavailable" });
  });

  it("still gives an issue whose comments are too large to take in", async () => {
    const { service, fetcher } = fixture("pat");
    serve(fetcher, {
      "/repos/owner/project": () => Response.json(repository),
      "/repositories/42/issues/9": () => Response.json(issueRow(9)),
      ...Object.fromEntries([60, 20].map(size => [`/repositories/42/issues/9/comments?per_page=${size}&page=1`, () => new Response("[" + " ".repeat(2 * 1024 * 1024) + "]")])),
    });
    expect(await service.issues(person(), "owner/project", { number: 9 })).toMatchObject({ comments: [], omittedComments: 1 });
  });

  it("holds only searches back once GitHub's search is used up", async () => {
    const { service, fetcher } = fixture("pat"), who = person();
    serve(fetcher, {
      "/repos/owner/project": () => Response.json(repository),
      [issuesPath]: () => Response.json([issueRow(9)]),
      "/search/issues": () => new Response(null, { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 40) } }),
    });
    await expect(service.issues(who, "owner/project", { search: "login" })).rejects.toMatchObject({ code: "github_rate_limited" });
    const asked = fetcher.mock.calls.length;
    await expect(service.issues(who, "owner/project", { search: "logout" })).rejects.toMatchObject({ code: "github_rate_limited" });
    expect(fetcher).toHaveBeenCalledTimes(asked);
    expect((await service.issues(who, "owner/project", {})).issues).toHaveLength(1);
  });

  it("answers a repository the connection cannot read as unavailable, before any list", async () => {
    const { service, fetcher } = fixture("github-app");
    serve(fetcher, {});
    await expect(service.sources(person(), "owner/secret", "branches")).rejects.toMatchObject({ code: "github_repository_unavailable" });
    expect(paths(fetcher)).toEqual(["/repos/owner/secret"]);
  });

  it("renews a rejected App token once through the credential lease and reads again", async () => {
    const { service, store, fetcher, snapshot } = fixture("github-app");
    let rejected = true;
    serve(fetcher, {
      "/repos/owner/project": () => rejected ? (rejected = false, new Response(null, { status: 401 })) : Response.json(repository),
      "/repositories/42/branches?per_page=100": () => Response.json([branch("main")]),
    });
    expect((await service.sources(person(), "owner/project", "branches")).branches).toEqual([{ name: "main", isDefault: true }]);
    expect(store.credential).toHaveBeenCalledTimes(2);
    expect(store.credential.mock.calls[1]![2]).toBe(createHash("sha256").update(snapshot.material.accessToken).digest("hex"));
  });

  it("asks GitHub conditionally, so an unchanged list is answered from its 304", async () => {
    const { service, fetcher } = fixture("pat");
    const etags: (string | null)[] = [];
    fetcher.mockImplementation(async (url: string | URL | Request, init?: RequestInit) => {
      const { pathname } = new URL(String(url)), match = new Headers(init?.headers).get("if-none-match");
      if (pathname.endsWith("/branches")) etags.push(match);
      if (match) return new Response(null, { status: 304 });
      return Response.json(pathname.endsWith("/branches") ? [branch("main")] : repository, { headers: { etag: `"${pathname}"` } });
    });
    const who = person();
    const first = await service.sources(who, "owner/project", "branches");
    expect(await service.sources(who, "owner/project", "branches")).toEqual(first);
    expect(etags).toEqual([null, '"/repositories/42/branches"']);
  });

  it("backs a rate-limited person off until GitHub's reset without asking it again, and only that person", async () => {
    const { service, fetcher } = fixture("pat");
    serve(fetcher, { "/repos/owner/project": () => new Response(null, { status: 403,
      headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 120) } }) });
    const who = person();
    await expect(service.sources(who, "owner/project", "branches")).rejects.toMatchObject({ code: "github_rate_limited" });
    const again = await service.sources(who, "owner/project", "pulls").catch((error: unknown) => error);
    expect(again).toMatchObject({ code: "github_rate_limited", retryAfterMs: expect.any(Number) });
    expect((again as { retryAfterMs: number }).retryAfterMs).toBeGreaterThan(60_000);
    expect(fetcher).toHaveBeenCalledOnce();
    await expect(service.sources(person(), "owner/project", "branches")).rejects.toMatchObject({ code: "github_rate_limited" });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});
describe("retiring an erased account's cloud GitHub credentials", () => {
  it("spends each App pair and revokes both access tokens, and leaves a PAT alone", async () => {
    const keys = { currentKeyVersion: 1, keys: { 1: Buffer.alloc(32, 4).toString("base64url") } };
    const stored = (method: "github-app" | "pat") => {
      const id = randomUUID(), generation = randomUUID();
      const material = method === "pat"
        ? { method, accessToken: "synthetic-erased-pat", expiresAt: null }
        : { method, accessToken: "synthetic-erased-access", refreshToken: "synthetic-erased-refresh",
          expiresAt: Date.now() + 3_600_000, refreshExpiresAt: Date.now() + 86_400_000 };
      const sealed = sealGithubCredential(material, { id, organizationId: scope.organizationId, userId: scope.userId, method,
        generation, version: 1, keyVersion: 1 }, keys);
      return { id, org_id: scope.organizationId, owner_user_id: scope.userId, method, generation, version: 1, key_version: 1,
        nonce: sealed.nonce, ciphertext: sealed.ciphertext, auth_tag: sealed.authTag };
    };
    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => new URL(String(url)).pathname === "/login/oauth/access_token"
      ? Response.json({ access_token: "synthetic-spent-access", refresh_token: "synthetic-spent-refresh", expires_in: 28_800,
        refresh_token_expires_in: 15_897_600, token_type: "bearer" })
      : init?.method === "DELETE" ? new Response(null, { status: 204 }) : Response.json({}, { status: 500 }));
    await cloudGithubCredentialRetirement(keys, config, fetcher as typeof fetch)([stored("github-app"), stored("pat")]);
    const calls = fetcher.mock.calls.map(([url, init]) => [new URL(String(url)).pathname, init?.method, String(init?.body ?? "")] as const);
    expect(calls).toHaveLength(3);
    expect(calls[0]).toEqual(["/login/oauth/access_token", "POST", expect.stringContaining("refresh_token=synthetic-erased-refresh")]);
    expect(calls.slice(1).map(([path, method, body]) => [path, method, JSON.parse(body).access_token]).sort()).toEqual([
      ["/applications/test-client/token", "DELETE", "synthetic-erased-access"],
      ["/applications/test-client/token", "DELETE", "synthetic-spent-access"],
    ]);
    expect(JSON.stringify(calls)).not.toContain("synthetic-erased-pat");
    expect(calls.some(([path]) => path.endsWith("/grant"))).toBe(false);
  });
});
