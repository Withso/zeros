import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

import { joinBasePath } from "../shared/base-url";
import { previewAppBase } from "./dev-workos-auth-policy";

import type {
  WorkOSDesktopClient,
  WorkOSDesktopSession,
} from "./workos-desktop-client";

const DEFAULT_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_OPEN_EXTERNAL_TIMEOUT_MS = 5_000;
/** How long after its expiry a finished browser page may still open a fresh request (once). */
const STALE_RESTART_MS = 24 * 60 * 60_000;
/** Waits before asking a busy server for the account again. The browser part is done by then, and can't be repeated. */
const ACCOUNT_BUSY_WAITS_MS = [1_000, 2_000, 4_000];
const MAX_CALLBACK_VALUE_LENGTH = 8_192;
const MAX_STATE_LENGTH = 256;
const DESKTOP_SCHEME = /^zeros(?:-(?:alpha|dev))?$/;
const RECOVERY_CODE_RE = /^ZR-[A-Z2-9]{4}-[A-Z2-9]{4}$/;

export type WorkOSDesktopFlowErrorReason =
  | "cancelled"
  | "expired"
  | "provider_error"
  | "callback_invalid"
  | "exchange_failed"
  | "verification_required"
  | "email_unverified"
  | "account_recovery_required"
  | "reauthentication_required"
  | "account_exists"
  | "account_inactive"
  | "account_failed"
  | "browser_open_failed"
  | "storage_failed";

class WorkOSDesktopFlowError extends Error {
  constructor(
    public readonly reason: WorkOSDesktopFlowErrorReason,
    public readonly recoveryCode: string | null = null,
  ) {
    super(reason);
    this.name = "WorkOSDesktopFlowError";
  }
}

export interface WorkOSDesktopAuthorizationCallback {
  state: string;
  code?: string | null;
  error?: string | null;
}

interface HostedCallback {
  result: Promise<{ code: string }>;
  accept: (input: WorkOSDesktopAuthorizationCallback) => boolean;
  close: () => void;
}

/** Log why a sign-in failed.
 *
 *  Every catch in this file used to be a bare `catch {}`, which DISCARDED the
 *  error rather than merely leaving it unlogged: the provider's refusal code,
 *  the HTTP status, and the specific contract violation were all destroyed
 *  before anything could report them. A failed desktop sign-in was therefore
 *  invisible from both the user's seat and the operator's.
 *
 *  Codes and statuses only — never tokens, claims, or the raw callback URL,
 *  matching the redaction rule the deep-link router already follows. */
function logSignInFailure(stage: string, error: unknown): void {
  const parts: string[] = [];
  if (error instanceof Error) parts.push(error.name);
  const detail = error as {
    code?: unknown;
    status?: unknown;
    providerCode?: unknown;
  };
  if (typeof detail?.code === "string") parts.push(`code=${detail.code}`);
  if (typeof detail?.providerCode === "string") {
    parts.push(`workos=${detail.providerCode}`);
  }
  if (typeof detail?.status === "number" && detail.status > 0) {
    parts.push(`status=${detail.status}`);
  }
  console.warn(
    `[Zeros] workos-signin ${stage} failed${parts.length ? `: ${parts.join(" ")}` : ""}`,
  );
}

/** Map a client/account refusal onto the reason the UI explains to the user. */
function exchangeReason(
  error: unknown,
): Extract<
  WorkOSDesktopFlowErrorReason,
  "exchange_failed" | "verification_required" | "email_unverified"
> {
  const detail = error as { code?: unknown; providerCode?: unknown };
  if (detail?.providerCode === "email_verification_required") {
    return "verification_required";
  }
  // `user_email_unverified` is our own contract check; `email_unverified` is the
  // token-claim check. Both mean the provider has not proven this address.
  if (
    detail?.code === "user_email_unverified" ||
    detail?.code === "email_unverified"
  ) {
    return "email_unverified";
  }
  return "exchange_failed";
}

