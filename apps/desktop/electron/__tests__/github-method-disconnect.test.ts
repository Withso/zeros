import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  accountSummary: vi.fn(async (): Promise<unknown> => undefined),
  useAccount: vi.fn(async (): Promise<unknown> => null),
  beginApp: vi.fn(),
  clear: vi.fn(),
  detectGhCli: vi.fn(),
  disconnectApp: vi.fn(),
  get: vi.fn(),
  getSelectedMethod: vi.fn(),
  isGitError: vi.fn((_error: unknown) => false),
  sessionUser: null as { sub: string } | null,
  account: null as string | null,
  isExplicitlyDisconnected: vi.fn(),
  markExplicitlyDisconnected: vi.fn(),
  pushToEngine: vi.fn(),
  refreshApp: vi.fn(),
  setFallbackMethod: vi.fn(),
  setSelectedMethod: vi.fn(),
  verifyGithubToken: vi.fn(),
  agentState: vi.fn(),
  useOwnLogin: vi.fn(),
  resetSettings: vi.fn(),
  emitEvent: vi.fn(),
}));

vi.mock("../github-settings-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github-settings-store")>()),
  resetGithubSettings: mocks.resetSettings,
}));

vi.mock("../ipc/events", () => ({ emitEvent: mocks.emitEvent }));

vi.mock("../github-auth-runtime", () => ({
  agentGitCredentials: { state: mocks.agentState, useOwnLogin: mocks.useOwnLogin },
  githubCredentialStore: {
    clear: mocks.clear,
    get: mocks.get,
    getSelectedMethod: mocks.getSelectedMethod,
    isExplicitlyDisconnected: mocks.isExplicitlyDisconnected,
    markExplicitlyDisconnected: mocks.markExplicitlyDisconnected,
    setFallbackMethod: mocks.setFallbackMethod,
    setSelectedMethod: mocks.setSelectedMethod,
  },
}));

vi.mock("../github-app-flow", () => ({
  beginGithubAppConnection: mocks.beginApp,
  cancelGithubAppConnection: vi.fn(),
  disconnectGithubApp: mocks.disconnectApp,
  githubAccountConnectionSummary: mocks.accountSummary,
  recheckGithubAppInstallations: vi.fn(),
  refreshGithubAppCredential: mocks.refreshApp,
  useGithubAccountConnection: mocks.useAccount,
}));

vi.mock("../sidecar", () => ({
  pushGithubCredentialToEngine: mocks.pushToEngine,
}));

vi.mock("../../src/engine/git", () => ({
  detectGhCli: mocks.detectGhCli,
  isGitError: mocks.isGitError,
  verifyGithubToken: mocks.verifyGithubToken,
}));

vi.mock("../ipc/commands/auth-session", () => ({
  getSessionUserForMain: vi.fn(() => mocks.sessionUser),
  getProductAccountIdForMain: vi.fn(() => mocks.account),
}));

import {
  ghAgentCredentialsUseOwn,
  ghAppConnect,
  ghAuthSnapshot,
  ghCredentialClear,
  ghMethodDisconnect,
  ghMethodSelect,
  ghSettingsReset,
  withNativeErrors,
} from "../ipc/commands/github";
import { GithubSettingsUnreadableError } from "../github-settings-store";
import { parseNativeErrorMessage } from "@zeros/protocol/native-error";
import { resetGithubAppRejectionForTests } from "../github-app-rejection";

const patCredential = {
  method: "pat",
  accessToken: "github_pat_secret",
  login: "octocat",
  gitHost: "github.com",
  gitHttpUsername: "x-access-token",
} as const;

const cliCredential = {
  ...patCredential,
  method: "gh-cli",
} as const;

