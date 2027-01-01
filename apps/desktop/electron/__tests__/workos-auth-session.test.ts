import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  class SecretStoreReadError extends Error {}

  return {
    raw: null as string | null,
    // Entries other than the active session record, such as parked sessions.
    store: new Map<string, string>(),
    // Entries this device can no longer decrypt, as after a Keychain reset.
    unreadable: new Set<string>(),
    readError: null as Error | null,
    SecretStoreReadError,
    deleteSecret: vi.fn(),
    getSecret: vi.fn(),
    readSecretValues: vi.fn(),
    updateSecretValues: vi.fn(),
    network: vi.fn(),
    replaceSecretIfUnchanged: vi.fn(),
    refresh: vi.fn(),
    revoke: vi.fn(),
    setSecret: vi.fn(),
  };
});

vi.mock("../secret-store", () => ({
  SecretStoreReadError: mocks.SecretStoreReadError,
  deleteSecret: mocks.deleteSecret.mockImplementation((key: string = "auth-session:tokens") => {
    mocks.unreadable.delete(key);
    if (key === "auth-session:tokens") mocks.raw = null;
    else mocks.store.delete(key);
  }),
  getSecret: mocks.getSecret.mockImplementation((key: string) => {
    if (mocks.readError) throw mocks.readError;
    if (mocks.unreadable.has(key)) return null;
    return key === "auth-session:tokens" ? mocks.raw : mocks.store.get(key) ?? null;
  }),
  readSecretValues: mocks.readSecretValues.mockImplementation((keys: string[]) => {
    if (mocks.readError) throw mocks.readError;
    if (keys.some((key) => mocks.unreadable.has(key))) throw new mocks.SecretStoreReadError("unreadable");
    return Object.fromEntries(keys.map((key) => [
      key,
      key === "auth-session:tokens" ? mocks.raw : mocks.store.get(key) ?? null,
    ]));
  }),
  updateSecretValues: mocks.updateSecretValues.mockImplementation(
    (keys: string[], update: (values: Record<string, string | null>) => Record<string, string | null>) => {
      if (keys.some((key) => mocks.unreadable.has(key))) throw new mocks.SecretStoreReadError("unreadable");
      const before = Object.fromEntries(keys.map((key) => [
        key,
        key === "auth-session:tokens" ? mocks.raw : mocks.store.get(key) ?? null,
      ]));
      const next = update(before);
      for (const key of keys) {
        const value = next[key] ?? null;
        if (key === "auth-session:tokens") mocks.raw = value;
        else if (value === null) mocks.store.delete(key);
        else mocks.store.set(key, value);
      }
    },
  ),
  replaceSecretIfUnchanged: mocks.replaceSecretIfUnchanged.mockImplementation(
    (_key: string, expected: string, next: string | null) => {
      if (mocks.raw !== expected) return false;
      mocks.raw = next;
      return true;
    },
  ),
  secretsFilePath: vi.fn(() => "/tmp/zeros-test-secrets.json"),
  setSecret: mocks.setSecret.mockImplementation(
    (key: string, value: string) => {
      mocks.unreadable.delete(key);
      if (key === "auth-session:tokens") mocks.raw = value;
      else mocks.store.set(key, value);
    },
  ),
}));

vi.mock("../cross-process-lock", () => ({
  withCrossProcessFileLock: vi.fn(
    async (_path: string, operation: () => Promise<unknown>) => operation(),
  ),
}));

vi.mock("../workos-desktop-runtime", () => ({
  workOSDesktopClientForMain: vi.fn(() => ({ refresh: mocks.refresh })),
}));

vi.mock("../workos-desktop-revocation", () => ({
  requestWorkOSDesktopRevocation: mocks.revoke,
}));

vi.mock("../ipc/events", () => ({ emitEvent: vi.fn() }));
import { emitEvent } from "../ipc/events";
import { resetSignedOutLogForTests } from "../auth-signed-out-log";
import { parseParkedSessions, parseStoredTokenSnapshot } from "../auth-session-record";
import { withCrossProcessFileLock } from "../cross-process-lock";
import {
  authClearSession,
  authGetAccessToken,
  authGetSessionUser,
  authSignOutEverywhere,
  clearWorkOSSessionAfterServerRevocation,
  drainAuthRefreshForQuit,
  getValidSessionForMain,
  resetAuthQuitForTests,
  listSignedInAccountsForMain,
  MAX_SIGNED_IN_ACCOUNTS,
  onBeforeMainSignOut,
  onMainAccountsLeft,
  onMainAuthSessionChanged,
  onMainAuthSessionRetired,
  persistWorkOSSession,
  switchWorkOSAccount,
} from "../ipc/commands/auth-session";

async function install(expiresAt = Date.now() + 300_000): Promise<void> {
  await persistWorkOSSession({
    accessToken: "access-current",
    refreshToken: "refresh-current",
    expiresAt,
    providerSubject: "user_example",
    sessionId: "session_example",
    clientKind: "desktop",
    email: "person@example.com",
    name: "Example Person",
    authenticationMethod: "GoogleOAuth",
    accountId: "00000000-0000-4000-8000-000000000001",
  });
}