/** Map account lookup failures to renderer-safe reasons and recovery codes. */
function accountFailure(error: unknown): {
  reason: Extract<
    WorkOSDesktopFlowErrorReason,
    | "account_failed"
    | "email_unverified"
    | "account_recovery_required"
    | "reauthentication_required"
    | "account_exists"
    | "account_inactive"
  >;
  recoveryCode: string | null;
} {
  const detail = error as { code?: unknown; recoveryCode?: unknown };
  const code = typeof detail?.code === "string" ? detail.code : "";
  if (code === "email_unverified") {
    return { reason: "email_unverified", recoveryCode: null };
  }
  if (code === "account_recovery_required") {
    return {
      reason: "account_recovery_required",
      recoveryCode:
        typeof detail.recoveryCode === "string" &&
        RECOVERY_CODE_RE.test(detail.recoveryCode)
          ? detail.recoveryCode
          : null,
    };
  }
  if (code === "reauthentication_required") {
    return { reason: "reauthentication_required", recoveryCode: null };
  }
  if (code === "account_exists") {
    return { reason: "account_exists", recoveryCode: null };
  }
  if (
    code === "account_deleted" ||
    code === "account_suspended" ||
    code === "identity_superseded"
  ) {
    return { reason: "account_inactive", recoveryCode: null };
  }
  return { reason: "account_failed", recoveryCode: null };
}

function sameState(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function createHostedCallback(
  expectedState: string,
  timeoutMs: number,
): HostedCallback {
  let settled = false;
  let settleResolve!: (value: { code: string }) => void;
  let settleReject!: (error: WorkOSDesktopFlowError) => void;
  const result = new Promise<{ code: string }>((resolve, reject) => {
    settleResolve = resolve;
    settleReject = reject;
  });
  const timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    settleReject(new WorkOSDesktopFlowError("expired"));
  }, timeoutMs);
  timer.unref?.();
  void result.finally(() => clearTimeout(timer)).catch(() => undefined);

  return {
    result,
    accept(input) {
      if (settled) return false;
      if (
        !input.state ||
        input.state.length > MAX_STATE_LENGTH ||
        !sameState(input.state, expectedState)
      ) {
        return false;
      }
      settled = true;
      const code = input.code ?? "";
      const providerError = input.error ?? "";
      if (providerError && !code) {
        settleReject(new WorkOSDesktopFlowError("provider_error"));
        return true;
      }
      if (!code || code.length > MAX_CALLBACK_VALUE_LENGTH || providerError) {
        settleReject(new WorkOSDesktopFlowError("callback_invalid"));
        return true;
      }
      settleResolve({ code });
      return true;
    },
    close() {
      if (settled) return;
      settled = true;
      settleReject(new WorkOSDesktopFlowError("cancelled"));
    },
  };
}

type FlowClient = Pick<WorkOSDesktopClient, "exchangeCode">;

export interface WorkOSDesktopAuthorizationFlowDeps {
  client: FlowClient;
  appOrigin: string;
  deepLinkScheme: string;
  openExternal: (url: string) => Promise<void>;
  resolveAccountId: (accessToken: string) => Promise<string>;
  persistSession: (
    session: WorkOSDesktopSession & { accountId: string },
  ) => void | Promise<void>;
  /** Revoke a provider session that was minted but could not be installed. */
  revokeSession: (accessToken: string) => Promise<void>;
  onComplete: () => void;
  /** Dev-only routing when the OS delivers the callback to a sibling instance.
   * The verifier is intentionally absent from this boundary. */
  registerCallback?: (
    state: string,
    expiresAt: number,
    accept: (input: WorkOSDesktopAuthorizationCallback) => boolean,
  ) => () => void;
  onError: (
    reason: Exclude<WorkOSDesktopFlowErrorReason, "cancelled">,
    context?: { recoveryCode: string },
  ) => void;
  timeoutMs?: number;
  /** Test seam for the bounded OS browser-launch acknowledgement. */
  openExternalTimeoutMs?: number;
}

interface PendingFlow {
  callback: HostedCallback;
  verifier: string;
  state: string;
  fresh: boolean;
  disposeRouting?: () => void;
}

/** Release optional cross-process routing once, including cancellation races. */
function stopRouting(pending: PendingFlow): void {
  const dispose = pending.disposeRouting;
  pending.disposeRouting = undefined;
  dispose?.();
}

