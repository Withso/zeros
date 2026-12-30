import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  cli: vi.fn<() => Promise<boolean>>(),
  channel: "alpha" as "alpha" | "stable" | "dev",
  values: new Map<string, string>(),
  settings: {} as Record<string, unknown>,
  account: null as string | null,
  routes: {} as Record<string, (body: unknown) => { status: number; body: unknown } | Promise<{ status: number; body: unknown }>>,
  calls: [] as Array<{ path: string; body: unknown }>,
  showMainWindow: vi.fn(() => true),
  tellWindow: vi.fn(),
}));

function json(status: number, body: unknown) {
  return { status, body };
}

vi.mock("electron", () => ({ app: { getPath: () => "/tmp", isPackaged: true }, safeStorage: {} }));
vi.mock("../../src/engine/runtime", async (original) => ({
  ...(await original<typeof import("../../src/engine/runtime")>()),
  channel: () => state.channel,
  schemeForChannel: () => "zeros-alpha",
}));
vi.mock("../runtime-mode", () => ({ IS_DEV: false, IS_PACKAGED: true }));
vi.mock("../ipc/events", () => ({ emitEvent: vi.fn(), showMainWindow: state.showMainWindow, tellWindow: state.tellWindow }));
vi.mock("../sidecar", () => ({ pushGithubCredentialToEngine: vi.fn(async () => undefined) }));
vi.mock("../workos-desktop-account", () => ({ controlPlaneBaseUrl: () => "https://control.example.test" }));
vi.mock("../local-dev-callback-store", () => ({ localDevCallbackStore: vi.fn() }));
vi.mock("../github-dev-callback-relay", () => ({ GithubDevCallbackRelay: class {}, GithubDevPendingHandoff: class {} }));
vi.mock("../cross-process-lock", () => ({
  CrossProcessLockTimeoutError: class extends Error {},
  withCrossProcessFileLock: (_path: string, operation: () => Promise<unknown>) => operation(),
}));
vi.mock("../../src/engine/git/github", () => ({
  readGhCliCredential: async () => await state.cli() ? {
    method: "gh-cli", accessToken: "fixture-cli", gitHost: "github.com", gitHttpUsername: "x-access-token",
    login: "local-user",
  } : null,
  verifyGithubToken: vi.fn(),
}));
vi.mock("../github-settings-store", () => ({
  readGithubSettings: () => state.settings,
  writeGithubSettings: (patch: Record<string, unknown>) => {
    for (const [key, value] of Object.entries(patch)) {
      if (value === null) delete state.settings[key];
      else state.settings[key] = value;
    }
  },
}));
vi.mock("../control-plane-fetch", () => ({
  controlPlaneFetch: vi.fn(async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    state.calls.push({ path, body });
    const route = state.routes[path];
    const answer = await (route ? route(body) : json(404, { error: { code: "not_found" } }));
    return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { "content-type": "application/json" } });
  }),
}));
vi.mock("../ipc/commands/auth-session", () => ({
  getProductAccountIdForMain: () => state.account,
  getSessionUserForMain: () => (state.account ? { accountId: state.account, sub: "user_workos" } : null),
  getValidSessionForMain: async () =>
    state.account ? { accessToken: `zeros-${state.account}`, accountId: state.account, sub: "user_workos" } : null,
}));
vi.mock("../secret-store", () => {
  const read = (account: string) => state.values.get(account) ?? null;
  const write = (account: string, value: string | null) => {
    if (value === null) state.values.delete(account);
    else state.values.set(account, value);
  };
  return {
    getSecret: read,
    setSecret: write,
    deleteSecret: (account: string) => state.values.delete(account),
    hasSecret: (account: string) => state.values.has(account),
    readSecretAccountNames: (prefix: string) => [...state.values.keys()].filter((key) => key.startsWith(prefix)),
    readSecretValues: (accounts: readonly string[]) => Object.fromEntries(accounts.map((account) => [account, read(account)])),
    secretsFilePath: () => "/tmp/zeros-test-secrets.json",
    replaceSecretIfUnchanged: (account: string, expected: string, next: string | null) => {
      if (read(account) !== expected) return false;
      write(account, next);
      return true;
    },
    updateSecretValues: (
      accounts: readonly string[],
      update: (values: Record<string, string | null>) => Record<string, string | null>,
    ) => {
      const next = update(Object.fromEntries(accounts.map((account) => [account, read(account)])));
      for (const account of accounts) if (account in next) write(account, next[account] ?? null);
    },
  };
});

