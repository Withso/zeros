import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import type {
  GithubAuthMethod,
  GithubCredential,
} from "@zeros/protocol/github-auth";

import {
  GithubAppClientError,
  type GithubAccountToken,
  type GithubAdoptResult,
  type GithubAppTokenResult,
} from "../github-app-client";
import {
  GITHUB_ACCOUNT_ADOPT_GIVE_UP_MS,
  GITHUB_APP_TRANSIENT_REFRESH_RETRY_MS,
  GITHUB_APP_UNAVAILABLE_REFRESH_RETRY_MS,
  GithubAppController,
  GithubAppFlowError,
  type GithubAdoptAttempts,
  type GithubAppControllerDependencies,
  type PendingConsumeResult,
} from "../github-app-controller";

type AppCredential = Extract<GithubCredential, { method: "github-app" }>;

const gitIdentity = {
  gitHost: "github.com",
  gitHttpUsername: "x-access-token",
} as const;
const binding = (suffix: string) =>
  `zghrb_v1.${suffix.repeat(43)}.${suffix.toUpperCase().repeat(43)}`;

function accountToken(accessToken = "ghu-account"): GithubAccountToken {
  return {
    accessToken,
    expiresAtMs: 1_000_000 + 8 * 3_600_000,
    login: "octocat",
    githubUserId: "583231",
    connectionId: "conn-1",
  };
}

function accountCache(overrides: Partial<AppCredential> = {}): AppCredential {
  return {
    ...gitIdentity,
    method: "github-app",
    source: "account",
    accessToken: "ghu-cached",
    expiresAtMs: 1_000_000 + 3_600_000,
    login: "octocat",
    githubUserId: "583231",
    connectionId: "conn-1",
    ownerSub: "account-one",
    variantKey: "github.com",
    installationCount: 2,
    activeInstallationCount: 2,
    ...overrides,
  };
}