describe("GitHub method disconnect commit order", () => {
  afterEach(() => vi.unstubAllEnvs());
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.beginApp.mockResolvedValue("install");
    mocks.clear.mockResolvedValue(undefined);
    mocks.disconnectApp.mockResolvedValue(true);
    mocks.get.mockResolvedValue(patCredential);
    mocks.getSelectedMethod.mockResolvedValue("pat");
    mocks.isExplicitlyDisconnected.mockReturnValue(false);
    mocks.markExplicitlyDisconnected.mockResolvedValue(undefined);
    mocks.pushToEngine.mockResolvedValue(undefined);
    mocks.setFallbackMethod.mockResolvedValue(undefined);
    mocks.setSelectedMethod.mockResolvedValue(undefined);
    mocks.agentState.mockReturnValue({ mode: "zeros", notice: false });
  });

  it("forwards an explicit install recovery request to the App flow", async () => {
    await expect(
      ghAppConnect({ installFlow: true, forceInstall: true }, {} as never),
    ).resolves.toEqual({ flowKind: "install" });

    expect(mocks.beginApp).toHaveBeenCalledWith(true, true, false);
  });

  it.each(["dev", "alpha", "stable"])(
    "preserves the installation flow for %s even with former workspace Dev variables",
    async (channel) => {
      vi.stubEnv("ZEROS_CHANNEL", channel);
      vi.stubEnv("ZEROS_DEV_ENVIRONMENT", "local");
      vi.stubEnv("ZEROS_DEV_AUTH_PROFILE", "{}");
      vi.stubEnv("ZEROS_ISOLATE", "1");
      await ghAppConnect({ installFlow: true }, {} as never);
      expect(mocks.beginApp).toHaveBeenCalledWith(true, false, false);
    },
  );

  it("keeps organization connection setup from selecting a Local GitHub method", async () => {
    await ghAppConnect({ installFlow: false, preserveSelectedMethod: true }, {} as never);
    expect(mocks.beginApp).toHaveBeenCalledWith(false, false, true);
  });

  it("keeps a selected PAT when its fallback preference cannot be stored", async () => {
    mocks.setFallbackMethod.mockRejectedValueOnce(
      new Error("settings write failed"),
    );

    await expect(
      ghMethodDisconnect({ method: "pat" }, {} as never),
    ).rejects.toThrow("settings write failed");

    expect(mocks.clear).not.toHaveBeenCalled();
  });

  it("keeps a selected App when its fallback preference cannot be stored", async () => {
    mocks.getSelectedMethod.mockResolvedValue("github-app");
    mocks.setFallbackMethod.mockRejectedValueOnce(
      new Error("settings write failed"),
    );

    await expect(
      ghMethodDisconnect({ method: "github-app" }, {} as never),
    ).rejects.toThrow("settings write failed");

    expect(mocks.disconnectApp).not.toHaveBeenCalled();
  });

  it("restores PAT selection when deleting the credential fails", async () => {
    mocks.getSelectedMethod
      .mockResolvedValueOnce("pat")
      .mockResolvedValueOnce("gh-cli");
    mocks.clear.mockRejectedValueOnce(new Error("keychain delete failed"));

    await expect(
      ghMethodDisconnect({ method: "pat" }, {} as never),
    ).rejects.toThrow("keychain delete failed");

    expect(mocks.setFallbackMethod).toHaveBeenCalledWith("gh-cli");
    expect(mocks.setSelectedMethod).toHaveBeenCalledWith("pat");
  });

  it("does not overwrite a concurrent explicit gh CLI selection when PAT deletion fails", async () => {
    let selectedMethod = "pat";
    let rejectDelete!: (error: Error) => void;
    let markDeleteStarted!: () => void;
    const deleteStarted = new Promise<void>((resolve) => {
      markDeleteStarted = resolve;
    });
    mocks.getSelectedMethod.mockImplementation(async () => selectedMethod);
    mocks.setFallbackMethod.mockImplementation(async (method: string) => {
      selectedMethod = method;
    });
    mocks.setSelectedMethod.mockImplementation(async (method: string) => {
      selectedMethod = method;
    });
    mocks.get.mockImplementation(async (method: string) =>
      method === "gh-cli"
        ? cliCredential
        : method === "pat"
          ? patCredential
          : null,
    );
    mocks.detectGhCli.mockResolvedValue({
      available: true,
      authenticated: true,
      configured: true,
      health: "connected",
      login: "octocat",
    });
    mocks.verifyGithubToken.mockResolvedValue({ login: "octocat" });
    mocks.refreshApp.mockResolvedValue(null);
    mocks.clear.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectDelete = reject;
          markDeleteStarted();
        }),
    );

    const disconnect = ghMethodDisconnect(
      { method: "pat" },
      {} as never,
    );
    await deleteStarted;
    await ghMethodSelect({ method: "gh-cli" }, {} as never);
    rejectDelete(new Error("keychain delete failed"));

    await expect(disconnect).rejects.toThrow("keychain delete failed");
    expect(selectedMethod).toBe("gh-cli");
    expect(mocks.setSelectedMethod).not.toHaveBeenCalledWith("pat");
  });

  it("shows the agent login notice and switches agents to their own login", async () => {
    mocks.verifyGithubToken.mockResolvedValue({ login: "octocat" });
    mocks.agentState.mockReturnValue({ mode: "zeros", notice: true });
    await expect(ghAuthSnapshot({}, {} as never)).resolves.toMatchObject({
      agentCredentials: { mode: "zeros", notice: true },
    });

    mocks.useOwnLogin.mockImplementation(() => {
      mocks.agentState.mockReturnValue({ mode: "own", notice: false });
    });
    await expect(ghAgentCredentialsUseOwn({}, {} as never)).resolves.toMatchObject({
      agentCredentials: { mode: "own", notice: false },
    });
    expect(mocks.useOwnLogin).toHaveBeenCalledOnce();
    expect(mocks.pushToEngine).toHaveBeenCalledOnce();
    expect(mocks.useOwnLogin.mock.invocationCallOrder[0]).toBeLessThan(mocks.pushToEngine.mock.invocationCallOrder[0]!);
  });
});

