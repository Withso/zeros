import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  WorkOSDesktopAuthorizationFlow,
  type WorkOSDesktopAuthorizationFlowDeps,
} from "../workos-desktop-flow";
import { WorkOSDesktopAccountError } from "../workos-desktop-account";
import { WorkOSDesktopClient, type WorkOSDesktopSession } from "../workos-desktop-client";

const session: WorkOSDesktopSession = {
  accessToken: "access-token",
  refreshToken: "refresh-token",
  expiresAt: Date.now() + 300_000,
  providerSubject: "user_example",
  sessionId: "session_example",
  clientKind: "desktop",
  email: "person@example.com",
  name: "Example Person",
  authenticationMethod: "GoogleOAuth",
};

const controllers: WorkOSDesktopAuthorizationFlow[] = [];

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function rejectedLater() {
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((_resolve, fail) => {
    reject = fail;
  });
  return { promise, reject };
}

function setup(overrides: Partial<WorkOSDesktopAuthorizationFlowDeps> = {}) {
  const completed = deferred<void>();
  let openedUrl: string | null = null;
  const exchangeCode = vi.fn(async () => session);
  const persistSession = vi.fn();
  const revokeSession = vi.fn(async () => {});
  const deps: WorkOSDesktopAuthorizationFlowDeps = {
    client: { exchangeCode },
    appOrigin: "https://app-alpha.zeros.build",
    deepLinkScheme: "zeros-alpha",
    openExternal: async (url) => {
      openedUrl = url;
    },
    resolveAccountId: async () => "00000000-0000-4000-8000-000000000001",
    persistSession,
    revokeSession,
    onComplete: () => completed.resolve(),
    onError: vi.fn(),
    timeoutMs: 5_000,
    ...overrides,
  };
  const flow = new WorkOSDesktopAuthorizationFlow(deps);
  controllers.push(flow);
  return {
    flow,
    deps,
    completed,
    exchangeCode,
    persistSession,
    revokeSession,
    get openedUrl() {
      return openedUrl;
    },
  };
}

function fetchFailure(code: string) {
  return new TypeError("fetch failed", { cause: Object.assign(new Error("certificate"), { code }) });
}

function callbackState(openedUrl: string): string {
  return new URL(openedUrl).searchParams.get("state")!;
}

afterEach(() => {
  for (const flow of controllers.splice(0)) flow.cancel();
});