vi.mock("../deep-link", () => ({ openDesktopAuthBrowser: vi.fn(async () => undefined) }));

const {
  beginGithubAppConnection,
  completeGithubAppConnection,
  githubAccountConnectionSummary,
  resetGithubAccountConnectionForTests,
  selectGithubAppConnectionForActiveAccount,
  syncGithubAccountConnection,
} = await import("../github-app-flow");

const slot = () => {
  const raw = state.values.get("github.app");
  return raw ? JSON.parse(raw) : null;
};
const paths = () => state.calls.map((call) => call.path);

function token(accessToken: string) {
  return { accessToken, expiresAtMs: Date.now() + 8 * 3_600_000, login: "octocat", githubUserId: "583231", connectionId: "conn-1" };
}

function legacyPair(owner: string) {
  return JSON.stringify({
    method: "github-app", accessToken: "ghu_legacy", refreshToken: "ghr_legacy",
    refreshBinding: `zghrb_v1.${"a".repeat(43)}.${"b".repeat(43)}`, gitHost: "github.com",
    gitHttpUsername: "x-access-token", ownerSub: owner, expiresAtMs: Date.now() + 3_600_000, login: "octocat",
  });
}

function cache(owner: string, accessToken: string) {
  return JSON.stringify({
    method: "github-app", source: "account", connectionId: "conn-1", accessToken, gitHost: "github.com",
    gitHttpUsername: "x-access-token", ownerSub: owner, expiresAtMs: Date.now() + 3_600_000, login: "octocat",
    githubUserId: "583231",
  });
}

function connectedServer(connected = true) {
  state.routes["/v1/github/connection"] = () => json(200, { enabled: true, connected, login: "octocat", githubUserId: "583231", connectionId: "conn-1" });
  state.routes["/v1/github/token"] = () => json(200, token(`ghu_${state.account}`));
  state.routes["/v1/github/token/adopt"] = () => json(200, { outcome: "adopted", token: token("ghu_adopted") });
}

