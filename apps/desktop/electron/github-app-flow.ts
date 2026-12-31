import { hostedDevGithubReferencesEnabled,saveDevGithubReference,readDevGithubReference,clearDevGithubReference } from "./github-auth-runtime";
// Production host wiring for the GitHub App controller.
//
// All secrets remain in Electron main. Deep links carry only a single-use
// nonce; renderer events carry username/count/error-reason metadata only.

import { randomBytes, timingSafeEqual } from "node:crypto";
import type { GithubAccountConnectionSummary, GithubCredential } from "@zeros/protocol/github-auth";

import { readGhCliCredential } from "../src/engine/git/github";
import { channel, schemeForChannel, type Channel } from "../src/engine/runtime";
import {
  getProductAccountIdForMain,
  getSessionUserForMain,
  getValidSessionForMain,
} from "./ipc/commands/auth-session";
import { emitEvent, showMainWindow, tellWindow } from "./ipc/events";
import {
  githubAuthMethodUnset,
  githubCredentialStore,
  replaceGithubAppCredentialIfCurrent,
} from "./github-auth-runtime";
import {
  GithubAppClient,
  githubAccountErrorKind,
  sharedGithubTarget,
  type GithubAccountConnection,
  type GithubAccountIntent,
  type SharedGithubTarget,
  type GithubAppFlowKind,
} from "./github-app-client";
import {
  GITHUB_ACCOUNT_REFRESH_AHEAD_MS,
  GithubAppController,
  GithubAppFlowError,
  refreshRetryDelayMs,
  type GithubAccountStatus,
  type GithubAdoptAttempts,
  type GithubAppConnectionErrorReason,
  type PendingConsumeResult,
} from "./github-app-controller";
import {
  getSecret,
  replaceSecretIfUnchanged,
  secretsFilePath,
  setSecret,
  updateSecretValues,
} from "./secret-store";
import { selectGithubAppConnection } from "./github-app-accounts";
import { pushGithubCredentialToEngine } from "./sidecar";
import { IS_DEV } from "./runtime-mode";
import { controlPlaneFetch } from "./control-plane-fetch";
// The one validated base: an origin, or a Dev desktop's Zeros Dev preview router base.
import { controlPlaneBaseUrl } from "./workos-desktop-account";
import { GithubDevCallbackRelay, GithubDevPendingHandoff } from "./github-dev-callback-relay";
import { localDevCallbackStore } from "./local-dev-callback-store";
import {
  CrossProcessLockTimeoutError,
  withCrossProcessFileLock,
} from "./cross-process-lock";

type GithubAppCredential = Extract<GithubCredential, { method: "github-app" }>;

const PENDING_ACCOUNT = "github-app-handoff:pending";
const ADOPT_ATTEMPTS_ACCOUNT = "github-app-adopt:attempts";
const MAX_ADOPT_ATTEMPTS = 12;
const MAX_TIMER_MS = 2_147_000_000;
/** How long a control plane without the account connection is believed before asking again. */
const ACCOUNT_UNSUPPORTED_RECHECK_MS = 15 * 60_000;
const ACCOUNT_SYNC_RETRY_MIN_MS = 60_000;
const ACCOUNT_SYNC_RETRY_MAX_MS = 60 * 60_000;
/** Settings reuses the last confirmed account connection this long before asking the control plane again. */
const ACCOUNT_SUMMARY_FRESH_MS = 30_000;
/** At most one background token fetch per account in this window when Settings finds the App selected but no token. */
const ACCOUNT_SLOT_FILL_MIN_MS = 60_000;
const CREDENTIAL_LOCK_STALE_MS = 60_000;
const CREDENTIAL_LOCK_WAIT_MS = 65_000;

/** GitHub tokens can come from the Zeros account on Alpha and Stable against a control plane that
 *  offers them; everywhere else the legacy per-Mac pair is used unchanged. */
export function githubAccountTokensChannelEnabled(current: Channel = channel()): boolean {
  return current === "alpha" || current === "stable";
}
let devRelay: GithubDevCallbackRelay | undefined;
let devHandoff: GithubDevPendingHandoff | undefined;

