import { createHash } from "node:crypto";
import path from "node:path";
import { IS_PACKAGED } from "./runtime-mode";
import { channel } from "../src/engine/runtime";
import { DevGithubConnectionSchema, devGithubReferenceEnabled, type DevGithubConnection } from "./dev-github-reference";
import { getValidSessionForMain } from "./ipc/commands/auth-session";
// Production wiring for the main-process GitHub credential store.

import type {
  GithubAuthMethod,
  GithubCredential,
} from "@zeros/protocol/github-auth";
import {
  GITHUB_GIT_HOST,
  GITHUB_GIT_HTTP_USERNAME,
  githubCredentialToken,
  sanitizeGithubCredential,
} from "@zeros/protocol/github-auth";

import { opSettingsResolve, opSettingsWrite } from "../src/engine/settings";
import { readGhCliCredential, verifyGithubToken, type TokenStore } from "../src/engine/git/github";
import { findLocalGitExecutable, hasAmbientGitHubCredential } from "../src/engine/git/credential-broker";
import { createAgentGitCredentialsPolicy } from "./github-agent-credentials";
import {
  deleteSecret,
  getSecret,
  hasSecret,
  readSecretAccountNames,
  readSecretValues,
  replaceSecretIfUnchanged,
  setSecret,
  updateSecretValues,
} from "./secret-store";
import { describeGithubAppSlots, GITHUB_APP_PARKED_ACCOUNT } from "./github-app-accounts";
import {
  GITHUB_APP_ACCOUNT,
  GITHUB_PAT_ACCOUNT,
  createGithubCredentialStore,
  migrateLegacyGithubCredential,
} from "./github-credential-store";
import { githubCredentialForEngine } from "./github-engine-credential";
import { isGithubAppRejected, markGithubAppRejected, withoutRejectedGithubApp } from "./github-app-rejection";
import { getProductAccountIdForMain } from "./ipc/commands/auth-session";

interface GithubSettingsTable {
  auth_method?: unknown;
  disconnected_at?: unknown;
  agent_credentials?: unknown;
}

function githubSettings(): GithubSettingsTable {
  const table = opSettingsResolve().effective.github;
  return table && typeof table === "object" && !Array.isArray(table)
    ? (table as GithubSettingsTable)
    : {};
}

function readSelectedMethod(): GithubAuthMethod | null {
  const method = githubSettings().auth_method;
  return method === "gh-cli" || method === "github-app" || method === "pat"
    ? method
    : null;
}

/** A Mac that never chose a method; `getSelectedMethod` reports the gh CLI default for it. */
export function githubAuthMethodUnset(): boolean {
  return readSelectedMethod() === null;
}

function writeGithubSettings(patch: Record<string, unknown>): void {
  opSettingsWrite("user", { github: patch });
}

export const githubCredentialStore = createGithubCredentialStore({
  currentAccount: getProductAccountIdForMain,
  readSecret: getSecret,
  updateSecrets: updateSecretValues,
  verifyIdentity: verifyGithubToken,
  deleteSecret,
  readSelectedMethod,
  writeSelectedMethod(method) {
    // Clearing the durable "stop using gh" marker is the store's decision, not
    // this adapter's: an explicit gh-cli selection clears it, while an
    // automatic fallback must leave it in place. Writing `disconnected_at:
    // null` here would delete the key (a null patch leaf is a delete) on every
    // write and silently re-adopt a gh credential the user disconnected.
    writeGithubSettings({ auth_method: method });
  },
  readDisconnectedAt() {
    const value = githubSettings().disconnected_at;
    return typeof value === "string" && value.length > 0 ? value : null;
  },
  writeDisconnectedAt(value) {
    writeGithubSettings({ disconnected_at: value });
  },
  readGhCliCredential,
});

async function hasOwnGithubLogin(): Promise<boolean> {
  const home = process.env.HOME;
  const xdgConfigHome = process.env.XDG_CONFIG_HOME;
  const gitBinary = findLocalGitExecutable(process.env.PATH ?? "");
  const [git, gh] = await Promise.all([
    gitBinary && home && path.isAbsolute(home)
      ? hasAmbientGitHubCredential({
          gitBinary,
          home,
          ...(xdgConfigHome && path.isAbsolute(xdgConfigHome) ? { xdgConfigHome } : {}),
        })
      : false,
    readGhCliCredential().then((credential) => credential !== null, () => false),
  ]);
  return git || gh;
}

export const agentGitCredentials = createAgentGitCredentialsPolicy({
  channel,
  readSetting() {
    const value = githubSettings().agent_credentials;
    return value === "own" || value === "zeros" ? value : null;
  },
  writeSetting(mode) {
    writeGithubSettings({ agent_credentials: mode });
  },
  readSelectedMethod,
  hasOwnLogin: hasOwnGithubLogin,
});

/** Cross-process compare-and-swap for GitHub's single-use refresh rotation.
 *  Dev worktrees share safeStorage; a stale refresh response must never replace
 *  a newer pair installed by a sibling process. */
