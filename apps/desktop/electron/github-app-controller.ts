import type { DevGithubConnection } from "./dev-github-reference";
import { createHash } from "node:crypto";
// Main-process GitHub App state machine with all host dependencies injected.
//
// Keeping the orchestration pure makes the security contracts executable:
// nonce consumption precedes exchange, account owners bind stored credentials,
// refresh rotation is single-flight + cross-process serialized, and failed
// replacement never displaces a previously working App credential.

import type {
  GithubAuthMethod,
  GithubCredential,
} from "@zeros/protocol/github-auth";
import {
  GITHUB_GIT_HOST,
  GITHUB_GIT_HTTP_USERNAME,
} from "@zeros/protocol/github-auth";

import {
  GithubAppClientError,
  githubAccountErrorKind,
  type GithubAccountIntent,
  type GithubAccountToken,
  type GithubAppClient,
  type GithubAppFlowKind,
  type SharedGithubTarget,
} from "./github-app-client";

type GithubAppCredential = Extract<GithubCredential, { method: "github-app" }>;

export const GITHUB_APP_TRANSIENT_REFRESH_RETRY_MS = 30_000;

/** The control plane serves an account token with at least this long left, so a cache renews this far ahead. */
export const GITHUB_ACCOUNT_REFRESH_AHEAD_MS = 10 * 60_000;
/** A legacy pair is deleted on this Mac only once the control plane stayed out of reach for this long, on at least
 *  `GITHUB_ACCOUNT_ADOPT_GIVE_UP_DAYS` separate days and `GITHUB_ACCOUNT_ADOPT_GIVE_UP_ATTEMPTS` attempts, so a Mac
 *  that was simply not used keeps a pair that still works. */
export const GITHUB_ACCOUNT_ADOPT_GIVE_UP_MS = 7 * 24 * 60 * 60_000;
export const GITHUB_ACCOUNT_ADOPT_GIVE_UP_DAYS = 3;
export const GITHUB_ACCOUNT_ADOPT_GIVE_UP_ATTEMPTS = 6;

/** Failed attempts to reach the control plane for one legacy pair. `days` holds distinct UTC day numbers. */
export interface GithubAdoptAttempts {
  firstMs: number;
  count: number;
  days: number[];
}

/** The account connection as this Mac last saw it, for Settings. */
export type GithubAccountStatus = "connected" | "not-connected" | "reconnect-required" | "unavailable";

export type GithubAdoptOutcome =
  | "none" | "adopted" | "discarded" | "deferred" | "expired" | "pending" | "given-up" | "unsupported";

/** `not_configured` is non-terminal on purpose — a rolled-back or half-deployed
 *  control plane must never delete a credential that still works — but it is not a
 *  blip either: it clears on a DEPLOY, not on a retry. Re-asking every 30 s
 *  turns one misconfigured control plane into a permanent 404 storm from every
 *  machine that ever connected, and buries the real signal in the log. Hold the
 *  credential, slow the asking right down. */
export const GITHUB_APP_UNAVAILABLE_REFRESH_RETRY_MS = 15 * 60_000;

/** How long to wait before re-attempting a rotation that just failed. */
export function refreshRetryDelayMs(reason: GithubAppConnectionErrorReason) {
  return reason === "not_configured"
    ? GITHUB_APP_UNAVAILABLE_REFRESH_RETRY_MS
    : GITHUB_APP_TRANSIENT_REFRESH_RETRY_MS;
}

export type GithubAppConnectionErrorReason =
  | "access_denied"
  | "account_mismatch"
  | "authorization_expired"
  | "github_unavailable"
  | "handoff_expired"
  | "invalid_callback"
  | "nonce_mismatch"
  | "not_configured"
  | "oauth_failed"
  | "signed_out"
  | "storage_failed";

export type PendingConsumeResult =
  | { status: "consumed"; preserveSelectedMethod?: boolean | undefined; ownerSub?: string | undefined; shared?: SharedGithubTarget;
      accountIntent?: GithubAccountIntent }
  | {
      status: "missing" | "mismatch" | "expired";
    };

export interface GithubAppControllerDependencies {
  devReference?: {
    exchange(accessToken:string,nonce:string):Promise<DevGithubConnection>;
    save(value:DevGithubConnection):Promise<void>;
    disconnect():Promise<boolean>;
  };
  client: Pick<
    GithubAppClient,
    | "start" | "exchange" | "refresh" | "revoke" | "refreshInstallations"
    | "accountToken" | "reportAccountTokenFailure" | "adoptLegacyPair" | "disconnectAccount" | "selectCloudGithubApp"
  >;
  credentialStore: {
    get(method: "github-app"): Promise<GithubAppCredential | null>;
    set(method: "github-app", credential: GithubAppCredential): Promise<void>;
    clear(method: "github-app"): Promise<void>;
    getSelectedMethod(): Promise<GithubAuthMethod>;
    setSelectedMethod(method: GithubAuthMethod): Promise<void>;
  };
  compareAndSetCredential(
    expected: GithubAppCredential,
    next: GithubAppCredential | null,
  ): Promise<boolean>;
  getSession(): Promise<{ accessToken: string; sub: string } | null>;
  savePending(input: { nonce: string; expiresAtMs: number; preserveSelectedMethod?: boolean; ownerSub?: string; shared?: SharedGithubTarget;
    accountIntent?: GithubAccountIntent }): void;
  consumePending(nonce: string): PendingConsumeResult;
  discardPending(nonce: string): void;
  clearPending(): void;
  openExternal(url: string): Promise<void>;
  randomNonce(): string;
  withCredentialLock<T>(operation: () => Promise<T>): Promise<T>;
  afterCredentialChange(
    credential: GithubAppCredential | null,
  ): void | Promise<void>;
  /** Queue a quiet retry after a transient rotation failure. The durable pair
   * remains intact, but the engine has already refused to reuse its rejected
   * access token and therefore needs a fresh courier promptly. */
  afterTransientRefreshFailure?(retryAfterMs: number): void | Promise<void>;
  emitConnected(payload: { login: string; installationCount: number }): void;
  emitError(reason: GithubAppConnectionErrorReason): void;
  log?: { warn(line: string): void };
  now?: () => number;
  onAccountStatus?(owner: string, status: GithubAccountStatus): void;
  /** Keyed by the legacy pair's refresh-token SHA-256. */
  adoptAttempts?: {
    get(key: string): GithubAdoptAttempts | null;
    set(key: string, record: GithubAdoptAttempts | null): void;
  };
}