function githubDevRelay(): GithubDevCallbackRelay {
  return (devRelay ??= new GithubDevCallbackRelay(localDevCallbackStore()));
}

function githubDevHandoff(): GithubDevPendingHandoff {
  return (devHandoff ??= new GithubDevPendingHandoff(githubDevRelay(), callback => {
    void githubAppController().complete(callback).catch(() => {
      tellWindow("github-app-error", { reason: "github_unavailable" }, { open: false });
    });
  }));
}


function sameNonce(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function readPending(): {
  raw: string;
  nonce: string;
  expiresAtMs: number;
  preserveSelectedMethod: boolean;
  ownerSub?: string;
  shared?: SharedGithubTarget;
  accountIntent?: GithubAccountIntent;
} | null {
  const raw = getSecret(PENDING_ACCOUNT);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      typeof parsed.nonce !== "string" ||
      typeof parsed.expiresAtMs !== "number" ||
      !Number.isFinite(parsed.expiresAtMs)
    ) {
      return null;
    }
    return {
      raw,
      nonce: parsed.nonce,
      ...(parsed.shared !== undefined ? { shared: sharedGithubTarget.parse(parsed.shared) } : {}),
      expiresAtMs: parsed.expiresAtMs,
      preserveSelectedMethod: parsed.preserveSelectedMethod === true,
      ...(typeof parsed.ownerSub === "string" ? { ownerSub: parsed.ownerSub } : {}),
      ...(parsed.accountIntent === "connect" || parsed.accountIntent === "reconnect" || parsed.accountIntent === "switch"
        ? { accountIntent: parsed.accountIntent } : {}),
    };
  } catch {
    return null;
  }
}

function consumePending(nonce: string): PendingConsumeResult {
  if (channel() === "dev") return githubDevHandoff().consume(nonce);
  const pending = readPending();
  if (!pending) return { status: "missing" };
  if (pending.expiresAtMs <= Date.now()) {
    replaceSecretIfUnchanged(PENDING_ACCOUNT, pending.raw, null);
    return { status: "expired" };
  }
  if (!sameNonce(pending.nonce, nonce)) return { status: "mismatch" };
  return replaceSecretIfUnchanged(PENDING_ACCOUNT, pending.raw, null)
    ? { status: "consumed", preserveSelectedMethod: pending.preserveSelectedMethod, ownerSub: pending.ownerSub, ...(pending.shared ? { shared: pending.shared } : {}),
        ...(pending.accountIntent ? { accountIntent: pending.accountIntent } : {}) }
    : { status: "missing" };
}

function discardPending(nonce: string): void {
  if (channel() === "dev") { devHandoff?.discard(nonce); return; }
  const pending = readPending();
  if (pending && sameNonce(pending.nonce, nonce)) {
    replaceSecretIfUnchanged(PENDING_ACCOUNT, pending.raw, null);
  }
}

function clearPending(): void {
  if (channel() === "dev") { devHandoff?.clear(); return; }
  const pending = readPending();
  if (pending) {
    replaceSecretIfUnchanged(PENDING_ACCOUNT, pending.raw, null);
  }
}

async function withCredentialLock<T>(operation: () => Promise<T>): Promise<T> {
  const lockPath = `${secretsFilePath()}.github-app-refresh.lock`;
  try {
    return await withCrossProcessFileLock(lockPath, operation, {
      staleAfterMs: CREDENTIAL_LOCK_STALE_MS,
      waitTimeoutMs: CREDENTIAL_LOCK_WAIT_MS,
    });
  } catch (error) {
    // Only the acquisition timeout is ours to reword — the operation's own
    // failures must reach the caller unchanged. Without this the UI showed the
    // lock's filename ("Timed out waiting for lock …github-app-refresh.lock").
    if (error instanceof CrossProcessLockTimeoutError) {
      throw new GithubAppFlowError(
        "Another Zeros window is still finishing a GitHub refresh. Try again in a moment.",
        "github_unavailable",
        false,
        { cause: error },
      );
    }
    throw error;
  }
}