export async function replaceGithubAppCredentialIfCurrent(
  expected: Extract<GithubCredential, { method: "github-app" }>,
  next: Extract<GithubCredential, { method: "github-app" }> | null,
): Promise<boolean> {
  const raw = getSecret(GITHUB_APP_ACCOUNT);
  if (!raw) return false;
  let current: GithubCredential | null;
  try {
    current = sanitizeGithubCredential(JSON.parse(raw));
  } catch {
    return false;
  }
  if (
    current?.method !== "github-app" ||
    githubCredentialToken(current) !== githubCredentialToken(expected) ||
    current.refreshToken !== expected.refreshToken ||
    current.refreshBinding !== expected.refreshBinding ||
    current.ownerSub !== expected.ownerSub
  ) {
    return false;
  }
  const sanitizedNext = next ? sanitizeGithubCredential(next) : null;
  if (next && sanitizedNext?.method !== "github-app") {
    throw new Error("Invalid replacement GitHub App credential");
  }
  return replaceSecretIfUnchanged(
    GITHUB_APP_ACCOUNT,
    raw,
    sanitizedNext ? JSON.stringify(sanitizedNext) : null,
  );
}

/** Adapter retained while the engine GitHub API consumes a selected TokenStore.
 *  The method-addressed durable store remains the source of truth. */
async function selectedWorkingCredential(): Promise<GithubCredential | null> {
  const selected = await githubCredentialStore.getSelectedCredential();
  if(hostedDevGithubReferencesEnabled()&&selected?.method==='github-app')return null;
  return githubCredentialForEngine(withoutRejectedGithubApp(selected), getProductAccountIdForMain());
}

export const githubSelectedTokenStore: TokenStore = {
  async get() {
    return (await selectedWorkingCredential())?.accessToken ?? null;
  },
  async getCredential() {
    return selectedWorkingCredential();
  },
  async ownsGitHost(host) {
    if (host !== GITHUB_GIT_HOST) return false;
    // All three current methods are GitHub-owned. Keep the broker active even
    // while the selected slot is disconnected, expired, or refreshing so Git
    // cannot silently borrow a different system helper/account.
    await githubCredentialStore.getSelectedMethod();
    return true;
  },
  async refreshAfterRejection(rejectedToken) {
    const method = await githubCredentialStore.getSelectedMethod();
    if (method !== "github-app") return undefined;
    if (isGithubAppRejected(await githubCredentialStore.get("github-app"))) return null;
    const current = await selectedWorkingCredential();
    if (
      current?.method === "github-app" &&
      current.accessToken !== rejectedToken
    ) {
      return current.accessToken;
    }
    try {
      // Lazy to avoid a module cycle during Electron bootstrap:
      // github-app-flow depends on this store for its controller wiring.
      const { refreshGithubAppCredential } = await import("./github-app-flow");
      const refreshed = await refreshGithubAppCredential({ force: true });
      const projected = githubCredentialForEngine(
        refreshed,
        getProductAccountIdForMain(),
      );
      return projected?.method === "github-app" &&
        projected.accessToken !== rejectedToken
        ? projected.accessToken
        : null;
    } catch {
      // Transient refresh failures preserve the durable rotating pair.
      return null;
    }
  },
  async clearAfterRejection(rejectedToken) {
    const method = await githubCredentialStore.getSelectedMethod();
    if (method === "gh-cli") {
      const current = await githubCredentialStore.get("gh-cli");
      if (githubCredentialToken(current) !== rejectedToken) return false;
      await githubCredentialStore.markExplicitlyDisconnected();
      return true;
    }
    if (method === "pat") {
      // Deliberately NOT deleted. A PAT is typed by hand and has no undo on this
      // path, while the trigger is two GitHub 401s in quick succession — exactly
      // what a GitHub incident looks like. Settings re-verifies the token on
      // open and shows "GitHub revoked this connection. Reconnect to continue.",
      // so a genuinely dead token is still surfaced; a transient one survives.
      return false;
    }
    // The App connection is kept for the same reason, and only the browser can
    // re-make it. The rejected token is marked instead (github-app-rejection).
    const current = await githubCredentialStore.get("github-app");
    if (current?.method === "github-app" && current.accessToken === rejectedToken) {
      markGithubAppRejected(rejectedToken);
    }
    return false;
  },
  async set(token) {
    const owner = getProductAccountIdForMain();
    const method = await githubCredentialStore.getSelectedMethod();
    if (method === "gh-cli") return;
    const previous = await githubCredentialStore.get(method);
    const credential: GithubCredential =
      method === "pat"
        ? {
            method,
            accessToken: token,
            ...(owner ? { ownerSub: owner } : {}),
            gitHost: previous?.gitHost ?? GITHUB_GIT_HOST,
            gitHttpUsername:
              previous?.gitHttpUsername ?? GITHUB_GIT_HTTP_USERNAME,
            ...(previous?.login ? { login: previous.login } : {}),
          }
        : {
            method,
            accessToken: token,
            gitHost: previous?.gitHost ?? GITHUB_GIT_HOST,
            gitHttpUsername:
              previous?.gitHttpUsername ?? GITHUB_GIT_HTTP_USERNAME,
            ...(previous?.method === "github-app" && previous.refreshToken
              ? { refreshToken: previous.refreshToken }
              : {}),
            ...(previous?.method === "github-app" && previous.refreshBinding
              ? { refreshBinding: previous.refreshBinding }
              : {}),
            ...(previous?.login ? { login: previous.login } : {}),
            ...(previous?.method === "github-app" && previous.expiresAtMs
              ? { expiresAtMs: previous.expiresAtMs }
              : {}),
            ...(previous?.method === "github-app" && previous.variantKey
              ? { variantKey: previous.variantKey }
              : {}),
            ...(previous?.method === "github-app" && previous.ownerSub
              ? { ownerSub: previous.ownerSub }
              : {}),
            ...(previous?.method === "github-app" &&
            previous.refreshTokenExpiresAtMs
              ? {
                  refreshTokenExpiresAtMs: previous.refreshTokenExpiresAtMs,
                }
              : {}),
            ...(previous?.method === "github-app" &&
            previous.installationCount !== undefined
              ? { installationCount: previous.installationCount }
              : {}),
            ...(previous?.method === "github-app" &&
            previous.activeInstallationCount !== undefined
              ? {
                  activeInstallationCount: previous.activeInstallationCount,
                }
              : {}),
            ...(previous?.method === "github-app" &&
            previous.repositoryCount !== undefined
              ? { repositoryCount: previous.repositoryCount }
              : {}),
            ...(previous?.method === "github-app" &&
            previous.allRepositories !== undefined
              ? { allRepositories: previous.allRepositories }
              : {}),
          };
    await githubCredentialStore.set(method, credential);
  },
  async clear() {
    const method = await githubCredentialStore.getSelectedMethod();
    if (method === "gh-cli") {
      await githubCredentialStore.markExplicitlyDisconnected();
    } else {
      await githubCredentialStore.clear(method);
    }
  },
};