function authorizationPageUrl(
  appOrigin: string,
  state: string,
  codeChallenge: string,
  fresh: boolean,
): string {
  const origin = new URL(appOrigin);
  const loopback =
    origin.protocol === "http:" &&
    ["127.0.0.1", "localhost", "[::1]"].includes(origin.hostname);
  // A Zeros Dev preview's sign-in starts under its app router path, which
  // selects that preview on the shared Dev app host.
  const preview = previewAppBase(origin);
  if (
    !preview &&
    ((origin.protocol !== "https:" && !loopback) ||
      origin.username ||
      origin.password ||
      origin.pathname !== "/" ||
      origin.search ||
      origin.hash)
  ) {
    throw new Error("Desktop sign-in app origin is invalid");
  }
  const url = preview
    ? joinBasePath(preview, "/auth/desktop")
    : new URL("/auth/desktop", origin);
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", codeChallenge);
  if (fresh) url.searchParams.set("fresh", "1");
  return url.toString();
}

export class WorkOSDesktopAuthorizationFlow {
  private pending: PendingFlow | null = null;
  /** The last attempt that expired unanswered, until the next start. */
  private expired: { state: string; fresh: boolean; at: number } | null = null;

  constructor(private readonly deps: WorkOSDesktopAuthorizationFlowDeps) {}

  /** Replace the previous attempt, register PKCE callback routing, and open the
   * browser with a bounded launch acknowledgement; return the main-owned expiry.
   * `fresh` asks AuthKit for an active sign-in, for adding another account. */
  async start(options: { fresh?: boolean } = {}): Promise<{ expiresAt: number }> {
    this.cancel();
    this.expired = null;
    if (!DESKTOP_SCHEME.test(this.deps.deepLinkScheme)) {
      throw new Error("Desktop sign-in scheme is invalid");
    }
    const state = `${this.deps.deepLinkScheme}.${randomBytes(32).toString("base64url")}`;
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256")
      .update(verifier, "ascii")
      .digest("base64url");
    const startUrl = authorizationPageUrl(
      this.deps.appOrigin,
      state,
      challenge,
      options.fresh === true,
    );
    const timeoutMs = this.deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const expiresAt = Date.now() + timeoutMs;
    const callback = createHostedCallback(state, timeoutMs);
    const pending: PendingFlow = { callback, verifier, state, fresh: options.fresh === true };
    this.pending = pending;
    void this.complete(pending);
    try {
      pending.disposeRouting = this.deps.registerCallback?.(
        state,
        expiresAt,
        (input) => callback.accept(input),
      );
    } catch (error) {
      this.cancel();
      throw error;
    }
    const opening = Promise.resolve()
      .then(() => this.deps.openExternal(startUrl))
      .then(
        () => ({ ok: true as const }),
        (error: unknown) => ({ ok: false as const, error }),
      );
    let launchTimer: ReturnType<typeof setTimeout> | null = null;
    const launchTimeout = new Promise<null>((resolve) => {
      launchTimer = setTimeout(
        () => resolve(null),
        this.deps.openExternalTimeoutMs ?? DEFAULT_OPEN_EXTERNAL_TIMEOUT_MS,
      );
    });
    const launch = await Promise.race([opening, launchTimeout]);
    if (launchTimer !== null) clearTimeout(launchTimer);
    if (launch === null) {
      // Some OS/browser combinations open the URL successfully but never
      // acknowledge Electron's shell.openExternal promise. The PKCE callback
      // remains authoritative; return the main-owned deadline so the renderer
      // can show Waiting + Cancel instead of becoming permanently inert.
      void opening.then((late) => {
        if (late.ok || this.pending !== pending) return;
        this.pending = null;
        pending.callback.close();
        logSignInFailure("browser open", late.error);
        this.deps.onError("browser_open_failed");
      });
      return { expiresAt };
    }
    if (!launch.ok) {
      if (this.pending === pending) {
        this.pending = null;
        callback.close();
      }
      throw launch.error;
    }
    return { expiresAt };
  }