let refreshTimer: ReturnType<typeof setTimeout> | null = null;
let scheduleGeneration = 0;

const credentialChangeListeners = new Set<() => void>();
/** Main-only: the GitHub App connection was connected, rotated, switched or removed. */
export function onGithubAppCredentialChanged(listener: () => void): () => void {
  credentialChangeListeners.add(listener);
  return () => credentialChangeListeners.delete(listener);
}
function notifyCredentialChanged(): void {
  for (const listener of credentialChangeListeners) {
    try { listener(); } catch { console.warn("[github] credential-change listener failed"); }
  }
}

async function afterCredentialChange(
  _credential: GithubAppCredential | null,
): Promise<void> {
  notifyCredentialChanged();
  await pushGithubCredentialToEngine();
  emitEvent("github-credential-store-changed", {});
  void scheduleGithubAppRefresh();
}

let controller: GithubAppController | null = null;
let appClient: GithubAppClient | null = null;

function adoptRecord(value: unknown): GithubAdoptAttempts | null {
  if (!value || typeof value !== "object") return null;
  const { firstMs, count, days } = value as Record<string, unknown>;
  if (typeof firstMs !== "number" || firstMs <= 0 || !Number.isInteger(count) || (count as number) < 1 || !Array.isArray(days) ||
    days.length > 31 || !days.every((day) => Number.isInteger(day) && day >= 0)) return null;
  return { firstMs, count: count as number, days: days as number[] };
}

function readAdoptAttempts(values: Record<string, string | null>): Record<string, GithubAdoptAttempts> {
  try {
    const parsed = JSON.parse(values[ADOPT_ATTEMPTS_ACCOUNT] ?? "null") as { version?: unknown; attempts?: unknown } | null;
    if (parsed?.version !== 2 || !parsed.attempts || typeof parsed.attempts !== "object") return {};
    return Object.fromEntries(Object.entries(parsed.attempts as Record<string, unknown>).flatMap(([key, value]) => {
      const record = /^[a-f0-9]{64}$/.test(key) ? adoptRecord(value) : null;
      return record ? [[key, record] as const] : [];
    }));
  } catch {
    return {};
  }
}

const adoptAttempts = {
  get(key: string): GithubAdoptAttempts | null {
    return readAdoptAttempts({ [ADOPT_ATTEMPTS_ACCOUNT]: getSecret(ADOPT_ATTEMPTS_ACCOUNT) })[key] ?? null;
  },
  set(key: string, record: GithubAdoptAttempts | null): void {
    updateSecretValues([ADOPT_ATTEMPTS_ACCOUNT], values => {
      const attempts = readAdoptAttempts(values);
      delete attempts[key];
      if (record !== null) attempts[key] = record;
      const kept = Object.entries(attempts).slice(-MAX_ADOPT_ATTEMPTS);
      return { [ADOPT_ATTEMPTS_ACCOUNT]: kept.length ? JSON.stringify({ version: 2, attempts: Object.fromEntries(kept) }) : null };
    });
  },
};

/** The account connection as last read for one Zeros account; memory only. */
let accountView: {
  owner: string;
  supported: boolean;
  checkedAtMs: number;
  connection?: GithubAccountConnection;
  /** The latest read failed; `connection` is the last confirmed answer. */
  unreachable?: boolean;
  status?: GithubAccountStatus;
} | null = null;
let accountSlotFill: { owner: string; atMs: number } | null = null;

function recordAccountStatus(owner: string, status: GithubAccountStatus): void {
  if (accountView?.owner !== owner) accountView = { owner, supported: true, checkedAtMs: 0 };
  const before = summarizeAccountView(accountView);
  accountView.status = status;
  // Settings reads the connection beside the method summaries, so a renewal's verdict arrives as a change.
  if (!sameSummary(before, summarizeAccountView(accountView))) emitEvent("github-credential-store-changed", {});
}

/** Construct only when the integration is used. A malformed development env
 * override should fail the connect action clearly, not crash Electron while
 * its command modules are being imported during app startup. */
