import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  values: new Map<string, string>(),
  accountId: null as string | null,
}));

function slotCredential() {
  const raw = state.values.get("github.app");
  return raw ? JSON.parse(raw) : null;
}

vi.mock("electron", () => ({ app: {}, safeStorage: {} }));
vi.mock("../../src/engine/runtime", () => ({ channel: () => "alpha", schemeForChannel: () => "zeros-alpha" }));
vi.mock("../runtime-mode", () => ({ IS_DEV: false }));
vi.mock("../ipc/events", () => ({ emitEvent: vi.fn() }));
vi.mock("../sidecar", () => ({ pushGithubCredentialToEngine: vi.fn() }));
vi.mock("../control-plane-fetch", () => ({ controlPlaneFetch: vi.fn() }));
vi.mock("../workos-desktop-account", () => ({ controlPlaneBaseUrl: () => "https://control.invalid" }));
vi.mock("../local-dev-callback-store", () => ({ localDevCallbackStore: vi.fn() }));
vi.mock("../github-dev-callback-relay", () => ({ GithubDevCallbackRelay: class {}, GithubDevPendingHandoff: class {} }));
vi.mock("../cross-process-lock", () => ({
  CrossProcessLockTimeoutError: class extends Error {},
  withCrossProcessFileLock: (_path: string, operation: () => Promise<unknown>) => operation(),
}));
vi.mock("../ipc/commands/auth-session", () => ({
  getProductAccountIdForMain: () => state.accountId,
  getSessionUserForMain: () => (state.accountId ? { accountId: state.accountId, sub: "user_workos" } : null),
  getValidSessionForMain: async () => null,
}));
vi.mock("../secret-store", () => ({
  getSecret: (account: string) => state.values.get(account) ?? null,
  setSecret: (account: string, value: string) => state.values.set(account, value),
  replaceSecretIfUnchanged: vi.fn(),
  secretsFilePath: () => "/tmp/zeros-test-secrets.json",
  updateSecretValues: (
    accounts: readonly string[],
    update: (values: Record<string, string | null>) => Record<string, string | null>,
  ) => {
    const next = update(Object.fromEntries(accounts.map((account) => [account, state.values.get(account) ?? null])));
    for (const account of accounts) {
      const value = next[account] ?? null;
      if (value === null) state.values.delete(account);
      else state.values.set(account, value);
    }
  },
}));
vi.mock("../github-auth-runtime", () => ({
  githubCredentialStore: { get: async () => slotCredential() },
  replaceGithubAppCredentialIfCurrent: vi.fn(),
  hostedDevGithubReferencesEnabled: () => false,
  saveDevGithubReference: vi.fn(),
  readDevGithubReference: vi.fn(),
  clearDevGithubReference: vi.fn(),
}));

const { initializeGithubAppFlow } = await import("../github-app-flow");

function connection(owner: string, token: string) {
  return JSON.stringify({
    method: "github-app",
    accessToken: token,
    refreshToken: `refresh-${token}`,
    gitHost: "github.com",
    gitHttpUsername: "x-access-token",
    login: "octocat",
    ownerSub: owner,
  });
}

describe("GitHub App connection at startup", () => {
  beforeEach(() => {
    state.values.clear();
    state.accountId = null;
  });

  it("parks a connection stored for another Zeros account instead of leaving it unusable", async () => {
    state.accountId = "account-current";
    state.values.set("github.app", connection("auth0|former-identity", "token-old"));

    await initializeGithubAppFlow();

    expect(slotCredential()).toBeNull();
    expect(state.values.get("github.app.parked")).toContain("token-old");
  });

  it("restores the active account's parked connection", async () => {
    state.accountId = "account-current";
    state.values.set("github.app", connection("account-other", "token-other"));
    state.values.set(
      "github.app.parked",
      JSON.stringify({ version: 1, connections: [JSON.parse(connection("account-current", "token-mine"))] }),
    );

    await initializeGithubAppFlow();

    expect(slotCredential()?.accessToken).toBe("token-mine");
    expect(state.values.get("github.app.parked")).toContain("token-other");
  });

  it("leaves the slot alone while signed out", async () => {
    state.values.set("github.app", connection("account-other", "token-other"));

    await initializeGithubAppFlow();

    expect(slotCredential()?.accessToken).toBe("token-other");
  });
});