  acceptCallback(input: WorkOSDesktopAuthorizationCallback): boolean {
    if (this.pending) return this.pending.callback.accept(input);
    // A browser page left open past the expiry can still finish (AuthKit's Resend keeps the old request). Its code was
    // never exchanged and is not now; the browser gets one fresh request instead, once.
    const stale = this.expired;
    if (!stale || !input.code || input.error || !input.state || input.state.length > MAX_STATE_LENGTH ||
        Date.now() - stale.at > STALE_RESTART_MS || !sameState(input.state, stale.state)) return false;
    this.expired = null;
    void this.start({ fresh: stale.fresh }).catch((error: unknown) => {
      logSignInFailure("browser open", error);
      this.deps.onError("browser_open_failed");
    });
    return true;
  }

  /** Cancel the active callback and routing registration without clearing any
   * previously completed shared session. Returns whether an attempt existed. */
  cancel(): boolean {
    const pending = this.pending;
    if (!pending) return false;
    this.pending = null;
    stopRouting(pending);
    pending.callback.close();
    return true;
  }

  private async accountOf(accessToken: string, pending: PendingFlow): Promise<string> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.deps.resolveAccountId(accessToken);
      } catch (error) {
        const wait = ACCOUNT_BUSY_WAITS_MS[attempt];
        const busy = (error as { status?: unknown } | null)?.status === 503;
        if (!busy || wait === undefined || this.pending !== pending) throw error;
        await new Promise<void>((resolve) => setTimeout(resolve, wait));
      }
    }
  }

  /** Exchange and verify the matching callback, persist only the active
   * attempt, revoke abandoned sessions, and always release its routing entry. */
  private async complete(pending: PendingFlow): Promise<void> {
    let session: WorkOSDesktopSession | null = null;
    let persisted = false;
    try {
      const { code } = await pending.callback.result;
      try {
        session = await this.deps.client.exchangeCode({
          code,
          codeVerifier: pending.verifier,
        });
      } catch (error) {
        logSignInFailure("code exchange", error);
        throw new WorkOSDesktopFlowError(exchangeReason(error));
      }
      if (this.pending !== pending) {
        await this.revokeAbandoned(session);
        return;
      }
      let accountId: string;
      try {
        accountId = await this.accountOf(session.accessToken, pending);
      } catch (error) {
        logSignInFailure("account lookup", error);
        const failure = accountFailure(error);
        throw new WorkOSDesktopFlowError(failure.reason, failure.recoveryCode);
      }
      if (this.pending !== pending) {
        await this.revokeAbandoned(session);
        return;
      }
      try {
        await this.deps.persistSession({ ...session, accountId });
        persisted = true;
      } catch (error) {
        logSignInFailure("session storage", error);
        throw new WorkOSDesktopFlowError("storage_failed");
      }
      if (this.pending !== pending) return;
      this.pending = null;
      this.deps.onComplete();
    } catch (error) {
      if (session && !persisted) await this.revokeAbandoned(session);
      if (this.pending !== pending) return;
      this.pending = null;
      pending.callback.close();
      let reason: WorkOSDesktopFlowErrorReason;
      if (error instanceof WorkOSDesktopFlowError) {
        reason = error.reason;
        if (reason === "expired") this.expired = { state: pending.state, fresh: pending.fresh, at: Date.now() };
      } else {
        // Anything reaching here is unexpected — the staged catches above name
        // everything we anticipate. Log it rather than silently reporting the
        // generic exchange failure it is about to be reported as.
        logSignInFailure("sign-in", error);
        reason = "exchange_failed";
      }
      if (reason !== "cancelled") {
        if (
          error instanceof WorkOSDesktopFlowError &&
          error.recoveryCode !== null
        ) {
          this.deps.onError(reason, { recoveryCode: error.recoveryCode });
        } else {
          this.deps.onError(reason);
        }
      }
    } finally {
      stopRouting(pending);
    }
  }

  private async revokeAbandoned(session: WorkOSDesktopSession): Promise<void> {
    try {
      await this.deps.revokeSession(session.accessToken);
    } catch {
      // The local session was never installed. Cleanup is best-effort because
      // Railway may be offline; provider policy still bounds the session.
    }
  }
}
