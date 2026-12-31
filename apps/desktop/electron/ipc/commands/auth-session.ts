// Main-process-owned desktop authentication session. The persisted account
// name remains `auth-session:tokens` for compatibility; it holds the WorkOS
// session, internal account, client kind and session identity without exposing
// refresh material to renderer IPC.

import { emitEvent } from "../events";
import type { CommandHandler } from "../router";
import { IS_LOCAL_DEVELOPMENT } from "../../runtime-mode";
import {
  deleteSecret,
  forgetSecretDamage,
  getSecret,
  replaceSecretIfUnchanged,
  savedSecretLost,
  SecretStoreReadError,
  secretsFilePath,
  setSecret,
  updateSecretValues,
} from "../../secret-store";
import { withCrossProcessFileLock } from "../../cross-process-lock";
import {
  mergeWorkOSRefresh,
  parseParkedSessions,
  parseStoredTokenSnapshot,
  serializeParkedSessions,
  type StoredTokens,
  type StoredTokenSnapshot,
  type WorkOSRefreshMerge,
  type WorkOSStoredTokens,
} from "../../auth-session-record";
import type { WorkOSDesktopSession } from "../../workos-desktop-client";
import { workOSDesktopClientForMain } from "../../workos-desktop-runtime";
import { requestWorkOSDesktopRevocation } from "../../workos-desktop-revocation";
import { controlPlaneFetch } from "../../control-plane-fetch";
import { logSignedOut, noteSignedIn } from "../../auth-signed-out-log";
import { holdQuitFor } from "../../quit-barrier";

const TOKENS_KEY = "auth-session:tokens";
// Other signed-in WorkOS accounts. The active account stays in TOKENS_KEY, so
// older builds and sibling Dev worktrees keep reading one session.
const PARKED_KEY = "auth-session:parked";
/** Signed-in accounts per device, the active one included. */
export const MAX_SIGNED_IN_ACCOUNTS = 12;
const REFRESH_SKEW_MS = 60_000;
const SESSION_LOCK_OPTIONS = { staleAfterMs: 60_000, waitTimeoutMs: 65_000 };

/** Park times order accounts by recent use, so they never tie. */
function nextParkedAt(parked: ReadonlyMap<string, { parkedAt: number }>): number {
  let latest = 0;
  for (const entry of parked.values()) latest = Math.max(latest, entry.parkedAt);
  return Math.max(Date.now(), latest + 1);
}

/** The active and parked entries. One this device can no longer decrypt (for
 * example after a Keychain reset) reads as absent, as `getSecret` does. */
function readSessionEntries(): Record<string, string | null> {
  return { [TOKENS_KEY]: getSecret(TOKENS_KEY), [PARKED_KEY]: getSecret(PARKED_KEY) };
}

/** Write the active and parked entries in one transaction. An undecryptable
 * entry would block that transaction forever; it is unrecoverable, so it is
 * replaced entry by entry, as the single-session install always did. */
function updateSessionEntries(
  update: (values: Record<string, string | null>) => Record<string, string | null>,
): void {
  try {
    updateSecretValues([TOKENS_KEY, PARKED_KEY], update);
  } catch (error) {
    if (!(error instanceof SecretStoreReadError)) throw error;
    const next = update(readSessionEntries());
    for (const key of [TOKENS_KEY, PARKED_KEY]) {
      const value = next[key] ?? null;
      if (value === null) deleteSecret(key);
      else setSecret(key, value);
    }
  }
}

let lossAnnounced = false;
/** Whether the active session is gone because its file or its entry was
 * damaged. A session read since then ends that, so a later sign-out is only a
 * sign-out. */
function savedSignInLost(signedIn: boolean): boolean {
  if (signedIn) {
    forgetSecretDamage();
    lossAnnounced = false;
    return false;
  }
  return savedSecretLost(TOKENS_KEY);
}

/** Damage found while the app runs ends the session without a sign-out, so
 * the window is told once, as for any other session change. */
function announceLostSignIn(): void {
  if (lossAnnounced || !savedSignInLost(false)) return;
  lossAnnounced = true;
  confirmIdentity(null);
}

/** Serializes refresh rotation with every write that moves a session. */
function sessionLockPath(): string {
  return `${secretsFilePath()}.auth-session-refresh.lock`;
}

export interface MainAuthSession {
  accessToken: string;
  sub: string;
  email: string;
  name: string | null;
  provider: "workos";
  accountId: string;
  sessionId: string;
  clientKind: "desktop";
  authenticationMethod: string | null;
}

type AuthSessionChangeListener = () => void | Promise<void>;
const sessionChangeListeners = new Set<AuthSessionChangeListener>();