export class GithubAppFlowError extends Error {
  public readonly retryAfterMs: number | undefined;
  constructor(
    message: string,
    public readonly reason: GithubAppConnectionErrorReason,
    public readonly terminal = false,
    options?: { cause?: unknown; retryAfterMs?: number },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "GithubAppFlowError";
    this.retryAfterMs = options?.retryAfterMs;
  }
}

const NOT_CONFIGURED_MESSAGE =
  "GitHub App sign-in isn’t available on this Zeros control plane yet. " +
  "Use gh CLI or a Personal Access Token for now.";
const UNREACHABLE_MESSAGE = "Zeros couldn’t reach the GitHub connection service. Try again.";

function mapAccountClientError(error: unknown, retryAfterMs?: number): GithubAppFlowError {
  if (error instanceof GithubAppFlowError) return error;
  const kind = githubAccountErrorKind(error);
  const options = { cause: error, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
  if (kind === "reconnect") {
    return new GithubAppFlowError("Reconnect GitHub to continue.", "authorization_expired", false, options);
  }
  if (kind === "unsupported") return new GithubAppFlowError(NOT_CONFIGURED_MESSAGE, "not_configured", false, options);
  if (error instanceof GithubAppClientError && error.code === "github_account_mismatch") {
    return new GithubAppFlowError("That GitHub account isn’t the one connected to Zeros.", "account_mismatch", false, options);
  }
  return new GithubAppFlowError(
    kind === "transient" ? UNREACHABLE_MESSAGE : "GitHub couldn’t complete this connection. Start again from Settings.",
    kind === "transient" ? "github_unavailable" : "oauth_failed",
    false,
    options,
  );
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function mappedCallbackError(
  value: string | null | undefined,
): GithubAppConnectionErrorReason | null {
  if (!value) return null;
  if (value === "access_denied") return "access_denied";
  if (value === "github_account_mismatch") return "account_mismatch";
  if (value === "authorization_expired") return "authorization_expired";
  if (value === "github_unavailable") return "github_unavailable";
  return "oauth_failed";
}

function mapClientError(error: unknown): GithubAppFlowError {
  if (error instanceof GithubAppFlowError) return error;
  if (error instanceof GithubAppClientError) {
    if (error.code === "github_authorization_expired") {
      return new GithubAppFlowError(
        "The GitHub authorization expired.",
        "authorization_expired",
        true,
        { cause: error },
      );
    }
    // The control plane could not verify OUR refresh binding — the GitHub grant
    // itself may be perfectly healthy. Rotating the control plane's binding key
    // produces exactly this, so treating it as terminal would delete a working
    // credential on every machine at once. Prompt a reconnect, keep the pair.
    if (error.code === "github_binding_invalid") {
      return new GithubAppFlowError(
        "This GitHub connection needs to be re-authorized.",
        "authorization_expired",
        false,
        { cause: error },
      );
    }
    if (
      error.code === "handoff_not_found" ||
      error.code === "oauth_state_expired"
    ) {
      return new GithubAppFlowError(
        "The GitHub handoff expired.",
        "handoff_expired",
        false,
        { cause: error },
      );
    }
    // A control plane that has no GitHub routes at all answers with ITS OWN
    // generic 404 (`code: "not_found"` — `app.notFound` in apps/control-plane/src/index.ts),
    // and one deployed without a GitHub App registration answers
    // `github_not_configured`. Both mean the same thing to the user — this build
    // cannot do App sign-in — and neither is worth retrying. Deliberately NOT
    // terminal: a rolled-back or half-configured control plane must not delete an App
    // credential that still works (see refreshUnderLock).
    //
    // The two are NOT the same thing to an operator, though, and the fix
    // differs: "deploy the control plane" versus "set GITHUB_APP_* and register an
    // App". `cause` carries the status through so main can log which one it
    // was — on 2026-07-30 a control plane three days behind main produced this
    // exact message, and nothing in the log distinguished it from a missing
    // registration.
    if (
      error.code === "github_not_configured" ||
      (error.status === 404 && error.code === "not_found")
    ) {
      return new GithubAppFlowError(NOT_CONFIGURED_MESSAGE, "not_configured", false, { cause: error });
    }
    // Never surface the control plane's own wording: it is written for
    // operators ("Not found"), and for an unexpected status it may be an
    // upstream proxy's text rather than ours. main logs the original.
    //
    // A 404 that did NOT carry our own `not_found` code never reached the
    // control plane's router — it is an edge/proxy page or a misrouted origin.
    // Calling that "not configured" would pin a deployment fault on the
    // feature; it belongs with the transport failures, which are retryable.
    const transport =
      error.code === "network" || error.status >= 500 || error.status === 404;
    return new GithubAppFlowError(
      transport
        ? UNREACHABLE_MESSAGE
        : "GitHub couldn’t complete this connection. Start again from Settings.",
      transport ? "github_unavailable" : "oauth_failed",
      error.terminal,
      { cause: error },
    );
  }
  return new GithubAppFlowError(
    error instanceof Error ? error.message : "GitHub authorization failed.",
    "oauth_failed",
  );
}

function accountCache(
  owner: string,
  token: GithubAccountToken,
  previous: GithubAppCredential | null,
): GithubAppCredential {
  // Installation counts describe one GitHub user; a switched connection starts without them.
  const counts = previous && previous.githubUserId === token.githubUserId ? {
    ...(previous.installationCount !== undefined ? { installationCount: previous.installationCount } : {}),
    ...(previous.activeInstallationCount !== undefined ? { activeInstallationCount: previous.activeInstallationCount } : {}),
    ...(previous.repositoryCount !== undefined ? { repositoryCount: previous.repositoryCount } : {}),
    ...(previous.allRepositories !== undefined ? { allRepositories: previous.allRepositories } : {}),
  } : {};
  return {
    method: "github-app",
    source: "account",
    accessToken: token.accessToken,
    expiresAtMs: token.expiresAtMs,
    login: token.login,
    githubUserId: token.githubUserId,
    connectionId: token.connectionId,
    ownerSub: owner,
    variantKey: GITHUB_GIT_HOST,
    gitHost: GITHUB_GIT_HOST,
    gitHttpUsername: GITHUB_GIT_HTTP_USERNAME,
    ...counts,
  };
}

function sameRotatingPair(
  left: GithubAppCredential,
  right: GithubAppCredential,
): boolean {
  return (
    left.accessToken === right.accessToken &&
    left.refreshToken === right.refreshToken &&
    left.refreshBinding === right.refreshBinding &&
    left.ownerSub === right.ownerSub
  );
}

function validNonce(value: string): boolean {
  return (
    value.length >= 32 && value.length <= 128 && /^[A-Za-z0-9_-]+$/.test(value)
  );
}

export class GithubAppController {
  private readonly now: () => number;
  private refreshInFlight: Promise<GithubAppCredential | null> | null = null;
  /** Whether the in-flight rotation was asked to rotate unconditionally. A
   *  non-forced pass may legitimately decide to keep the current token, which
   *  is the wrong answer for a caller whose token was just rejected. */
  private refreshInFlightForced = false;
  /** Advanced by every cancel. `begin()` reaches the control plane before it has
   * anything to clear, so a cancel during those round trips has no persisted
   * state to remove — it has to be observed in memory instead. */
  private cancelEpoch = 0;
  private committingSharedApp = false;
  private accountFailures = 0;
  private accountUnchangedRenewals = 0;
  private accountHeldUntilMs = 0;
  private accountHeldToken: string | null = null;

  constructor(private readonly deps: GithubAppControllerDependencies) {
    this.now = deps.now ?? Date.now;
  }

  private due(credential: GithubAppCredential): boolean {
    if (credential.source === "account" && credential.accessToken === this.accountHeldToken && this.now() < this.accountHeldUntilMs) return false;
    const ahead = credential.source === "account" ? GITHUB_ACCOUNT_REFRESH_AHEAD_MS : 60_000;
    return credential.expiresAtMs === undefined || credential.expiresAtMs - this.now() < ahead;
  }

  /** How long an account cache's renewal waits after the control plane last answered with the same token. */
  accountRenewalHeldMs(credential?: GithubAppCredential | null): number {
    if (credential && credential.accessToken !== this.accountHeldToken) return 0;
    return Math.max(0, this.accountHeldUntilMs - this.now());
  }

  private accountStatus(owner: string, status: GithubAccountStatus): void {
    this.deps.onAccountStatus?.(owner, status);
  }

  async begin(input: {
    scheme: string;
    installFlow: boolean;
    forceInstall?: boolean;
    preserveSelectedMethod?: boolean;
    shared?: SharedGithubTarget;
    /** Set only when this Mac uses the account connection; the callback then saves into it. A resolver runs
     *  after this attempt is registered, so a cancel during it is still observed. */
    accountIntent?: GithubAccountIntent | (() => Promise<GithubAccountIntent | undefined>);
  }): Promise<GithubAppFlowKind | null> {
    if (!this.cancel()) throw new GithubAppFlowError("The GitHub connection is finishing.", "oauth_failed");
    const epoch = this.cancelEpoch;
    const session = await this.deps.getSession();
    if (!session || (input.shared && session.sub !== input.shared.userId)) {
      throw new GithubAppFlowError(
        "Sign in to Zeros before connecting the GitHub App.",
        "signed_out",
      );
    }
    const nonce = this.deps.randomNonce();
    if (!validNonce(nonce)) {
      throw new Error("GitHub App nonce generator returned invalid entropy");
    }
    // `complete()` reports through emitError, but `begin()` rejects straight
    // back to Settings, so it has to map control-plane failures to the same
    // reason vocabulary — otherwise the raw client error (and Electron's IPC
    // wrapper around it) is what the toast renders.
    let started;
    let accountIntent: GithubAccountIntent | undefined;
    try {
      accountIntent = typeof input.accountIntent === "function" ? await input.accountIntent() : input.accountIntent;
      started = await this.deps.client.start(session.accessToken, {
        nonce,
        variantKey: "github.com",
        scheme: input.scheme,
        installFlow: input.installFlow,
        forceInstall: input.forceInstall === true,
        ...(accountIntent ? { intent: accountIntent } : {}),
      });
    } catch (error) {
      throw mapClientError(error);
    }
    // Cancelled while the two awaits above were outstanding. Persisting the
    // nonce now would leave a redeemable handoff, and for an already-authorized
    // app the browser redirects with no prompt — so a callback could still
    // connect and switch the selected method after the user said no.
    const currentSession = await this.deps.getSession();
    if (epoch !== this.cancelEpoch || currentSession?.sub !== session.sub) return null;
    this.deps.savePending({
      nonce,
      expiresAtMs: started.expiresAtMs,
      ownerSub: session.sub,
      ...(input.shared ? { shared: input.shared } : {}),
      ...(input.preserveSelectedMethod ? { preserveSelectedMethod: true } : {}),
      ...(accountIntent ? { accountIntent } : {}),
    });
    try {
      await this.deps.openExternal(started.authorizeUrl);
    } catch (error) {
      this.deps.discardPending(nonce);
      throw new GithubAppFlowError(
        "Zeros couldn’t open your browser to authorize GitHub.",
        "oauth_failed",
        false,
        { cause: error },
      );
    }
    return started.flowKind;
  }

  /** Cancel only the desktop half of the browser flow. A callback that arrives
   * later is rejected as unsolicited and cannot replace the selected method. */
  cancel(): boolean {
    if (this.committingSharedApp) return false;
    this.discardAttempt();
    return true;
  }

  private discardAttempt(): void {
    this.cancelEpoch += 1;
    this.deps.clearPending();
  }

  async complete(input: {
    nonce: string | null;
    error?: string | null;
  }): Promise<void> {
    const epoch = this.cancelEpoch;
    if (!input.nonce || !validNonce(input.nonce)) {
      this.deps.emitError("invalid_callback");
      return;
    }
    const consumed = this.deps.consumePending(input.nonce);
    if (consumed.status !== "consumed") {
      this.deps.emitError(
        consumed.status === "mismatch" ? "nonce_mismatch" : "handoff_expired",
      );
      return;
    }
    const callbackError = mappedCallbackError(input.error);
    if (callbackError) {
      this.deps.emitError(callbackError);
      return;
    }

    let committingSharedApp = false;
    try {
      const session = await this.deps.getSession();
      if (epoch !== this.cancelEpoch || !session || (consumed.ownerSub && consumed.ownerSub !== session.sub)) {
        throw new GithubAppFlowError(
          "Sign in to Zeros before finishing the GitHub connection.",
          "signed_out",
        );
      }
      if(this.deps.devReference){
        if (consumed.shared) throw new GithubAppFlowError("This Dev environment uses a hosted GitHub connection.", "not_configured");
        const result=await this.deps.devReference.exchange(session.accessToken,input.nonce);
        await this.deps.withCredentialLock(async()=>{
          const current=await this.deps.getSession();
          if(epoch!==this.cancelEpoch||current?.sub!==session.sub)throw new GithubAppFlowError("The GitHub connection was cancelled or the account changed.","signed_out");
          await this.deps.devReference!.save(result);
        });
        await this.deps.afterCredentialChange(null);
        const current=await this.deps.getSession();
        if(epoch===this.cancelEpoch&&current?.sub===session.sub)this.deps.emitConnected({login:result.login,installationCount:result.installationCount});
        return;
      }
      // Shared exchange commits in Cloud. Once dispatched, Cancel must let both sides finish.
      if (consumed.shared) {
        committingSharedApp = true;
        this.committingSharedApp = true;
      }
      let next: GithubAppCredential;
      if (consumed.accountIntent) {
        // The callback saved the pair into the account connection and left no handoff to redeem.
        next = await this.accountCacheAfterCallback(session);
        if (consumed.shared && !consumed.shared.keepSelection) {
          try {
            await this.deps.client.selectCloudGithubApp(session.accessToken, consumed.shared.organizationId);
          } catch (error) {
            // This Mac's connection is saved either way; Cloud Settings shows the method it kept.
            console.warn(`[github-app] Cloud kept its GitHub method: ${error instanceof GithubAppClientError ? error.code : "failed"}`);
          }
        }
      } else {
        const result = await this.deps.client.exchange(
          session.accessToken,
          input.nonce,
          ...(consumed.shared ? [consumed.shared] as const : []),
        );
        if (!result.login || !result.variantKey) {
          throw new GithubAppFlowError(
            "The GitHub handoff omitted account metadata.",
            "oauth_failed",
          );
        }
        next = {
          method: "github-app",
          ...result,
          ownerSub: session.sub,
          gitHost: GITHUB_GIT_HOST,
          gitHttpUsername: GITHUB_GIT_HTTP_USERNAME,
        };
      }

      try {
        await this.deps.withCredentialLock(async () => {
          const previous = await this.deps.credentialStore.get("github-app");
          const previousMethod =
            await this.deps.credentialStore.getSelectedMethod();
          const currentSession = await this.deps.getSession();
          if (epoch !== this.cancelEpoch || currentSession?.sub !== session.sub)
            throw new GithubAppFlowError("The GitHub connection was cancelled or the account changed.", "signed_out");
          await this.deps.credentialStore.set("github-app", next);
          try {
            const afterStore = await this.deps.getSession();
            if (epoch !== this.cancelEpoch || afterStore?.sub !== session.sub)
              throw new GithubAppFlowError("The GitHub connection was cancelled or the account changed.", "signed_out");
            if (!consumed.preserveSelectedMethod) await this.deps.credentialStore.setSelectedMethod("github-app");
            const afterSelection = await this.deps.getSession();
            if (epoch !== this.cancelEpoch || afterSelection?.sub !== session.sub)
              throw new GithubAppFlowError("The GitHub connection was cancelled or the account changed.", "signed_out");
          } catch (error) {
            try {
              if (previous) {
                await this.deps.credentialStore.set("github-app", previous);
              } else {
                await this.deps.credentialStore.clear("github-app");
              }
              await this.deps.credentialStore.setSelectedMethod(previousMethod);
            } catch {
              // Preserve the original commit failure. The store's own write
              // read-back checks make an incomplete rollback visible next probe.
            }
            throw error;
          }
        });
      } catch (error) {
        if (error instanceof GithubAppFlowError) throw error;
        throw new GithubAppFlowError(
          "The GitHub connection could not be stored securely.",
          "storage_failed",
        );
      }

      try {
        await this.deps.afterCredentialChange(next);
      } catch {
        // The durable commit succeeded. Engine re-seeding is retried at startup
        // and by the shared-store watcher, so it cannot turn success into a
        // misleading OAuth failure.
      }
      const deliveredSession = await this.deps.getSession();
      if (epoch !== this.cancelEpoch || deliveredSession?.sub !== session.sub) return;
      this.deps.emitConnected({
        login: next.login ?? "",
        installationCount: next.installationCount ?? 0,
      });
    } catch (error) {
      this.deps.emitError(
        (consumed.accountIntent && !(error instanceof GithubAppFlowError) ? mapAccountClientError(error) : mapClientError(error)).reason,
      );
    } finally {
      if (committingSharedApp) this.committingSharedApp = false;
    }
  }

  private async accountCacheAfterCallback(session: { accessToken: string; sub: string }): Promise<GithubAppCredential> {
    let token: GithubAccountToken;
    try {
      token = await this.deps.client.accountToken(session.accessToken);
    } catch (error) {
      throw mapAccountClientError(error);
    }
    this.accountFailures = 0;
    this.accountStatus(session.sub, "connected");
    const next = accountCache(session.sub, token, null);
    try {
      const inventory = await this.deps.client.refreshInstallations(session.accessToken, token.accessToken);
      if (inventory.githubUserId === undefined || inventory.githubUserId === token.githubUserId) {
        return {
          ...next,
          installationCount: inventory.installationCount,
          activeInstallationCount: inventory.activeInstallationCount,
          ...(inventory.repositoryCount !== undefined ? { repositoryCount: inventory.repositoryCount } : {}),
          allRepositories: inventory.allRepositories,
        };
      }
    } catch {
      // Counts are metadata; Settings' Refresh reads them again.
    }
    return next;
  }

  /** Return a fresh credential when rotation is needed. Transient failures
   *  throw without modifying the slot; callers decide whether a still-valid
   *  cached access token is safe for their operation. */
  async refresh(
    input: {
      force?: boolean;
      /** The access token GitHub refused. Renewal happens only while it is still the current token, so a late
       * report never marks its healthy replacement rejected; otherwise the current credential is returned. */
      rejectedAccessToken?: string;
    } = {},
  ): Promise<GithubAppCredential | null> {
    if(this.deps.devReference)return null;
    const initial = await this.deps.credentialStore.get("github-app");
    if (!initial) return null;
    if (input.rejectedAccessToken !== undefined) input = { ...input, force: true };
    const session = await this.deps.getSession();
    if (!session) {
      throw new GithubAppFlowError(
        "Sign in to Zeros to refresh the GitHub App.",
        "signed_out",
      );
    }
    if (!initial.ownerSub || initial.ownerSub !== session.sub) {
      throw new GithubAppFlowError(
        "This GitHub App connection belongs to another Zeros account.",
        "signed_out",
      );
    }
    // Checked after the session and owner: a replacement for the refused token is this account's to use as is.
    if (input.rejectedAccessToken !== undefined && initial.accessToken !== input.rejectedAccessToken) return initial;
    if (!input.force && !this.due(initial)) return initial;

    const force = input.force ?? false;
    // Single-flight, but only where joining is at least as strong as what the
    // caller asked for. A forced refresh exists because something ALREADY
    // rejected the current access token (refreshAfterRejection), so settling
    // for whatever a non-forced pass decided to keep can hand that same
    // rejected token straight back — and its caller then has no second lever.
    // Queue behind the weaker pass instead of joining it.
    if (this.refreshInFlight && (!force || this.refreshInFlightForced)) {
      return this.refreshInFlight;
    }
    const weakerPass = this.refreshInFlight;
    const run = (async () => {
      if (weakerPass) {
        // A rejected settle still means the slot is quiet again; this pass owns
        // its own error surface.
        const settled = await weakerPass.catch(() => undefined);
        // Usually the weaker pass DID rotate, which already satisfies a caller
        // that only needed the rejected token replaced. Spend a second rotation
        // solely on the case it decided to keep what we started with.
        if (settled && !sameRotatingPair(settled, initial)) return settled;
      }
      const latest = await this.deps.credentialStore.get("github-app");
      if (!latest) return null;
      // Under the lock, after its session and owner checks, the refused token is compared again.
      return this.refreshUnderLock(latest, force, input.rejectedAccessToken);
    })();
    this.refreshInFlight = run;
    this.refreshInFlightForced = force;
    const settle = () => {
      if (this.refreshInFlight === run) {
        this.refreshInFlight = null;
        this.refreshInFlightForced = false;
      }
    };
    // then(settle, settle) rather than finally(): the derived promise must not
    // be left unhandled when `run` rejects.
    void run.then(settle, settle);
    return run;
  }

  private async refreshUnderLock(
    initial: GithubAppCredential,
    force: boolean,
    rejectedAccessToken?: string,
  ): Promise<GithubAppCredential | null> {
    return this.deps.withCredentialLock(async () => {
      const current = await this.deps.credentialStore.get("github-app");
      if (!current) return null;
      const session = await this.deps.getSession();
      if (!session) {
        throw new GithubAppFlowError(
          "Sign in to Zeros to refresh the GitHub App.",
          "signed_out",
        );
      }
      if (!current.ownerSub || current.ownerSub !== session.sub) {
        throw new GithubAppFlowError(
          "This GitHub App connection belongs to another Zeros account.",
          "signed_out",
        );
      }
      // A sibling dev worktree rotated while we waited for the shared lock.
      if (!sameRotatingPair(current, initial)) return current;
      // Compared under the lock: only the refused token itself is reported and renewed.
      if (rejectedAccessToken !== undefined && current.accessToken !== rejectedAccessToken) return current;
      if (!force && !this.due(current)) return current;
      if (current.source === "account") return this.renewAccountCache(current, session, force);

      if (!current.refreshToken || !current.refreshBinding) {
        return this.clearTerminalCredential(current, "refresh_token_missing");
      }
      if (current.refreshTokenExpiresAtMs !== undefined && current.refreshTokenExpiresAtMs <= this.now()) {
        return this.clearTerminalCredential(current, "refresh_token_expired");
      }

      let refreshed;
      try {
        refreshed = await this.deps.client.refresh(
          session.accessToken,
          current.refreshToken,
          current.refreshBinding,
          ...(force ? [createHash("sha256").update(current.accessToken).digest("hex")] as const : []),
        );
      } catch (error) {
        const mapped = mapClientError(error);
        if (mapped.terminal) {
          return this.clearTerminalCredential(current, mapped.reason);
        }
        try {
          await this.deps.afterTransientRefreshFailure?.(
            refreshRetryDelayMs(mapped.reason),
          );
        } catch {
          // Scheduling is best-effort and must never displace the original
          // transient failure or mutate the still-recoverable rotating pair.
        }
        throw mapped;
      }
      if (!refreshed.refreshToken) {
        throw new GithubAppFlowError(
          "GitHub returned an incomplete rotated credential.",
          "github_unavailable",
        );
      }
      const next: GithubAppCredential = {
        ...current,
        ...refreshed,
        method: "github-app",
        ownerSub: current.ownerSub,
      };
      const replaced = await this.deps.compareAndSetCredential(current, next);
      if (!replaced) {
        const latest = await this.deps.credentialStore.get("github-app");
        if (latest && !sameRotatingPair(latest, current)) return latest;
        throw new GithubAppFlowError(
          "The GitHub credential changed while it was refreshing.",
          "github_unavailable",
        );
      }
      await this.deps.afterCredentialChange(next);
      return next;
    });
  }

  /** Runs under the credential lock. */
  private async renewAccountCache(
    current: GithubAppCredential,
    session: { accessToken: string; sub: string },
    force: boolean,
  ): Promise<GithubAppCredential | null> {
    let token: GithubAccountToken;
    try {
      // A forced renewal follows a rejection: the control plane rotates only if this is still its current token.
      token = force
        ? await this.deps.client.reportAccountTokenFailure(session.accessToken, sha256(current.accessToken))
        : await this.deps.client.accountToken(session.accessToken);
    } catch (error) {
      const kind = githubAccountErrorKind(error);
      if (kind === "reconnect") {
        const reason = error instanceof GithubAppClientError ? error.reason : undefined;
        this.accountStatus(session.sub, reason === "not_connected" ? "not-connected" : "reconnect-required");
        return this.clearTerminalCredential(current, "reconnect_required");
      }
      this.accountStatus(session.sub, "unavailable");
      const retryAfterMs = kind === "unsupported"
        ? GITHUB_APP_UNAVAILABLE_REFRESH_RETRY_MS
        : Math.min(GITHUB_APP_TRANSIENT_REFRESH_RETRY_MS * 2 ** this.accountFailures, GITHUB_APP_UNAVAILABLE_REFRESH_RETRY_MS);
      this.accountFailures += 1;
      try {
        await this.deps.afterTransientRefreshFailure?.(retryAfterMs);
      } catch {
        // Scheduling is best-effort; the cached token stays in place.
      }
      throw mapAccountClientError(error, retryAfterMs);
    }
    this.accountFailures = 0;
    this.accountStatus(session.sub, "connected");
    if (!force && token.accessToken === current.accessToken && token.expiresAtMs === current.expiresAtMs) {
      // The control plane's clock does not consider this token due yet; asking again at once would loop.
      this.accountHeldUntilMs = this.now() +
        Math.min(GITHUB_APP_TRANSIENT_REFRESH_RETRY_MS * 2 ** this.accountUnchangedRenewals, GITHUB_APP_UNAVAILABLE_REFRESH_RETRY_MS);
      this.accountUnchangedRenewals += 1;
      this.accountHeldToken = current.accessToken;
      return current;
    }
    this.accountUnchangedRenewals = 0;
    this.accountHeldUntilMs = 0;
    this.accountHeldToken = null;
    const next = accountCache(session.sub, token, current);
    const replaced = await this.deps.compareAndSetCredential(current, next);
    if (!replaced) {
      const latest = await this.deps.credentialStore.get("github-app");
      if (latest && !sameRotatingPair(latest, current)) return latest;
      throw new GithubAppFlowError("The GitHub credential changed while it was refreshing.", "github_unavailable");
    }
    await this.deps.afterCredentialChange(next);
    return next;
  }

  /** Put the account connection's token in an empty slot. A legacy pair is left to `refresh()`. */
  async useAccountConnection(): Promise<GithubAppCredential | null> {
    if (this.deps.devReference) return null;
    const existing = await this.deps.credentialStore.get("github-app");
    if (existing) return this.refresh();
    const session = await this.deps.getSession();
    if (!session) throw new GithubAppFlowError("Sign in to Zeros to use the GitHub App.", "signed_out");
    let token: GithubAccountToken;
    try {
      token = await this.deps.client.accountToken(session.accessToken);
    } catch (error) {
      const kind = githubAccountErrorKind(error);
      if (kind === "reconnect") {
        const reason = error instanceof GithubAppClientError ? error.reason : undefined;
        this.accountStatus(session.sub, reason === "not_connected" ? "not-connected" : "reconnect-required");
        return null;
      }
      if (kind !== "unsupported") this.accountStatus(session.sub, "unavailable");
      throw mapAccountClientError(error);
    }
    this.accountFailures = 0;
    this.accountStatus(session.sub, "connected");
    const next = accountCache(session.sub, token, null);
    const stored = await this.deps.withCredentialLock(async () => {
      const current = await this.deps.credentialStore.get("github-app");
      if (current) return current;
      if ((await this.deps.getSession())?.sub !== session.sub) {
        throw new GithubAppFlowError("Your Zeros account changed. Try again.", "signed_out");
      }
      await this.deps.credentialStore.set("github-app", next);
      return next;
    });
    if (stored === next) await this.deps.afterCredentialChange(next);
    return stored;
  }

  /** Move this account's legacy pair to its account connection, once. */
  async adoptLegacyConnection(): Promise<GithubAdoptOutcome> {
    if (this.deps.devReference) return "none";
    const session = await this.deps.getSession();
    if (!session) return "none";
    return this.deps.withCredentialLock(async () => {
      const current = await this.deps.credentialStore.get("github-app");
      if (
        !current || current.source === "account" || !current.refreshToken || !current.refreshBinding ||
        current.ownerSub !== session.sub || (await this.deps.getSession())?.sub !== session.sub
      ) {
        return "none";
      }
      const key = sha256(current.refreshToken);
      let result;
      try {
        result = await this.deps.client.adoptLegacyPair(session.accessToken, current.refreshToken, current.refreshBinding);
      } catch (error) {
        if (error instanceof GithubAppClientError && error.terminal) {
          this.deps.adoptAttempts?.set(key, null);
          await this.clearTerminalCredential(current, "authorization_expired");
          return "expired";
        }
        const kind = githubAccountErrorKind(error);
        if (kind === "unsupported") {
          // A rolled-back control plane: earlier failures say nothing about a later deploy.
          this.deps.adoptAttempts?.set(key, null);
          return "unsupported";
        }
        if (kind !== "transient") return "pending";
        const now = this.now();
        const day = Math.floor(now / 86_400_000);
        const previous = this.deps.adoptAttempts?.get(key) ?? null;
        const record: GithubAdoptAttempts = previous
          ? { firstMs: previous.firstMs, count: previous.count + 1,
            days: previous.days.includes(day) ? previous.days : [...previous.days, day].slice(-GITHUB_ACCOUNT_ADOPT_GIVE_UP_DAYS) }
          : { firstMs: now, count: 1, days: [day] };
        if (
          record.count < GITHUB_ACCOUNT_ADOPT_GIVE_UP_ATTEMPTS || record.days.length < GITHUB_ACCOUNT_ADOPT_GIVE_UP_DAYS ||
          now - record.firstMs < GITHUB_ACCOUNT_ADOPT_GIVE_UP_MS
        ) {
          this.deps.adoptAttempts?.set(key, record);
          return "pending";
        }
        this.deps.adoptAttempts?.set(key, null);
        await this.clearTerminalCredential(current, "adopt_gave_up");
        return "given-up";
      }
      this.deps.adoptAttempts?.set(key, null);
      if (result.outcome === "deferred") return "deferred";
      // Adopted or discarded, the control plane has spent this pair; only its account token is kept here.
      const next = result.token ? accountCache(session.sub, result.token, current) : null;
      if (await this.deps.compareAndSetCredential(current, next)) {
        (this.deps.log ?? console).warn(`[github-app] moved this Mac's connection to the account: ${result.outcome}`);
        if (next) this.accountStatus(session.sub, "connected");
        await this.deps.afterCredentialChange(next);
      }
      return result.outcome;
    });
  }

  private async clearTerminalCredential(
    current: GithubAppCredential,
    reason: GithubAppConnectionErrorReason | "refresh_token_missing" | "refresh_token_expired" | "reconnect_required" | "adopt_gave_up",
  ): Promise<GithubAppCredential | null> {
    const removed = await this.deps.compareAndSetCredential(current, null);
    if (removed) {
      (this.deps.log ?? console).warn(`[github-app] removed this Mac's connection: ${reason}`);
      await this.deps.afterCredentialChange(null);
      return null;
    }
    const latest = await this.deps.credentialStore.get("github-app");
    if (latest && !sameRotatingPair(latest, current)) {
      return latest;
    }
    throw new GithubAppFlowError(
      "The expired GitHub credential could not be removed safely.",
      "github_unavailable",
    );
  }

  /** Explicit Settings Refresh: re-fetch installation/suspension/repository
   * metadata after first ensuring the short-lived user token is usable. */
  async refreshInstallations(): Promise<GithubAppCredential | null> {
    const current = await this.refresh();
    if (!current) return null;
    const session = await this.deps.getSession();
    if (!session || !current.ownerSub || current.ownerSub !== session.sub) {
      throw new GithubAppFlowError(
        "This GitHub App connection belongs to another Zeros account.",
        "signed_out",
      );
    }
    let refreshed;
    try {
      refreshed = await this.deps.client.refreshInstallations(
        session.accessToken,
        current.accessToken,
      );
    } catch (error) {
      throw mapClientError(error);
    }
    const sameAccount = current.githubUserId && refreshed.githubUserId
      ? current.githubUserId === refreshed.githubUserId
      : !current.login || current.login.toLowerCase() === refreshed.login.toLowerCase();
    if (!sameAccount) {
      throw new GithubAppFlowError(
        "GitHub returned a different account for this connection.",
        "oauth_failed",
      );
    }
    const {
      repositoryCount: _previousRepositoryCount,
      ...currentWithoutRepositoryCount
    } = current;
    const next: GithubAppCredential = {
      ...currentWithoutRepositoryCount,
      login: refreshed.login,
      ...(refreshed.githubUserId ? { githubUserId: refreshed.githubUserId } : {}),
      installationCount: refreshed.installationCount,
      activeInstallationCount: refreshed.activeInstallationCount,
      ...(refreshed.repositoryCount !== undefined
        ? { repositoryCount: refreshed.repositoryCount }
        : {}),
      allRepositories: refreshed.allRepositories,
    };
    return this.deps.withCredentialLock(async () => {
      const latest = await this.deps.credentialStore.get("github-app");
      if (!latest) return null;
      if (!sameRotatingPair(latest, current)) return latest;
      const replaced = await this.deps.compareAndSetCredential(latest, next);
      if (!replaced) {
        return this.deps.credentialStore.get("github-app");
      }
      await this.deps.afterCredentialChange(next);
      return next;
    });
  }

  /** Best-effort remote revoke, then a CAS local removal. A transient control-plane
   *  outage never traps a user in a locally connected state. */
  async disconnect(owner?: string, scope: "this-mac" | "everywhere" = "this-mac"): Promise<boolean> {
    if (owner && (await this.deps.getSession())?.sub !== owner) return false;
    // Disconnect removes a durable grant too. Discard any reconnect result before clearing the slot.
    this.discardAttempt();
    if(this.deps.devReference)return this.deps.devReference.disconnect();
    if (scope === "everywhere") {
      const session = await this.deps.getSession();
      if (!session || (owner && session.sub !== owner)) return false;
      // The account connection ends first; a failure leaves this Mac as it was.
      try {
        await this.deps.client.disconnectAccount(session.accessToken);
      } catch (error) {
        throw mapAccountClientError(error);
      }
      this.accountStatus(session.sub, "not-connected");
    }
    return this.deps.withCredentialLock(async () => {
      const current = await this.deps.credentialStore.get("github-app");
      if (!current) return true;
      const session = await this.deps.getSession();
      if (owner && (session?.sub !== owner || current.ownerSub !== owner)) return false;
      if (
        session &&
        current.ownerSub &&
        current.ownerSub === session.sub &&
        current.refreshToken &&
        current.refreshBinding
      ) {
        try {
          await this.deps.client.revoke(
            session.accessToken,
            current.accessToken,
            current.refreshToken,
            current.refreshBinding,
          );
        } catch {
          // Local disconnect wins. GitHub user access tokens are short-lived;
          // a later full reconnect also supersedes this authorization.
        }
      }
      const removed = await this.deps.compareAndSetCredential(current, null);
      if (removed) {
        (this.deps.log ?? console).warn("[github-app] removed this Mac's connection: disconnected");
        await this.deps.afterCredentialChange(null);
      }
      return removed;
    });
  }
}