describe("engine-originated GitHub credential rejection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.detectGhCli.mockResolvedValue({
      available: true,
      authenticated: false,
      configured: false,
      health: "not-connected",
    });
    mocks.get.mockImplementation(async (method: string) =>
      method === "pat" ? patCredential : null,
    );
    mocks.getSelectedMethod.mockResolvedValue("pat");
    mocks.pushToEngine.mockResolvedValue(undefined);
    mocks.refreshApp.mockResolvedValue(null);
    mocks.verifyGithubToken.mockRejectedValue(
      new Error("GitHub rejected this credential"),
    );
  });

  it("preserves a rejected PAT and re-seeds it only after a later successful probe", async () => {
    await expect(
      ghCredentialClear(
        { method: "pat", reason: "credential-invalid" },
        {} as never,
      ),
    ).resolves.toBeNull();

    expect(mocks.clear).not.toHaveBeenCalled();
    expect(mocks.pushToEngine).not.toHaveBeenCalled();

    mocks.verifyGithubToken.mockResolvedValue({ login: "octocat" });
    await ghAuthSnapshot({}, {} as never);

    expect(mocks.pushToEngine).toHaveBeenCalledTimes(1);
  });
});

// Owner decision (6 Dec): keep the App connection after GitHub rejects the refreshed token, as the PAT path does.
describe("a GitHub App connection the engine's retry rejected", () => {
  const appCredential = (accessToken: string) => ({
    method: "github-app", accessToken, refreshToken: "ghr_secret", login: "octocat", gitHost: "github.com",
    gitHttpUsername: "x-access-token", ownerSub: "account-1", expiresAtMs: 4_102_444_800_000,
  }) as const;
  let durable: ReturnType<typeof appCredential>;
  const forcedRefreshes = () => mocks.refreshApp.mock.calls.filter(([options]) => options?.force === true).length;

  beforeEach(() => {
    vi.clearAllMocks();
    resetGithubAppRejectionForTests();
    let minted = 1;
    durable = appCredential("ghu_1");
    mocks.sessionUser = { sub: "account-1" };
    mocks.account = "account-1";
    mocks.detectGhCli.mockResolvedValue({ available: true, authenticated: false, configured: false, health: "not-connected" });
    mocks.get.mockImplementation(async (method: string) => method === "github-app" ? durable : null);
    mocks.getSelectedMethod.mockResolvedValue("github-app");
    mocks.pushToEngine.mockResolvedValue(undefined);
    mocks.refreshApp.mockImplementation(async (options?: { force?: boolean }) => {
      if (options?.force) durable = appCredential(`ghu_${++minted}`);
      return durable;
    });
    mocks.isGitError.mockImplementation((error: unknown) => (error as { code?: string })?.code === "NOT_AUTHENTICATED");
    mocks.verifyGithubToken.mockRejectedValue(Object.assign(new Error("Bad credentials"), { code: "NOT_AUTHENTICATED" }));
  });
  afterEach(() => { mocks.sessionUser = null; mocks.account = null; mocks.isGitError.mockImplementation(() => false); });

  it("keeps it without refreshing it again, reports it rejected, and heals after a verify succeeds", async () => {
    await ghCredentialClear({ method: "github-app", reason: "credential-invalid" }, {} as never);
    expect(forcedRefreshes()).toBe(1);

    await ghCredentialClear({ method: "github-app", reason: "credential-rejected" }, {} as never);
    // A later push re-seeded the engine and it was rejected once more: still no refresh.
    await ghCredentialClear({ method: "github-app", reason: "credential-invalid" }, {} as never);
    expect(forcedRefreshes()).toBe(1);
    expect(mocks.clear).not.toHaveBeenCalled();
    expect(mocks.disconnectApp).not.toHaveBeenCalled();

    const rejected = await ghAuthSnapshot({}, {} as never) as { methods: Record<string, { health: string; configured: boolean }> };
    expect(rejected.methods["github-app"]).toMatchObject({ health: "invalid", configured: true });
    expect(forcedRefreshes()).toBe(1);

    // The incident is over: the kept token verifies, so the engine gets it back and rejections refresh again.
    mocks.verifyGithubToken.mockResolvedValue({ login: "octocat" });
    mocks.pushToEngine.mockClear();
    const healed = await ghAuthSnapshot({}, {} as never) as { methods: Record<string, { health: string }> };
    expect(healed.methods["github-app"]).toMatchObject({ health: "connected" });
    expect(mocks.pushToEngine).toHaveBeenCalledTimes(1);
    await ghCredentialClear({ method: "github-app", reason: "credential-invalid" }, {} as never);
    expect(forcedRefreshes()).toBe(2);
  });
});