function githubAppController(): GithubAppController {
  if (controller) return controller;
  let client: GithubAppClient;
  try {
    client = new GithubAppClient({
      fetch: controlPlaneFetch,
      baseUrl: controlPlaneBaseUrl(),
      allowInsecureLoopback: IS_DEV,
    });
    appClient = client;
  } catch (error) {
    // A bad ZEROS_CONTROL_PLANE_URL / baked origin is a configuration fault, not
    // a GitHub fault. Report it as "not configured" so Settings shows the same
    // actionable copy as a control plane without the GitHub routes, and keep the
    // validator's own sentence — it names the problem and holds no secret.
    throw new GithubAppFlowError(
      `${error instanceof Error ? error.message : "The Zeros control-plane URL is unusable"}.`,
      "not_configured",
      false,
      { cause: error },
    );
  }
  controller = new GithubAppController({
    ...(hostedDevGithubReferencesEnabled()?{devReference:{
      exchange:(token:string,nonce:string)=>client.exchangeDevReference(token,nonce),save:saveDevGithubReference,
      async disconnect(){
        const session=await getValidSessionForMain(),reference=await readDevGithubReference();
        if(session&&reference)await client.removeDevReference(session.accessToken,reference.reference.bindingId,'local');
        await clearDevGithubReference();await afterCredentialChange(null);return true;
      },
    }}:{}),
    client,
    credentialStore: {
      async get() {
        const credential = await githubCredentialStore.get("github-app");
        return credential?.method === "github-app" ? credential : null;
      },
      set: async (method, credential) => {
        // A connection for another account is parked, never overwritten.
        if (credential.method === "github-app" && credential.ownerSub) {
          selectGithubAppConnection({ update: updateSecretValues }, credential.ownerSub);
        }
        return githubCredentialStore.set(method, credential);
      },
      clear: (method) => githubCredentialStore.clear(method),
      getSelectedMethod: () => githubCredentialStore.getSelectedMethod(),
      setSelectedMethod: (method) =>
        githubCredentialStore.setSelectedMethod(method),
    },
    compareAndSetCredential: replaceGithubAppCredentialIfCurrent,
    getSession: async () => {
      const session = await getValidSessionForMain();
      return session
        ? {
            accessToken: session.accessToken,
            // Controller field name is serialized compatibility; its value is
            // the stable Zeros account UUID.
            sub: session.accountId,
          }
        : null;
    },
    savePending(input) {
      if (channel() === "dev") { githubDevHandoff().save(input); return; }
      setSecret(PENDING_ACCOUNT, JSON.stringify(input));
    },
    consumePending(nonce) {
      const pending = consumePending(nonce);
      // Back from the browser: the window shows how it went. A link nobody waited for opens none.
      if (pending.status === "consumed" || pending.status === "expired") showMainWindow();
      return pending;
    },
    discardPending,
    clearPending,
    openExternal: async (url) => {
      const { openDesktopAuthBrowser } = await import("./deep-link");
      await openDesktopAuthBrowser(url);
    },
    randomNonce: () => randomBytes(32).toString("base64url"),
    withCredentialLock,
    afterCredentialChange,
    afterTransientRefreshFailure: (retryAfterMs) =>
      scheduleGithubAppRefresh(retryAfterMs),
    emitConnected(payload) {
      tellWindow("github-app-connected", payload, { open: false });
    },
    emitError(reason: GithubAppConnectionErrorReason) {
      tellWindow("github-app-error", { reason }, { open: false });
    },
    onAccountStatus: recordAccountStatus,
    adoptAttempts,
  });
  return controller;
}

type AccountConnectionRead = GithubAccountConnection | "unsupported" | "unreachable";
let accountRead: { owner: string; promise: Promise<AccountConnectionRead> } | null = null;