beforeEach(() => {
  state.channel = "alpha";
  state.cli.mockReset().mockResolvedValue(false);
  state.values.clear();
  state.settings = {};
  state.account = "account-a";
  state.routes = {};
  state.calls = [];
  resetGithubAccountConnectionForTests();
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterEach(() => {
  resetGithubAccountConnectionForTests();
  vi.useRealTimers();
});

/** Past the window in which Settings reuses the last confirmed connection without asking again. */
const later = () => vi.setSystemTime(Date.now() + 60_000);

describe("developer GitHub connection", () => {
  it("never asks the control plane in development, and leaves the legacy pair alone", async () => {
    state.channel = "dev";
    connectedServer();
    state.values.set("github.app", legacyPair("account-a"));
    await syncGithubAccountConnection();
    await expect(githubAccountConnectionSummary()).resolves.toBeUndefined();
    expect(state.calls).toEqual([]);
    expect(slot()).toMatchObject({ refreshToken: "ghr_legacy" });
    expect(state.settings).toEqual({});
  });
});

describe.each(["alpha", "stable"] as const)("account GitHub connections on %s", channel => {
  beforeEach(() => { state.channel = channel; });

  it.each([true, false])("keeps the active CLI across account sync and restart (explicit choice %s)", async (explicit) => {
    state.cli.mockResolvedValue(true);
    if (explicit) state.settings.auth_method = "gh-cli";
    connectedServer();
    const launch = async () => {
      vi.resetModules();
      const { initializeGithubCredentialStore, githubCredentialStore, agentGitCredentials } = await import("../github-auth-runtime");
      const { syncGithubAccountConnection, resetGithubAccountConnectionForTests } = await import("../github-app-flow");
      const { githubCredentialForEngine } = await import("../github-engine-credential");
      const selected = async () => ({
        method: await githubCredentialStore.getSelectedMethod(),
        credential: githubCredentialForEngine(await githubCredentialStore.getSelectedCredential(), state.account),
      });
      await initializeGithubCredentialStore();
      const before = await selected();
      expect(before).toMatchObject({ method: "gh-cli", credential: { method: "gh-cli", login: "local-user" } });
      try {
        await syncGithubAccountConnection();
        expect(await selected()).toEqual(before);
        expect(paths()).not.toContain("/v1/github/token");
        await agentGitCredentials.migrate();
        expect(agentGitCredentials.state()).toEqual({ mode: "own", notice: false });
      } finally {
        resetGithubAccountConnectionForTests();
      }
    };
    await launch();
    await launch();
    expect(paths()).toEqual(["/v1/github/connection", "/v1/github/connection"]);
    expect(slot()).toBeNull();
  });

  it.each(["method", "disconnect", "account", "unreadable"])("does not adopt over a changed or uncertain CLI (%s)", async change => {
    connectedServer();
    state.cli.mockImplementationOnce(async () => {
      if (change === "method") state.settings.auth_method = "pat";
      if (change === "disconnect") state.settings.disconnected_at = "2026-12-01T00:00:00Z";
      if (change === "account") state.account = "account-b";
      if (change === "unreadable") throw new Error("CLI unavailable");
      return false;
    });
    await syncGithubAccountConnection();
    expect(state.cli).toHaveBeenCalledOnce();
    expect(paths()).toEqual(["/v1/github/connection"]);
    expect(state.settings.auth_method).toBe(change === "method" ? "pat" : undefined);
    expect(Boolean(state.settings.disconnected_at)).toBe(change === "disconnect");
    expect(slot()).toBeNull();
  });

  it("leaves an explicit disconnect alone without probing the CLI", async () => {
    connectedServer();
    state.settings.disconnected_at = "2026-12-01T00:00:00Z";
    await syncGithubAccountConnection();
    expect(state.cli).not.toHaveBeenCalled();
    expect(paths()).toEqual(["/v1/github/connection"]);
    expect(state.settings).toEqual({ disconnected_at: "2026-12-01T00:00:00Z" });
  });

  it.each([
    ["the feature is off", { error: { code: "github_account_connection_unavailable" } }],
    ["an older control plane", { error: { code: "not_found" } }],
  ])("keeps the legacy flow unchanged when %s", async (_name, body) => {
    state.routes["/v1/github/connection"] = () => json(404, body);
    state.values.set("github.app", legacyPair("account-a"));
    await syncGithubAccountConnection();
    expect(paths()).toEqual(["/v1/github/connection"]);
    expect(slot()).toMatchObject({ refreshToken: "ghr_legacy" });
    await expect(githubAccountConnectionSummary()).resolves.toBeUndefined();
    // The answer is remembered; Settings does not ask again right away.
    expect(paths()).toEqual(["/v1/github/connection"]);
  });

  it("selects the App on a new Mac when the account is connected, without a browser", async () => {
    connectedServer();
    await syncGithubAccountConnection();
    expect(slot()).toMatchObject({ source: "account", accessToken: "ghu_account-a", ownerSub: "account-a" });
    expect(slot()).not.toHaveProperty("refreshToken");
    expect(state.settings.auth_method).toBe("github-app");
    await expect(githubAccountConnectionSummary()).resolves.toEqual({ state: "connected", login: "octocat" });
  });

  it("leaves a Mac that chose another method alone and offers the connection", async () => {
    connectedServer();
    state.settings.auth_method = "pat";
    await syncGithubAccountConnection();
    expect(paths()).not.toContain("/v1/github/token");
    expect(slot()).toBeNull();
    expect(state.settings.auth_method).toBe("pat");
    await expect(githubAccountConnectionSummary()).resolves.toEqual({ state: "connected", login: "octocat" });
  });

  it("does not select anything when the account has no connection", async () => {
    connectedServer(false);
    await syncGithubAccountConnection();
    expect(paths()).toEqual(["/v1/github/connection"]);
    expect(state.settings).toEqual({});
    await expect(githubAccountConnectionSummary()).resolves.toEqual({ state: "not-connected" });
  });

  it("moves this account's legacy pair to the account once", async () => {
    connectedServer();
    state.settings.auth_method = "github-app";
    state.values.set("github.app", legacyPair("account-a"));
    await syncGithubAccountConnection();
    expect(state.calls.find((call) => call.path === "/v1/github/token/adopt")?.body).toMatchObject({ refreshToken: "ghr_legacy" });
    expect(slot()).toMatchObject({ source: "account", accessToken: "ghu_adopted" });
    expect(JSON.stringify(slot())).not.toContain("ghr_legacy");
    state.calls = [];
    await syncGithubAccountConnection();
    expect(paths()).not.toContain("/v1/github/token/adopt");
  });

  it("drops the cache on an account switch and fetches the new account's token", async () => {
    connectedServer();
    state.settings.auth_method = "github-app";
    state.values.set("github.app", cache("account-a", "ghu_account-a"));
    state.account = "account-b";
    await selectGithubAppConnectionForActiveAccount();
    expect(slot()).toBeNull();
    expect(state.values.has("github.app.parked")).toBe(false);
    await syncGithubAccountConnection();
    expect(slot()).toMatchObject({ source: "account", accessToken: "ghu_account-b", ownerSub: "account-b" });

    state.account = null;
    await selectGithubAppConnectionForActiveAccount();
    expect(slot()).toBeNull();
  });

  it("reports a temporarily unreachable control plane once it is known to offer the feature", async () => {
    connectedServer();
    await syncGithubAccountConnection();
    state.routes["/v1/github/connection"] = () => json(503, { error: { code: "github_unavailable" } });
    later();
    await vi.waitFor(async () =>
      expect(await githubAccountConnectionSummary()).toEqual({ state: "unavailable", login: "octocat" }));
  });

  it("answers Settings from the last confirmed connection while it reads it again", async () => {
    connectedServer();
    await expect(githubAccountConnectionSummary()).resolves.toEqual({ state: "connected", login: "octocat" });
    let release!: () => void;
    state.routes["/v1/github/connection"] = () => new Promise((done) => {
      release = () => done(json(200, { enabled: true, connected: false, reason: "not_connected" }));
    });
    later();
    await expect(githubAccountConnectionSummary()).resolves.toEqual({ state: "connected", login: "octocat" });
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    release();
    await vi.waitFor(async () => expect(await githubAccountConnectionSummary()).toEqual({ state: "not-connected" }));
  }, 2_000);

  it("drops a stale reconnect once the account is connected again, and fetches the token", async () => {
    connectedServer();
    state.settings.auth_method = "github-app";
    state.routes["/v1/github/token"] = () =>
      json(409, { error: { code: "github_reconnect_required", message: "Reconnect", reason: "revoked" } });
    await syncGithubAccountConnection();
    expect(slot()).toBeNull();
    await expect(githubAccountConnectionSummary()).resolves.toEqual({ state: "reconnect-required", login: "octocat" });

    // Reconnected on another Mac.
    state.routes["/v1/github/token"] = () => json(200, token("ghu_again"));
    later();
    await vi.waitFor(async () => expect(await githubAccountConnectionSummary()).toEqual({ state: "connected", login: "octocat" }));
    await vi.waitFor(() => expect(slot()).toMatchObject({ source: "account", accessToken: "ghu_again" }));
  });

  it("backs off further while the account's token stays out of reach", async () => {
    connectedServer();
    state.settings.auth_method = "github-app";
    state.routes["/v1/github/token"] = () => json(503, { error: { code: "github_unavailable" } });
    const timers = vi.spyOn(globalThis, "setTimeout");
    await syncGithubAccountConnection();
    await syncGithubAccountConnection();
    const delays = timers.mock.calls.map((call) => call[1]).filter((delay) => typeof delay === "number" && delay >= 60_000);
    timers.mockRestore();
    expect(delays).toEqual([60_000, 120_000]);
  });

  it("keeps a Cloud organization other than Personal on the per-Mac exchange", async () => {
    connectedServer();
    state.routes["/v1/github/oauth/start"] = () => json(200, {
      authorizeUrl: "https://github.com/login/oauth/authorize?state=s", expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const shared = { organizationId: "0f1c9a52-6a1e-4f4e-9a55-0a3b4c5d6e7f", userId: "account-a", expected: "a".repeat(64) };
    await beginGithubAppConnection(false, false, false, shared);
    expect(state.calls.find((call) => call.path === "/v1/github/oauth/start")?.body).not.toHaveProperty("intent");
    state.calls = [];
    await beginGithubAppConnection(false, false, false, shared, { personalCloud: true });
    expect(state.calls.find((call) => call.path === "/v1/github/oauth/start")?.body).toMatchObject({ intent: "reconnect" });
  });

  it.each(["expired", "revoked"] as const)("asks to reconnect the same GitHub user when the connection %s", async (reason) => {
    state.routes["/v1/github/connection"] = () => json(200, { enabled: true, connected: false, reason, login: "octocat", githubUserId: "583231" });
    state.routes["/v1/github/oauth/start"] = () => json(200, {
      authorizeUrl: "https://github.com/login/oauth/authorize?state=s", expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    await expect(githubAccountConnectionSummary()).resolves.toEqual({ state: "reconnect-required", login: "octocat" });
    await beginGithubAppConnection(false);
    expect(state.calls.find((call) => call.path === "/v1/github/oauth/start")?.body).toMatchObject({ intent: "reconnect" });
  });

  it("asks once more when told to, past the connection it holds and a control plane it believed without one", async () => {
    connectedServer(false);
    await expect(githubAccountConnectionSummary()).resolves.toEqual({ state: "not-connected" });
    // Connected on another device: the answer held for Settings is still the earlier one.
    connectedServer(true);
    await expect(githubAccountConnectionSummary()).resolves.toEqual({ state: "not-connected" });
    const asked = () => paths().filter((path) => path === "/v1/github/connection").length, before = asked();
    await expect(githubAccountConnectionSummary({ recheck: true })).resolves.toEqual({ state: "connected", login: "octocat" });
    expect(asked()).toBe(before + 1);

    resetGithubAccountConnectionForTests();
    state.routes = {};
    await expect(githubAccountConnectionSummary()).resolves.toBeUndefined();
    connectedServer(true);
    later();
    await expect(githubAccountConnectionSummary()).resolves.toBeUndefined();
    await expect(githubAccountConnectionSummary({ recheck: true })).resolves.toEqual({ state: "connected", login: "octocat" });
  });

  it("opens the window for a connection it waited for, and for no other link", async () => {
    state.routes["/v1/github/connection"] = () => json(200, { enabled: true, connected: false, reason: "not_connected" });
    state.routes["/v1/github/oauth/start"] = () => json(200, {
      authorizeUrl: "https://github.com/login/oauth/authorize?state=s", expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    state.showMainWindow.mockClear();
    state.tellWindow.mockClear();
    const stranger = "s".repeat(43);
    await completeGithubAppConnection({ nonce: stranger });
    await beginGithubAppConnection(false);
    await completeGithubAppConnection({ nonce: stranger });
    expect(state.showMainWindow).not.toHaveBeenCalled();
    const { nonce } = state.calls.find((call) => call.path === "/v1/github/oauth/start")!.body as { nonce: string };
    state.tellWindow.mockClear();
    await completeGithubAppConnection({ nonce, error: "access_denied" });
    expect(state.showMainWindow).toHaveBeenCalledOnce();
    expect(state.tellWindow).toHaveBeenCalledExactlyOnceWith("github-app-error", expect.anything(), { open: false });
  });

  it("asks to connect when the account never had a connection", async () => {
    state.routes["/v1/github/connection"] = () => json(200, { enabled: true, connected: false, reason: "not_connected" });
    state.routes["/v1/github/oauth/start"] = () => json(200, {
      authorizeUrl: "https://github.com/login/oauth/authorize?state=s", expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    await expect(githubAccountConnectionSummary()).resolves.toEqual({ state: "not-connected" });
    await beginGithubAppConnection(false);
    expect(state.calls.find((call) => call.path === "/v1/github/oauth/start")?.body).toMatchObject({ intent: "connect" });
  });
});