describe("WorkOS desktop safe-storage session lifecycle", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.raw = null;
    mocks.store.clear();
    mocks.unreadable.clear();
    mocks.readError = null;
    mocks.network.mockReset();
    vi.stubGlobal("fetch", mocks.network);
    mocks.refresh.mockReset();
    mocks.revoke.mockReset();
    mocks.revoke.mockResolvedValue(true);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("reads a record no WorkOS sign-in wrote as signed out, and the next sign-in replaces it", async () => {
    const leftover = JSON.stringify({ provider: "auth0", accessToken: "leftover-access", refreshToken: "leftover-refresh",
      expiresAt: Date.now() + 300_000, sub: "auth0|leftover", email: "person@example.com", name: null });
    mocks.raw = leftover;
    expect(authGetSessionUser({}, {} as never)).toBeNull();
    await expect(getValidSessionForMain()).resolves.toBeNull();
    expect(mocks.network).not.toHaveBeenCalled();
    await install();
    await expect(getValidSessionForMain()).resolves.toMatchObject({ provider: "workos", sessionId: "session_example" });
    expect(listSignedInAccountsForMain()).toEqual([
      expect.objectContaining({ email: "person@example.com", active: true }),
    ]);
  });

  it("returns empty renderer session reads when the whole secret store is unreadable", async () => {
    mocks.readError = new mocks.SecretStoreReadError("unreadable");

    await expect(authGetAccessToken({}, {} as never)).resolves.toEqual({
      access_token: null,
      account: null,
    });
    expect(authGetSessionUser({}, {} as never)).toBeNull();
    expect(mocks.network).not.toHaveBeenCalled();
    expect(mocks.refresh).not.toHaveBeenCalled();
    expect(mocks.deleteSecret).not.toHaveBeenCalled();
    expect(mocks.replaceSecretIfUnchanged).not.toHaveBeenCalled();
    expect(mocks.setSecret).not.toHaveBeenCalled();
  });

  it("does not hide unexpected renderer session read failures", async () => {
    const unexpected = new Error("unexpected read failure");
    mocks.readError = unexpected;

    await expect(authGetAccessToken({}, {} as never)).rejects.toBe(unexpected);
    expect(() => authGetSessionUser({}, {} as never)).toThrow(unexpected);
  });

  it("keeps refresh persistence failures fail-closed", async () => {
    await install(Date.now() - 1);
    mocks.refresh.mockResolvedValue({
      status: "active",
      session: {
        accessToken: "access-next",
        refreshToken: "refresh-next",
        expiresAt: Date.now() + 300_000,
        providerSubject: "user_example",
        sessionId: "session_example",
        clientKind: "desktop",
        email: "person@example.com",
        name: "Example Person",
        authenticationMethod: "GoogleOAuth",
      },
    });
    const mutationError = new mocks.SecretStoreReadError("mutation failed");
    mocks.replaceSecretIfUnchanged.mockImplementationOnce(() => {
      throw mutationError;
    });

    await expect(authGetAccessToken({}, {} as never)).rejects.toBe(
      mutationError,
    );
  });

  it("stores the provider session with its internal product owner", async () => {
    await install();

    await expect(getValidSessionForMain()).resolves.toMatchObject({
      provider: "workos",
      accountId: "00000000-0000-4000-8000-000000000001",
      sessionId: "session_example",
      clientKind: "desktop",
      accessToken: "access-current",
    });
    expect(parseStoredTokenSnapshot(mocks.raw)?.tokens).toMatchObject({
      provider: "workos",
      refreshToken: "refresh-current",
      accountId: "00000000-0000-4000-8000-000000000001",
    });
  });

  it("serially installs every successful rotated refresh response", async () => {
    await install(Date.now() - 1);
    mocks.refresh.mockResolvedValue({
      status: "active",
      session: {
        accessToken: "access-next",
        refreshToken: "refresh-next",
        expiresAt: Date.now() + 300_000,
        providerSubject: "user_example",
        sessionId: "session_example",
        clientKind: "desktop",
        email: "new@example.com",
        name: "New Name",
        authenticationMethod: "GitHubOAuth",
      },
    });

    await expect(getValidSessionForMain()).resolves.toMatchObject({
      accessToken: "access-next",
      email: "new@example.com",
    });
    expect(parseStoredTokenSnapshot(mocks.raw)?.tokens).toMatchObject({
      accessToken: "access-next",
      refreshToken: "refresh-next",
      authenticationMethod: "GitHubOAuth",
    });
    expect(mocks.refresh).toHaveBeenCalledWith({
      refreshToken: "refresh-current",
      expectedSubject: "user_example",
      expectedSessionId: "session_example",
    });
  });

  it("§14.7: notExpiringBefore refreshes a still-valid token through the same refresh path; without it the token is reused", async () => {
    const current = Date.now() + 120_000;
    await install(current);
    const next = Date.now() + 300_000;
    mocks.refresh.mockResolvedValue({ status: "active", session: { accessToken: "access-next", refreshToken: "refresh-next", expiresAt: next,
      providerSubject: "user_example", sessionId: "session_example", clientKind: "desktop", email: "person@example.com", name: "Example Person",
      authenticationMethod: "GoogleOAuth" } });
    await expect(authGetAccessToken({}, {} as never)).resolves.toMatchObject({ access_token: "access-current" });
    expect(mocks.refresh).not.toHaveBeenCalled();
    await expect(authGetAccessToken({ notExpiringBefore: current + 1_000 } as never, {} as never)).resolves.toMatchObject({ access_token: "access-next" });
    expect(mocks.refresh).toHaveBeenCalledOnce();
    expect(withCrossProcessFileLock).toHaveBeenCalled();
    // A token that already outlives the bound is reused; an absurd bound is ignored, never a refresh storm.
    await expect(authGetAccessToken({ notExpiringBefore: current + 1_000 } as never, {} as never)).resolves.toMatchObject({ access_token: "access-next" });
    await expect(authGetAccessToken({ notExpiringBefore: Date.now() + 60 * 60_000 } as never, {} as never)).resolves.toMatchObject({ access_token: "access-next" });
    await expect(authGetAccessToken({ notExpiringBefore: "soon" } as never, {} as never)).resolves.toMatchObject({ access_token: "access-next" });
    expect(mocks.refresh).toHaveBeenCalledOnce();
  });

  it("keeps a post-rotation replacement but withholds an expired bearer", async () => {
    await install(Date.now() - 1);
    mocks.refresh.mockResolvedValue({
      status: "transient",
      reason: "verification_unavailable",
      replacementRefreshToken: "refresh-next",
    });

    await expect(getValidSessionForMain()).resolves.toBeNull();
    expect(parseStoredTokenSnapshot(mocks.raw)?.tokens).toMatchObject({
      accessToken: "access-current",
      refreshToken: "refresh-next",
    });
  });

  it("clears safe storage only for an explicit terminal grant rejection", async () => {
    await install(Date.now() - 1);
    mocks.refresh.mockResolvedValue({
      status: "terminal",
      reason: "invalid_grant",
    });

    await expect(getValidSessionForMain()).resolves.toBeNull();
    expect(mocks.raw).toBeNull();
  });

  it("targets current or all sessions and clears locally when revocation fails", async () => {
    mocks.revoke.mockResolvedValue(false);
    await install();
    await expect(authClearSession({}, {} as never)).resolves.toBe(true);
    expect(mocks.revoke).toHaveBeenLastCalledWith("current", "access-current", expect.any(Function));
    expect(mocks.raw).toBeNull();

    await install();
    await expect(authSignOutEverywhere({}, {} as never)).rejects.toThrow(/other devices/);
    expect(mocks.revoke).toHaveBeenLastCalledWith("all", "access-current", expect.any(Function));
    expect(mocks.raw).toBeNull();
  });

  it("a delayed remote revocation cannot clear a replacement session", async () => {
    await install();
    expect(
      clearWorkOSSessionAfterServerRevocation({
        accountId: "00000000-0000-4000-8000-000000000001",
        sessionId: "session_other",
      }),
    ).toBe(false);
    expect(mocks.raw).not.toBeNull();

    expect(
      clearWorkOSSessionAfterServerRevocation({
        accountId: "00000000-0000-4000-8000-000000000001",
        sessionId: "session_example",
      }),
    ).toBe(true);
    expect(mocks.raw).toBeNull();
  });
});