/** Never reaches the network when the channel gate is off. `recheck` asks even within the unsupported window. */
async function readAccountConnection(recheck = false): Promise<AccountConnectionRead> {
  if (!githubAccountTokensChannelEnabled() || hostedDevGithubReferencesEnabled()) return "unsupported";
  const session = await getValidSessionForMain();
  if (!session) return "unsupported";
  const owner = session.accountId;
  if (!recheck && accountView?.owner === owner && !accountView.supported &&
    Date.now() - accountView.checkedAtMs < ACCOUNT_UNSUPPORTED_RECHECK_MS) {
    return "unsupported";
  }
  if (accountRead?.owner === owner) return accountRead.promise;
  try {
    githubAppController();
  } catch {
    // An unusable control-plane URL already fails Connect clearly; Settings keeps the legacy view.
    return "unsupported";
  }
  const promise = appClient!.accountConnection(session.accessToken).then(
    (connection): AccountConnectionRead => {
      const previous = accountView?.owner === owner ? accountView.status : undefined;
      // A connected answer supersedes a reconnect verdict from an earlier token request: the account was
      // reconnected elsewhere. A token failure on this Mac (`unavailable`) is its own evidence and stays.
      const status = connection.connected && (previous === "reconnect-required" || previous === "not-connected") ? undefined : previous;
      accountView = {
        owner, supported: connection.enabled, checkedAtMs: Date.now(), connection,
        ...(status ? { status } : {}),
      };
      return connection.enabled ? connection : "unsupported";
    },
    (error: unknown): AccountConnectionRead => {
      if (githubAccountErrorKind(error) !== "unsupported") {
        if (accountView?.owner === owner) accountView.unreachable = true;
        return "unreachable";
      }
      accountView = { owner, supported: false, checkedAtMs: Date.now() };
      return "unsupported";
    },
  );
  accountRead = { owner, promise };
  try {
    return await promise;
  } finally {
    if (accountRead?.promise === promise) accountRead = null;
  }
}

function summarizeAccountView(view: NonNullable<typeof accountView> | null): GithubAccountConnectionSummary | undefined {
  if (!view?.supported) return undefined;
  const known = view.connection;
  const login = known?.login ? { login: known.login } : {};
  if (view.status === "reconnect-required" || (known && endedForKnownUser(known))) return { state: "reconnect-required", ...login };
  if (view.unreachable || view.status === "unavailable") return { state: "unavailable", ...login };
  return known?.connected ? { state: "connected", ...login } : { state: "not-connected" };
}

function sameSummary(a: GithubAccountConnectionSummary | undefined, b: GithubAccountConnectionSummary | undefined): boolean {
  return a?.state === b?.state && a?.login === b?.login;
}

/**
 * Settings' view of the account connection; undefined wherever the legacy flow applies. Answers from the last
 * confirmed read for this account while it reads the connection again, so Settings never waits on it twice.
 * `recheck`, when Settings comes back to the front: the connection may have changed on another device, so this
 * waits for one new answer.
 */
export async function githubAccountConnectionSummary(
  { recheck = false }: { recheck?: boolean } = {},
): Promise<GithubAccountConnectionSummary | undefined> {
  if (!githubAccountTokensChannelEnabled() || hostedDevGithubReferencesEnabled()) return undefined;
  const owner = getProductAccountIdForMain();
  const held = !recheck && owner && accountView?.owner === owner && accountView.supported && accountView.connection ? accountView : null;
  let summary: GithubAccountConnectionSummary | undefined;
  if (held) {
    summary = summarizeAccountView(held);
    if (Date.now() - held.checkedAtMs >= ACCOUNT_SUMMARY_FRESH_MS) {
      void readAccountConnection().then(() => {
        const next = accountView?.owner === owner ? summarizeAccountView(accountView) : undefined;
        if (!sameSummary(summary, next)) emitEvent("github-credential-store-changed", {});
        if (next?.state === "connected") void fillSelectedAccountSlot(owner!);
      });
    }
  } else {
    if (await readAccountConnection(recheck) === "unsupported") return undefined;
    const current = getProductAccountIdForMain();
    summary = current === owner && accountView?.owner === current ? summarizeAccountView(accountView) : undefined;
  }
  if (summary?.state === "connected" && owner) void fillSelectedAccountSlot(owner);
  return summary;
}

