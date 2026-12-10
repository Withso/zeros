import { describe, expect, it, vi } from "vitest";

import {
  GithubAppClient,
  GithubAppClientError,
  aggregateGithubAppInstallations,
  githubAccountErrorKind,
} from "../github-app-client";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const validRefreshBinding = `zghrb_v1.${"a".repeat(43)}.${"b".repeat(43)}`;

describe("GitHub App control-plane client", () => {
  it("accepts only a bounded HTTPS authorization handoff", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({
        authorizeUrl:
          "https://github.com/login/oauth/authorize?state=opaque",
        state: "must-not-leave-the-client",
        expiresAt: new Date(1_060_000).toISOString(),
        flowKind: "oauth",
      }),
    );
    const client = new GithubAppClient({
      baseUrl: "https://api.zeros.test/",
      fetch: fetchImpl as typeof fetch,
      now: () => 1_000_000,
    });

    await expect(
      client.start("auth-access", {
        nonce: "n".repeat(43),
        variantKey: "github.com",
        scheme: "zeros-dev",
        installFlow: true,
        forceInstall: true,
      }),
    ).resolves.toEqual({
      authorizeUrl:
        "https://github.com/login/oauth/authorize?state=opaque",
      expiresAtMs: 1_060_000,
      flowKind: "oauth",
    });
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://api.zeros.test/v1/github/oauth/start",
      expect.objectContaining({
        headers: expect.objectContaining({
          authorization: "Bearer auth-access",
        }),
        body: JSON.stringify({
          nonce: "n".repeat(43),
          variantKey: "github.com",
          scheme: "zeros-dev",
          installFlow: true,
          forceInstall: true,
        }),
      }),
    );
  });

  it("falls back to the requested flow kind with an older control plane", async () => {
    const client = new GithubAppClient({
      baseUrl: "https://api.zeros.test",
      fetch: vi.fn(async () =>
        jsonResponse({
          authorizeUrl:
            "https://github.com/apps/zeros/installations/new?state=opaque",
          expiresAt: new Date(1_060_000).toISOString(),
        }),
      ) as typeof fetch,
      now: () => 1_000_000,
    });

    await expect(
      client.start("auth-access", {
        nonce: "n".repeat(43),
        variantKey: "github.com",
        scheme: "zeros-dev",
        installFlow: true,
      }),
    ).resolves.toMatchObject({ flowKind: "install" });
  });

  it("rejects an invented flow kind from the control plane", async () => {
    const client = new GithubAppClient({
      baseUrl: "https://api.zeros.test",
      fetch: vi.fn(async () =>
        jsonResponse({
          authorizeUrl:
            "https://github.com/login/oauth/authorize?state=opaque",
          expiresAt: new Date(1_060_000).toISOString(),
          flowKind: "configure",
        }),
      ) as typeof fetch,
      now: () => 1_000_000,
    });

    await expect(
      client.start("auth-access", {
        nonce: "n".repeat(43),
        variantKey: "github.com",
        scheme: "zeros-dev",
        installFlow: true,
      }),
    ).rejects.toMatchObject({ code: "bad_response" });
  });

  it("refuses a non-GitHub authorization destination from the control plane", async () => {
    const client = new GithubAppClient({
      baseUrl: "https://api.zeros.test",
      fetch: vi.fn(async () =>
        jsonResponse({
          authorizeUrl: "https://accounts.example/phish",
          expiresAt: new Date(1_060_000).toISOString(),
        }),
      ) as typeof fetch,
      now: () => 1_000_000,
    });

    await expect(
      client.start("auth-access", {
        nonce: "n".repeat(43),
        variantKey: "github.com",
        scheme: "zeros-dev",
        installFlow: true,
      }),
    ).rejects.toMatchObject({ code: "bad_response" });
  });

  it("rejects insecure remote URLs but permits explicit dev loopback", async () => {
    expect(
      () =>
        new GithubAppClient({
          baseUrl: "http://api.zeros.test",
        }),
    ).toThrow(/HTTPS/);
    expect(
      () =>
        new GithubAppClient({
          baseUrl: "http://127.0.0.1:8080",
          allowInsecureLoopback: true,
        }),
    ).not.toThrow();
  });

  it("requires the control-plane base URL to be a bare origin", () => {
    expect(
      () =>
        new GithubAppClient({
          baseUrl: "https://api.zeros.test/prefix",
        }),
    ).toThrow(/origin/);
    expect(
      () =>
        new GithubAppClient({
          baseUrl: "https://api.zeros.test/?redirect=elsewhere",
        }),
    ).toThrow(/origin/);
  });

  it("keeps a Zeros Dev preview's router path and nothing else", async () => {
    const preview = "https://dev-api.zeros.build/p/zd-2/0123456789ab";
    const fetchImpl = vi.fn(async () => jsonResponse({}));
    const client = new GithubAppClient({ baseUrl: `${preview}/`, fetch: fetchImpl as typeof fetch, now: () => 1_000_000 });
    await client.start("auth-access", { nonce: "n".repeat(43), variantKey: "github.com", scheme: "zeros-dev", installFlow: true }).catch(() => undefined);
    expect(String((fetchImpl.mock.calls[0] as unknown[])[0])).toMatch(new RegExp(`^${preview}/v1/`));
    for (const baseUrl of [`${preview}/v1`, "https://dev-api.example.test/p/zd-2/0123456789ab", "https://dev-api.zeros.build/p/zd-0/0123456789ab"])
      expect(() => new GithubAppClient({ baseUrl })).toThrow(/origin/);
  });

  it("validates and aggregates installation metadata", async () => {
    const client = new GithubAppClient({
      baseUrl: "https://api.zeros.test",
      fetch: vi.fn(async () =>
        jsonResponse({
          accessToken: "app-access",
          refreshToken: "app-refresh",
          refreshBinding: validRefreshBinding,
          expiresAtMs: 5_000_000,
          refreshTokenExpiresAtMs: 50_000_000,
          login: "octocat",
          variantKey: "github.com",
          installationsComplete: true,
          installations: [
            {
              repositoryCount: 3,
              allRepositories: false,
              suspendedAt: null,
            },
            {
              repositoryCount: 9,
              allRepositories: true,
              suspendedAt: "2026-07-01T00:00:00.000Z",
            },
          ],
        }),
      ) as typeof fetch,
      now: () => 1_000_000,
    });

    await expect(
      client.exchange("auth-access", "n".repeat(43)),
    ).resolves.toMatchObject({
      accessToken: "app-access",
      refreshToken: "app-refresh",
      refreshBinding: validRefreshBinding,
      login: "octocat",
      installationCount: 2,
      activeInstallationCount: 1,
      repositoryCount: 3,
      allRepositories: false,
    });
  });

  it.each([true, undefined] as const)("sends keepSelection on a shared exchange only when asked (%s)", async keepSelection => {
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse({
      accessToken: "app-access", refreshToken: "app-refresh", refreshBinding: validRefreshBinding,
      expiresAtMs: 5_000_000, refreshTokenExpiresAtMs: 50_000_000, login: "octocat", variantKey: "github.com",
      installationsComplete: true, installations: [], shared: true,
    }));
    const client = new GithubAppClient({ baseUrl: "https://api.zeros.test", fetch: fetch as unknown as typeof globalThis.fetch, now: () => 1_000_000 });
    await client.exchange("auth-access", "n".repeat(43), {
      organizationId: "00000000-0000-4000-8000-000000000001", userId: "00000000-0000-4000-8000-000000000002",
      expected: "a".repeat(64), ...(keepSelection ? { keepSelection } : {}),
    });
    const body = JSON.parse(String(fetch.mock.calls[0]![1]!.body)) as { shared: Record<string, unknown> };
    expect(body.shared).toEqual({ organizationId: "00000000-0000-4000-8000-000000000001", expected: "a".repeat(64),
      ...(keepSelection ? { keepSelection: true } : {}) });
  });

  it("rejects a token pair that cannot be rotated before it expires", async () => {
    const client = new GithubAppClient({
      baseUrl: "https://api.zeros.test",
      fetch: vi.fn(async () =>
        jsonResponse({
          accessToken: "app-access",
          expiresAtMs: 5_000_000,
          login: "octocat",
          variantKey: "github.com",
          installationsComplete: true,
          installations: [],
        }),
      ) as typeof fetch,
      now: () => 1_000_000,
    });

    await expect(
      client.exchange("auth-access", "n".repeat(43)),
    ).rejects.toMatchObject({ code: "bad_response" });
  });

  it("connects without publishing counts when the initial inventory is partial", async () => {
    const client = new GithubAppClient({
      baseUrl: "https://api.zeros.test",
      fetch: vi.fn(async () =>
        jsonResponse({
          accessToken: "app-access",
          refreshToken: "app-refresh",
          refreshBinding: validRefreshBinding,
          expiresAtMs: 5_000_000,
          refreshTokenExpiresAtMs: 50_000_000,
          login: "octocat",
          variantKey: "github.com",
          installationsComplete: false,
          installations: [{ repositoryCount: 999 }],
        }),
      ) as typeof fetch,
      now: () => 1_000_000,
    });

    await expect(
      client.exchange("auth-access", "n".repeat(43)),
    ).resolves.toEqual({
      accessToken: "app-access",
      refreshToken: "app-refresh",
      refreshBinding: validRefreshBinding,
      expiresAtMs: 5_000_000,
      refreshTokenExpiresAtMs: 50_000_000,
      login: "octocat",
      variantKey: "github.com",
    });
  });

  it("marks only a confirmed GitHub refresh refusal as terminal", async () => {
    const client = new GithubAppClient({
      baseUrl: "https://api.zeros.test",
      fetch: vi.fn(async () =>
        jsonResponse(
          {
            error: {
              code: "github_authorization_expired",
              message: "Reconnect.",
            },
          },
          401,
        ),
      ) as typeof fetch,
    });

    const error = await client
      .refresh("auth-access", "app-refresh", validRefreshBinding)
      .catch((value) => value);
    expect(error).toBeInstanceOf(GithubAppClientError);
    expect(error).toMatchObject({
      code: "github_authorization_expired",
      terminal: true,
    });
  });

  it("validates explicit installation refresh metadata", async () => {
    const client = new GithubAppClient({
      baseUrl: "https://api.zeros.test",
      fetch: vi.fn(async () =>
        jsonResponse({
          login: "octocat",
          complete: true,
          installations: [
            {
              repositoryCount: 2,
              allRepositories: true,
              suspendedAt: null,
            },
          ],
        }),
      ) as typeof fetch,
    });

    await expect(
      client.refreshInstallations("zeros-access", "app-access"),
    ).resolves.toEqual({
      login: "octocat",
      complete: true,
      installationCount: 1,
      activeInstallationCount: 1,
      repositoryCount: 2,
      allRepositories: true,
    });
  });

  it("does not publish a partial installation inventory as authoritative", async () => {
    const client = new GithubAppClient({
      baseUrl: "https://api.zeros.test",
      fetch: vi.fn(async () =>
        jsonResponse({
          login: "octocat",
          complete: false,
          installations: [],
        }),
      ) as typeof fetch,
    });

    await expect(
      client.refreshInstallations("zeros-access", "app-access"),
    ).rejects.toMatchObject({ code: "bad_response" });
  });
});