type RetiredSession = Pick<MainAuthSession, "accountId" | "sessionId">;
const sessionRetirementListeners = new Set<(session: RetiredSession) => void | Promise<void>>();
const pendingRetirements = new Set<Promise<void>>();
export function onMainAuthSessionRetired(listener: (session: RetiredSession) => void | Promise<void>): () => void {
  sessionRetirementListeners.add(listener);
  return () => sessionRetirementListeners.delete(listener);
}

function notifySessionRetired(session: RetiredSession): void {
  const retired = { accountId: session.accountId, sessionId: session.sessionId };
  for (const listener of sessionRetirementListeners) {
    try {
      const pending = Promise.resolve(listener(retired)).catch(() => console.warn("[auth] session-retirement listener failed"))
        .finally(() => { pendingRetirements.delete(pending); });
      pendingRetirements.add(pending);
    } catch { console.warn("[auth] session-retirement listener failed"); }
  }
}

/** `signedOut`: a person signed this account out here. `held`: somebody signed in here, and these accounts are signed in now. */
export type AccountsLeft = { signedOut: string } | { held: readonly string[] };
const accountsLeftListeners = new Set<(left: AccountsLeft) => void>();
/** Only what a person did here. A sign-in that ran out, or that was ended from elsewhere, only retires its session. */
export function onMainAccountsLeft(listener: (left: AccountsLeft) => void): () => void {
  accountsLeftListeners.add(listener);
  return () => { accountsLeftListeners.delete(listener); };
}

function notifyAccountsLeft(signedOut?: string): void {
  try {
    const held = listSignedInAccountsForMain().map(({ accountId }) => accountId);
    // It signed in anew while its sign-out was under way.
    if (signedOut !== undefined && held.includes(signedOut)) return;
    for (const listener of accountsLeftListeners) listener(signedOut === undefined ? { held } : { signedOut });
  } catch { console.warn("[auth] accounts-left listener failed"); }
}

async function drainSessionRetirementsForQuit(): Promise<void> {
  if (!pendingRetirements.size) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      (async () => { while (pendingRetirements.size) await Promise.all([...pendingRetirements]); })(),
      new Promise<void>(resolve => { timer = setTimeout(resolve, 1_500); }),
    ]);
  } finally { clearTimeout(timer); }
}

export type SessionIdentity = Pick<MainAuthSession, "accountId" | "sessionId"> | null;
type IdentityListener = (identity: SessionIdentity, previous: SessionIdentity | undefined) => void;
const identityListeners = new Set<IdentityListener>();
let confirmed: SessionIdentity | undefined;
let unreadable = false;
let retry: ReturnType<typeof setTimeout> | undefined;
const FIRST_RETRY_MS = 1_000;
const MAX_RETRY_MS = 60_000;
let retryDelay = FIRST_RETRY_MS;

// Permission repairs need not produce a file event. Only a cold start needs
// its own retry. Once bound, normal reads (including focus) resume observation.
function retryStartupRead(): void {
  if (retry || confirmed !== undefined || !identityListeners.size || !unreadable) return;
  retry = setTimeout(() => {
    retry = undefined;
    retryDelay = Math.min(retryDelay * 2, MAX_RETRY_MS);
    tryGetSessionUserForMain();
  }, retryDelay);
  retry.unref?.();
}

/** For launch wiring only. Authorization always reads the store. */
export function initialMainAuthIdentity(): SessionIdentity | undefined {
  if (confirmed === undefined && !unreadable) tryGetSessionUserForMain();
  return confirmed;
}

export function mainAuthUnreadable(): boolean { return unreadable; }

export function onMainAuthIdentityChanged(listener: IdentityListener): () => void {
  identityListeners.add(listener);
  retryStartupRead();
  return () => {
    identityListeners.delete(listener);
    if (!identityListeners.size) {
      clearTimeout(retry);
      retry = undefined;
    }
  };
}

/** Only a change of account retires the engine's organization agents. */
export function onMainAuthAccountChanged(listener: () => void): () => void {
  return onMainAuthIdentityChanged((next, previous) => {
    if (previous !== undefined && previous?.accountId !== next?.accountId) listener();
  });
}