/** Run after the macOS login-shell PATH is hydrated, before engine spawn. */
export async function initializeGithubCredentialStore(): Promise<void> {
  await migrateLegacyGithubCredential(githubCredentialStore);
}

/** One main.log line per launch naming the Local GitHub state in closed values, so a method that reads empty after
 * an update says whether its selection, its slot or its owner went missing. */
export function logGithubLaunchState(log: { info(line: string): void } = console): void {
  const owner = getProductAccountIdForMain();
  let slots: string, pat: string, entries: string;
  try {
    slots = describeGithubAppSlots(readSecretValues([GITHUB_APP_ACCOUNT, GITHUB_APP_PARKED_ACCOUNT]), owner);
    pat = hasSecret(owner ? `${GITHUB_PAT_ACCOUNT}.${owner}` : GITHUB_PAT_ACCOUNT) ? "present" : "absent";
    entries = String(readSecretAccountNames("").length);
  } catch {
    slots = "app=store_unreadable"; pat = "store_unreadable"; entries = "store_unreadable";
  }
  let selected: string;
  try { selected = readSelectedMethod() ?? "unset"; } catch { selected = "settings_unreadable"; }
  log.info(`[github] local at launch: selected=${selected} ${slots} pat=${pat} signed_in=${owner ? "yes" : "no"} store_entries=${entries}`);
}

export function hostedDevGithubReferencesEnabled(){
  return devGithubReferenceEnabled({isPackaged:IS_PACKAGED,deployment:channel(),env:process.env});
}
function devReferenceSlot(subject:string){
  return `github-app-dev-reference-v1:${createHash('sha256').update(JSON.stringify([process.env.AUTH_ISSUER,subject,process.env.ZEROS_DEV_GENERATION,process.env.ZEROS_CONTROL_PLANE_URL])).digest('hex')}`;
}
async function devReferenceOwner(){
  if(!hostedDevGithubReferencesEnabled())throw new Error('Dev GitHub reference mode is unavailable');
  const session=await getValidSessionForMain();if(!session)throw new Error('Sign in to Zeros to restore GitHub');
  return session;
}
function assertDevReferenceOwner(value:DevGithubConnection,subject:string){
  const r=value.reference;
  if(r.subject!==subject||r.issuer!==process.env.AUTH_ISSUER||r.generationId!==process.env.ZEROS_DEV_GENERATION||r.backendOrigin!==process.env.ZEROS_CONTROL_PLANE_URL)
    throw new Error('Dev GitHub connection owner changed');
}
export async function saveDevGithubReference(value:DevGithubConnection){
  const parsed=DevGithubConnectionSchema.parse(value),session=await devReferenceOwner();assertDevReferenceOwner(parsed,session.sub);
  setSecret(devReferenceSlot(session.sub),JSON.stringify(parsed));
}
export async function readDevGithubReference(){
  const session=await devReferenceOwner(),raw=getSecret(devReferenceSlot(session.sub));if(!raw)return null;
  const parsed=DevGithubConnectionSchema.parse(JSON.parse(raw));assertDevReferenceOwner(parsed,session.sub);return parsed;
}
export async function clearDevGithubReference(){const session=await devReferenceOwner();deleteSecret(devReferenceSlot(session.sub));}
