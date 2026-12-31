// ──────────────────────────────────────────────────────────
// Renderer-side authentication session mirror (Electron only)
// ──────────────────────────────────────────────────────────
//
// The main process owns the full token pair
// (apps/desktop/electron/ipc/commands/auth-session.ts). This module is a thin,
// offline-tolerant mirror: it asks main for a live access token or signed-in
// identity and never sees a refresh token. It deliberately has no browser
// persistence fallback.
// ──────────────────────────────────────────────────────────

import { isLocalDevelopment, nativeInvoke } from "../../platform/runtime";

export type AuthUser = {
  sub: string;
  email: string;
  name: string | null;
  provider: "workos";
  accountId?: string;
  sessionId?: string;
  clientKind?: "desktop";
  authenticationMethod?: string | null;
};
export type AuthSessionInfo = { access_token: string; user: AuthUser };
/** Another account signed in on this device. Main never sends its tokens. */
export type SignedInAccount = {
  accountId: string;
  email: string;
  name: string | null;
  active: boolean;
};
export type SwitchAccountOutcome =
  | "switched"
  | "current"
  | "missing"
  | "signed_out"
  | "unavailable";

type Listener = (session: AuthSessionInfo | null) => void;

const listeners = new Set<Listener>();
const identityListeners = new Set<(user: AuthUser | null) => void>();
let storedUser: AuthUser | null | undefined;
let generation = 0;
let pendingSignOuts = 0;

/** Main-owned identity is enough to release presentation, never a bearer. */
export const getStoredAuthUser = () => storedUser;
export function onStoredIdentityChange(listener: (user: AuthUser | null) => void): () => void {
  identityListeners.add(listener);
  return () => { identityListeners.delete(listener); };
}

const accountOf = (user: AuthUser | null | undefined) => user?.accountId ?? user?.sub;

function publishIdentity(user: AuthUser | null): void {
  if (JSON.stringify(storedUser) === JSON.stringify(user)) return;
  const previousAccount = accountOf(storedUser), nextAccount = accountOf(user);
  // Retire the old bearer before the new identity releases account caches.
  if (user === null || storedUser !== undefined && previousAccount !== nextAccount) notify(null);
  storedUser = user;
  for (const listener of identityListeners) listener(user);
}

function notify(next: AuthSessionInfo | null): void {
  for (const l of listeners) l(next);
}

/** Restore the current session: a live access token (main refreshes first if
 *  it's near expiry) + decoded identity. An absent live token does not prove
 *  sign-out: main can retain identity through an offline refresh failure. */
export async function getSession(options?: {
  /** §14.7: a token rollover needs a bearer that outlives the one it presented; main refreshes through its usual path.
   * An older main ignores it and returns its current token. */
  notExpiringBefore?: number;
}): Promise<AuthSessionInfo | null> {
  if (isLocalDevelopment() || storedUser === null || pendingSignOuts > 0) return null;
  const version = generation, account = accountOf(storedUser);
  // Main's session was looked at again meanwhile, as its two messages at a sign-in make happen. For the same account that
  // only means to look once more. After a sign-out or a switch there is no session for whoever asked.
  const again = async () => {
    const session = await getSession(options);
    return account === undefined || accountOf(session?.user) === account ? session : null;
  };
  // Token refresh can atomically update identity metadata. Read the user only
  // after main settles that refresh so both values describe one stored record.
  const tokenRes = await nativeInvoke<{ access_token: string | null; account?: string | null }>(
    "auth_get_access_token",
    ...(options?.notExpiringBefore ? [{ notExpiringBefore: options.notExpiringBefore }] as const : [] as const),
  );
  if (version !== generation) return again();
  if (!tokenRes?.access_token) return null;
  const user = await nativeInvoke<AuthUser | null>("auth_get_session_user");
  // An account switch between the two reads would pair one account's bearer
  // with another's identity. Older main processes send no account.
  if (user && typeof tokenRes.account === "string" && tokenRes.account !== (user.accountId ?? user.sub)) {
    return null;
  }
  if (version !== generation) return again();
  return user ? { access_token: tokenRes.access_token, user } : null;
}

/** Subscribe to session changes (install / sign-out / cross-instance resync).
 *  Returns an unsubscribe function. */
export function onAuthStateChange(cb: Listener): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export async function signOut(scope: "local" | "global"): Promise<void> {
  pendingSignOuts++;
  generation++;
  publishIdentity(null);
  try {
    if (scope === "global") await nativeInvoke("auth_sign_out_everywhere");
    else await nativeInvoke("auth_clear_session");
  } finally { pendingSignOuts--; }
}

// Older main processes ignore the option and keep returning a user or null.
const readStoredUser = () => nativeInvoke<AuthUser | null | "unreadable">(
  "auth_get_session_user", { distinguishUnreadable: true },
);

/** Re-probe main's stored session — used when "auth-store-changed" fires
 *  because a sibling dev worktree wrote to the shared secrets store. */
export async function resync(): Promise<AuthSessionInfo | null> {
  if (isLocalDevelopment() || pendingSignOuts > 0) return null;
  const version = ++generation;
  try {
    const user = await readStoredUser();
    if (version !== generation) return null;
    if (user === "unreadable") {
      // Finish a cold start at sign-in without retiring saved account data.
      if (storedUser === undefined) notify(null);
      return null;
    }
    publishIdentity(user);
    const session = await getSession();
    if (version !== generation) return null;
    // Refresh may replace or explicitly revoke the stored record. Re-read after
    // a token miss so offline and sign-out remain different states.
    const confirmed = session?.user ?? await readStoredUser();
    if (version !== generation) return null;
    if (confirmed !== "unreadable") publishIdentity(confirmed);
    notify(session);
    return session;
  } catch (error) {
    if (version === generation) notify(null);
    throw error;
  }
}

/** Every account signed in on this device, the active one first, and whether
 * the active one is gone because its file was damaged. */
export async function listSignedInAccounts(): Promise<{ accounts: SignedInAccount[]; savedSignInLost: boolean }> {
  if (isLocalDevelopment()) return { accounts: [], savedSignInLost: false };
  const result = await nativeInvoke<{ accounts?: SignedInAccount[]; savedSignInLost?: boolean }>("auth_list_accounts");
  return { accounts: Array.isArray(result?.accounts) ? result.accounts : [], savedSignInLost: result?.savedSignInLost === true };
}

/** Make another signed-in account active. Main swaps the sessions atomically;
 * the mirror then re-reads identity like any other session change. */
export async function switchAccount(accountId: string): Promise<SwitchAccountOutcome> {
  const result = await nativeInvoke<{ status?: SwitchAccountOutcome }>(
    "auth_switch_account",
    { accountId },
  );
  const status = result?.status ?? "unavailable";
  if (status === "switched" || status === "signed_out") await resync();
  return status;
}

/** Sign out an account that is not the active one. */
export async function signOutAccount(accountId: string): Promise<void> {
  await nativeInvoke("auth_clear_session", { accountId });
}
