// Engine-side, in-memory GitHub credential working copy.
//
// Electron main owns durable credentials. It seeds only the selected working
// credential over private stdin; the engine exposes its access token through
// the legacy TokenStore adapter used by the GitHub API and Git broker. Any
// engine-originated invalidation broadcasts method + reason only, never secret
// material.

import {
  GITHUB_GIT_HOST,
  isGithubAuthMethod,
  sanitizeGithubCredential,
  type GithubAuthMethod,
  type GithubCredential,
} from "@zeros/protocol/github-auth";
import { forgetGithubLogin, type TokenStore } from "./github";

export interface GithubCredentialChange {
  method: GithubAuthMethod;
  reason: "credential-invalid" | "credential-rejected";
}

let credential: GithubCredential | null = null;
let selectedMethod: GithubAuthMethod | null = null;
let selectedGitHost: string | null = null;
let selectionGeneration = 0;
let onChange: ((change: GithubCredentialChange) => void) | null = null;
const REFRESH_HANDOFF_TIMEOUT_MS = 20_000;

interface PendingRefresh {
  rejectedToken: string;
  promise: Promise<string | null>;
  resolve(value: string | null): void;
  timer: ReturnType<typeof setTimeout>;
}

let pendingRefresh: PendingRefresh | null = null;

export function setGithubCredentialChangeNotifier(
  fn: ((change: GithubCredentialChange) => void) | null,
): void {
  onChange = fn;
}

/** Host-originated seed. Method identity travels separately so a temporarily
 * absent credential still blocks fallthrough to a different ambient helper.
 * Refresh tokens deliberately remain in Electron main. */
export function seedGithubCredential(
  value: GithubCredential | null,
  method?: GithubAuthMethod | null,
): void {
  const parsed = sanitizeGithubCredential(value);
  const methodIdentity = parsed?.method ?? (isGithubAuthMethod(method) ? method : null);
  if ((parsed?.accessToken ?? null) !== (credential?.accessToken ?? null) || methodIdentity !== selectedMethod)
    selectionGeneration += 1;
  // A different access token means a possibly different (or no) account, so
  // the remembered login stops being evidence of anything. This is the
  // desktop's PRIMARY sign-in/sign-out route, and without the drop a sign-out
  // left `branch_prefix_type = "github"` still stamping the old login onto
  // every new branch — for an account that is no longer connected. Dropping
  // rather than re-probing keeps this synchronous and network-free; the next
  // getAuthStatus re-learns it.
  //
  // A github-app ROTATION also lands here with a new token for the same
  // account, and this drops the login it did not have to. That is the cheap
  // direction on purpose: the cost is one workspace prefixed `zeros/` until
  // the next probe, whereas keeping a stale login risks stamping a
  // disconnected account onto a branch name, which is permanent.
  if ((parsed?.accessToken ?? null) !== (credential?.accessToken ?? null)) {
    forgetGithubLogin();
  }
  selectedMethod =
    parsed?.method ?? (isGithubAuthMethod(method) ? method : null);
  selectedGitHost =
    parsed?.gitHost ?? (selectedMethod ? GITHUB_GIT_HOST : null);
  if (!parsed) {
    credential = null;
    if (pendingRefresh) {
      const pending = pendingRefresh;
      pendingRefresh = null;
      clearTimeout(pending.timer);
      pending.resolve(null);
    }
    return;
  }
  // A shared-store watcher may briefly re-send the exact rejected working
  // token while Electron is rotating its main-only refresh pair. Ignore that
  // stale seed so API/git retries cannot accidentally reuse it.
  if (pendingRefresh && parsed.accessToken === pendingRefresh.rejectedToken) {
    credential = null;
    return;
  }
  credential =
    parsed.method === "github-app"
      ? {
          method: parsed.method,
          accessToken: parsed.accessToken,
          gitHost: parsed.gitHost,
          gitHttpUsername: parsed.gitHttpUsername,
          ...(parsed.login ? { login: parsed.login } : {}),
          ...(parsed.expiresAtMs ? { expiresAtMs: parsed.expiresAtMs } : {}),
          ...(parsed.variantKey ? { variantKey: parsed.variantKey } : {}),
        }
      : parsed;
  if (pendingRefresh) {
    const pending = pendingRefresh;
    pendingRefresh = null;
    clearTimeout(pending.timer);
    pending.resolve(parsed.accessToken);
  }
}

/** Losing the desktop is not an instruction to switch to an ambient account. */
export function detachGithubCredential(): void {
  const host = selectedGitHost;
  seedGithubCredential(null, selectedMethod);
  selectedGitHost = host;
}

/** Compatibility seed for an older local host bridge. */
export function seedGithubToken(token: string | null): void {
  seedGithubCredential(
    token
      ? {
          method: "pat",
          accessToken: token,
          gitHost: "github.com",
          gitHttpUsername: "x-access-token",
        }
      : null,
    token ? "pat" : null,
  );
}

export function getSeededGithubCredential(): GithubCredential | null {
  return credential ? { ...credential } : null;
}

export const engineGithubTokenStore: TokenStore = {
  generation: () => selectionGeneration,
  async get() {
    return credential?.accessToken ?? null;
  },
  async getCredential() {
    return getSeededGithubCredential();
  },
  async ownsGitHost(host) {
    return selectedGitHost === host;
  },
  async refreshAfterRejection(rejectedToken) {
    if (pendingRefresh && pendingRefresh.rejectedToken === rejectedToken) {
      return pendingRefresh.promise;
    }
    if (!credential) return null;
    if (credential.accessToken !== rejectedToken) {
      return credential.accessToken;
    }
    if (credential.method !== "github-app") return undefined;

    const method = credential.method;
    credential = null;
    selectionGeneration += 1;
    let resolvePending!: (value: string | null) => void;
    const promise = new Promise<string | null>((resolve) => {
      resolvePending = resolve;
    });
    const timer = setTimeout(() => {
      if (pendingRefresh?.promise !== promise) return;
      pendingRefresh = null;
      resolvePending(null);
    }, REFRESH_HANDOFF_TIMEOUT_MS);
    timer.unref?.();
    pendingRefresh = {
      rejectedToken,
      promise,
      resolve: resolvePending,
      timer,
    };
    onChange?.({ method, reason: "credential-invalid" });
    return promise;
  },
  async clearAfterRejection(rejectedToken) {
    if (!credential || credential.accessToken !== rejectedToken) {
      return false;
    }
    const method = credential.method;
    credential = null;
    selectionGeneration += 1;
    if (pendingRefresh) {
      const pending = pendingRefresh;
      pendingRefresh = null;
      clearTimeout(pending.timer);
      pending.resolve(null);
    }
    onChange?.({ method, reason: "credential-rejected" });
    return true;
  },
  async set(token: string) {
    if (token !== credential?.accessToken) selectionGeneration += 1;
    if (!credential) {
      credential = token
        ? {
            method: "pat",
            accessToken: token,
            gitHost: "github.com",
            gitHttpUsername: "x-access-token",
          }
        : null;
      return;
    }
    credential = { ...credential, accessToken: token };
  },
  async clear() {
    const method = credential?.method;
    credential = null;
    selectionGeneration += 1;
    if (pendingRefresh) {
      const pending = pendingRefresh;
      pendingRefresh = null;
      clearTimeout(pending.timer);
      pending.resolve(null);
    }
    if (method) onChange?.({ method, reason: "credential-invalid" });
  },
};