describe("account GitHub App connection routes", () => {
  const token = {
    accessToken: "ghu_account",
    expiresAtMs: 2_000_000,
    login: "octocat",
    githubUserId: "583231",
    connectionId: "6f1c9a52-6a1e-4f4e-9a55-0a3b4c5d6e7f",
  };
  function client(response: Response | (() => Response)) {
    const fetchImpl = vi.fn(async () => (typeof response === "function" ? response() : response));
    return {
      fetchImpl,
      client: new GithubAppClient({ baseUrl: "https://api.zeros.test", fetch: fetchImpl as typeof fetch, now: () => 1_000_000 }),
    };
  }

  it("reads a short-lived token and never returns a refresh token", async () => {
    const { client: c, fetchImpl } = client(jsonResponse({ ...token, refreshToken: "ghr_secret", refreshBinding: "zghrb_v1.a.b" }));
    const result = await c.accountToken("zeros-access");
    expect(result).toEqual(token);
    expect(JSON.stringify(result)).not.toMatch(/ghr_secret|zghrb/);
    expect(fetchImpl).toHaveBeenCalledWith("https://api.zeros.test/v1/github/token", expect.objectContaining({
      // Longer than this Mac's own renewal lead, so a renewal at its lead always gets a new token.
      method: "POST", body: JSON.stringify({ minRemainingMs: 11 * 60_000 }),
      headers: expect.objectContaining({ authorization: "Bearer zeros-access" }),
    }));
  });

  it("reports a rejected token by its SHA-256 only", async () => {
    const { client: c, fetchImpl } = client(jsonResponse(token));
    await c.reportAccountTokenFailure("zeros-access", "a".repeat(64));
    expect(fetchImpl).toHaveBeenCalledWith("https://api.zeros.test/v1/github/token/report-failure",
      expect.objectContaining({ body: JSON.stringify({ tokenSha256: "a".repeat(64) }) }));
    await expect(c.reportAccountTokenFailure("zeros-access", "ghu_raw")).rejects.toThrow();
  });

  it("rejects an expired or incomplete token", async () => {
    await expect(client(jsonResponse({ ...token, expiresAtMs: 999_999 })).client.accountToken("zeros-access"))
      .rejects.toMatchObject({ code: "bad_response" });
    await expect(client(jsonResponse({ ...token, connectionId: undefined })).client.accountToken("zeros-access"))
      .rejects.toMatchObject({ code: "bad_response" });
  });

  it.each([
    [404, { error: { code: "github_account_connection_unavailable" } }, "unsupported"],
    [404, { error: { code: "not_found" } }, "unsupported"],
    [409, { error: { code: "github_reconnect_required", reason: "revoked" } }, "reconnect"],
    [503, { error: { code: "github_refresh_pending" } }, "transient"],
    [429, { error: { code: "rate_limited" } }, "transient"],
    [404, "edge page", "transient"],
  ] as const)("classifies HTTP %i %j as %s", async (status, body, kind) => {
    const error = await client(jsonResponse(body, status)).client.accountToken("zeros-access").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GithubAppClientError);
    expect(githubAccountErrorKind(error)).toBe(kind);
    if (kind === "reconnect") expect((error as GithubAppClientError).reason).toBe("revoked");
  });

  it("reads the connection with GET and validates it", async () => {
    const { client: c, fetchImpl } = client(jsonResponse({ enabled: true, connected: true, login: "octocat", githubUserId: "583231", connectionId: token.connectionId }));
    await expect(c.accountConnection("zeros-access")).resolves.toEqual({
      enabled: true, connected: true, login: "octocat", githubUserId: "583231", connectionId: token.connectionId,
    });
    expect(fetchImpl).toHaveBeenCalledWith("https://api.zeros.test/v1/github/connection", expect.objectContaining({ method: "GET" }));
    expect((fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].body).toBeUndefined();
    await expect(client(jsonResponse({ enabled: "yes" })).client.accountConnection("zeros-access")).rejects.toMatchObject({ code: "bad_response" });
  });

  it("keeps why a known GitHub user is no longer connected", async () => {
    await expect(client(jsonResponse({ enabled: true, connected: false, reason: "expired", login: "octo.cat", githubUserId: "583231" }))
      .client.accountConnection("zeros-access")).resolves.toEqual({
      enabled: true, connected: false, reason: "expired", login: "octo.cat", githubUserId: "583231",
    });
    await expect(client(jsonResponse({ enabled: true, connected: false, reason: "lost" })).client.accountConnection("zeros-access"))
      .resolves.toEqual({ enabled: true, connected: false });
  });

  it("selects the App for a Cloud organization at its current generation", async () => {
    const replies = [
      jsonResponse({ generation: "b".repeat(64), selectedMethod: "pat" }),
      jsonResponse({ generation: "c".repeat(64), selectedMethod: "github-app" }),
    ];
    const { client: c, fetchImpl } = client(() => replies.shift()!);
    const organizationId = "0f1c9a52-6a1e-4f4e-9a55-0a3b4c5d6e7f";
    await c.selectCloudGithubApp("zeros-access", organizationId);
    expect(fetchImpl).toHaveBeenNthCalledWith(1, `https://api.zeros.test/v1/cloud-v2/github/connection?organizationId=${organizationId}`,
      expect.objectContaining({ method: "GET" }));
    expect(fetchImpl).toHaveBeenNthCalledWith(2, "https://api.zeros.test/v1/cloud-v2/github/connection", expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ organizationId, expected: "b".repeat(64), action: "select", method: "github-app" }),
    }));
  });

  it("does not select again when Cloud already uses the App", async () => {
    const organizationId = "0f1c9a52-6a1e-4f4e-9a55-0a3b4c5d6e7f";
    const { client: c, fetchImpl } = client(jsonResponse({ generation: "b".repeat(64), selectedMethod: "github-app" }));
    await c.selectCloudGithubApp("zeros-access", organizationId);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("adopts a legacy pair and validates each outcome", async () => {
    const { client: c, fetchImpl } = client(jsonResponse({ outcome: "adopted", token }));
    await expect(c.adoptLegacyPair("zeros-access", "ghr_old", validRefreshBinding)).resolves.toEqual({ outcome: "adopted", token });
    expect(fetchImpl).toHaveBeenCalledWith("https://api.zeros.test/v1/github/token/adopt",
      expect.objectContaining({ body: JSON.stringify({ refreshToken: "ghr_old", refreshBinding: validRefreshBinding }) }));
    await expect(client(jsonResponse({ outcome: "deferred" })).client.adoptLegacyPair("zeros-access", "ghr_old", validRefreshBinding))
      .resolves.toEqual({ outcome: "deferred" });
    await expect(client(jsonResponse({ outcome: "kept" })).client.adoptLegacyPair("zeros-access", "ghr_old", validRefreshBinding))
      .rejects.toMatchObject({ code: "bad_response" });
  });

  it("disconnects everywhere", async () => {
    const { client: c, fetchImpl } = client(jsonResponse({ disconnected: true, remotelyRevoked: false }));
    await expect(c.disconnectAccount("zeros-access")).resolves.toEqual({ remotelyRevoked: false });
    expect(fetchImpl).toHaveBeenCalledWith("https://api.zeros.test/v1/github/token/disconnect",
      expect.objectContaining({ body: JSON.stringify({ scope: "everywhere" }) }));
  });

  it("sends the connection intent only when one is given", async () => {
    const started = () => jsonResponse({ authorizeUrl: "https://github.com/login/oauth/authorize?state=s", expiresAt: new Date(1_060_000).toISOString() });
    const { client: c, fetchImpl } = client(started);
    const input = { nonce: "n".repeat(43), variantKey: "github.com", scheme: "zeros-alpha", installFlow: false };
    await c.start("zeros-access", input);
    await c.start("zeros-access", { ...input, intent: "switch" });
    const bodies = fetchImpl.mock.calls.map(call => JSON.parse((call as unknown as [string, RequestInit])[1].body as string));
    expect(bodies[0]).not.toHaveProperty("intent");
    expect(bodies[1]).toMatchObject({ intent: "switch" });
  });
});

describe("GitHub App installation aggregation", () => {
  it("reports all-repository access only when every installation is active", () => {
    expect(
      aggregateGithubAppInstallations([
        {
          repositoryCount: 2,
          allRepositories: true,
          suspendedAt: null,
        },
        {
          repositoryCount: 4,
          allRepositories: true,
          suspendedAt: null,
        },
      ]),
    ).toEqual({
      installationCount: 2,
      activeInstallationCount: 2,
      repositoryCount: 6,
      allRepositories: true,
    });
  });
});