function confirmIdentity(user: SessionIdentity): void {
  const previous = confirmed;
  const recovering = unreadable;
  unreadable = false;
  clearTimeout(retry);
  retry = undefined;
  retryDelay = FIRST_RETRY_MS;
  // Never retain or dispatch the tokens that can accompany a store read.
  const next = user && { accountId: user.accountId, sessionId: user.sessionId };
  confirmed = next;
  if (previous === undefined && !recovering) return;
  const sameSession = previous !== undefined && previous?.accountId === next?.accountId && previous?.sessionId === next?.sessionId;
  // The window's first read may have failed after main already knew the session.
  if (recovering || !sameSession) emitEvent("auth-store-changed", {});
  if (sameSession) return;
  for (const listener of identityListeners) {
    try { listener(next, previous); }
    catch { console.warn("[auth] identity listener failed"); }
  }
  for (const listener of sessionChangeListeners) {
    try {
      void Promise.resolve(listener()).catch((error) => {
        console.warn(
          `[auth] session-change listener failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      });
    } catch (error) {
      console.warn(
        `[auth] session-change listener failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}

/** Main-only lifecycle hook. Renderer code cannot register listeners here. */
export function onMainAuthSessionChanged(
  listener: AuthSessionChangeListener,
): () => void {
  sessionChangeListeners.add(listener);
  return () => sessionChangeListeners.delete(listener);
}

/** Read the active session. A record no WorkOS sign-in wrote, such as one
 * an earlier provider left behind, reads as signed out. */
function readTokenSnapshot(): StoredTokenSnapshot | null {
  return parseStoredTokenSnapshot(getSecret(TOKENS_KEY));
}

function readTokens(): StoredTokens | null {
  let tokens: StoredTokens | null;
  try {
    tokens = readTokenSnapshot()?.tokens ?? null;
  } catch (error) {
    if (error instanceof SecretStoreReadError) {
      unreadable = true;
      retryStartupRead();
    }
    throw error;
  }
  if (unreadable || confirmed === undefined) confirmIdentity(tokens);
  return tokens;
}

/** WorkOS install accepts only a session already verified in Electron main and
 * enriched by authenticated `/v1/me`. It is intentionally not an IPC command.
 * Another account's active session is parked, not replaced. */
export async function persistWorkOSSession(
  input: WorkOSDesktopSession & { accountId: string },
): Promise<void> {
  if (
    !input.accessToken ||
    !input.refreshToken ||
    !input.providerSubject ||
    !input.sessionId ||
    !input.email ||
    !input.accountId ||
    input.clientKind !== "desktop"
  ) {
    throw new Error("persistWorkOSSession: missing required field");
  }
  const next: WorkOSStoredTokens = {
    provider: "workos",
    accessToken: input.accessToken,
    refreshToken: input.refreshToken,
    expiresAt: input.expiresAt,
    sub: input.providerSubject,
    email: input.email,
    name: input.name,
    accountId: input.accountId,
    sessionId: input.sessionId,
    clientKind: "desktop",
    authenticationMethod: input.authenticationMethod,
  };
  const retired: WorkOSStoredTokens[] = [];
  await withCrossProcessFileLock(sessionLockPath(), async () => {
    updateSessionEntries((values) => {
      // The fallback for an undecryptable entry may run this a second time.
      retired.length = 0;
      const active = parseStoredTokenSnapshot(values[TOKENS_KEY])?.tokens;
      const parked = parseParkedSessions(values[PARKED_KEY]);
      const replaced = parked.get(next.accountId);
      if (replaced) retired.push(replaced.tokens);
      parked.delete(next.accountId);
      if (active && active.accountId !== next.accountId) {
        parked.set(active.accountId, { tokens: active, parkedAt: nextParkedAt(parked) });
      } else if (active && active.sessionId !== next.sessionId) {
        // Signing the same account in again leaves no device holding the old session.
        retired.push(active);
      }
      // Keep the most recently used accounts within the device limit.
      const oldest = [...parked.values()].sort((a, b) => b.parkedAt - a.parkedAt)
        .slice(MAX_SIGNED_IN_ACCOUNTS - 1);
      for (const entry of oldest) {
        parked.delete(entry.tokens.accountId);
        retired.push(entry.tokens);
      }
      return {
        [TOKENS_KEY]: JSON.stringify(next),
        [PARKED_KEY]: serializeParkedSessions(parked),
      };
    });
  }, SESSION_LOCK_OPTIONS);
  for (const tokens of retired) {
    if (tokens.accountId !== next.accountId || tokens.sessionId !== next.sessionId) notifySessionRetired(tokens);
  }
  confirmIdentity(next);
  notifyAccountsLeft();
  for (const tokens of retired) void revokeRetiredSession(tokens);
}

/** Best effort: a retired session the device no longer holds is revoked while
 * its bearer is live; otherwise provider policy ends it. */
async function revokeRetiredSession(tokens: WorkOSStoredTokens): Promise<void> {
  if (tokens.expiresAt <= Date.now()) return;
  await requestWorkOSDesktopRevocation("current", tokens.accessToken, controlPlaneFetch).catch(() => false);
}

type RefreshOutcome =
  | { status: "ok"; tokens: StoredTokens }
  | { status: "terminal"; expectedRaw?: string; refused?: { code: string; status?: number } }
  | { status: "transient" };

function latestAfterLostCommit(
  successStatus: "ok" | "transient",
): RefreshOutcome {
  const latest = readTokens();
  if (!latest) return { status: "terminal" };
  return successStatus === "ok"
    ? { status: "ok", tokens: latest }
    : { status: "transient" };
}

async function refreshTokens(
  snapshot: StoredTokenSnapshot,
): Promise<RefreshOutcome> {
  let providerOutcome;
  try {
    providerOutcome = await workOSDesktopClientForMain().refresh({
      refreshToken: snapshot.tokens.refreshToken,
      expectedSubject: snapshot.tokens.sub,
      expectedSessionId: snapshot.tokens.sessionId,
    });
  } catch (error) {
    console.warn(
      `[auth] WorkOS refresh unavailable (keeping session): ${(error as Error).message}`,
    );
    return { status: "transient" };
  }
  const merged = mergeWorkOSRefresh(snapshot.tokens, providerOutcome);
  if (merged.status === "terminal") {
    return { status: "terminal", expectedRaw: snapshot.raw, ...(providerOutcome.status === "terminal"
      ? { refused: { code: providerOutcome.reason, ...(providerOutcome.httpStatus !== undefined ? { status: providerOutcome.httpStatus } : {}) } } : {}) };
  }

  // Every active response is durably rewritten even when WorkOS returned the
  // same refresh token. A transient post-rotation verification failure writes
  // only the replacement refresh token and withholds the bearer.
  const mustWrite =
    merged.status === "active" || merged.tokens !== snapshot.tokens;
  if (
    mustWrite &&
    !replaceSecretIfUnchanged(
      TOKENS_KEY,
      snapshot.raw,
      JSON.stringify(merged.tokens),
    )
  ) {
    return latestAfterLostCommit(
      merged.status === "active" ? "ok" : "transient",
    );
  }
  if (merged.status === "active") {
    return { status: "ok", tokens: merged.tokens };
  }
  return { status: "transient" };
}

let inFlightRefresh: Promise<RefreshOutcome> | null = null;
/** Set once the app starts quitting: a refresh begun now could rotate the
 * refresh token at the provider and exit before storing the new one. */
let quitting = false;
let quitResumeTimer: ReturnType<typeof setTimeout> | undefined;
const QUIT_REFRESH_BOUND_MS = 10_000;
/** Still running this long after a quit began: that quit was aborted (e.g. Squirrel failed after it started). */
const QUIT_ABORT_RESUME_MS = 30_000;

/** Quit (Cmd-Q, a script's quit, or an update relaunch) waits, bounded, for a
 * refresh in flight to store its rotated refresh token; no new refresh starts. */
export function drainAuthRefreshForQuit(boundMs = QUIT_REFRESH_BOUND_MS, resumeAfterMs = QUIT_ABORT_RESUME_MS): Promise<void> {
  quitting = true;
  clearTimeout(quitResumeTimer);
  quitResumeTimer = setTimeout(resumeAuthAfterAbortedQuit, resumeAfterMs);
  quitResumeTimer.unref?.();
  const flight = inFlightRefresh;
  if (!flight) return Promise.resolve();
  return new Promise<void>(resolve => {
    const bound = setTimeout(resolve, boundMs);
    bound.unref?.();
    void flight.catch(() => undefined).finally(() => { clearTimeout(bound); resolve(); });
  });
}

/** The quit did not happen: refresh normally again, or the session would end at access-token expiry. */
function resumeAuthAfterAbortedQuit(): void { quitting = false; clearTimeout(quitResumeTimer); quitResumeTimer = undefined; }

export function resetAuthQuitForTests(): void { resumeAuthAfterAbortedQuit(); }

// Every quit path (main's before-quit, the updater's install) awaits this; an aborted quit resumes refreshing.
holdQuitFor(async () => {
  await drainAuthRefreshForQuit();
  await drainSessionRetirementsForQuit();
}, resumeAuthAfterAbortedQuit);

/** A stored token is current when it has the refresh skew left and, when asked, outlives `notExpiringBefore`. */
const tokenCurrent = (tokens: StoredTokens, notExpiringBefore = 0) =>
  tokens.expiresAt - Date.now() >= REFRESH_SKEW_MS && tokens.expiresAt > notExpiringBefore;

function refreshOnce(notExpiringBefore = 0): Promise<RefreshOutcome> {
  // Quitting: keep the stored session as it is (transient), and send nothing that could rotate it.
  if (!inFlightRefresh && quitting) return Promise.resolve({ status: "transient" });
  if (!inFlightRefresh) {
    inFlightRefresh = withCrossProcessFileLock(
      sessionLockPath(),
      async (): Promise<RefreshOutcome> => {
        const snapshot = readTokenSnapshot();
        if (!snapshot) return { status: "terminal" };
        if (tokenCurrent(snapshot.tokens, notExpiringBefore)) {
          return { status: "ok", tokens: snapshot.tokens };
        }
        return refreshTokens(snapshot);
      },
      SESSION_LOCK_OPTIONS,
    ).finally(() => {
      inFlightRefresh = null;
    });
  }
  return inFlightRefresh;
}

function toMainSession(value: StoredTokens): MainAuthSession {
  return {
    accessToken: value.accessToken,
    sub: value.sub,
    email: value.email,
    name: value.name,
    provider: value.provider,
    accountId: value.accountId,
    sessionId: value.sessionId,
    clientKind: value.clientKind,
    authenticationMethod: value.authenticationMethod,
  };
}

/** Why the active record reads as signed out (for the one diagnostic line). */
function logStoredSessionAbsent(readError?: unknown): void {
  if (readError !== undefined) { logSignedOut("stored_session_unreadable", { code: "secret_store_unreadable" }); return; }
  let raw: string | null;
  try { raw = getSecret(TOKENS_KEY); } catch { logSignedOut("stored_session_unreadable", { code: "secret_store_unreadable" }); return; }
  if (raw === null) logSignedOut("stored_session_missing");
  else logSignedOut("stored_session_unreadable", { code: "unrecognized_record" });
}

async function getValidSessionFromTokens(
  tokens: StoredTokens | null,
  notExpiringBefore = 0,
): Promise<MainAuthSession | null> {
  if (!tokens) { logStoredSessionAbsent(); return null; }
  if (tokenCurrent(tokens, notExpiringBefore)) {
    noteSignedIn();
    return toMainSession(tokens);
  }
  const outcome = await refreshOnce(notExpiringBefore);
  if (outcome.status === "ok") { noteSignedIn(); return toMainSession(outcome.tokens); }
  if (outcome.status === "terminal") {
    // A refused grant names the provider's code; a record that vanished under the refresh lock is a missing session.
    if (outcome.refused) logSignedOut("refresh_refused", outcome.refused); else logSignedOut("stored_session_missing");
    const removed =
      outcome.expectedRaw !== undefined &&
      replaceSecretIfUnchanged(TOKENS_KEY, outcome.expectedRaw, null);
    if (removed) {
      const retired = parseStoredTokenSnapshot(outcome.expectedRaw!)?.tokens;
      if (retired) notifySessionRetired(retired);
      confirmIdentity(null);
    }
    const latest = readTokens();
    return latest ? toMainSession(latest) : null;
  }
  const latest = readTokens() ?? tokens;
  return latest.expiresAt - Date.now() > 0 ? toMainSession(latest) : null;
}

export async function getValidSessionForMain(): Promise<MainAuthSession | null> {
  if (IS_LOCAL_DEVELOPMENT) return null;
  return getValidSessionFromTokens(readTokens());
}

/** An access token other than `rejected`, which a server refused: the stored session is refreshed once if it still
 * holds that token. A refused refresh signs out through the normal path; the caller never does. */
export async function getAccessTokenReplacingForMain(rejected?: string): Promise<string | null> {
  if (IS_LOCAL_DEVELOPMENT) return null;
  const tokens = readTokens();
  return (await getValidSessionFromTokens(tokens, rejected !== undefined && tokens?.accessToken === rejected ? tokens.expiresAt : 0))?.accessToken ?? null;
}

export async function getValidAccessTokenForMain(): Promise<string | null> {
  return (await getValidSessionForMain())?.accessToken ?? null;
}

export function getSessionUserForMain(): Omit<
  MainAuthSession,
  "accessToken"
> | null {
  if (IS_LOCAL_DEVELOPMENT) return null;
  const tokens = readTokens();
  if (!tokens) return null;
  const { accessToken: _accessToken, ...user } = toMainSession(tokens);
  return user;
}

/** Only a confirmed empty store means signed out. An unavailable store
 * leaves startup consumers unbound until the next successful read. */
export function tryGetSessionUserForMain(): ReturnType<typeof getSessionUserForMain> | undefined {
  try {
    const user = getSessionUserForMain();
    if (confirmed === undefined || confirmed?.accountId !== user?.accountId || confirmed?.sessionId !== user?.sessionId)
      confirmIdentity(user);
    return user;
  } catch (error) {
    if (!(error instanceof SecretStoreReadError)) throw error;
    return undefined;
  }
}

/** Durable product/integration owner: the `/v1/me` account UUID. */
export function getProductAccountIdForMain(): string | null {
  return getSessionUserForMain()?.accountId ?? null;
}

/**
 * Remove a server-revoked WorkOS session without making another provider
 * request. Both stable identities must still match the captured monitor
 * binding, so a delayed SSE/401 from Session A cannot erase a replacement
 * Session B installed while the request was in flight.
 */
export function clearWorkOSSessionAfterServerRevocation(expected: {
  accountId: string;
  sessionId: string;
}): boolean {
  const snapshot = readTokenSnapshot();
  if (
    !snapshot ||
    snapshot.tokens.accountId !== expected.accountId ||
    snapshot.tokens.sessionId !== expected.sessionId
  ) {
    return false;
  }
  const removed = replaceSecretIfUnchanged(TOKENS_KEY, snapshot.raw, null);
  if (removed) { notifySessionRetired(snapshot.tokens); confirmIdentity(null); }
  return removed;
}

/** The bearer names its account, so a renderer read that straddles an
 * account switch can discard a token that belongs to the previous account. */
/** §14.7: a cloud connection rolling its token over asks for one that outlives the JWT it already presented; the same
 * refresh path (lock, grant) serves it. A bound beyond any token's life is ignored rather than forcing refreshes. */
function notExpiringBeforeArg(args: Record<string, unknown> | undefined): number {
  const value = args?.notExpiringBefore;
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= Date.now() + 15 * 60_000 ? value : 0;
}

export const authGetAccessToken: CommandHandler = async (args) => {
  let tokens: StoredTokens | null;
  try {
    tokens = readTokens();
    if (!tokens) announceLostSignIn();
  } catch (error) {
    if (error instanceof SecretStoreReadError) { logStoredSessionAbsent(error); return { access_token: null, account: null }; }
    throw error;
  }
  const session = await getValidSessionFromTokens(tokens, notExpiringBeforeArg(args));
  return {
    access_token: session?.accessToken ?? null,
    account: session?.accountId ?? null,
  };
};

export const authGetSessionUser: CommandHandler = (args) => {
  const user = tryGetSessionUserForMain();
  // Older windows only understand an identity or null.
  return user === undefined && args?.distinguishUnreadable === true ? "unreadable" : user ?? null;
};

function clearCapturedSession(
  rawAtStart: string | null,
  snapshot: StoredTokenSnapshot | null,
  scope: "current" | "all",
): boolean {
  let removed =
    rawAtStart !== null &&
    replaceSecretIfUnchanged(TOKENS_KEY, rawAtStart, null);
  let retired = removed ? snapshot?.tokens : undefined;
  if (!removed && rawAtStart !== null) {
    const latest = readTokenSnapshot();
    const sameTarget =
      latest &&
      snapshot &&
      (scope === "all"
        ? latest.tokens.accountId === snapshot.tokens.accountId
        : latest.tokens.sessionId === snapshot.tokens.sessionId);
    if (sameTarget && latest) {
      removed = replaceSecretIfUnchanged(TOKENS_KEY, latest.raw, null);
      if (removed) retired = latest.tokens;
    }
  }
  if (removed) { if (retired) notifySessionRetired(retired); confirmIdentity(null); }
  return removed;
}

const beforeSignOutListeners = new Set<() => Promise<void>>();
/** Work that needs the still-valid session (such as unregistering this Mac's
 * local command device) runs before the tokens are cleared, bounded. */
export function onBeforeMainSignOut(listener: () => Promise<void>): () => void {
  beforeSignOutListeners.add(listener);
  return () => { beforeSignOutListeners.delete(listener); };
}

const signOutFailedListeners = new Set<() => void>();
/** A sign-out whose before-sign-out work ran but whose stored session was not cleared (the session is still the one held). */
export function onMainSignOutFailed(listener: () => void): () => void {
  signOutFailedListeners.add(listener);
  return () => { signOutFailedListeners.delete(listener); };
}

/** The account whose sign-in is stored here. */
function storedAccount(): string | null {
  try { return readTokenSnapshot()?.tokens.accountId ?? null; }
  catch { return null; }
}

async function signOutWorkOS(scope: "current" | "all"): Promise<boolean> {
  // Before the work below: it asks for a token, and a sign-in that was ended elsewhere is gone after that.
  const leaving = storedAccount();
  await Promise.race([Promise.allSettled([...beforeSignOutListeners].map(listener => listener())),
    new Promise(resolve => setTimeout(resolve, 5_000))]);
  let outcome: { cleared: boolean; revoked: boolean; account: string | null } | null = null;
  try {
    outcome = await clearWorkOSSession(scope);
  } finally {
    if (!outcome?.cleared) for (const listener of signOutFailedListeners) listener();
  }
  // Also where it ran out just now, so that nothing was left to clear.
  for (const account of new Set([leaving, outcome.account])) if (account !== null) notifyAccountsLeft(account);
  if (scope === "all" && !outcome.revoked) throw new Error("Signed out on this device. Could not sign out other devices. Sign in again to retry.");
  return true;
}

async function clearWorkOSSession(scope: "current" | "all"): Promise<{ cleared: boolean; revoked: boolean; account: string | null }> {
  const rawAtStart = getSecret(TOKENS_KEY);
  const snapshot = parseStoredTokenSnapshot(rawAtStart);
  const session = await getValidSessionForMain().catch(() => null);
  let revoked = false;
  if (session && snapshot && session.sessionId === snapshot.tokens.sessionId) {
    revoked = await requestWorkOSDesktopRevocation(scope, session.accessToken, controlPlaneFetch).catch(() => false);
    if (!revoked) {
      console.warn("[auth] WorkOS revoke unavailable");
    }
  }
  const cleared = clearCapturedSession(rawAtStart, snapshot, scope);
  return { cleared, revoked, account: snapshot?.tokens.accountId ?? null };
}

export const authClearSession: CommandHandler = async (args) => {
  const accountId = typeof args?.accountId === "string" ? args.accountId : null;
  const snapshot = readTokenSnapshot();
  if (accountId !== null && snapshot?.tokens.accountId !== accountId) {
    return signOutParkedAccount(accountId);
  }
  if (snapshot) {
    await signOutWorkOS("current");
    await promoteNextParkedAccount();
    return true;
  }
  // Nothing readable is signed in; clear whatever the entry holds.
  deleteSecret(TOKENS_KEY);
  confirmIdentity(null);
  return true;
};

export const authSignOutEverywhere: CommandHandler = async () => {
  try {
    return await signOutWorkOS("all");
  } finally {
    await promoteNextParkedAccount();
  }
};

export interface SignedInAccount {
  accountId: string;
  email: string;
  name: string | null;
  active: boolean;
}

/** Signed-in accounts for presentation: the active one first, then the most
 * recently used. Never includes token material. */
export function listSignedInAccountsForMain(): SignedInAccount[] {
  if (IS_LOCAL_DEVELOPMENT) return [];
  const values = readSessionEntries();
  const active = parseStoredTokenSnapshot(values[TOKENS_KEY])?.tokens;
  if (unreadable) confirmIdentity(active ?? null);
  const activeId = active ? active.accountId ?? active.sub : null;
  const accounts: SignedInAccount[] = active
    ? [{ accountId: activeId!, email: active.email, name: active.name, active: true }]
    : [];
  const parked = [...parseParkedSessions(values[PARKED_KEY]).values()]
    .sort((a, b) => b.parkedAt - a.parkedAt);
  for (const { tokens } of parked) {
    if (tokens.accountId === activeId) continue;
    accounts.push({ accountId: tokens.accountId, email: tokens.email, name: tokens.name, active: false });
  }
  return accounts;
}

/** Store a parked account's tokens, or remove the account with null. */
function writeParkedSession(accountId: string, tokens: WorkOSStoredTokens | null): void {
  let retired: RetiredSession | undefined;
  updateSessionEntries((values) => {
    const parked = parseParkedSessions(values[PARKED_KEY]);
    const current = parked.get(accountId);
    retired = !tokens ? current?.tokens : undefined;
    if (!tokens) parked.delete(accountId);
    else parked.set(accountId, { tokens, parkedAt: current?.parkedAt ?? nextParkedAt(parked) });
    return { ...values, [PARKED_KEY]: serializeParkedSessions(parked) };
  });
  if (retired) notifySessionRetired(retired);
}

/** Refresh a parked session without touching the active record. */
async function refreshParkedSession(tokens: WorkOSStoredTokens): Promise<WorkOSRefreshMerge> {
  try {
    const outcome = await workOSDesktopClientForMain().refresh({
      refreshToken: tokens.refreshToken,
      expectedSubject: tokens.sub,
      expectedSessionId: tokens.sessionId,
    });
    return mergeWorkOSRefresh(tokens, outcome);
  } catch (error) {
    console.warn(
      `[auth] WorkOS refresh unavailable for a parked account: ${(error as Error).message}`,
    );
    return { status: "transient", tokens };
  }
}

export type SwitchAccountOutcome =
  | "switched"
  | "current"
  | "missing"
  | "signed_out"
  | "unavailable";

/**
 * Make a parked account active and park the current one, in one write under
 * the refresh lock. An expiring target is refreshed first; a rejected refresh
 * removes only that account, and an unreachable provider leaves both as they
 * were, so a failed switch never signs out the account in use.
 */
export async function switchWorkOSAccount(
  accountId: string,
  options: { onlyIfSignedOut?: boolean } = {},
): Promise<SwitchAccountOutcome> {
  if (IS_LOCAL_DEVELOPMENT) return "unavailable";
  let selected: SessionIdentity = null;
  const outcome = await withCrossProcessFileLock(sessionLockPath(), async (): Promise<SwitchAccountOutcome> => {
    const values = readSessionEntries();
    const active = parseStoredTokenSnapshot(values[TOKENS_KEY])?.tokens;
    if (active?.accountId === accountId) return "current";
    // A sign-in that finished meanwhile wins over continuing after sign-out.
    if (options.onlyIfSignedOut && active) return "current";
    let tokens = parseParkedSessions(values[PARKED_KEY]).get(accountId)?.tokens;
    if (!tokens) return "missing";
    if (tokens.expiresAt - Date.now() < REFRESH_SKEW_MS) {
      const refreshed = await refreshParkedSession(tokens);
      if (refreshed.status === "terminal") {
        writeParkedSession(accountId, null);
        return "signed_out";
      }
      // A rotated refresh token must survive even when the switch stops here.
      if (refreshed.tokens !== tokens) writeParkedSession(accountId, refreshed.tokens);
      tokens = refreshed.tokens;
      if (refreshed.status === "transient" && tokens.expiresAt <= Date.now()) return "unavailable";
    }
    const target = tokens;
    updateSessionEntries((current) => {
      const nowActive = parseStoredTokenSnapshot(current[TOKENS_KEY])?.tokens;
      const parked = parseParkedSessions(current[PARKED_KEY]);
      parked.delete(accountId);
      if (nowActive && nowActive.accountId !== accountId) {
        parked.set(nowActive.accountId, { tokens: nowActive, parkedAt: nextParkedAt(parked) });
      }
      return {
        [TOKENS_KEY]: JSON.stringify(target),
        [PARKED_KEY]: serializeParkedSessions(parked),
      };
    });
    selected = target;
    return "switched";
  }, SESSION_LOCK_OPTIONS);
  if (outcome === "switched") confirmIdentity(selected);
  return outcome;
}

/** After the active account signs out, continue with the most recently used
 * parked account that can still sign in; otherwise stay signed out. */
async function promoteNextParkedAccount(): Promise<void> {
  try {
    if (readTokens()) return;
    const candidates = listSignedInAccountsForMain().filter((account) => !account.active);
    for (const candidate of candidates) {
      const outcome = await switchWorkOSAccount(candidate.accountId, { onlyIfSignedOut: true });
      if (outcome === "signed_out") emitEvent("auth-store-changed", {});
      if (outcome !== "signed_out" && outcome !== "missing") return;
    }
  } catch (error) {
    // Sign-out already succeeded; the login screen still offers these accounts.
    console.warn(`[auth] next account unavailable after sign-out: ${(error as Error).message}`);
  }
}

/** Remove a parked account on this device and revoke its session. */
async function signOutParkedAccount(accountId: string): Promise<boolean> {
  let revocable: WorkOSStoredTokens | null = null;
  await withCrossProcessFileLock(sessionLockPath(), async () => {
    let tokens = parseParkedSessions(readSessionEntries()[PARKED_KEY]).get(accountId)?.tokens;
    if (!tokens) return;
    // Revocation needs a live bearer; an already rejected session needs none.
    if (tokens.expiresAt - Date.now() < REFRESH_SKEW_MS) {
      const refreshed = await refreshParkedSession(tokens);
      tokens = refreshed.status === "active" ? refreshed.tokens : undefined;
    }
    revocable = tokens ?? null;
    writeParkedSession(accountId, null);
  }, SESSION_LOCK_OPTIONS);
  notifyAccountsLeft(accountId);
  const tokens = revocable as WorkOSStoredTokens | null;
  if (tokens) {
    const revoked = await requestWorkOSDesktopRevocation("current", tokens.accessToken, controlPlaneFetch).catch(() => false);
    if (!revoked) console.warn("[auth] WorkOS revoke unavailable for a parked account");
  }
  return true;
}

export const authListAccounts: CommandHandler = () => {
  try {
    const accounts = listSignedInAccountsForMain();
    return { accounts, savedSignInLost: savedSignInLost(accounts.some((account) => account.active)) };
  } catch (error) {
    if (error instanceof SecretStoreReadError) return { accounts: [] };
    throw error;
  }
};

export const authSwitchAccount: CommandHandler = async (args) => {
  const accountId = typeof args?.accountId === "string" ? args.accountId : "";
  if (!accountId || accountId.length > 128) throw new Error("Choose a signed-in account");
  return { status: await switchWorkOSAccount(accountId) };
};