describe("GitHub App tokens from the Zeros account", () => {
  const cache = {
    method: "github-app", source: "account", accessToken: "ghu_account", login: "octocat", gitHost: "github.com",
    gitHttpUsername: "x-access-token", ownerSub: "account-1", expiresAtMs: 4_102_444_800_000, connectionId: "conn-1",
  } as const;

  beforeEach(() => {
    vi.clearAllMocks();
    resetGithubAppRejectionForTests();
    mocks.sessionUser = { sub: "account-1" };
    mocks.account = "account-1";
    mocks.accountSummary.mockResolvedValue(undefined);
    mocks.useAccount.mockResolvedValue(null);
    mocks.detectGhCli.mockResolvedValue({ available: true, authenticated: false, configured: false, health: "not-connected" });
    mocks.get.mockResolvedValue(null);
    mocks.getSelectedMethod.mockResolvedValue("gh-cli");
    mocks.isExplicitlyDisconnected.mockReturnValue(false);
    mocks.pushToEngine.mockResolvedValue(undefined);
    mocks.refreshApp.mockResolvedValue(null);
    mocks.setFallbackMethod.mockResolvedValue(undefined);
    mocks.setSelectedMethod.mockResolvedValue(undefined);
    mocks.disconnectApp.mockResolvedValue(true);
    mocks.verifyGithubToken.mockResolvedValue({ login: "octocat" });
  });
  afterEach(() => { mocks.sessionUser = null; mocks.account = null; });

  it("adds no account state where the legacy flow applies", async () => {
    const snapshot = await ghAuthSnapshot({}, {} as never);
    expect(snapshot).not.toHaveProperty("account");
    expect(Object.keys(snapshot as object)).toEqual(["selectedMethod", "methods", "agentCredentials"]);
  });

  it("reports the account connection to Settings", async () => {
    mocks.accountSummary.mockResolvedValue({ state: "connected", login: "octocat" });
    await expect(ghAuthSnapshot({}, {} as never)).resolves.toMatchObject({ account: { state: "connected", login: "octocat" } });
    expect(mocks.accountSummary).toHaveBeenLastCalledWith({ recheck: false });
    await ghAuthSnapshot({ recheckAccount: true }, {} as never);
    expect(mocks.accountSummary).toHaveBeenLastCalledWith({ recheck: true });
  });

  it("uses the account connection on this Mac when its slot is empty", async () => {
    mocks.useAccount.mockResolvedValue(cache);
    await ghMethodSelect({ method: "github-app" }, {} as never);
    expect(mocks.useAccount).toHaveBeenCalledTimes(1);
    expect(mocks.setSelectedMethod).toHaveBeenCalledWith("github-app");
    expect(mocks.pushToEngine).toHaveBeenCalled();
  });

  it("still asks for a connection when there is none", async () => {
    await expect(ghMethodSelect({ method: "github-app" }, {} as never)).rejects.toThrow("Connect the GitHub App first");
    expect(mocks.setSelectedMethod).not.toHaveBeenCalled();
  });

  it("disconnects this Mac by default and everywhere only when asked", async () => {
    mocks.getSelectedMethod.mockResolvedValue("github-app");
    await ghMethodDisconnect({ method: "github-app", userId: "account-1" }, {} as never);
    expect(mocks.disconnectApp).toHaveBeenLastCalledWith("account-1");
    await ghMethodDisconnect({ method: "github-app", userId: "account-1", scope: "everywhere" }, {} as never);
    expect(mocks.disconnectApp).toHaveBeenLastCalledWith("account-1", "everywhere");
    expect(mocks.setFallbackMethod).toHaveBeenCalledWith("gh-cli");
    await expect(ghMethodDisconnect({ method: "pat", scope: "everywhere" }, {} as never)).rejects.toThrow("scope");
  });

  it("keeps the selection when disconnecting everywhere fails", async () => {
    mocks.getSelectedMethod.mockResolvedValueOnce("github-app").mockResolvedValue("gh-cli");
    mocks.get.mockResolvedValue(cache);
    mocks.disconnectApp.mockRejectedValueOnce(new Error("offline"));
    await expect(ghMethodDisconnect({ method: "github-app", scope: "everywhere" }, {} as never)).rejects.toThrow();
    expect(mocks.setSelectedMethod).toHaveBeenCalledWith("github-app");
  });

  it("passes a switch request to the browser flow", async () => {
    mocks.beginApp.mockResolvedValue("oauth");
    await ghAppConnect({ installFlow: false, switchAccount: true }, {} as never);
    expect(mocks.beginApp).toHaveBeenCalledWith(false, false, false, undefined, { switchAccount: true });
  });

  it("names a Personal Cloud target so only it joins the account connection", async () => {
    mocks.beginApp.mockResolvedValue("oauth");
    const shared = { organizationId: "0f1c9a52-6a1e-4f4e-9a55-0a3b4c5d6e7f", userId: "6f1c9a52-6a1e-4f4e-9a55-0a3b4c5d6e7f", expected: "a".repeat(64) };
    await ghAppConnect({ installFlow: false, shared, personalCloud: true }, {} as never);
    expect(mocks.beginApp).toHaveBeenLastCalledWith(false, false, false, shared, { personalCloud: true });
    await ghAppConnect({ installFlow: false, shared }, {} as never);
    expect(mocks.beginApp).toHaveBeenLastCalledWith(false, false, false, shared);
  });

  it("reads the method summaries and the account connection together", async () => {
    let release!: (value: unknown) => void;
    mocks.detectGhCli.mockReturnValue(new Promise((done) => { release = done; }));
    mocks.accountSummary.mockResolvedValue({ state: "connected", login: "octocat" });
    const snapshot = ghAuthSnapshot({}, {} as never);
    await vi.waitFor(() => expect(mocks.accountSummary).toHaveBeenCalled(), { timeout: 500 });
    release({ available: true, authenticated: false, configured: false, health: "not-connected" });
    await expect(snapshot).resolves.toMatchObject({ account: { state: "connected" } });
  });

  it("asks the account to replace a token the engine rejected", async () => {
    mocks.get.mockResolvedValue(cache);
    mocks.refreshApp.mockResolvedValue({ ...cache, accessToken: "ghu_next" });
    await ghCredentialClear({ method: "github-app", reason: "credential-invalid" }, {} as never);
    expect(mocks.refreshApp).toHaveBeenCalledWith({ force: true });
    expect(mocks.pushToEngine).toHaveBeenCalledTimes(1);
  });
});