describe("WorkOS desktop hosted authorization", () => {
  it("registers Dev callback routing before opening the browser and removes it on completion or cancellation", async () => {
    const dispose = vi.fn();
    const registerCallback = vi.fn(
      (
        _state: string,
        _expiresAt: number,
        _accept: (input: {
          state: string;
          code?: string | null;
          error?: string | null;
        }) => boolean,
      ) => dispose,
    );
    const harness = setup({ deepLinkScheme: "zeros-dev", registerCallback });
    const attempt = await harness.flow.start();
    expect(registerCallback).toHaveBeenCalledWith(
      callbackState(harness.openedUrl!),
      attempt.expiresAt,
      expect.any(Function),
    );
    const accept = registerCallback.mock.calls[0][2] as (input: {
      state: string;
      code: string;
    }) => boolean;
    expect(
      accept({
        state: callbackState(harness.openedUrl!),
        code: "relayed-code",
      }),
    ).toBe(true);
    await harness.completed.promise;
    expect(dispose).toHaveBeenCalledTimes(1);
    await harness.flow.start();
    harness.flow.cancel();
    expect(dispose).toHaveBeenCalledTimes(2);
  });

  it("rejects an invalid app origin without leaving a pending flow", async () => {
    const harness = setup({ appOrigin: "http://untrusted.example" });

    await expect(harness.flow.start()).rejects.toThrow(
      "Desktop sign-in app origin is invalid",
    );
    expect(harness.openedUrl).toBeNull();
    expect(harness.flow.cancel()).toBe(false);
  });

  it("opens a Zeros Dev preview's sign-in page through its app router path", async () => {
    const harness = setup({ appOrigin: "https://dev-app.zeros.build/p/zd-2/0123456789ab", deepLinkScheme: "zeros-dev" });
    await harness.flow.start({ fresh: true });
    const opened = new URL(harness.openedUrl!);
    expect(`${opened.origin}${opened.pathname}`).toBe("https://dev-app.zeros.build/p/zd-2/0123456789ab/auth/desktop");
    expect([...opened.searchParams.keys()]).toEqual(["state", "code_challenge", "fresh"]);
    expect(opened.searchParams.get("state")).toMatch(/^zeros-dev\.[A-Za-z0-9_-]{43}$/);
  });

  it.each([
    "https://dev-app.zeros.build/p/zd-2/0123456789ab/auth",
    "https://dev-app.zeros.build/p/zd-0/0123456789ab",
    "https://dev-app.example.test/p/zd-2/0123456789ab",
    "https://dev-api.zeros.build/p/zd-2/0123456789ab",
    "https://app-alpha.zeros.build/p/zd-2/0123456789ab",
    "https://dev-app.zeros.build/p/zd-2/0123456789ab?x=1",
  ])("refuses any other app path such as %s", async (appOrigin) => {
    const harness = setup({ appOrigin, deepLinkScheme: "zeros-dev" });
    await expect(harness.flow.start()).rejects.toThrow("Desktop sign-in app origin is invalid");
    expect(harness.openedUrl).toBeNull();
  });

  it("opens the branded app-host page and consumes a matching deep-link callback once", async () => {
    const harness = setup();
    const startedAt = Date.now();
    const attempt = await harness.flow.start();
    const returnedAt = Date.now();

    expect(attempt.expiresAt).toBeGreaterThanOrEqual(startedAt + 5_000);
    expect(attempt.expiresAt).toBeLessThanOrEqual(returnedAt + 5_000);

    const opened = new URL(harness.openedUrl!);
    expect(opened.origin).toBe("https://app-alpha.zeros.build");
    expect(opened.pathname).toBe("/auth/desktop");
    expect(opened.searchParams.get("state")).toMatch(
      /^zeros-alpha\.[A-Za-z0-9_-]{43}$/,
    );
    expect(opened.searchParams.get("code_challenge")).toMatch(
      /^[A-Za-z0-9_-]{43}$/,
    );
    expect(opened.toString()).not.toContain("api.workos.com");

    expect(
      harness.flow.acceptCallback({
        state: callbackState(harness.openedUrl!),
        code: "authorization-code",
      }),
    ).toBe(true);
    await harness.completed.promise;

    expect(harness.exchangeCode).toHaveBeenCalledWith({
      code: "authorization-code",
      codeVerifier: expect.any(String),
    });
    expect(harness.persistSession).toHaveBeenCalledWith({
      ...session,
      accountId: "00000000-0000-4000-8000-000000000001",
    });
    expect(
      harness.flow.acceptCallback({
        state: callbackState(harness.openedUrl!),
        code: "replayed-code",
      }),
    ).toBe(false);
  });

  it("asks for a fresh sign-in when adding an account, and reports completion only once the session is stored", async () => {
    const stored = deferred<void>();
    const harness = setup({ persistSession: vi.fn(() => stored.promise) });
    await harness.flow.start({ fresh: true });
    const opened = new URL(harness.openedUrl!);
    expect(opened.searchParams.get("fresh")).toBe("1");

    let completed = false;
    void harness.completed.promise.then(() => {
      completed = true;
    });
    harness.flow.acceptCallback({ state: callbackState(harness.openedUrl!), code: "authorization-code" });
    await vi.waitFor(() => expect(harness.deps.persistSession).toHaveBeenCalled());
    await Promise.resolve();
    expect(completed).toBe(false);
    stored.resolve();
    await harness.completed.promise;

    const ordinary = setup();
    await ordinary.flow.start();
    expect(new URL(ordinary.openedUrl!).searchParams.has("fresh")).toBe(false);
  });

  it("does not strand the renderer when the OS browser launch never settles", async () => {
    const harness = setup({
      openExternal: () => new Promise<void>(() => {}),
      openExternalTimeoutMs: 10,
    });

    const outcome = await Promise.race([
      harness.flow.start().then(() => "started" as const),
      new Promise<"stuck">((resolve) => setTimeout(() => resolve("stuck"), 50)),
    ]);

    expect(outcome).toBe("started");
    expect(harness.flow.cancel()).toBe(true);
  });

  it("cleans up when the OS browser launcher throws synchronously", async () => {
    const harness = setup({
      openExternal: () => {
        throw new Error("browser unavailable");
      },
    });

    await expect(harness.flow.start()).rejects.toThrow("browser unavailable");
    expect(harness.flow.cancel()).toBe(false);
  });

  it("surfaces a browser launch that rejects after its acknowledgement timeout", async () => {
    const opening = rejectedLater();
    const error = deferred<void>();
    const onError = vi.fn(() => error.resolve());
    const harness = setup({
      openExternal: () => opening.promise,
      openExternalTimeoutMs: 10,
      onError,
    });

    await harness.flow.start();
    opening.reject(new Error("browser unavailable"));
    await error.promise;

    expect(onError).toHaveBeenCalledWith("browser_open_failed");
    expect(harness.flow.cancel()).toBe(false);
  });

  it("ignores a mismatched state without consuming the legitimate callback", async () => {
    const harness = setup();
    await harness.flow.start();

    expect(
      harness.flow.acceptCallback({
        state: `zeros-alpha.${"x".repeat(43)}`,
        code: "attacker-code",
      }),
    ).toBe(false);
    expect(harness.exchangeCode).not.toHaveBeenCalled();
    expect(
      harness.flow.acceptCallback({
        state: callbackState(harness.openedUrl!),
        code: "real-code",
      }),
    ).toBe(true);
    await harness.completed.promise;

    expect(harness.exchangeCode).toHaveBeenCalledTimes(1);
    expect(harness.exchangeCode).toHaveBeenCalledWith({
      code: "real-code",
      codeVerifier: expect.any(String),
    });
  });

  it("turns a matching provider error into a bounded desktop failure", async () => {
    const error = deferred<void>();
    const onError = vi.fn(() => error.resolve());
    const harness = setup({ onError });
    await harness.flow.start();

    expect(
      harness.flow.acceptCallback({
        state: callbackState(harness.openedUrl!),
        error: "provider_error",
      }),
    ).toBe(true);
    await error.promise;

    expect(onError).toHaveBeenCalledWith("provider_error");
    expect(harness.exchangeCode).not.toHaveBeenCalled();
  });

  it("fails closed instead of performing an out-of-band verification grant", async () => {
    const verificationRequired = Object.assign(new Error("rejected"), {
      code: "exchange_rejected",
      status: 403,
      providerCode: "email_verification_required",
    });
    const exchangeCode = vi.fn(async () => {
      throw verificationRequired;
    });
    const outOfBandContinuation = vi.fn(async () => session);
    const error = deferred<void>();
    const onError = vi.fn(() => error.resolve());
    const legacyClient = {
      exchangeCode,
      completeGitHubVerification: outOfBandContinuation,
    };
    const harness = setup({
      onError,
      client: legacyClient,
    });
    await harness.flow.start();

    expect(
      harness.flow.acceptCallback({
        state: callbackState(harness.openedUrl!),
        code: "real-code",
      }),
    ).toBe(true);
    await error.promise;

    expect(exchangeCode).toHaveBeenCalledOnce();
    expect(exchangeCode).toHaveBeenCalledWith({
      code: "real-code",
      codeVerifier: expect.any(String),
    });
    expect(onError).toHaveBeenCalledWith("verification_required");
    expect(outOfBandContinuation).not.toHaveBeenCalled();
    expect(harness.persistSession).not.toHaveBeenCalled();
  });

  it("reports an unverified email distinctly from a generic exchange failure", async () => {
    const error = deferred<void>();
    const onError = vi.fn(() => error.resolve());
    const harness = setup({
      onError,
      client: {
        exchangeCode: vi.fn(async () => {
          throw Object.assign(new Error("unverified"), {
            code: "user_email_unverified",
          });
        }),
      },
    });
    await harness.flow.start();

    expect(
      harness.flow.acceptCallback({
        state: callbackState(harness.openedUrl!),
        code: "real-code",
      }),
    ).toBe(true);
    await error.promise;

    expect(onError).toHaveBeenCalledWith("email_unverified");
  });

  it("surfaces reviewed account recovery with its non-secret support locator", async () => {
    const error = deferred<void>();
    const onError = vi.fn(() => error.resolve());
    const harness = setup({
      onError,
      resolveAccountId: async () => {
        throw Object.assign(new Error("recovery required"), {
          code: "account_recovery_required",
          status: 409,
          recoveryCode: "ZR-ABCD-2345",
        });
      },
    });
    await harness.flow.start();

    expect(
      harness.flow.acceptCallback({
        state: callbackState(harness.openedUrl!),
        code: "real-code",
      }),
    ).toBe(true);
    await error.promise;

    expect(onError).toHaveBeenCalledWith("account_recovery_required", {
      recoveryCode: "ZR-ABCD-2345",
    });
    expect(harness.persistSession).not.toHaveBeenCalled();
    expect(harness.revokeSession).toHaveBeenCalledWith(session.accessToken);
  });

  describe("while the server is busy", () => {
    const busy = () => Object.assign(new Error("busy"), { code: "service_busy", status: 503 });
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });
    async function finished(resolveAccountId: () => Promise<string>) {
      const onError = vi.fn(), onComplete = vi.fn(), lookup = vi.fn(resolveAccountId);
      const harness = setup({ onError, onComplete, resolveAccountId: lookup });
      await harness.flow.start();
      harness.flow.acceptCallback({ state: callbackState(harness.openedUrl!), code: "real-code" });
      return { ...harness, onError, onComplete, lookup };
    }

    it("asks for the account again, and signs in without another trip to the browser", async () => {
      let answers = 0;
      const { lookup, onComplete, onError, exchangeCode, persistSession } = await finished(async () => {
        if (answers++ < 2) throw busy();
        return "00000000-0000-4000-8000-000000000001";
      });
      await vi.advanceTimersByTimeAsync(3_000);
      expect(onComplete).toHaveBeenCalledOnce();
      expect(onError).not.toHaveBeenCalled();
      expect(lookup).toHaveBeenCalledTimes(3);
      expect(exchangeCode).toHaveBeenCalledOnce();
      expect(persistSession).toHaveBeenCalledOnce();
    });

    it("gives up after a few tries and says so", async () => {
      const { lookup, onError, revokeSession } = await finished(async () => { throw busy(); });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(lookup).toHaveBeenCalledTimes(4);
      expect(onError).toHaveBeenCalledExactlyOnceWith("account_failed");
      expect(revokeSession).toHaveBeenCalledOnce();
    });

    it("stops once the person cancels, and never asks again after another refusal", async () => {
      const cancelled = await finished(async () => { throw busy(); });
      await vi.advanceTimersByTimeAsync(0);
      cancelled.flow.cancel();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(cancelled.lookup.mock.calls.length).toBeLessThanOrEqual(2);
      expect(cancelled.onComplete).not.toHaveBeenCalled();
      const refused = await finished(async () => { throw Object.assign(new Error("no"), { code: "account_suspended", status: 403 }); });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(refused.lookup).toHaveBeenCalledOnce();
      expect(refused.onError).toHaveBeenCalledExactlyOnceWith("account_inactive");
    });
  });

  it.each([
    ["no response", "exchange_unavailable"],
    ["exchange certificate", "certificate_untrusted"],
    ["key certificate", "certificate_untrusted"],
    ["key offline", "exchange_unavailable"],
    ["key malformed", "exchange_failed"],
    ["HTTP 503", "exchange_failed"],
    ["key check", "exchange_failed"],
  ])("reports the right sign-in failure for %s", async (failure, reason) => {
    const downloadKeys = failure === "key certificate" || failure === "key offline";
    const verifyAccessToken = vi.fn(async () => {
      if (failure === "key malformed") throw new TypeError("invalid token", { cause: new Error() });
      throw new Error("key check failed");
    });
    const header = Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url");
    const keys = vi.fn(async () => {
      throw fetchFailure(failure === "key certificate" ? "UNABLE_TO_VERIFY_LEAF_SIGNATURE" : "ENOTFOUND");
    });
    const client = new WorkOSDesktopClient({
      config: {
        clientId: "client_example", issuer: "https://auth.example.test",
        jwksUrl: "https://auth.example.test/keys", audience: "https://api.example.test",
      },
      fetch: async url => {
        if (String(url) === "https://auth.example.test/keys") return keys();
        if (failure === "exchange certificate") throw fetchFailure("SELF_SIGNED_CERT_IN_CHAIN");
        if (failure === "no response") throw fetchFailure("ENETUNREACH");
        if (failure === "HTTP 503") return Response.json({ code: "exchange_unavailable" }, { status: 503 });
        return Response.json({
          access_token: `${header}.e30.AA`, refresh_token: session.refreshToken,
          user: { id: session.providerSubject, email: session.email, email_verified: true },
        });
      },
      verifyAccessToken: downloadKeys ? undefined : verifyAccessToken,
    });
    const error = deferred<void>();
    const onError = vi.fn(() => error.resolve());
    const harness = setup({ client, onError });
    await harness.flow.start();
    harness.flow.acceptCallback({ state: callbackState(harness.openedUrl!), code: "fixture-code" });
    await error.promise;
    expect(keys).toHaveBeenCalledTimes(downloadKeys ? 1 : 0);
    expect(verifyAccessToken).toHaveBeenCalledTimes(!downloadKeys && failure.startsWith("key ") ? 1 : 0);
    expect(onError).toHaveBeenCalledExactlyOnceWith(reason);
    expect(harness.persistSession).not.toHaveBeenCalled();
  });

  it.each([
    [fetchFailure("UNABLE_TO_GET_ISSUER_CERT_LOCALLY"), "certificate_untrusted"],
    [fetchFailure("ECONNRESET"), "account_failed"],
    [new WorkOSDesktopAccountError(403, "CERT_HAS_EXPIRED"), "account_failed"],
  ] as const)("checks the source of account certificate failures (%s)", async (failure, reason) => {
    const error = deferred<void>();
    const onError = vi.fn(() => error.resolve());
    const harness = setup({ onError, resolveAccountId: async () => { throw failure; } });
    await harness.flow.start();
    harness.flow.acceptCallback({ state: callbackState(harness.openedUrl!), code: "fixture-code" });
    await error.promise;
    expect(onError).toHaveBeenCalledExactlyOnceWith(reason);
    expect(harness.persistSession).not.toHaveBeenCalled();
    expect(harness.revokeSession).toHaveBeenCalledWith(session.accessToken);
  });

  it("still reports an unnamed exchange failure as the generic reason", async () => {
    const error = deferred<void>();
    const onError = vi.fn(() => error.resolve());
    const harness = setup({
      onError,
      client: {
        exchangeCode: vi.fn(async () => {
          throw new Error("network down");
        }),
      },
    });
    await harness.flow.start();

    expect(
      harness.flow.acceptCallback({
        state: callbackState(harness.openedUrl!),
        code: "real-code",
      }),
    ).toBe(true);
    await error.promise;

    expect(onError).toHaveBeenCalledWith("exchange_failed");
  });

  it("cancellation prevents a late callback from installing a session", async () => {
    const harness = setup();
    await harness.flow.start();
    const state = callbackState(harness.openedUrl!);

    expect(harness.flow.cancel()).toBe(true);
    expect(
      harness.flow.acceptCallback({ state, code: "authorization-code" }),
    ).toBe(false);
    expect(harness.exchangeCode).not.toHaveBeenCalled();
    expect(harness.persistSession).not.toHaveBeenCalled();
  });

  it("expires the callback window and rejects a callback that arrives later", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_800_000_000_000);
    try {
      const error = deferred<void>();
      const onError = vi.fn(() => error.resolve());
      const harness = setup({ onError, timeoutMs: 10 * 60_000 });
      const attempt = await harness.flow.start();
      const state = callbackState(harness.openedUrl!);

      expect(attempt.expiresAt).toBe(1_800_000_600_000);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      await error.promise;

      expect(onError).toHaveBeenCalledOnce();
      expect(onError).toHaveBeenCalledWith("expired");
      // The late code is never exchanged; the browser gets a fresh request instead (below).
      harness.flow.acceptCallback({ state, code: "late-code" });
      expect(harness.exchangeCode).not.toHaveBeenCalled();
      expect(harness.persistSession).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  // Run 13: AuthKit's Resend on a page left open past the expiry finished the old request, and Zeros only logged it.
  it.each([false, true])("opens a fresh request when the browser finishes an expired one (adding an account: %s)", async (addAccount) => {
    vi.useFakeTimers();
    vi.setSystemTime(1_800_000_000_000);
    try {
      const onError = vi.fn();
      const opened: string[] = [];
      const harness = setup({ onError, timeoutMs: 10 * 60_000, openExternal: async (url) => { opened.push(url); } });
      await harness.flow.start({ fresh: addAccount });
      const expiredState = callbackState(opened[0]!);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(onError).toHaveBeenCalledWith("expired");

      // 75 minutes later the stale page completes.
      await vi.advanceTimersByTimeAsync(65 * 60_000);
      expect(harness.flow.acceptCallback({ state: expiredState, code: "stale-code" })).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(opened).toHaveLength(2);
      const freshState = callbackState(opened[1]!);
      expect(freshState).not.toBe(expiredState);
      expect(new URL(opened[1]!).searchParams.get("fresh")).toBe(addAccount ? "1" : null);
      // Only once: the same stale page cannot open another.
      expect(harness.flow.acceptCallback({ state: expiredState, code: "stale-code" })).toBe(false);

      vi.useRealTimers();
      expect(harness.flow.acceptCallback({ state: freshState, code: "fresh-code" })).toBe(true);
      await harness.completed.promise;
      expect(harness.exchangeCode).toHaveBeenCalledOnce();
      expect(harness.exchangeCode).toHaveBeenCalledWith({ code: "fresh-code", codeVerifier: expect.any(String) });
      expect(opened).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("opens nothing for an expired request the person already replaced, a provider error, or a day-old page", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_800_000_000_000);
    try {
      const opened: string[] = [];
      const harness = setup({ onError: vi.fn(), timeoutMs: 10 * 60_000, openExternal: async (url) => { opened.push(url); } });
      const expire = async () => {
        await harness.flow.start();
        const state = callbackState(opened.at(-1)!);
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        return state;
      };

      const replaced = await expire();
      await harness.flow.start();
      expect(harness.flow.acceptCallback({ state: replaced, code: "stale-code" })).toBe(false);
      harness.flow.cancel();

      const failed = await expire();
      expect(harness.flow.acceptCallback({ state: failed, error: "provider_error" })).toBe(false);

      const old = await expire();
      await vi.advanceTimersByTimeAsync(24 * 60 * 60_000 + 60_000);
      expect(harness.flow.acceptCallback({ state: old, code: "stale-code" })).toBe(false);
      expect(harness.flow.acceptCallback({ state: "zeros-alpha.unknown", code: "stale-code" })).toBe(false);

      await vi.advanceTimersByTimeAsync(0);
      expect(opened).toHaveLength(4);
      expect(harness.exchangeCode).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a replacement attempt valid when the old browser returns late", async () => {
    const harness = setup();
    await harness.flow.start();
    const replacedState = callbackState(harness.openedUrl!);

    await harness.flow.start();
    const currentState = callbackState(harness.openedUrl!);
    expect(currentState).not.toBe(replacedState);
    expect(
      harness.flow.acceptCallback({
        state: replacedState,
        code: "replaced-attempt-code",
      }),
    ).toBe(false);
    expect(
      harness.flow.acceptCallback({
        state: currentState,
        code: "current-attempt-code",
      }),
    ).toBe(true);
    await harness.completed.promise;

    expect(harness.exchangeCode).toHaveBeenCalledOnce();
    expect(harness.exchangeCode).toHaveBeenCalledWith({
      code: "current-attempt-code",
      codeVerifier: expect.any(String),
    });
  });

  it("revokes a provider session abandoned after code exchange", async () => {
    const exchanged = deferred<WorkOSDesktopSession>();
    const harness = setup({
      client: {
        exchangeCode: () => exchanged.promise,
      },
    });
    await harness.flow.start();
    harness.flow.acceptCallback({
      state: callbackState(harness.openedUrl!),
      code: "authorization-code",
    });
    harness.flow.cancel();
    exchanged.resolve(session);

    await vi.waitFor(() =>
      expect(harness.revokeSession).toHaveBeenCalledWith(session.accessToken),
    );
    expect(harness.persistSession).not.toHaveBeenCalled();
  });

  it("revokes a new provider session when account resolution fails", async () => {
    const error = deferred<void>();
    const harness = setup({
      resolveAccountId: async () => {
        throw new Error("control plane unavailable");
      },
      onError: () => error.resolve(),
    });
    await harness.flow.start();
    harness.flow.acceptCallback({
      state: callbackState(harness.openedUrl!),
      code: "authorization-code",
    });
    await error.promise;

    expect(harness.revokeSession).toHaveBeenCalledWith(session.accessToken);
    expect(harness.persistSession).not.toHaveBeenCalled();
  });
});