/** Fetch the account's token when this Mac selected the App but holds none, e.g. after a reconnect elsewhere. */
async function fillSelectedAccountSlot(owner: string): Promise<void> {
  if (accountSlotFill?.owner === owner && Date.now() - accountSlotFill.atMs < ACCOUNT_SLOT_FILL_MIN_MS) return;
  if (await githubCredentialStore.getSelectedMethod() !== "github-app" || await githubCredentialStore.get("github-app")) return;
  if (getProductAccountIdForMain() !== owner) return;
  accountSlotFill = { owner, atMs: Date.now() };
  await syncGithubAccountConnection();
}

/** Which intent a browser connection carries, or none for the legacy flow. */
async function accountIntentFor(switchAccount: boolean): Promise<GithubAccountIntent | undefined> {
  const read = await readAccountConnection();
  if (read === "unsupported") return undefined;
  const view = accountView?.owner === getProductAccountIdForMain() ? accountView : null;
  if (read === "unreachable" && !view?.supported) return undefined;
  if (switchAccount) return "switch";
  const known = read === "unreachable" ? view?.connection : read;
  // `reconnect` makes the control plane hold the browser to the same GitHub user.
  return known?.connected || (known && endedForKnownUser(known)) || view?.status === "reconnect-required" ? "reconnect" : "connect";
}

function endedForKnownUser(connection: GithubAccountConnection): boolean {
  return !connection.connected && (connection.reason === "expired" || connection.reason === "revoked");
}

/** Settings' "Use on this Mac": the account connection's token for an empty slot. Null in the legacy flow. */
export async function useGithubAccountConnection(): Promise<GithubAppCredential | null> {
  if (await readAccountConnection() === "unsupported") return null;
  return githubAppController().useAccountConnection();
}

let accountSync: { owner: string | null; promise: Promise<void> } | null = null;
let accountSyncTimer: ReturnType<typeof setTimeout> | null = null;
let accountSyncFailures = 0;

function retryAccountSync(): void {
  if (accountSyncTimer) clearTimeout(accountSyncTimer);
  const delay = Math.min(ACCOUNT_SYNC_RETRY_MIN_MS * 2 ** accountSyncFailures, ACCOUNT_SYNC_RETRY_MAX_MS);
  accountSyncFailures += 1;
  accountSyncTimer = setTimeout(() => {
    accountSyncTimer = null;
    void syncGithubAccountConnection();
  }, delay);
  accountSyncTimer.unref?.();
}

/**
 * At launch and after an account switch: move this account's legacy pair to its account connection, then fetch
 * the account's token where this Mac uses the App (or has never chosen a method). Runs in the background; with
 * the channel gate off or a control plane without the feature it does nothing.
 */
export function syncGithubAccountConnection(): Promise<void> {
  if (!githubAccountTokensChannelEnabled()) return Promise.resolve();
  if (accountSyncTimer) {
    clearTimeout(accountSyncTimer);
    accountSyncTimer = null;
  }
  const owner = getProductAccountIdForMain();
  if (accountSync?.owner === owner) return accountSync.promise;
  // A switch during a sync runs again for the new account once the earlier one settles.
  const promise: Promise<void> = (accountSync?.promise ?? Promise.resolve()).then(runAccountSync).catch((error: unknown) => {
    console.warn(`[github] account connection sync deferred: ${error instanceof Error ? error.message : String(error)}`);
    retryAccountSync();
  }).finally(() => {
    if (accountSync?.promise === promise) accountSync = null;
  });
  accountSync = { owner, promise };
  return promise;
}

export function resetGithubAccountConnectionForTests(): void {
  accountView = null;
  accountRead = null;
  accountSync = null;
  accountSlotFill = null;
  accountSyncFailures = 0;
  if (accountSyncTimer) clearTimeout(accountSyncTimer);
  accountSyncTimer = null;
}