describe("damaged GitHub settings (D67)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.pushToEngine.mockResolvedValue(undefined);
  });

  it("tells the renderer the settings are unreadable by code, so Settings can offer Reset", async () => {
    const failing = withNativeErrors(() => {
      throw new GithubSettingsUnreadableError("not valid JSON");
    });
    let caught: unknown;
    await Promise.resolve(failing({}, {} as never)).catch((error: unknown) => (caught = error));
    expect(parseNativeErrorMessage(`Error invoking remote method 'zeros:invoke': ${String(caught)}`)).toEqual({
      code: "github_settings_unreadable",
      message: "Can’t read your GitHub settings",
    });
  });

  it("resets, then hands the engine the fresh choice and tells Settings to reread", async () => {
    mocks.resetSettings.mockReturnValue("reset");
    await expect(ghSettingsReset({}, {} as never)).resolves.toEqual({ result: "reset" });
    expect(mocks.pushToEngine).toHaveBeenCalledTimes(1);
    expect(mocks.emitEvent).toHaveBeenCalledWith("github-credential-store-changed", {});
  });

  it("changes nothing when the file reads again", async () => {
    mocks.resetSettings.mockReturnValue("readable");
    await expect(ghSettingsReset({}, {} as never)).resolves.toEqual({ result: "readable" });
    expect(mocks.pushToEngine).not.toHaveBeenCalled();
    expect(mocks.emitEvent).not.toHaveBeenCalled();
  });

  it("refuses a reset requested for another Zeros account", async () => {
    mocks.account = "account-one";
    try {
      await expect(ghSettingsReset({ userId: "account-two" }, {} as never)).rejects.toThrow(/account changed/);
      expect(mocks.resetSettings).not.toHaveBeenCalled();
    } finally {
      mocks.account = null;
    }
  });
});