describe("WorkOS desktop multi-account sessions", () => {
  const account = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  async function signIn(n: number, options: { expiresAt?: number; session?: string } = {}) {
    await persistWorkOSSession({
      accessToken: `access-${n}`,
      refreshToken: `refresh-${n}`,
      expiresAt: options.expiresAt ?? Date.now() + 300_000,
      providerSubject: `user_${n}`,
      sessionId: options.session ?? `session_${n}`,
      clientKind: "desktop",
      email: `user-${n}@example.test`,
      name: null,
      authenticationMethod: "Password",
      accountId: account(n),
    });
  }
  const activeEmail = () => parseStoredTokenSnapshot(mocks.raw)?.tokens.email ?? null;
  const signedIn = () => listSignedInAccountsForMain().map((entry) => `${entry.email}${entry.active ? " (active)" : ""}`);

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.raw = null;
    mocks.store.clear();
    mocks.unreadable.clear();
    mocks.readError = null;
    mocks.refresh.mockReset();
    mocks.revoke.mockReset();
    mocks.revoke.mockResolvedValue(true);
  });

  it("retires replaced sign-ins but retains account caches through ordinary switches", async () => {
    const retired = vi.fn(); const off = onMainAuthSessionRetired(retired);
    try {
      await signIn(1); await signIn(2);
      await switchWorkOSAccount(account(1)); await switchWorkOSAccount(account(2));
      expect(retired).not.toHaveBeenCalled();
      await signIn(2, { session: "session_2_next" });
      expect(retired.mock.calls).toEqual([[{ accountId: account(2), sessionId: "session_2" }]]);
      await signIn(1, { session: "session_1_next" });
      expect(retired.mock.calls).toEqual([
        [{ accountId: account(2), sessionId: "session_2" }], [{ accountId: account(1), sessionId: "session_1" }],
      ]);
    } finally { off(); }
  });

  it("retires the exact active and parked sessions on local sign-out", async () => {
    const retired = vi.fn(); const off = onMainAuthSessionRetired(retired);
    try {
      await signIn(1); await signIn(2); await signIn(3);
      await authClearSession({}, {} as never);
      expect(retired.mock.calls).toEqual([[{ accountId: account(3), sessionId: "session_3" }]]);
      await authClearSession({ accountId: account(1) }, {} as never);
      expect(retired.mock.calls).toEqual([
        [{ accountId: account(3), sessionId: "session_3" }], [{ accountId: account(1), sessionId: "session_1" }],
      ]);
    } finally { off(); }
  });

  it("retires terminal refresh removals but not offline failures or stale revocations", async () => {
    const retired = vi.fn(); const off = onMainAuthSessionRetired(retired);
    try {
      await signIn(1, { expiresAt: Date.now() - 1 });
      mocks.refresh.mockResolvedValue({ status: "transient" });
      await getValidSessionForMain();
      expect(retired).not.toHaveBeenCalled();
      mocks.refresh.mockResolvedValue({ status: "terminal", reason: "invalid_grant" });
      await getValidSessionForMain();
      expect(retired.mock.calls).toEqual([[{ accountId: account(1), sessionId: "session_1" }]]);
      await signIn(2, { expiresAt: Date.now() - 1 }); await signIn(3);
      await switchWorkOSAccount(account(2));
      expect(retired).toHaveBeenLastCalledWith({ accountId: account(2), sessionId: "session_2" });
      retired.mockClear();
      expect(clearWorkOSSessionAfterServerRevocation({ accountId: account(3), sessionId: "older" })).toBe(false);
      expect(retired).not.toHaveBeenCalled();
      expect(clearWorkOSSessionAfterServerRevocation({ accountId: account(3), sessionId: "session_3" })).toBe(true);
      expect(retired.mock.calls).toEqual([[{ accountId: account(3), sessionId: "session_3" }]]);
    } finally { off(); }
  });

  it("lists a retired sign-in's account only while another sign-in of it is held, however the sign-in ended", async () => {
    const left: Array<[string, boolean]> = [];
    const off = onMainAuthSessionRetired(({ accountId }) => {
      left.push([accountId, listSignedInAccountsForMain().some(entry => entry.accountId === accountId)]);
    });
    try {
      // Replaced by a new sign-in of the same account.
      await signIn(1); await signIn(1, { session: "session_1_next" });
      // Signed out here.
      await authClearSession({}, {} as never);
      // Signed out elsewhere.
      await signIn(2);
      expect(clearWorkOSSessionAfterServerRevocation({ accountId: account(2), sessionId: "session_2" })).toBe(true);
      // A sign-in that isn't renewed.
      await signIn(3, { expiresAt: Date.now() - 1 });
      mocks.refresh.mockResolvedValue({ status: "terminal", reason: "invalid_grant" });
      await getValidSessionForMain();
      // A parked account signed out, beside one that stays.
      await signIn(4); await signIn(5);
      await authClearSession({ accountId: account(4) }, {} as never);
      expect(left).toEqual([[account(1), true], [account(1), false], [account(2), false], [account(3), false], [account(4), false]]);
      expect(signedIn()).toEqual(["user-5@example.test (active)"]);
    } finally { off(); }
  });

  describe("tells a click on Sign out from a sign-in that ended by itself", () => {
    const left: unknown[] = [];
    let off = () => {};
    beforeEach(() => { left.length = 0; off = onMainAccountsLeft(who => { left.push(who); }); });
    afterEach(() => off());
    const ranOut = () => mocks.refresh.mockResolvedValue({ status: "terminal", reason: "invalid_grant" });

    it("says who signed out: the active account, a parked one, and everywhere", async () => {
      await signIn(1); await signIn(2); await signIn(3);
      left.length = 0;
      // Said as soon as the sign-in is gone here, not after a slow answer from elsewhere.
      let answer!: (value: boolean) => void;
      mocks.revoke.mockImplementationOnce(() => new Promise<boolean>(done => { answer = done; }));
      const parked = authClearSession({ accountId: account(1) }, {} as never);
      await vi.waitFor(() => expect(answer).toBeTypeOf("function"));
      expect(left).toEqual([{ signedOut: account(1) }]);
      answer(true); await parked;
      await authClearSession({}, {} as never);
      mocks.revoke.mockResolvedValue(false);
      await expect(authSignOutEverywhere({}, {} as never)).rejects.toThrow(/other devices/);
      expect(left).toEqual([{ signedOut: account(1) }, { signedOut: account(3) }, { signedOut: account(2) }]);
    });

    it.each([["here", authClearSession], ["everywhere", authSignOutEverywhere]])("says who signed out %s though the work before it finds the sign-in ended elsewhere", async (_where, signOut) => {
      await signIn(1, { expiresAt: Date.now() - 1 });
      left.length = 0;
      ranOut();
      // As the local command device does, which is taken off with the token of the session.
      const stop = onBeforeMainSignOut(async () => { await getValidSessionForMain(); });
      try { await Promise.resolve(signOut({}, {} as never)).catch(() => {}); } finally { stop(); }
      expect([signedIn(), left]).toEqual([[], [{ signedOut: account(1) }]]);
    });

    it("says so also when the sign-in turns out to have run out as the person clicks", async () => {
      await signIn(1, { expiresAt: Date.now() - 1 });
      left.length = 0;
      ranOut();
      await authClearSession({}, {} as never);
      expect(left).toEqual([{ signedOut: account(1) }]);
      await signIn(2, { expiresAt: Date.now() - 1 }); await signIn(3);
      left.length = 0;
      await authClearSession({ accountId: account(2) }, {} as never);
      expect(left).toEqual([{ signedOut: account(2) }]);
    });

    it("says nothing when a sign-in runs out, is ended from elsewhere, or is only switched", async () => {
      await signIn(1); await signIn(2);
      left.length = 0;
      await switchWorkOSAccount(account(1)); await switchWorkOSAccount(account(2));
      expect(clearWorkOSSessionAfterServerRevocation({ accountId: account(2), sessionId: "session_2" })).toBe(true);
      await switchWorkOSAccount(account(1));
      await signIn(1, { session: "session_1_next", expiresAt: Date.now() - 1 });
      left.length = 0;
      ranOut();
      await getValidSessionForMain();
      expect([signedIn(), left]).toEqual([[], []]);
    });

    it("says nothing when signing out failed, or the same account signed in anew meanwhile", async () => {
      await signIn(1);
      left.length = 0;
      mocks.replaceSecretIfUnchanged.mockImplementationOnce(() => { throw new Error("disk"); });
      await expect(authClearSession({}, {} as never)).rejects.toThrow("disk");
      let answer!: (value: boolean) => void;
      mocks.revoke.mockImplementationOnce(() => new Promise<boolean>(done => { answer = done; }));
      const clearing = authClearSession({}, {} as never);
      await vi.waitFor(() => expect(answer).toBeTypeOf("function"));
      await signIn(1, { session: "session_1_next" });
      left.length = 0;
      answer(true); await clearing;
      expect([signedIn(), left]).toEqual([["user-1@example.test (active)"], []]);
    });

    it("says who is signed in here once somebody signs in", async () => {
      await signIn(1);
      expect(left).toEqual([{ held: [account(1)] }]);
      ranOut();
      await signIn(1, { session: "session_1_next", expiresAt: Date.now() - 1 });
      await getValidSessionForMain();
      left.length = 0;
      await signIn(2); await signIn(3);
      expect(left).toEqual([{ held: [account(2)] }, { held: [account(3), account(2)] }]);
    });
  });

  it("retires an evicted parked sign-in without retiring retained accounts", async () => {
    const retired = vi.fn(); const off = onMainAuthSessionRetired(retired);
    try {
      for (let n = 1; n <= MAX_SIGNED_IN_ACCOUNTS + 1; n++) await signIn(n);
      expect(retired.mock.calls).toEqual([[{ accountId: account(1), sessionId: "session_1" }]]);
    } finally { off(); }
  });

  it("reports the actual replacement removed by sign-out-everywhere", async () => {
    const retired = vi.fn(); const off = onMainAuthSessionRetired(retired);
    try {
      await signIn(1);
      let resolve!: (value: boolean) => void;
      mocks.revoke.mockImplementationOnce(() => new Promise<boolean>(done => { resolve = done; }));
      const clearing = authSignOutEverywhere({}, {} as never);
      await vi.waitFor(() => expect(resolve).toBeTypeOf("function"));
      await signIn(1, { session: "session_1_next" });
      resolve(true); await clearing;
      expect(retired.mock.calls).toEqual([
        [{ accountId: account(1), sessionId: "session_1" }], [{ accountId: account(1), sessionId: "session_1_next" }],
      ]);
    } finally { off(); }
  });

  it("parks the signed-in account when another one signs in, and lists both without tokens", async () => {
    await signIn(1);
    await signIn(2);
    expect(activeEmail()).toBe("user-2@example.test");
    expect(signedIn()).toEqual(["user-2@example.test (active)", "user-1@example.test"]);
    expect(JSON.stringify(listSignedInAccountsForMain())).not.toMatch(/access-|refresh-/);
    expect(mocks.revoke).not.toHaveBeenCalled();
    // The same account signing in again replaces its own session and revokes it.
    await signIn(2, { session: "session_2b" });
    expect(signedIn()).toEqual(["user-2@example.test (active)", "user-1@example.test"]);
    await vi.waitFor(() => expect(mocks.revoke).toHaveBeenCalledWith("current", "access-2", expect.anything()));
    expect(parseStoredTokenSnapshot(mocks.raw)?.tokens).toMatchObject({ sessionId: "session_2b" });
  });

  it("switches in one write and back again, keeping both sessions", async () => {
    await signIn(1);
    await signIn(2);
    const changed = vi.fn();
    const off = onMainAuthSessionChanged(changed);
    try {
      mocks.updateSecretValues.mockClear();
      await expect(switchWorkOSAccount(account(1))).resolves.toBe("switched");
      // Active and parked sessions move in one transaction.
      expect(mocks.updateSecretValues).toHaveBeenCalledTimes(1);
      expect(signedIn()).toEqual(["user-1@example.test (active)", "user-2@example.test"]);
      await expect(switchWorkOSAccount(account(2))).resolves.toBe("switched");
      expect(signedIn()).toEqual(["user-2@example.test (active)", "user-1@example.test"]);
      await expect(switchWorkOSAccount(account(2))).resolves.toBe("current");
      await expect(switchWorkOSAccount(account(9))).resolves.toBe("missing");
      expect(changed).toHaveBeenCalledTimes(2);
    } finally {
      off();
    }
    expect(mocks.refresh).not.toHaveBeenCalled();
    await expect(authGetAccessToken({}, {} as never)).resolves.toEqual({
      access_token: "access-2",
      account: account(2),
    });
  });

  it("refreshes an expiring account before switching to it", async () => {
    await signIn(1, { expiresAt: Date.now() - 1 });
    await signIn(2);
    mocks.refresh.mockResolvedValue({
      status: "active",
      session: {
        accessToken: "access-1-next",
        refreshToken: "refresh-1-next",
        expiresAt: Date.now() + 300_000,
        providerSubject: "user_1",
        sessionId: "session_1",
        clientKind: "desktop",
        email: "user-1@example.test",
        name: null,
        authenticationMethod: "Password",
      },
    });
    await expect(switchWorkOSAccount(account(1))).resolves.toBe("switched");
    expect(mocks.refresh).toHaveBeenCalledWith(expect.objectContaining({ refreshToken: "refresh-1" }));
    expect(parseStoredTokenSnapshot(mocks.raw)?.tokens).toMatchObject({
      accessToken: "access-1-next",
      refreshToken: "refresh-1-next",
    });
  });

  it("drops only a rejected account and never signs out the one in use", async () => {
    await signIn(1, { expiresAt: Date.now() - 1 });
    await signIn(2);
    mocks.refresh.mockResolvedValue({ status: "terminal" });
    await expect(switchWorkOSAccount(account(1))).resolves.toBe("signed_out");
    expect(signedIn()).toEqual(["user-2@example.test (active)"]);

    await signIn(3, { expiresAt: Date.now() - 1 });
    await signIn(2);
    mocks.refresh.mockResolvedValue({ status: "transient", replacementRefreshToken: "refresh-3-rotated" });
    await expect(switchWorkOSAccount(account(3))).resolves.toBe("unavailable");
    expect(activeEmail()).toBe("user-2@example.test");
    // A rotated refresh token survives the failed switch.
    mocks.refresh.mockResolvedValue({ status: "terminal" });
    await switchWorkOSAccount(account(3));
    expect(mocks.refresh).toHaveBeenLastCalledWith(expect.objectContaining({ refreshToken: "refresh-3-rotated" }));
  });

  it("tells the window when the next account is refused after sign-out", async () => {
    await signIn(1, { expiresAt: Date.now() - 1 });
    await signIn(2);
    mocks.refresh.mockResolvedValue({ status: "terminal" });
    const menus: string[][] = [];
    vi.mocked(emitEvent).mockImplementation(name => {
      if (name === "auth-store-changed") menus.push(signedIn());
    });
    try {
      await authClearSession({}, {} as never);
      expect(menus.at(-1)).toEqual([]);
    } finally { vi.mocked(emitEvent).mockReset(); }
  });

  it("continues with the most recent other account after signing out, and signs out one account alone", async () => {
    await signIn(1);
    await signIn(2);
    await signIn(3);
    await authClearSession({}, {} as never);
    expect(mocks.revoke).toHaveBeenCalledWith("current", "access-3", expect.anything());
    expect(signedIn()).toEqual(["user-2@example.test (active)", "user-1@example.test"]);

    await authClearSession({ accountId: account(1) }, {} as never);
    expect(mocks.revoke).toHaveBeenLastCalledWith("current", "access-1", expect.anything());
    expect(signedIn()).toEqual(["user-2@example.test (active)"]);
  });

  it("keeps the most recent accounts within the device limit and revokes the oldest", async () => {
    for (let n = 1; n <= MAX_SIGNED_IN_ACCOUNTS + 1; n++) await signIn(n);
    const accounts = listSignedInAccountsForMain();
    expect(accounts).toHaveLength(MAX_SIGNED_IN_ACCOUNTS);
    expect(accounts.map((entry) => entry.email)).not.toContain("user-1@example.test");
    await vi.waitFor(() => expect(mocks.revoke).toHaveBeenCalledWith("current", "access-1", expect.anything()));
  });

  it("never lets an entry this device can no longer decrypt block a new sign-in", async () => {
    await signIn(1);
    await signIn(2);
    mocks.unreadable.add("auth-session:tokens");
    mocks.unreadable.add("auth-session:parked");
    await signIn(3);
    expect(activeEmail()).toBe("user-3@example.test");
    expect(signedIn()).toEqual(["user-3@example.test (active)"]);
    // A switch is unaffected once the unreadable entries are replaced.
    await signIn(4);
    await expect(switchWorkOSAccount(account(3))).resolves.toBe("switched");
  });

  it("never promotes another account after the server revokes the active one", async () => {
    await signIn(1);
    await signIn(2);
    expect(clearWorkOSSessionAfterServerRevocation({ accountId: account(2), sessionId: "session_2" })).toBe(true);
    expect(mocks.raw).toBeNull();
    expect(signedIn()).toEqual(["user-1@example.test"]);
  });

  it("continues with the next account after signing out everywhere, unless one signed in meanwhile", async () => {
    await signIn(1);
    await signIn(2);
    await authSignOutEverywhere({}, {} as never);
    expect(mocks.revoke).toHaveBeenCalledWith("all", "access-2", expect.anything());
    expect(signedIn()).toEqual(["user-1@example.test (active)"]);
    await expect(switchWorkOSAccount(account(9), { onlyIfSignedOut: true })).resolves.toBe("current");
  });

  it("waits for a refresh of the active session before parking it", async () => {
    // A real mutex in place of the pass-through cross-process lock.
    let tail: Promise<unknown> = Promise.resolve();
    vi.mocked(withCrossProcessFileLock).mockImplementation(async (_path, operation) => {
      const run = tail.then(() => operation());
      tail = run.catch(() => undefined);
      return run as never;
    });
    try {
      await signIn(1);
      await signIn(2, { expiresAt: Date.now() - 1 });
      let finish!: () => void;
      mocks.refresh.mockImplementation(() => new Promise((resolve) => {
        finish = () => resolve({
          status: "active",
          session: {
            accessToken: "access-2-next", refreshToken: "refresh-2-next", expiresAt: Date.now() + 300_000,
            providerSubject: "user_2", sessionId: "session_2", clientKind: "desktop",
            email: "user-2@example.test", name: null, authenticationMethod: "Password",
          },
        });
      }));
      const reading = getValidSessionForMain();
      await vi.waitFor(() => expect(mocks.refresh).toHaveBeenCalled());
      const switching = switchWorkOSAccount(account(1));
      finish();
      await reading;
      await expect(switching).resolves.toBe("switched");
      // The rotated refresh token is the one parked; the stale one would be dead.
      expect(parseParkedSessions(mocks.store.get("auth-session:parked") ?? null).get(account(2))?.tokens)
        .toMatchObject({ refreshToken: "refresh-2-next" });
    } finally {
      vi.mocked(withCrossProcessFileLock).mockImplementation(async (_path, operation) => operation());
    }
  });

  describe("one main-log line when a session read ends signed out", () => {
    const lines = () => warn.mock.calls.map(([line]: unknown[]) => String(line)).filter((line: string) => line.startsWith("[auth] signed out"));
    let warn: { mock: { calls: unknown[][] }; mockRestore(): void };
    beforeEach(() => { resetSignedOutLogForTests(); warn = vi.spyOn(console, "warn").mockImplementation(() => {}); });
    afterEach(() => { warn.mockRestore(); });

    it("names a refused refresh with the provider's code and status, never a token, email or id", async () => {
      await install(Date.now() - 1);
      mocks.refresh.mockResolvedValue({ status: "terminal", reason: "invalid_grant", httpStatus: 400 });
      await expect(getValidSessionForMain()).resolves.toBeNull();
      expect(lines()).toEqual(["[auth] signed out reason=refresh_refused code=invalid_grant status=400"]);
      for (const secret of ["access-current", "refresh-current", "person@example.com", "session_example", "user_example", "00000000-0000-4000-8000-000000000001"])
        expect(warn.mock.calls.flat().join(" ")).not.toContain(secret);
    });

    it("tells a missing stored session from an unreadable one, once per state", async () => {
      await expect(getValidSessionForMain()).resolves.toBeNull();
      await expect(getValidSessionForMain()).resolves.toBeNull();
      expect(lines()).toEqual(["[auth] signed out reason=stored_session_missing"]);
      mocks.raw = "{\"provider\":\"auth0\"}";
      await expect(getValidSessionForMain()).resolves.toBeNull();
      mocks.raw = null; mocks.readError = new mocks.SecretStoreReadError("keychain unavailable");
      await expect(authGetAccessToken({}, {} as never)).resolves.toMatchObject({ access_token: null });
      expect(lines()).toEqual(["[auth] signed out reason=stored_session_missing", "[auth] signed out reason=stored_session_unreadable code=unrecognized_record",
        "[auth] signed out reason=stored_session_unreadable code=secret_store_unreadable"]);
    });

    it("logs again after a session was valid in between", async () => {
      await expect(getValidSessionForMain()).resolves.toBeNull();
      await install();
      await expect(getValidSessionForMain()).resolves.toMatchObject({ accessToken: "access-current" });
      mocks.raw = null;
      await expect(getValidSessionForMain()).resolves.toBeNull();
      expect(lines()).toEqual(["[auth] signed out reason=stored_session_missing", "[auth] signed out reason=stored_session_missing"]);
    });
  });

  describe("quitting never loses a rotated refresh token", () => {
    const rotated = () => ({ status: "active", session: { accessToken: "access-next", refreshToken: "refresh-next", expiresAt: Date.now() + 300_000,
      providerSubject: "user_example", sessionId: "session_example", clientKind: "desktop", email: "person@example.com", name: "Example Person", authenticationMethod: "GoogleOAuth" } });
    afterEach(() => { resetAuthQuitForTests(); });

    it("holds the quit until a refresh in flight has stored the rotated token", async () => {
      await install(Date.now() - 1);
      let finish!: (value: unknown) => void;
      mocks.refresh.mockReturnValue(new Promise(resolve => { finish = resolve; }));
      const reading = getValidSessionForMain();
      await vi.waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(1));
      let drained = false;
      const drain = drainAuthRefreshForQuit().then(() => { drained = true; });
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(drained).toBe(false);
      finish(rotated());
      await drain; await reading;
      expect(parseStoredTokenSnapshot(mocks.raw)?.tokens).toMatchObject({ refreshToken: "refresh-next" });
    });

    it("logs no signed-out line for a refresh skipped because the app is quitting", async () => {
      const { resetSignedOutLogForTests } = await import("../auth-signed-out-log");
      resetSignedOutLogForTests();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        await install(Date.now() - 1);
        await drainAuthRefreshForQuit();
        await expect(getValidSessionForMain()).resolves.toBeNull();
        expect(warn.mock.calls.flat().some(line => String(line).startsWith("[auth] signed out"))).toBe(false);
      } finally { warn.mockRestore(); }
    });

    it("sends no new refresh once quitting has begun, and keeps the stored session", async () => {
      await install(Date.now() - 1);
      await drainAuthRefreshForQuit();
      await expect(getValidSessionForMain()).resolves.toBeNull();
      expect(mocks.refresh).not.toHaveBeenCalled();
      expect(parseStoredTokenSnapshot(mocks.raw)?.tokens).toMatchObject({ refreshToken: "refresh-current" });
    });

    it("registers the drain with the quit barrier every quit path awaits (Cmd-Q, a script's quit, an update)", async () => {
      const { runQuitSteps } = await import("../quit-barrier");
      await install(Date.now() - 1);
      let finish!: (value: unknown) => void;
      mocks.refresh.mockReturnValue(new Promise(resolve => { finish = resolve; }));
      void getValidSessionForMain();
      await vi.waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(1));
      let quit = false;
      const quitting = runQuitSteps().then(() => { quit = true; });
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(quit).toBe(false);
      finish(rotated()); await quitting;
      expect(parseStoredTokenSnapshot(mocks.raw)?.tokens).toMatchObject({ refreshToken: "refresh-next" });
    });

    it("waits for a retired session's cache erasure before allowing quit", async () => {
      const { runQuitSteps } = await import("../quit-barrier");
      await install(Date.now() + 300_000);
      const session = parseStoredTokenSnapshot(mocks.raw)!.tokens;
      let finish!: () => void;
      const pending = new Promise<void>(resolve => { finish = resolve; });
      const listener = vi.fn(() => pending), off = onMainAuthSessionRetired(listener);
      try {
        expect(clearWorkOSSessionAfterServerRevocation(session)).toBe(true);
        expect(listener).toHaveBeenCalledTimes(1);
        let done = false;
        const quitting = runQuitSteps().then(() => { done = true; });
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(done).toBe(false);
        finish(); await quitting;
        expect(done).toBe(true);
      } finally { finish(); off(); }
    });

    it("bounds a retirement listener that cannot finish during quit", async () => {
      const { runQuitSteps } = await import("../quit-barrier");
      await install(Date.now() + 300_000);
      const session = parseStoredTokenSnapshot(mocks.raw)!.tokens;
      let finish!: () => void;
      const pending = new Promise<void>(resolve => { finish = resolve; });
      const off = onMainAuthSessionRetired(() => pending);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        clearWorkOSSessionAfterServerRevocation(session);
        let done = false;
        const quitting = runQuitSteps().then(() => { done = true; });
        await vi.advanceTimersByTimeAsync(2_000);
        expect(done).toBe(true);
        await quitting;
      } finally { finish(); off(); vi.useRealTimers(); }
    });

    it("refreshes again after a quit that was aborted (the update failed to install)", async () => {
      const { resumeAfterAbortedQuit } = await import("../quit-barrier");
      await install(Date.now() - 1);
      await drainAuthRefreshForQuit();
      resumeAfterAbortedQuit();
      mocks.refresh.mockResolvedValue(rotated());
      await expect(getValidSessionForMain()).resolves.toMatchObject({ accessToken: "access-next" });
      expect(mocks.refresh).toHaveBeenCalledTimes(1);
    });

    it("refreshes again when the app is still running well after a quit began", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        await install(Date.now() - 1);
        await drainAuthRefreshForQuit(10_000, 30_000);
        await expect(getValidSessionForMain()).resolves.toBeNull();
        expect(mocks.refresh).not.toHaveBeenCalled();
        vi.advanceTimersByTime(30_000);
        mocks.refresh.mockResolvedValue(rotated());
        await expect(getValidSessionForMain()).resolves.toMatchObject({ accessToken: "access-next" });
      } finally { vi.useRealTimers(); }
    });

    it("lets the quit proceed when the refresh outlasts its bound", async () => {
      await install(Date.now() - 1);
      mocks.refresh.mockReturnValue(new Promise(() => {}));
      void getValidSessionForMain();
      await vi.waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(1));
      const started = Date.now();
      await drainAuthRefreshForQuit(30);
      expect(Date.now() - started).toBeLessThan(1_000);
    });
  });
});