async function runAccountSync(): Promise<void> {
  const owner = getProductAccountIdForMain();
  const read = await readAccountConnection();
  if (read === "unsupported") return;
  if (read === "unreachable") {
    retryAccountSync();
    return;
  }
  const ctl = githubAppController();
  const adopted = await ctl.adoptLegacyConnection();
  // Before account connections, a working CLI was the default even on Macs
  // that never saved auth_method. Only an unused Mac can adopt automatically.
  const unclaimed = () => getProductAccountIdForMain() === owner &&
    githubAuthMethodUnset() && !githubCredentialStore.isExplicitlyDisconnected();
  const connected = read.connected || adopted === "adopted" || adopted === "discarded";
  const selected = await githubCredentialStore.getSelectedMethod();
  const firstUse = connected && unclaimed() &&
    await readGhCliCredential({ requireAnswer: true }).then(cli => !cli, () => false) && unclaimed();
  if (connected && (firstUse || selected === "github-app") && getProductAccountIdForMain() === owner) {
    const credential = await ctl.useAccountConnection();
    if (credential && firstUse && unclaimed()) {
      await githubCredentialStore.setSelectedMethod("github-app").catch((error: unknown) => {
        console.warn(`[github] kept this Mac's method: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
  }
  await pushGithubCredentialToEngine();
  emitEvent("github-credential-store-changed", {});
  await scheduleGithubAppRefresh();
  // Only a sync that finished resets the backoff; a pending adopt asks again later on the same schedule.
  if (adopted === "pending") retryAccountSync();
  else accountSyncFailures = 0;
}

export async function beginGithubAppConnection(
  installFlow: boolean,
  forceInstall = false,
  preserveSelectedMethod = false,
  shared?: SharedGithubTarget,
  account: { switchAccount?: boolean; personalCloud?: boolean } = {},
): Promise<GithubAppFlowKind | null> {
  // Only Personal's Cloud App row is the account connection. Another organization keeps its own row, which only the
  // per-Mac shared exchange fills, so its browser connection carries no intent.
  const accountConnection = githubAccountTokensChannelEnabled() && (!shared || account.personalCloud === true);
  return githubAppController().begin({
    scheme: schemeForChannel(channel()),
    installFlow,
    forceInstall,
    preserveSelectedMethod,
    ...(shared ? { shared } : {}),
    ...(accountConnection ? { accountIntent: () => accountIntentFor(account.switchAccount === true) } : {}),
  });
}

export function cancelGithubAppConnection(): boolean {
  // Route through the controller so an in-flight begin() observes the cancel:
  // it reaches the control plane before persisting anything, so clearing state
  // alone would let it open the browser and stay redeemable after the user
  // cancelled. Cancellation must still work when a development control-plane URL
  // is misconfigured, so fall back to the local cleanup the controller would
  // have done — there can be no in-flight begin() if constructing it throws.
  try {
    return githubAppController().cancel();
  } catch {
    clearPending();
    return true;
  }
}

/** Called directly by the trusted deep-link router. Raw URLs and tokens never
 *  cross the renderer event bus. */
export function relayGithubAppCallback(input: {
  nonce: string | null;
  error?: string | null;
}): boolean {
  return channel() === "dev" && githubDevRelay().deliver(input);
}

export async function completeGithubAppConnection(input: {
  nonce: string | null;
  error?: string | null;
}): Promise<void> {
  if (relayGithubAppCallback(input)) return;
  await githubAppController().complete(input);
}

export async function refreshGithubAppCredential(
  input: {
    force?: boolean;
    rejectedAccessToken?: string;
  } = {},
): Promise<GithubAppCredential | null> {
  return githubAppController().refresh(input);
}

export async function recheckGithubAppInstallations(): Promise<GithubAppCredential | null> {
  return githubAppController().refreshInstallations();
}

export async function disconnectGithubApp(owner?: string, scope: "this-mac" | "everywhere" = "this-mac"): Promise<boolean> {
  const removed = await githubAppController().disconnect(owner, scope);
  if (removed) {
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = null;
  }
  return removed;
}

/** Schedule proactive T−60 s rotation. Long (6-month) delays are stepped
 *  through Node's maximum timer interval; transient failures retry quietly. */
export async function scheduleGithubAppRefresh(
  retryAfterMs?: number,
): Promise<void> {
  const generation = ++scheduleGeneration;
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = null;
  const stored = await githubCredentialStore.get("github-app");
  const credential = stored?.method === "github-app" ? stored : null;
  if (
    generation !== scheduleGeneration ||
    !credential ||
    (retryAfterMs === undefined && !credential.expiresAtMs)
  ) {
    return;
  }
  const session = getSessionUserForMain();
  const accountId = getProductAccountIdForMain();
  if (
    generation !== scheduleGeneration ||
    !session ||
    !accountId ||
    !credential.ownerSub ||
    credential.ownerSub !== accountId
  ) {
    return;
  }
  const ahead = credential.source === "account" ? GITHUB_ACCOUNT_REFRESH_AHEAD_MS : 60_000;
  let held = 0;
  if (credential.source === "account") {
    try {
      held = githubAppController().accountRenewalHeldMs(credential);
    } catch {
      // The timer's own refresh reports an unusable control-plane URL.
    }
  }
  const untilRefresh =
    retryAfterMs ??
    Math.max(1_000, held, credential.expiresAtMs! - Date.now() - ahead);
  const delay = Math.min(untilRefresh, MAX_TIMER_MS);
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    // Constructing the controller validates the control-plane URL and can
    // throw. Inside a timer callback that would be an uncaught exception in the
    // main process, so the whole call — not just the promise — is guarded.
    try {
      void githubAppController()
        .refresh()
        .then(
          () => scheduleGithubAppRefresh(),
          (error: unknown) =>
            // Re-arm on the SAME schedule the controller just asked for. This
            // handler used to hardcode 30 s, which quietly overrode the longer
            // backoff a durable failure earns and put the retry storm back.
            scheduleGithubAppRefresh(
              error instanceof GithubAppFlowError && error.retryAfterMs !== undefined
                ? error.retryAfterMs
                : refreshRetryDelayMs(
                    error instanceof GithubAppFlowError
                      ? error.reason
                      : "github_unavailable",
                  ),
            ),
        );
    } catch (error) {
      console.error("[Zeros] GitHub App refresh could not start:", error);
    }
  }, delay);
  refreshTimer.unref?.();
}

/** After an account switch, put the active account's GitHub App connection in
 * use and park the previous account's, serialized with refresh rotation. */
export async function selectGithubAppConnectionForActiveAccount(): Promise<void> {
  await withCredentialLock(async () => {
    selectGithubAppConnection({ update: updateSecretValues }, getProductAccountIdForMain());
  });
}

/** Boot hook. It never blocks engine startup on network; expired credentials
 *  are filtered from the initial courier and the scheduler refreshes shortly. */
export async function initializeGithubAppFlow(): Promise<void> {
  // The session-change hook only sees switches made while the app runs. A slot
  // left by an account active at an earlier launch (or a pre-WorkOS owner id)
  // would otherwise stay unusable until the user reconnects by hand.
  await selectGithubAppConnectionForActiveAccount().catch((error) => {
    console.warn(`[github] account connection unavailable: ${(error as Error).message}`);
  });
  await scheduleGithubAppRefresh();
  void syncGithubAccountConnection();
}

/** Shared dev worktrees receive safeStorage changes through fs.watch. */
export async function handleSharedGithubCredentialChange(): Promise<void> {
  notifyCredentialChanged();
  emitEvent("github-credential-store-changed", {});
  await pushGithubCredentialToEngine();
  await scheduleGithubAppRefresh();
}

/** Normal sign-in plus the exact backend/generation restores the separate slot.
 * No shared legacy safeStorage pair is read or advanced in reference mode. */
export async function restoreDevGithubBinding(organizationId:string){
  const session=await getValidSessionForMain();if(!session||!hostedDevGithubReferencesEnabled())throw new Error('Sign in to Zeros to restore Dev GitHub');
  const existing=await readDevGithubReference();if(existing)return existing.reference.bindingId;
  const client=new GithubAppClient({baseUrl:controlPlaneBaseUrl(),fetch:controlPlaneFetch});
  const result=await client.restoreDevReference(session.accessToken,organizationId);
  const current=await getValidSessionForMain();if(current?.sub!==session.sub||current?.accountId!==session.accountId)throw new Error('Your account changed');
  await saveDevGithubReference(result);return result.reference.bindingId;
}