function legacyPair(overrides: Partial<AppCredential> = {}): AppCredential {
  return {
    ...gitIdentity,
    method: "github-app",
    accessToken: "app-access-old",
    refreshToken: "app-refresh-old",
    refreshBinding: binding("a"),
    expiresAtMs: 1_000_000 + 3_600_000,
    ownerSub: "account-one",
    login: "octocat",
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function harness(options?: {
  credential?: AppCredential | null;
  session?: { accessToken: string; sub: string } | null;
}) {
  let credential = options?.credential ?? null;
  let selected: GithubAuthMethod = "gh-cli";
  let pending: Parameters<GithubAppControllerDependencies["savePending"]>[0] | null = null;
  const events: Array<{ name: string; payload: unknown }> = [];
  const after = vi.fn();
  const afterTransientRefreshFailure = vi.fn();
  const exchangeResult: GithubAppTokenResult = {
    accessToken: "app-access-new",
    refreshToken: "app-refresh-new",
    refreshBinding: binding("a"),
    expiresAtMs: 10_000_000,
    refreshTokenExpiresAtMs: 20_000_000,
    login: "octocat",
    variantKey: "github.com",
    installationCount: 1,
    activeInstallationCount: 1,
    repositoryCount: 3,
    allRepositories: false,
  };
  const client = {
    start: vi.fn(async () => ({
      authorizeUrl: "https://github.com/apps/zeros/installations/new",
      expiresAtMs: 2_000_000,
      flowKind: "oauth" as const,
    })),
    exchange: vi.fn(async () => exchangeResult),
    refresh: vi.fn(async () => ({
      accessToken: "app-access-rotated",
      refreshToken: "app-refresh-rotated",
      refreshBinding: binding("b"),
      expiresAtMs: 11_000_000,
      refreshTokenExpiresAtMs: 21_000_000,
    })),
    revoke: vi.fn(async () => undefined),
    refreshInstallations: vi.fn(async () => ({
      login: "octocat",
      complete: true,
      installationCount: 1,
      activeInstallationCount: 1,
      repositoryCount: 7,
      allRepositories: false,
    })),
    accountToken: vi.fn(async (): Promise<GithubAccountToken> => accountToken()),
    reportAccountTokenFailure: vi.fn(async (): Promise<GithubAccountToken> => accountToken("ghu-reported")),
    adoptLegacyPair: vi.fn(async (): Promise<GithubAdoptResult> => ({ outcome: "adopted", token: accountToken("ghu-adopted") })),
    disconnectAccount: vi.fn(async () => ({ remotelyRevoked: true })),
    selectCloudGithubApp: vi.fn(async () => undefined),
  };
  const adoptAttempts = new Map<string, GithubAdoptAttempts>();
  const accountStatus = vi.fn();
  const deps: GithubAppControllerDependencies = {
    client,
    credentialStore: {
      get: async () => credential,
      set: async (_method, next) => {
        credential = { ...next };
      },
      clear: async () => {
        credential = null;
      },
      getSelectedMethod: async () => selected,
      setSelectedMethod: async (method) => {
        selected = method;
      },
    },
    compareAndSetCredential: async (expected, next) => {
      if (
        !credential ||
        credential.accessToken !== expected.accessToken ||
        credential.refreshToken !== expected.refreshToken
      ) {
        return false;
      }
      credential = next ? { ...next } : null;
      return true;
    },
    getSession: async () =>
      options?.session === undefined
        ? { accessToken: "zeros-access", sub: "account-one" }
        : options.session,
    savePending: (next) => {
      pending = next;
    },
    consumePending: (nonce): PendingConsumeResult => {
      if (!pending) return { status: "missing" };
      if (pending.expiresAtMs <= 1_000_000) {
        pending = null;
        return { status: "expired" };
      }
      if (pending.nonce !== nonce) return { status: "mismatch" };
      const { preserveSelectedMethod, ownerSub, shared, accountIntent } = pending;
      pending = null;
      return { status: "consumed", preserveSelectedMethod, ownerSub, ...(shared ? { shared } : {}), ...(accountIntent ? { accountIntent } : {}) };
    },
    discardPending: (nonce) => {
      if (pending?.nonce === nonce) pending = null;
    },
    clearPending: () => {
      pending = null;
    },
    openExternal: vi.fn(async () => undefined),
    randomNonce: () => "n".repeat(43),
    withCredentialLock: async (operation) => operation(),
    afterCredentialChange: after,
    afterTransientRefreshFailure,
    emitConnected: (payload) => events.push({ name: "connected", payload }),
    emitError: (reason) => events.push({ name: "error", payload: { reason } }),
    log: { warn: (line: string) => events.push({ name: "log", payload: line }) },
    now: () => 1_000_000,
    onAccountStatus: accountStatus,
    adoptAttempts: {
      get: (key) => adoptAttempts.get(key) ?? null,
      set: (key, record) => {
        if (record === null) adoptAttempts.delete(key);
        else adoptAttempts.set(key, record);
      },
    },
  };
  return {
    accountStatus,
    adoptAttempts,
    after,
    afterTransientRefreshFailure,
    client,
    controller: new GithubAppController(deps),
    credential: () => credential,
    deps,
    events,
    pending: () => pending,
    selected: () => selected,
  };
}

describe("GitHub App desktop controller", () => {
  // B9: a Mac's Local GitHub App connection vanished after an update with nothing in main.log saying why.
  it.each([
    ["authorization_expired", { refreshToken: "app-refresh-old", refreshBinding: binding("a") }, true],
    ["refresh_token_missing", { refreshBinding: binding("a") }, false],
    ["refresh_token_expired", { refreshToken: "app-refresh-old", refreshBinding: binding("a"), refreshTokenExpiresAtMs: 999_000 }, false],
  ] as const)("names why it removed this Mac's connection (%s)", async (reason, pair, askGithub) => {
    const h = harness({ credential: {
      ...gitIdentity, method: "github-app", accessToken: "app-access-old", expiresAtMs: 1_000, ownerSub: "account-one", ...pair,
    } });
    h.client.refresh.mockRejectedValueOnce(new GithubAppClientError("expired", "github_authorization_expired", 401, true));
    await expect(h.controller.refresh()).resolves.toBeNull();
    expect(h.credential()).toBeNull();
    expect(h.client.refresh).toHaveBeenCalledTimes(askGithub ? 1 : 0);
    expect(h.events.filter(event => event.name === "log").map(event => event.payload))
      .toEqual([`[github-app] removed this Mac's connection: ${reason}`]);
  });

  it("exchanges the shared target only for the Zeros account that opened the browser", async () => {
    const h = harness();
    const shared = { userId: "account-one", organizationId: "org-one", expected: "a".repeat(64) };
    const options = { scheme: "zeros-alpha", installFlow: false, shared };
    await h.controller.begin(options);
    h.deps.getSession = async () => ({ accessToken: "zeros-two", sub: "account-two" });
    await h.controller.complete({ nonce: "n".repeat(43) });
    expect(h.client.exchange).not.toHaveBeenCalled();
    await expect(h.controller.begin(options)).rejects.toThrow();

    h.deps.getSession = async () => ({ accessToken: "zeros-one", sub: "account-one" });
    await h.controller.begin(options);
    await h.controller.complete({ nonce: "n".repeat(43) });
    expect(h.client.exchange).toHaveBeenCalledWith("zeros-one", "n".repeat(43), shared);
    expect(h.credential()?.ownerSub).toBe(shared.userId);
  });
  it("stores only a Dev reference, never exchanges or refreshes the old rotating pair",async()=>{
    const h=harness(),result={reference:{mode:'dev-reference' as const,bindingId:'11111111-1111-4111-8111-111111111111',connectionId:'22222222-2222-4222-8222-222222222222',
      generationId:'33333333-3333-4333-8333-333333333333',issuer:'https://identity.example.test',subject:'account-one',organization:'org_dev',accountId:'1234',appScope:'42:client_dev',backendOrigin:'https://api.example.test'},
      login:'octocat',variantKey:'github.com',installationCount:1};
    h.deps.devReference={exchange:vi.fn(async()=>result),save:vi.fn(async()=>{}),disconnect:vi.fn(async()=>true)};
    await h.controller.begin({scheme:'zeros-dev',installFlow:false});await h.controller.complete({nonce:'n'.repeat(43)});
    expect(h.deps.devReference.save).toHaveBeenCalledWith(result);expect(h.client.exchange).not.toHaveBeenCalled();
    expect(await h.controller.refresh({force:true})).toBeNull();expect(h.client.refresh).not.toHaveBeenCalled();expect(h.credential()).toBeNull();
    expect(h.events).toContainEqual({name:'connected',payload:{login:'octocat',installationCount:1}});
  });
  it("discards Dev reference completion if the WorkOS owner changes during exchange",async()=>{
    const h=harness();h.deps.devReference={exchange:vi.fn(async()=>{h.deps.getSession=async()=>({accessToken:'changed',sub:'user_other'});return {} as never;}),save:vi.fn(async()=>{}),disconnect:vi.fn(async()=>true)};
    await h.controller.begin({scheme:'zeros-dev',installFlow:false});await h.controller.complete({nonce:'n'.repeat(43)});
    expect(h.deps.devReference.save).not.toHaveBeenCalled();expect(h.client.exchange).not.toHaveBeenCalled();expect(h.events.some(e=>e.name==='connected')).toBe(false);
  });
  it.each(["disconnect", "account-change"])("does not publish a stale connected event after %s during credential delivery", async (change) => {
    const h = harness(), entered = deferred<void>(), delivery = deferred<void>();
    h.after.mockImplementationOnce(async () => { entered.resolve(); await delivery.promise; });
    await h.controller.begin({ scheme: "zeros-dev", installFlow: false });
    const completion = h.controller.complete({ nonce: "n".repeat(43) });
    await entered.promise;
    if (change === "disconnect") await h.controller.disconnect();
    else h.deps.getSession = async () => ({ accessToken: "different", sub: "account-two" });
    delivery.resolve(); await completion;
    expect(h.events.some(event => event.name === "connected")).toBe(false);
    if (change === "disconnect") expect(h.credential()).toBeNull();
  });

  it("keeps only the latest begin when the backend replies out of order", async () => {
    const h = harness();
    const older = deferred<Awaited<ReturnType<typeof h.client.start>>>();
    h.deps.randomNonce = vi.fn().mockReturnValueOnce("a".repeat(43)).mockReturnValueOnce("b".repeat(43));
    h.client.start.mockImplementationOnce(() => older.promise);
    const first = h.controller.begin({ scheme: "zeros-dev", installFlow: false });
    await vi.waitFor(() => expect(h.client.start).toHaveBeenCalledOnce());
    await h.controller.begin({ scheme: "zeros-dev", installFlow: false });
    older.resolve({ authorizeUrl: "https://github.com/login/oauth/authorize", expiresAtMs: 2_000_000, flowKind: "oauth" });
    await expect(first).resolves.toBeNull();
    expect(h.pending()?.nonce).toBe("b".repeat(43));
    expect(h.deps.openExternal).toHaveBeenCalledOnce();
  });

  it("rolls back a credential if cancellation lands while secure storage commits", async () => {
    const h = harness();
    const set = h.deps.credentialStore.set;
    h.deps.credentialStore.set = async (...args) => { await set(...args); h.controller.cancel(); };
    await h.controller.begin({ scheme: "zeros-dev", installFlow: false });
    await h.controller.complete({ nonce: "n".repeat(43) });
    expect(h.credential()).toBeNull();
    expect(h.selected()).toBe("gh-cli");
    expect(h.events.some(event => event.name === "connected")).toBe(false);
  });

  it("does not open an old account's browser after account switching during begin", async () => {
    const h = harness();
    const reply = await h.client.start();
    h.client.start.mockImplementation(async () => { h.deps.getSession = async () => ({ sub: "another", accessToken: "another" }); return reply; });
    await expect(h.controller.begin({ scheme: "zeros-dev", installFlow: false })).resolves.toBeNull();
    expect(h.pending()).toBeNull();
    expect(h.deps.openExternal).not.toHaveBeenCalled();
  });
  it("does not exchange an old account's browser attempt after account switching", async () => {
    const h = harness();
    await h.controller.begin({ scheme: "zeros-dev", installFlow: false });
    h.deps.getSession = async () => ({ accessToken: "other-session", sub: "account-two" });
    await h.controller.complete({ nonce: "n".repeat(43) });
    expect(h.client.exchange).not.toHaveBeenCalled();
    expect(h.credential()).toBeNull();
  });

  it.each(["cancel", "account switch"])("does not store a handoff completed after %s during exchange", async cause => {
    const h = harness();
    const exchange = deferred<GithubAppTokenResult>();
    const response = await h.client.exchange();
    h.client.exchange.mockImplementation(() => exchange.promise);
    await h.controller.begin({ scheme: "zeros-dev", installFlow: false });
    const completing = h.controller.complete({ nonce: "n".repeat(43) });
    await vi.waitFor(() => expect(h.client.exchange).toHaveBeenCalledTimes(2));
    if (cause === "cancel") h.controller.cancel();
    else h.deps.getSession = async () => ({ accessToken: "other-session", sub: "account-two" });
    exchange.resolve(response);
    await completing;
    expect(h.credential()).toBeNull();
    expect(h.events.some(event => event.name === "connected")).toBe(false);
  });

  it("finishes both connections once a shared exchange has begun committing", async () => {
    const h = harness();
    const response = await h.client.exchange();
    const reply = deferred<GithubAppTokenResult>();
    h.client.exchange.mockImplementation(() => reply.promise);
    await h.controller.begin({ scheme: "zeros-dev", installFlow: false, shared: {
      userId: "account-one", organizationId: "org-one", expected: "a".repeat(64),
    } });
    const completing = h.controller.complete({ nonce: "n".repeat(43) });
    await vi.waitFor(() => expect(h.client.exchange).toHaveBeenCalledTimes(2));
    expect(h.controller.cancel()).toBe(false);
    reply.resolve(response);
    await completing;
    expect(h.events.some(event => event.name === "connected")).toBe(true);
  });

  it("removes the old Mac connection when disconnect wins a shared reconnect", async () => {
    const h = harness();
    const options = { scheme: "zeros-dev", installFlow: false, shared: {
      userId: "account-one", organizationId: "org-one", expected: "a".repeat(64),
    } };
    const callback = { nonce: "n".repeat(43) };
    await h.controller.begin(options);
    await h.controller.complete(callback);
    const gate = deferred<void>();
    h.client.exchange.mockImplementation(async () => {
      await gate.promise;
      throw new Error("Cloud selection changed during reconnect");
    });
    await h.controller.begin(options);
    const reconnecting = h.controller.complete(callback);
    await vi.waitFor(() => expect(h.client.exchange).toHaveBeenCalledTimes(2));
    const removing = h.controller.disconnect("account-one");
    gate.resolve();
    await reconnecting;
    expect(await removing).toBe(true);
    expect(h.credential()).toBeNull();
  });

  it("disconnect cancels a browser attempt that has not produced a credential yet", async () => {
    const h = harness();
    await h.controller.begin({ scheme: "zeros-dev", installFlow: false });
    await h.controller.disconnect();
    expect(h.pending()).toBeNull();
  });

  it("keeps Local's selected GitHub method when an organization connects the App", async () => {
    const h = harness();
    await h.controller.begin({ scheme: "zeros", installFlow: false, preserveSelectedMethod: true });
    await h.controller.complete({ nonce: "n".repeat(43) });
    expect(h.credential()?.method).toBe("github-app");
    expect(h.selected()).toBe("gh-cli");
  });

  it("refreshes the Local App with the current binding after Cloud-started setup", async () => {
    const h = harness({
      credential: {
        ...gitIdentity,
        method: "github-app",
        accessToken: "app-access-old",
        refreshToken: "app-refresh-old",
        refreshBinding: binding("c"),
        expiresAtMs: 9_000_000,
        refreshTokenExpiresAtMs: 19_000_000,
        ownerSub: "account-one",
        login: "octocat",
      },
    });
    const rotated = await h.client.refresh();
    h.client.refresh.mockReset();
    // The exchange rotates the server's grant generation, so only its binding refreshes.
    h.client.refresh.mockImplementation(async (...args: unknown[]) => {
      if (args[2] !== binding("a")) throw new Error("stale binding");
      return rotated;
    });
    await h.controller.begin({
      scheme: "zeros",
      installFlow: false,
      preserveSelectedMethod: true,
      shared: { userId: "account-one", organizationId: "org-one", expected: "a".repeat(64) },
    });
    await h.controller.complete({ nonce: "n".repeat(43) });
    expect(h.selected()).toBe("gh-cli");
    await expect(h.controller.refresh({ force: true })).resolves.toMatchObject({ accessToken: "app-access-rotated" });
    expect(h.credential()?.refreshBinding).toBe(binding("b"));
  });

  it("renews only the token GitHub refused: a replacement installed meanwhile is returned, never reported", async () => {
    const stored = {
      method: "github-app" as const, accessToken: "app-access-current", refreshToken: "app-refresh", refreshBinding: binding("a"),
      expiresAtMs: 9_000_000, refreshTokenExpiresAtMs: 30_000_000, ownerSub: "account-one", login: "octocat", ...gitIdentity,
    };
    const h = harness({ credential: stored });
    await expect(h.controller.refresh({ rejectedAccessToken: "app-access-older" })).resolves.toMatchObject({ accessToken: "app-access-current" });
    expect(h.client.refresh).not.toHaveBeenCalled();
    await h.controller.refresh({ rejectedAccessToken: "app-access-current" });
    expect(h.client.refresh).toHaveBeenCalledOnce();
    expect((h.client.refresh.mock.calls[0] as unknown[])[3]).toBe(createHash("sha256").update("app-access-current").digest("hex"));
  });

  it("checks the Zeros session and owner before returning a replacement for a refused token", async () => {
    const h = harness({
      credential: { method: "github-app", accessToken: "app-access-current", refreshToken: "app-refresh", refreshBinding: binding("a"),
        expiresAtMs: 9_000_000, refreshTokenExpiresAtMs: 30_000_000, ownerSub: "account-two", login: "octocat", ...gitIdentity },
    });
    await expect(h.controller.refresh({ rejectedAccessToken: "app-access-older" })).rejects.toThrow(GithubAppFlowError);
    expect(h.client.refresh).not.toHaveBeenCalled();
  });

  it("persists the pending nonce before opening the browser", async () => {
    const h = harness();
    h.deps.openExternal = vi.fn(async () => {
      expect(h.pending()).toEqual({
        nonce: "n".repeat(43),
        expiresAtMs: 2_000_000,
        ownerSub: "account-one",
      });
    });
    const controller = new GithubAppController(h.deps);

    await expect(
      controller.begin({
        scheme: "zeros-dev",
        installFlow: true,
        forceInstall: true,
      }),
    ).resolves.toBe("oauth");

    expect(h.client.start).toHaveBeenCalledWith(
      "zeros-access",
      expect.objectContaining({
        scheme: "zeros-dev",
        installFlow: true,
        forceInstall: true,
      }),
    );
  });

  it("rejects an unsolicited callback without consuming the real pending flow", async () => {
    const h = harness();
    await h.controller.begin({ scheme: "zeros", installFlow: true });

    await h.controller.complete({ nonce: "x".repeat(43) });

    expect(h.pending()?.nonce).toBe("n".repeat(43));
    expect(h.client.exchange).not.toHaveBeenCalled();
    expect(h.events).toEqual([
      { name: "error", payload: { reason: "nonce_mismatch" } },
    ]);
  });

  it("invalidates the desktop handoff when browser setup is cancelled", async () => {
    const h = harness();
    await h.controller.begin({ scheme: "zeros", installFlow: true });

    h.controller.cancel();
    await h.controller.complete({ nonce: "n".repeat(43) });

    expect(h.pending()).toBeNull();
    expect(h.client.exchange).not.toHaveBeenCalled();
    expect(h.events).toEqual([
      { name: "error", payload: { reason: "handoff_expired" } },
    ]);
  });

  // The Cancel button stays clickable while the connect request is outstanding,
  // and begin() has nothing persisted to clear until the control plane answers.
  it("honors a cancel that lands while begin is still awaiting the control plane", async () => {
    const h = harness();
    const started = deferred<{
      authorizeUrl: string;
      expiresAtMs: number;
      flowKind: "oauth";
    }>();
    h.client.start.mockImplementationOnce(() => started.promise);
    const begun = h.controller.begin({ scheme: "zeros", installFlow: false });

    h.controller.cancel();
    started.resolve({
      authorizeUrl: "https://github.com/login/oauth/authorize?x=1",
      expiresAtMs: 2_000_000,
      flowKind: "oauth",
    });
    await expect(begun).resolves.toBeNull();

    expect(h.pending()).toBeNull();
    expect(h.deps.openExternal).not.toHaveBeenCalled();
    // A callback for that nonce is now unsolicited and cannot connect.
    await h.controller.complete({ nonce: "n".repeat(43) });
    expect(h.client.exchange).not.toHaveBeenCalled();
  });

  // A control plane without the GitHub routes answers its generic 404, whose
  // body says "Not found". Before this, begin() rethrew that verbatim and
  // Settings rendered `GithubAppClientError: Not found` through Electron's IPC
  // wrapper — a dead end that reads like a crash.
  it("reports a control plane with no GitHub routes as not-configured", async () => {
    const h = harness();
    h.client.start.mockRejectedValueOnce(
      new GithubAppClientError("Not found", "not_found", 404, false),
    );

    const failure = await h.controller
      .begin({ scheme: "zeros", installFlow: true })
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(GithubAppFlowError);
    const flow = failure as GithubAppFlowError;
    expect(flow.reason).toBe("not_configured");
    // Not terminal: a rolled-back backend must not delete a working credential.
    expect(flow.terminal).toBe(false);
    expect(flow.message).not.toContain("Not found");
    expect(flow.message).toMatch(/gh CLI or a Personal Access Token/);
    expect(h.pending()).toBeNull();
    expect(h.deps.openExternal).not.toHaveBeenCalled();
  });

  it("maps a configured-but-unavailable control plane to a retryable reason", async () => {
    const h = harness();
    h.client.start.mockRejectedValueOnce(
      new GithubAppClientError(
        "upstream connect error or disconnect/reset before headers",
        "http_502",
        502,
        false,
      ),
    );

    const failure = (await h.controller
      .begin({ scheme: "zeros", installFlow: true })
      .catch((error: unknown) => error)) as GithubAppFlowError;

    expect(failure.reason).toBe("github_unavailable");
    // The proxy's own wording never reaches a toast.
    expect(failure.message).not.toContain("upstream");
  });

  it("keeps a still-valid App credential when refresh hits a 404 control plane", async () => {
    const h = harness({
      credential: {
        method: "github-app",
        accessToken: "app-access",
        refreshToken: "app-refresh",
        refreshBinding: binding("a"),
        expiresAtMs: 1_000_500,
        refreshTokenExpiresAtMs: 30_000_000,
        ownerSub: "account-one",
        login: "octocat",
        ...gitIdentity,
      },
    });
    h.client.refresh.mockRejectedValueOnce(
      new GithubAppClientError("Not found", "not_found", 404, false),
    );

    await expect(h.controller.refresh()).rejects.toThrow(GithubAppFlowError);
    expect(h.credential()?.accessToken).toBe("app-access");
    expect(h.credential()?.refreshToken).toBe("app-refresh");
  });

  // Holding the credential is right; asking again in 30 s forever is not. A
  // control plane with no GitHub routes recovers on a DEPLOY, so the quick
  // transport retry turns one bad backend into a permanent 404 storm from
  // every machine that ever connected.
  it.each([
    [
      "a control plane with no GitHub routes",
      new GithubAppClientError("Not found", "not_found", 404, false),
      GITHUB_APP_UNAVAILABLE_REFRESH_RETRY_MS,
    ],
    [
      "a genuine transport blip",
      new GithubAppClientError("offline", "network", 0, false),
      GITHUB_APP_TRANSIENT_REFRESH_RETRY_MS,
    ],
  ] as const)("paces the retry after %s", async (_label, failure, expected) => {
    const h = harness({
      credential: {
        method: "github-app",
        accessToken: "app-access",
        refreshToken: "app-refresh",
        refreshBinding: binding("a"),
        expiresAtMs: 1_000_500,
        refreshTokenExpiresAtMs: 30_000_000,
        ownerSub: "account-one",
        login: "octocat",
        ...gitIdentity,
      },
    });
    h.client.refresh.mockRejectedValueOnce(failure);

    await expect(h.controller.refresh()).rejects.toThrow(GithubAppFlowError);

    expect(h.afterTransientRefreshFailure).toHaveBeenCalledWith(expected);
    // Either way the rotating pair survives — the state is reversible.
    expect(h.credential()?.accessToken).toBe("app-access");
  });

  // A forced refresh exists because something ALREADY rejected the current
  // access token (githubSelectedTokenStore.refreshAfterRejection). Joining an
  // in-flight NON-forced pass hands back whatever that pass decided to keep —
  // and a non-forced pass is allowed to keep the token untouched. The rejected
  // token then comes straight back, and its caller has no second lever.
  it("does not let a forced refresh settle for an in-flight non-forced pass", async () => {
    const stale: AppCredential = {
      method: "github-app",
      accessToken: "app-access",
      refreshToken: "app-refresh",
      refreshBinding: binding("a"),
      expiresAtMs: 1_030_000, // due: within 60s of the harness clock
      refreshTokenExpiresAtMs: 30_000_000,
      ownerSub: "account-one",
      login: "octocat",
      ...gitIdentity,
    };
    // Same rotating pair, later expiry — what a sibling worktree writing
    // through the shared store looks like from in here.
    const extended: AppCredential = { ...stale, expiresAtMs: 9_000_000 };

    const h = harness({ credential: stale });
    let rotatedByPeer = false;
    h.deps.credentialStore.get = async () => (rotatedByPeer ? extended : stale);
    const gate = deferred<void>();
    h.deps.withCredentialLock = async (operation) => {
      await gate.promise;
      return operation();
    };
    const controller = new GithubAppController(h.deps);

    const scheduled = controller.refresh(); // due, so it takes the lock
    const forced = controller.refresh({ force: true });
    rotatedByPeer = true;
    gate.resolve();
    const [kept, rotated] = await Promise.all([scheduled, forced]);

    // The non-forced pass legitimately keeps the token: no longer due.
    expect(kept?.accessToken).toBe("app-access");
    // The forced pass must NOT inherit that answer.
    expect(rotated?.accessToken).toBe("app-access-rotated");
    expect(h.client.refresh).toHaveBeenCalledTimes(1);
  });

  it("lets a forced refresh reuse a rotation the earlier pass already did", async () => {
    const h = harness({
      credential: {
        method: "github-app",
        accessToken: "app-access",
        refreshToken: "app-refresh",
        refreshBinding: binding("a"),
        expiresAtMs: 1_030_000,
        refreshTokenExpiresAtMs: 30_000_000,
        ownerSub: "account-one",
        login: "octocat",
        ...gitIdentity,
      },
    });
    const gate = deferred<void>();
    h.deps.withCredentialLock = async (operation) => {
      await gate.promise;
      return operation();
    };
    const controller = new GithubAppController(h.deps);

    const scheduled = controller.refresh();
    const forced = controller.refresh({ force: true });
    gate.resolve();
    const [first, second] = await Promise.all([scheduled, forced]);

    // The pair genuinely changed, which is all the forced caller needed —
    // so it must not spend a second rotation on the same slot.
    expect(first?.accessToken).toBe("app-access-rotated");
    expect(second?.accessToken).toBe("app-access-rotated");
    expect(h.client.refresh).toHaveBeenCalledTimes(1);
  });

  it("binds the exchanged credential to the current account", async () => {
    const h = harness();
    await h.controller.begin({ scheme: "zeros", installFlow: true });

    await h.controller.complete({ nonce: "n".repeat(43) });

    expect(h.credential()).toMatchObject({
      method: "github-app",
      ownerSub: "account-one",
      login: "octocat",
      installationCount: 1,
    });
    expect(h.selected()).toBe("github-app");
    expect(h.events).toEqual([
      {
        name: "connected",
        payload: { login: "octocat", installationCount: 1 },
      },
    ]);
    expect(JSON.stringify(h.events)).not.toContain("app-access");
    expect(JSON.stringify(h.events)).not.toContain("app-refresh");
  });

  it("keeps the previous credential when method selection cannot commit", async () => {
    const previous: AppCredential = {
      ...gitIdentity,
      method: "github-app",
      accessToken: "old-access",
      refreshToken: "old-refresh",
      refreshBinding: binding("c"),
      ownerSub: "account-one",
      login: "old-user",
    };
    const h = harness({ credential: previous });
    h.deps.credentialStore.setSelectedMethod = vi.fn(async (method) => {
      if (method === "github-app") throw new Error("settings unavailable");
    });
    const controller = new GithubAppController(h.deps);
    await controller.begin({ scheme: "zeros", installFlow: false });

    await controller.complete({ nonce: "n".repeat(43) });

    expect(h.credential()).toEqual(previous);
    expect(h.events).toEqual([
      { name: "error", payload: { reason: "storage_failed" } },
    ]);
  });

  it("shares one refresh and persists the complete rotated pair", async () => {
    const gate = deferred<{
      accessToken: string;
      refreshToken: string;
      refreshBinding: string;
      expiresAtMs: number;
      refreshTokenExpiresAtMs: number;
    }>();
    const h = harness({
      credential: {
        ...gitIdentity,
        method: "github-app",
        accessToken: "old-access",
        refreshToken: "old-refresh",
        refreshBinding: binding("c"),
        expiresAtMs: 1_030_000,
        refreshTokenExpiresAtMs: 9_000_000,
        ownerSub: "account-one",
      },
    });
    h.client.refresh.mockImplementation(async () => gate.promise);

    const first = h.controller.refresh();
    const second = h.controller.refresh();
    gate.resolve({
      accessToken: "rotated-access",
      refreshToken: "rotated-refresh",
      refreshBinding: binding("b"),
      expiresAtMs: 8_000_000,
      refreshTokenExpiresAtMs: 18_000_000,
    });
    await expect(Promise.all([first, second])).resolves.toHaveLength(2);

    expect(h.client.refresh).toHaveBeenCalledTimes(1);
    expect(h.credential()).toMatchObject({
      accessToken: "rotated-access",
      refreshToken: "rotated-refresh",
      refreshBinding: binding("b"),
    });
    expect(h.after).toHaveBeenCalledTimes(1);
  });

  it("rotates a legacy App credential with no access-token expiry instead of treating it as unbounded", async () => {
    const h = harness({
      credential: {
        ...gitIdentity,
        method: "github-app",
        accessToken: "legacy-access",
        refreshToken: "legacy-refresh",
        refreshBinding: binding("c"),
        refreshTokenExpiresAtMs: 9_000_000,
        ownerSub: "account-one",
      },
    });

    await expect(h.controller.refresh()).resolves.toMatchObject({
      accessToken: "app-access-rotated",
      expiresAtMs: 11_000_000,
    });
    expect(h.client.refresh).toHaveBeenCalledTimes(1);
  });

  it("retains the old pair on transient failure and clears it on terminal refusal", async () => {
    const original: AppCredential = {
      ...gitIdentity,
      method: "github-app",
      accessToken: "old-access",
      refreshToken: "old-refresh",
      refreshBinding: binding("c"),
      expiresAtMs: 1_030_000,
      refreshTokenExpiresAtMs: 9_000_000,
      ownerSub: "account-one",
    };
    const h = harness({ credential: original });
    h.client.refresh.mockRejectedValueOnce(
      new GithubAppClientError("offline", "network", 0, false),
    );
    await expect(h.controller.refresh()).rejects.toMatchObject({
      reason: "github_unavailable",
    });
    expect(h.credential()).toEqual(original);
    expect(h.afterTransientRefreshFailure).toHaveBeenCalledTimes(1);
    expect(h.afterTransientRefreshFailure).toHaveBeenCalledWith(30_000);

    h.client.refresh.mockRejectedValueOnce(
      new GithubAppClientError(
        "expired",
        "github_authorization_expired",
        401,
        true,
      ),
    );
    await expect(h.controller.refresh({ force: true })).resolves.toBeNull();
    expect(h.credential()).toBeNull();
    expect(h.afterTransientRefreshFailure).toHaveBeenCalledTimes(1);
  });

  it.each(["123", "456", undefined])("checks a renamed App by verified ID on install refresh (returned ID %s)", async githubUserId => {
    const h = harness({ credential: {
      ...gitIdentity, method: "github-app", accessToken: "old-access", expiresAtMs: 8_000_000,
      ownerSub: "account-one", login: "old-name", githubUserId: "123",
    } });
    const inventory = await h.client.refreshInstallations();
    h.client.refreshInstallations.mockResolvedValue({ ...inventory, login: "new-name", ...(githubUserId ? { githubUserId } : {}) });
    if (githubUserId === "123") {
      await expect(h.controller.refreshInstallations()).resolves.toMatchObject({ login: "new-name", githubUserId });
    } else {
      await expect(h.controller.refreshInstallations()).rejects.toThrow();
      expect(h.credential()?.login).toBe("old-name");
    }
  });

  it("updates installation metadata only on an explicit re-check", async () => {
    const h = harness({
      credential: {
        ...gitIdentity,
        method: "github-app",
        accessToken: "old-access",
        refreshToken: "old-refresh",
        refreshBinding: binding("c"),
        expiresAtMs: 8_000_000,
        refreshTokenExpiresAtMs: 9_000_000,
        ownerSub: "account-one",
        login: "octocat",
        repositoryCount: 2,
      },
    });

    await expect(h.controller.refreshInstallations()).resolves.toMatchObject({
      repositoryCount: 7,
      installationCount: 1,
    });
    expect(h.client.refreshInstallations).toHaveBeenCalledWith(
      "zeros-access",
      "old-access",
    );
  });

  it("never serves an App token to a different signed-in Zeros account", async () => {
    const h = harness({
      credential: {
        ...gitIdentity,
        method: "github-app",
        accessToken: "old-access",
        refreshToken: "old-refresh",
        refreshBinding: binding("c"),
        ownerSub: "account-one",
      },
      session: { accessToken: "zeros-two", sub: "account-two" },
    });

    await expect(h.controller.refresh()).rejects.toBeInstanceOf(
      GithubAppFlowError,
    );
    expect(h.client.refresh).not.toHaveBeenCalled();
  });

  it("disconnects locally even when remote revocation is unavailable", async () => {
    const h = harness({
      credential: {
        ...gitIdentity,
        method: "github-app",
        accessToken: "old-access",
        refreshToken: "old-refresh",
        refreshBinding: binding("c"),
        ownerSub: "account-one",
      },
    });
    h.client.revoke.mockRejectedValueOnce(new Error("offline"));

    await expect(h.controller.disconnect()).resolves.toBe(true);
    expect(h.client.revoke).toHaveBeenCalledWith(
      "zeros-access",
      "old-access",
      "old-refresh",
      binding("c"),
    );
    expect(h.credential()).toBeNull();
    expect(h.after).toHaveBeenCalledWith(null);
    expect(h.events.filter(event => event.name === "log").map(event => event.payload))
      .toEqual(["[github-app] removed this Mac's connection: disconnected"]);
  });
});

describe("GitHub App tokens from the Zeros account", () => {
  const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
  const unavailable = (code = "github_refresh_pending", status = 503) =>
    new GithubAppClientError("unavailable", code, status, false);
  const reconnect = (reason: string) =>
    new GithubAppClientError("reconnect", "github_reconnect_required", 409, false, reason);

  it("renews a cache ten minutes before expiry and never asks the refresh route", async () => {
    const fresh = harness({ credential: accountCache({ expiresAtMs: 1_000_000 + 11 * 60_000 }) });
    await expect(fresh.controller.refresh()).resolves.toMatchObject({ accessToken: "ghu-cached" });
    expect(fresh.client.accountToken).not.toHaveBeenCalled();

    const h = harness({ credential: accountCache({ expiresAtMs: 1_000_000 + 9 * 60_000 }) });
    const next = await h.controller.refresh();
    expect(h.client.accountToken).toHaveBeenCalledWith("zeros-access");
    expect(h.client.refresh).not.toHaveBeenCalled();
    expect(next).toEqual(h.credential());
    expect(next).toMatchObject({
      source: "account", accessToken: "ghu-account", ownerSub: "account-one", connectionId: "conn-1",
      githubUserId: "583231", installationCount: 2,
    });
    expect(next).not.toHaveProperty("refreshToken");
    expect(next).not.toHaveProperty("refreshBinding");
    expect(h.after).toHaveBeenCalledWith(next);
    expect(h.accountStatus).toHaveBeenLastCalledWith("account-one", "connected");
  });

  it("keeps the token on transient failures and backs off further each time", async () => {
    const h = harness({ credential: accountCache({ expiresAtMs: 1_000_000 + 60_000 }) });
    for (const error of [unavailable(), unavailable("rate_limited", 429), new GithubAppClientError("offline", "network", 0, false)])
      h.client.accountToken.mockRejectedValueOnce(error);
    const delays: number[] = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const error = await h.controller.refresh().catch((caught: unknown) => caught);
      expect(error).toMatchObject({ reason: "github_unavailable", terminal: false });
      delays.push((error as GithubAppFlowError).retryAfterMs!);
    }
    expect(delays).toEqual([30_000, 60_000, 120_000]);
    expect(h.afterTransientRefreshFailure.mock.calls.map(call => call[0])).toEqual(delays);
    expect(h.credential()?.accessToken).toBe("ghu-cached");
    expect(h.accountStatus).toHaveBeenLastCalledWith("account-one", "unavailable");

    await expect(h.controller.refresh()).resolves.toMatchObject({ accessToken: "ghu-account" });
    // A success resets the backoff.
    h.client.reportAccountTokenFailure.mockRejectedValueOnce(unavailable());
    await expect(h.controller.refresh({ force: true })).rejects.toMatchObject({ retryAfterMs: 30_000 });
    expect(h.credential()?.accessToken).toBe("ghu-account");
  });

  it("backs off instead of asking again when the control plane answers with the same token", async () => {
    // A Mac clock ahead of the control plane's sees the token due before the control plane renews it.
    const current = accountCache({ expiresAtMs: 1_000_000 + 9 * 60_000 });
    const h = harness({ credential: current });
    h.client.accountToken.mockResolvedValue({ ...accountToken("ghu-cached"), expiresAtMs: current.expiresAtMs! });
    await expect(h.controller.refresh()).resolves.toMatchObject({ accessToken: "ghu-cached" });
    expect(h.controller.accountRenewalHeldMs()).toBe(30_000);
    await h.controller.refresh();
    expect(h.client.accountToken).toHaveBeenCalledTimes(1);

    const later = new GithubAppController({ ...h.deps, now: () => 1_000_000 + 30_000 });
    expect(later.accountRenewalHeldMs()).toBe(0);
    await later.refresh();
    expect(later.accountRenewalHeldMs()).toBe(30_000);
    await later.refresh();
    expect(h.client.accountToken).toHaveBeenCalledTimes(2);
  });

  it("backs off further each time the same token comes back", async () => {
    let clock = 1_000_000;
    const current = accountCache({ expiresAtMs: 1_000_000 + 9 * 60_000 });
    const h = harness({ credential: current });
    h.client.accountToken.mockResolvedValue({ ...accountToken("ghu-cached"), expiresAtMs: current.expiresAtMs! });
    const ctl = new GithubAppController({ ...h.deps, now: () => clock });
    const holds: number[] = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await ctl.refresh();
      holds.push(ctl.accountRenewalHeldMs());
      clock += holds.at(-1)!;
    }
    expect(holds).toEqual([30_000, 60_000, 120_000]);

    h.client.accountToken.mockResolvedValue(accountToken("ghu-next"));
    await expect(ctl.refresh()).resolves.toMatchObject({ accessToken: "ghu-next" });
    expect(ctl.accountRenewalHeldMs()).toBe(0);
  });

  it("keeps the token and slows right down when the control plane loses the feature", async () => {
    const h = harness({ credential: accountCache({ expiresAtMs: 1_000_000 + 60_000 }) });
    h.client.accountToken.mockRejectedValueOnce(new GithubAppClientError("gone", "github_account_connection_unavailable", 404, false));
    await expect(h.controller.refresh()).rejects.toMatchObject({
      reason: "not_configured", retryAfterMs: GITHUB_APP_UNAVAILABLE_REFRESH_RETRY_MS,
    });
    expect(h.credential()?.accessToken).toBe("ghu-cached");
  });

  it.each([
    ["revoked", "reconnect-required"],
    ["expired", "reconnect-required"],
    ["switched", "reconnect-required"],
    ["not_connected", "not-connected"],
  ])("clears the cache only when the account must reconnect (%s)", async (reason, status) => {
    const h = harness({ credential: accountCache({ expiresAtMs: 1_000_000 + 60_000 }) });
    h.client.accountToken.mockRejectedValueOnce(reconnect(reason));
    await expect(h.controller.refresh()).resolves.toBeNull();
    expect(h.credential()).toBeNull();
    expect(h.after).toHaveBeenCalledWith(null);
    expect(h.accountStatus).toHaveBeenLastCalledWith("account-one", status);
    expect(h.events.filter(event => event.name === "log").map(event => event.payload))
      .toEqual(["[github-app] removed this Mac's connection: reconnect_required"]);
  });

  it("reports a rejected cache by hash instead of treating the missing refresh token as terminal", async () => {
    const h = harness({ credential: accountCache() });
    await expect(h.controller.refresh({ rejectedAccessToken: "ghu-cached" })).resolves.toMatchObject({ accessToken: "ghu-reported" });
    expect(h.client.reportAccountTokenFailure).toHaveBeenCalledWith("zeros-access", sha256("ghu-cached"));
    expect(h.client.accountToken).not.toHaveBeenCalled();
    expect(h.client.refresh).not.toHaveBeenCalled();
    expect(h.events.some(event => event.name === "log")).toBe(false);
  });

  it("drops installation counts when the account's GitHub user changed", async () => {
    const h = harness({ credential: accountCache({ expiresAtMs: 1_000_000 + 60_000, githubUserId: "1" }) });
    const next = await h.controller.refresh();
    expect(next?.githubUserId).toBe("583231");
    expect(next).not.toHaveProperty("installationCount");
  });

  it("fetches a cache for an empty slot, and reports a missing connection as null", async () => {
    const h = harness();
    await expect(h.controller.useAccountConnection()).resolves.toMatchObject({ source: "account", accessToken: "ghu-account" });
    expect(h.credential()).toMatchObject({ source: "account", ownerSub: "account-one" });
    expect(h.after).toHaveBeenCalledTimes(1);

    const none = harness();
    none.client.accountToken.mockRejectedValueOnce(reconnect("not_connected"));
    await expect(none.controller.useAccountConnection()).resolves.toBeNull();
    expect(none.credential()).toBeNull();
    expect(none.accountStatus).toHaveBeenLastCalledWith("account-one", "not-connected");
  });

  it("leaves a legacy pair to the legacy refresh", async () => {
    const h = harness({ credential: legacyPair() });
    await expect(h.controller.useAccountConnection()).resolves.toMatchObject({ refreshToken: "app-refresh-old" });
    expect(h.client.accountToken).not.toHaveBeenCalled();
  });

  describe("moving a legacy pair to the account", () => {
    it("keeps only the returned token once adopted", async () => {
      const h = harness({ credential: legacyPair() });
      await expect(h.controller.adoptLegacyConnection()).resolves.toBe("adopted");
      expect(h.client.adoptLegacyPair).toHaveBeenCalledWith("zeros-access", "app-refresh-old", binding("a"));
      expect(h.credential()).toMatchObject({ source: "account", accessToken: "ghu-adopted", ownerSub: "account-one" });
      expect(JSON.stringify(h.credential())).not.toMatch(/app-refresh-old|zghrb/);
    });

    it("deletes a discarded pair even without a token", async () => {
      const h = harness({ credential: legacyPair() });
      h.client.adoptLegacyPair.mockResolvedValueOnce({ outcome: "discarded" });
      await expect(h.controller.adoptLegacyConnection()).resolves.toBe("discarded");
      expect(h.credential()).toBeNull();
    });

    it("keeps a deferred pair on its legacy binding", async () => {
      const h = harness({ credential: legacyPair() });
      h.client.adoptLegacyPair.mockResolvedValueOnce({ outcome: "deferred" });
      await expect(h.controller.adoptLegacyConnection()).resolves.toBe("deferred");
      expect(h.credential()).toEqual(legacyPair());
    });

    const day = 24 * 60 * 60_000;
    const adoptAt = (h: ReturnType<typeof harness>, at: number) =>
      new GithubAppController({ ...h.deps, now: () => at }).adoptLegacyConnection();

    it("keeps the pair while the control plane is unreachable and gives up only after failures on several days", async () => {
      const h = harness({ credential: legacyPair() });
      h.client.adoptLegacyPair.mockRejectedValue(unavailable("github_unavailable"));
      for (const at of [0, 0, 0, 8 * day, 9 * day]) {
        await expect(adoptAt(h, 1_000_000 + at)).resolves.toBe("pending");
      }
      expect(h.credential()).toEqual(legacyPair());
      expect([...h.adoptAttempts.keys()][0]).not.toContain("app-refresh-old");
      expect([...h.adoptAttempts.values()][0]).toMatchObject({ firstMs: 1_000_000, count: 5 });

      await expect(adoptAt(h, 1_000_000 + 9 * day + 60_000)).resolves.toBe("given-up");
      expect(h.credential()).toBeNull();
      expect(h.adoptAttempts.size).toBe(0);
    });

    it("keeps the pair of a Mac that was simply not used for a week", async () => {
      const h = harness({ credential: legacyPair() });
      h.client.adoptLegacyPair.mockRejectedValue(unavailable("github_unavailable"));
      await expect(adoptAt(h, 1_000_000)).resolves.toBe("pending");
      await expect(adoptAt(h, 1_000_000 + GITHUB_ACCOUNT_ADOPT_GIVE_UP_MS + day)).resolves.toBe("pending");
      expect(h.credential()).toEqual(legacyPair());
    });

    it("counts only failures to reach the control plane", async () => {
      const h = harness({ credential: legacyPair() });
      h.client.adoptLegacyPair.mockRejectedValue(new GithubAppClientError("Invalid", "invalid_input", 422, false));
      for (const at of [0, 0, 0, 8 * day, 9 * day, 10 * day]) {
        await expect(adoptAt(h, 1_000_000 + at)).resolves.toBe("pending");
      }
      expect(h.credential()).toEqual(legacyPair());
      expect(h.adoptAttempts.size).toBe(0);
    });

    it("forgets earlier failures on a control plane without the feature", async () => {
      const h = harness({ credential: legacyPair() });
      h.client.adoptLegacyPair.mockRejectedValueOnce(unavailable("github_unavailable"));
      await expect(h.controller.adoptLegacyConnection()).resolves.toBe("pending");
      expect(h.adoptAttempts.size).toBe(1);
      h.client.adoptLegacyPair.mockRejectedValueOnce(new GithubAppClientError("Not found", "not_found", 404, false));
      await expect(h.controller.adoptLegacyConnection()).resolves.toBe("unsupported");
      expect(h.credential()).toEqual(legacyPair());
      expect(h.adoptAttempts.size).toBe(0);
    });

    it("ignores caches, other accounts' pairs and an empty slot", async () => {
      for (const credential of [accountCache(), legacyPair({ ownerSub: "account-two" }), null]) {
        const h = harness({ credential });
        await expect(h.controller.adoptLegacyConnection()).resolves.toBe("none");
        expect(h.client.adoptLegacyPair).not.toHaveBeenCalled();
      }
    });
  });

  describe("connecting in the browser", () => {
    it("asks for the intent and reads the token instead of a handed-off pair", async () => {
      const h = harness();
      await h.controller.begin({ scheme: "zeros-alpha", installFlow: false, accountIntent: "reconnect" });
      expect(h.client.start).toHaveBeenCalledWith("zeros-access", expect.objectContaining({ intent: "reconnect" }));
      await h.controller.complete({ nonce: "n".repeat(43) });
      expect(h.client.exchange).not.toHaveBeenCalled();
      expect(h.client.accountToken).toHaveBeenCalledWith("zeros-access");
      expect(h.credential()).toMatchObject({ source: "account", accessToken: "ghu-account", installationCount: 1, repositoryCount: 7 });
      expect(h.credential()).not.toHaveProperty("refreshToken");
      expect(h.selected()).toBe("github-app");
      expect(h.events).toContainEqual({ name: "connected", payload: { login: "octocat", installationCount: 1 } });
    });

    it("redeems no handoff for a Cloud target and selects the App for that organization", async () => {
      const h = harness();
      const shared = { userId: "account-one", organizationId: "org-one", expected: "a".repeat(64) };
      await h.controller.begin({ scheme: "zeros-alpha", installFlow: false, shared, accountIntent: "connect" });
      await h.controller.complete({ nonce: "n".repeat(43) });
      expect(h.client.exchange).not.toHaveBeenCalled();
      expect(h.client.accountToken).toHaveBeenCalledWith("zeros-access");
      expect(h.client.selectCloudGithubApp).toHaveBeenCalledWith("zeros-access", "org-one");
      expect(h.credential()).toMatchObject({ source: "account", accessToken: "ghu-account" });
      expect(h.events).toContainEqual({ name: "connected", payload: { login: "octocat", installationCount: 1 } });
      expect(h.events.some((event) => event.name === "error")).toBe(false);
    });

    it("leaves Cloud's method alone when the target keeps it", async () => {
      const h = harness();
      const shared = { userId: "account-one", organizationId: "org-one", expected: "a".repeat(64), keepSelection: true as const };
      await h.controller.begin({ scheme: "zeros-alpha", installFlow: false, shared, accountIntent: "connect" });
      await h.controller.complete({ nonce: "n".repeat(43) });
      expect(h.client.exchange).not.toHaveBeenCalled();
      expect(h.client.selectCloudGithubApp).not.toHaveBeenCalled();
      expect(h.credential()).toMatchObject({ source: "account" });
    });

    it("keeps this Mac's connection when Cloud cannot select the App", async () => {
      const h = harness();
      h.client.selectCloudGithubApp.mockRejectedValueOnce(new GithubAppClientError("Connect first", "github_connection_required", 409, false));
      const shared = { userId: "account-one", organizationId: "org-one", expected: "a".repeat(64) };
      await h.controller.begin({ scheme: "zeros-alpha", installFlow: false, shared, accountIntent: "connect" });
      await h.controller.complete({ nonce: "n".repeat(43) });
      expect(h.credential()).toMatchObject({ source: "account", accessToken: "ghu-account" });
      expect(h.events).toContainEqual({ name: "connected", payload: { login: "octocat", installationCount: 1 } });
    });

    it("names a reconnect as a different GitHub user", async () => {
      const h = harness();
      await h.controller.begin({ scheme: "zeros-alpha", installFlow: false, accountIntent: "reconnect" });
      await h.controller.complete({ nonce: "n".repeat(43), error: "github_account_mismatch" });
      expect(h.events).toContainEqual({ name: "error", payload: { reason: "account_mismatch" } });
      expect(h.client.accountToken).not.toHaveBeenCalled();
    });

    it("omits the intent for a legacy connection", async () => {
      const h = harness();
      await h.controller.begin({ scheme: "zeros-alpha", installFlow: false });
      expect((h.client.start.mock.calls[0] as unknown[])[1]).not.toHaveProperty("intent");
      await h.controller.complete({ nonce: "n".repeat(43) });
      expect(h.client.accountToken).not.toHaveBeenCalled();
      expect(h.credential()).toMatchObject({ refreshToken: "app-refresh-new" });
    });
  });

  describe("disconnecting", () => {
    it("drops only this Mac's cache without asking the control plane", async () => {
      const h = harness({ credential: accountCache() });
      await expect(h.controller.disconnect(undefined, "this-mac")).resolves.toBe(true);
      expect(h.client.disconnectAccount).not.toHaveBeenCalled();
      expect(h.client.revoke).not.toHaveBeenCalled();
      expect(h.credential()).toBeNull();
    });

    it("disconnects everywhere before dropping the cache, and keeps it when that fails", async () => {
      const failed = harness({ credential: accountCache() });
      failed.client.disconnectAccount.mockRejectedValueOnce(unavailable("github_unavailable"));
      await expect(failed.controller.disconnect(undefined, "everywhere")).rejects.toMatchObject({ reason: "github_unavailable" });
      expect(failed.credential()?.accessToken).toBe("ghu-cached");

      const h = harness({ credential: accountCache() });
      await expect(h.controller.disconnect("account-one", "everywhere")).resolves.toBe(true);
      expect(h.client.disconnectAccount).toHaveBeenCalledWith("zeros-access");
      expect(h.credential()).toBeNull();
      expect(h.accountStatus).toHaveBeenLastCalledWith("account-one", "not-connected");
    });
  });
});
