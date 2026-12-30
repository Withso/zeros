// GitHub integration: Octokit + PR ops.
//
// Auth strategy:
//   - The token store is injected by the host process at boot
//     (apps/desktop/electron/main.ts wires a safeStorage-backed store; tests
//     swap in an in-memory mock via setTokenStoreForTesting).
//     Default store throws on write so a missing wire-up fails
//     loudly instead of silently dropping the token.
//   - The migration off keytar happened on 2026-05-25 after the
//     native keytar.node binding aborted the main process — the
//     store interface is unchanged; only the backing layer moved.
//   - Interactive sign-in is NOT here. The host owns it (GitHub App browser
//     flow / PAT / borrowed gh CLI) and couriers the selected credential in;
//     this module only consumes it.
//   - On 401 we clear the cached token and surface NOT_AUTHENTICATED so
//     the renderer can re-trigger the sign-in flow.
//
// Tests inject mock implementations via the *ForTesting seams.
//
// ESM-only dep (2026-05-20 fix): @octokit/rest@22 is an ESM-only package.
// The Electron main process bundles as CommonJS, so `require()` of it
// throws ERR_REQUIRE_ESM. Use a type-only static import + a dynamic
// runtime import so the bundler emits an `import()` call (preserved as
// dynamic by tsup) that Node resolves correctly at runtime. The tsup
// configs also externalize it so it's never bundled.

import { forkPushError, pushRemoteMismatchError, workspacePushTarget } from "./push-target";
import type { Octokit as OctokitClass } from "@octokit/rest";
import { githubSshAliasUrl } from "./github-ssh-alias";
import { createGithubInlineReviewService } from "./github-inline-review";
import { forgetGithubRateLimits, noteGithubRateLimits, noteGithubRequest, noteGithubResponse } from "./github-rate-limit";
import { createHash } from "node:crypto";
import { ensureLocalSettingsIgnored } from "../settings/personal-repo";
import { GitError, isGitError, type GitErrorCode } from "./errors";
import { getWorkspace } from "./worktree";
import { advanceLifecycle, getWorkspaceById, getWorkspaceMeta, setWorkspaceMeta, updateWorkspace } from "./state";
import { isRepo } from "./repo";
import {
  assertSafeGitRef,
  classifyGitTransportError,
  runFile,
  runGit,
} from "./git-exec";
import { refExists } from "./default-branch";
import { resolveRepoGit } from "../settings/repo-git";
import { githubRemoteIdentity, type GithubRemoteIdentity } from "../db/projects";
import { push } from "./ops";
import { mapBounded } from "./bounded-parallel";
import type { PR, PrBranchDeletion, PrLabel, PrPerson, PrState, Workspace } from "./types";
import { setGitCredentialSource } from "./credential-broker";
import { CHECK_ANNOTATIONS_PAGE, checkRunAnnotationsReason, checkRunReason } from "../../../shared/check-run-reason";
import { prCheckCounts } from "./pr-check-counts";
import { projectPrMergeState } from "./pr-merge-state";
import { createPullRequestBatchReader, createPullRequestHeadReader, type HeadChecks, type ObservedPullRequest } from "./pull-request-batch";
import { checkLogTail } from "../../../shared/check-run-log";
import {
  DEPLOYMENT_CONTEXT,
  DEPLOYMENTS_SELECTION,
  mergeDeploymentCards,
  type GithubDeploymentNode,
} from "../../../shared/pr-deployments";
import {
  GITHUB_GIT_HOST,
  GITHUB_GIT_HTTP_USERNAME,
  sanitizeGithubCredential,
  type GithubCredential,
  type GithubCredentialHealth,
} from "@zeros/protocol/github-auth";
import { readGithubIssue, readGithubIssueList, type GithubIssue, type GithubIssueList, type GithubIssueRead } from "@zeros/protocol/github-issues";
import type { RunFileOptions, RunFileResult } from "./git-exec";

/** Lazy module cache for @octokit/rest. The module is resolved once
 *  via dynamic import (CJS-compatible) and shared by every callable. */
let _octokitMod: typeof import("@octokit/rest") | null = null;
async function loadOctokit(): Promise<typeof import("@octokit/rest")> {
  if (!_octokitMod) {
    _octokitMod = await import("@octokit/rest");
  }
  return _octokitMod;
}

// NOTE: the OAuth device flow that used to live here (plus its client-id
// resolution and the @octokit/auth-oauth-device dependency) is gone. Interactive
// GitHub sign-in is now owned by the host: the GitHub App browser flow, a PAT, or
// a borrowed gh CLI login, each committed to a method-addressed credential slot.
// This module only consumes whatever credential the host selects.

// ── Pluggable seams ──────────────────────────────────────

export interface TokenStore {
  get(): Promise<string | null>;
  /** Synchronous selection epoch, including A → B → A and sign-out. */
  generation?(): number;
  /** Provider-aware working credential for Git-over-HTTPS. Older stores may
   * expose only get(); those safely retain the github.com defaults. */
  getCredential?(): Promise<GithubCredential | null>;
  /** Whether the selected method owns Git HTTPS for this host even while its
   * working credential is temporarily absent. This prevents an App/PAT gap
   * from falling through to an unrelated ambient credential helper. */
  ownsGitHost?(host: string): Promise<boolean>;
  /** Ask the credential owner to rotate a token that GitHub explicitly
   * rejected. A string means the replacement is already readable through
   * get()/getCredential(); null means rotation applied but could not produce a
   * usable replacement; undefined means this store does not support rotation. */
  refreshAfterRejection?(
    rejectedToken: string,
  ): Promise<string | null | undefined>;
  /** Clear only when the durable/working credential still equals the token
   * rejected by the retry. Production stores implement this as a CAS so a
   * concurrent reconnect can never be erased by an older request. */
  clearAfterRejection?(rejectedToken: string): Promise<boolean>;
  set(token: string): Promise<void>;
  clear(): Promise<void>;
}

/** Default store — refuses writes so a missing setTokenStore() at
 *  boot fails loudly rather than silently dropping the token. Reads
 *  return null so a renderer that probes auth before the host wires
 *  the store just sees "not signed in" instead of crashing. */
const NOT_CONFIGURED_STORE: TokenStore = {
  async get() {
    return null;
  },
  async set() {
    throw new Error(
      "github tokenStore not configured — host process must call setTokenStore() at boot",
    );
  },
  async clear() {
    /* no-op */
  },
};

let tokenStore: TokenStore = NOT_CONFIGURED_STORE;
/** Factory is async so it can dynamic-import @octokit/rest (ESM-only).
 *  Default implementation lazily constructs a real Octokit; tests can
 *  swap in a sync mock by returning Promise.resolve(mock). */
async function createOctokit(token: string, baseUrl?: string): Promise<OctokitClass> {
  const { Octokit } = await loadOctokit();
  const octokit = new Octokit(token ? { auth: token, ...(baseUrl ? { baseUrl } : {}) } : undefined);
  octokit.hook.wrap("request", async (request, options) => {
    const read = options.method === "GET" || options.method === "HEAD";
    if (!read && (options.method !== "POST" || options.url !== "/graphql")) return request(options);
    // A diff, or a body streamed to its caller (a job log), is still arriving after the headers.
    const timeout = read && (options.mediaType?.format === "diff" || options.request?.parseSuccessResponseBody === false)
      ? 30_000 : 8_000;
    const requestOptions = options.request;
    const caller = requestOptions?.signal;
    for (let attempt = 0; ; attempt++) {
      const deadline = AbortSignal.timeout(timeout);
      const signal = caller ? AbortSignal.any([caller, deadline]) : deadline;
      try {
        // Octokit's inner hooks close over this request's options object.
        options.request = { ...requestOptions, signal };
        noteGithubRequest(options.url);
        const response = await request(options);
        noteGithubResponse(response.headers);
        signal.throwIfAborted();
        return response;
      } catch (error) {
        noteGithubResponse(githubHeaders(error));
        if (!read || attempt > 0 || !deadline.aborted || caller?.aborted) throw error;
      } finally {
        options.request = requestOptions;
      }
    }
  });
  return octokit;
}
let octokitFactory: (token: string, baseUrl?: string) => Promise<OctokitClass> = createOctokit;
let cachedOctokit: OctokitClass | null = null;
/** The token `cachedOctokit` was built with. The cached client is reused ONLY
 *  while the current store token still equals this — so a sign-out or token swap
 *  (which nulls/replaces the store value) can never be served by a stale
 *  authenticated client. Without this guard, clearing the token left
 *  `cachedOctokit` live and every gh.* op (publish, PRs) kept working after
 *  sign-out, because getOctokit() returned the cache without re-reading the store. */
let cachedOctokitToken: string | null = null;
let pendingOctokit: { token: string; promise: Promise<OctokitClass> } | null = null;
const localReadFlights = new WeakMap<OctokitClass, Map<string, Promise<unknown>>>();
const remoteReadFlights = new Map<string, Promise<RunFileResult>>();

/** Only concurrent, exact observations share work. No settled result can hide
 * a remote/configuration change from an explicit refresh. Each API map belongs
 * to the already-admitted credential's client, never to a global account key. */
function shareRead<T>(flights: Map<string, Promise<T>>, key: string, read: () => Promise<T>): Promise<T> {
  const current = flights.get(key);
  if (current) return current;
  const pending = read().finally(() => {
    if (flights.get(key) === pending) flights.delete(key);
  });
  flights.set(key, pending);
  while (flights.size > 128) flights.delete(flights.keys().next().value!);
  return pending;
}

function readWithClient<T>(oct: OctokitClass, key: readonly unknown[] | undefined, read: () => Promise<T>): Promise<T> {
  if (!key) return read();
  let flights = localReadFlights.get(oct);
  if (!flights) { flights = new Map(); localReadFlights.set(oct, flights); }
  return shareRead(flights, JSON.stringify(key), read) as Promise<T>;
}
let ghRunFile: (
  command: string,
  args: string[],
  opts?: RunFileOptions,
) => Promise<RunFileResult> = runFile;

/**
 * The gh-cli method means "borrow gh's durable github.com login", not an
 * arbitrary token inherited by the app launcher. GH_TOKEN/GITHUB_TOKEN outrank
 * gh's config, so a stale shell export otherwise makes Settings report 401
 * even after a successful `gh auth login`. The PAT method is the explicit path
 * for user-supplied tokens.
 */
function ghCliStoredAuthOptions(): RunFileOptions {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  env.GH_PROMPT_DISABLED = "1";
  return { timeoutMs: 5000, env };
}

function cacheOctokit(oct: OctokitClass, token: string): void {
  if (cachedOctokitToken !== token) forgetGithubRateLimits();
  cachedOctokit = oct;
  cachedOctokitToken = token;
}

function clearOctokitCache(): void {
  forgetGithubRateLimits();
  cachedOctokit = null;
  cachedOctokitToken = null;
  pendingOctokit = null;
}

async function currentCredentialClient(token: string): Promise<OctokitClass> {
  if (cachedOctokit && cachedOctokitToken === token) return cachedOctokit;
  if (pendingOctokit?.token === token) return pendingOctokit.promise;
  const entry = { token, promise: octokitFactory(token) };
  pendingOctokit = entry;
  try {
    const oct = await entry.promise;
    // Sign-out or a replacement request may retire this construction while
    // it is pending. It must not repopulate the newer selection's cache.
    if (pendingOctokit === entry) cacheOctokit(oct, token);
    return oct;
  } finally {
    if (pendingOctokit === entry) pendingOctokit = null;
  }
}

/** Wire the production token store. Electron main calls this once at
 *  app.whenReady() with a safeStorage-backed implementation. */
export function setTokenStore(s: TokenStore): void {
  tokenStore = s;
  configureGitCredentialSource(s);
  clearOctokitCache();
}

/** Override the token persistence layer. Used by tests to inject an
 *  in-memory store, and by the future remote-control surface that
 *  routes auth through a different mechanism. */
export function setTokenStoreForTesting(s: TokenStore | null): void {
  tokenStore = s ?? NOT_CONFIGURED_STORE;
  configureGitCredentialSource(tokenStore);
  clearOctokitCache();
}

function configureGitCredentialSource(store: TokenStore): void {
  const readCredential = async (): Promise<GithubCredential | null> => {
    if (store.getCredential) {
      return sanitizeGithubCredential(await store.getCredential());
    }
    const token = await store.get();
    return token
      ? {
          method: "pat",
          accessToken: token,
          gitHost: GITHUB_GIT_HOST,
          gitHttpUsername: GITHUB_GIT_HTTP_USERNAME,
        }
      : null;
  };
  setGitCredentialSource({
    supports(request) {
      return request.protocol === "https";
    },
    async shouldHandle(request) {
      if (store.ownsGitHost) return store.ownsGitHost(request.host);
      return (await readCredential())?.gitHost === request.host;
    },
    async getCredential(request) {
      const credential = await readCredential();
      return credential?.gitHost === request.host
        ? {
            username: credential.gitHttpUsername,
            password: credential.accessToken,
          }
        : null;
    },
    async credentialFingerprint(request) {
      const credential = await readCredential();
      if (!credential || credential.gitHost !== request.host) return null;
      return createHash("sha256").update(credential.accessToken).digest("hex");
    },
    async refreshAfterAuthenticationFailure(request, rejectedFingerprint) {
      const current = await readCredential();
      if (!current || current.gitHost !== request.host) return false;
      const currentFingerprint = createHash("sha256")
        .update(current.accessToken)
        .digest("hex");
      // A concurrent refresh or method switch already replaced the rejected
      // token. The retry can immediately ask the broker for that newer value.
      if (currentFingerprint !== rejectedFingerprint) return true;
      if (!store.refreshAfterRejection) return false;
      const replacement = await store.refreshAfterRejection(
        current.accessToken,
      );
      return typeof replacement === "string" && replacement.length > 0;
    },
  });
}

/** Override the Octokit factory. Used by tests to inject a mock client.
 *  The factory can be sync (return-an-instance) or async (return a
 *  promise). The override is wrapped to normalise into Promise<Octokit>. */
export function setOctokitFactoryForTesting(
  factory: ((token: string, baseUrl?: string) => OctokitClass | Promise<OctokitClass>) | null,
): void {
  if (!factory) {
    octokitFactory = createOctokit;
  } else {
    octokitFactory = async (token, baseUrl) => factory(token, baseUrl);
  }
  clearOctokitCache();
}

/** Test seam for the `gh auth token` probe. */
export function setRunFileForTesting(
  fn:
    | ((
        command: string,
        args: string[],
        opts?: RunFileOptions,
      ) => Promise<RunFileResult>)
    | null,
): void {
  ghRunFile = fn ?? runFile;
}

// ── Auth ─────────────────────────────────────────────────

export interface AuthStatusResult {
  authenticated: boolean;
  login?: string;
  /** The account's GitHub photo, https only. */
  avatarUrl?: string;
  /** A successful identity probe can still be incomplete. GitHub returns
   *  `200` plus `X-GitHub-SSO: partial-results` when SAML-protected
   *  organizations were omitted, so callers must not cache that response as
   *  an exact capability snapshot. */
  warning?: {
    code: "GITHUB_SSO_REQUIRED";
    context: Record<string, unknown>;
  };
}

/** Last login GitHub confirmed for us, remembered across calls.
 *
 *  Exists for ONE caller: workspace creation, which prefixes the new branch
 *  with the login when Settings → Git says `branch_prefix_type = "github"`.
 *  Creating a workspace must not wait on (or fail because of) a /user round
 *  trip, so that path reads this cache and falls back to the default `zeros/`
 *  prefix when it is empty. Every code path that LEARNS a login writes here;
 *  a rejected credential and a credential swap clear it.
 *
 *  It is deliberately NOT read off the seeded credential's own `login` field:
 *  that field is only populated for the `github-app` method, so relying on it
 *  would make branch prefixing work for one sign-in method and silently not
 *  for the other two. */
let lastKnownLogin: string | null = null;

/** The last confirmed GitHub login, or null if we've never seen one this
 *  process (or the credential was since cleared). Synchronous and
 *  network-free — a best-effort hint, never an authorization signal. */
export function cachedGithubLogin(): string | null {
  return lastKnownLogin;
}

function rememberLogin(login: string | null | undefined): void {
  lastKnownLogin = login && login.trim() ? login.trim() : null;
}

/** Drop the remembered login without asserting a new one — for when the
 *  CREDENTIAL changed underneath us and the cached login stops being evidence
 *  of anything (see seedGithubCredential, the desktop's sign-in/sign-out
 *  route; the boot prime only covers launch). Branch prefixing then falls back
 *  to the default until the next getAuthStatus re-learns it, which is the safe
 *  direction: signing out and getting `zeros/Cream` is recoverable, whereas
 *  stamping a disconnected account's name onto a branch is permanent. */
export function forgetGithubLogin(): void {
  lastKnownLogin = null;
}

/** A GitHub photo URL the renderer may load: https, no credentials. */
function httpsAvatarUrl(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

/** Probe whether we have a working token. Rotating App credentials get the
 * same one-shot owner refresh as normal API calls; borrowed/PAT credentials
 * retain the legacy retry-and-clear behavior after two explicit rejections. */
export async function getAuthStatus(): Promise<AuthStatusResult> {
  const token = await tokenStore.get();
  if (!token) {
    rememberLogin(null);
    return { authenticated: false };
  }
  try {
    const response = await withAuthRetry((octokit) =>
      octokit.users.getAuthenticated(),
    );
    const warning = partialSsoWarning(response.headers);
    rememberLogin(response.data.login);
    const avatarUrl = httpsAvatarUrl(response.data.avatar_url);
    return {
      authenticated: true,
      login: response.data.login,
      ...(avatarUrl ? { avatarUrl } : {}),
      ...(warning ? { warning } : {}),
    };
  } catch (err) {
    if (err instanceof GitError && err.code === "NOT_AUTHENTICATED") {
      rememberLogin(null);
      return { authenticated: false };
    }
    // A transient failure (offline, 5xx) is NOT evidence the login changed —
    // keep the cached one so branch prefixing survives a flaky network.
    throw err;
  }
}

export interface GhCliResult {
  /** Is the `gh` binary on PATH at all? */
  available: boolean;
  /** Did GitHub verify the CLI token during this probe? */
  authenticated: boolean;
  /** Did `gh auth token` return a configured credential? */
  configured: boolean;
  health: GithubCredentialHealth;
  login?: string;
  detail?: string;
}

function ghCliSignedOut(error: unknown): boolean {
  const detail = `${(error as { stderr?: unknown })?.stderr ?? ""} ${error instanceof Error ? error.message : ""}`;
  return /not logged in|not logged into|no oauth token|authentication required/i.test(detail);
}

async function probeGhCliCredential(): Promise<{
  available: boolean;
  configured: boolean;
  credential: GithubCredential | null;
  health: GithubCredentialHealth;
  login?: string;
  detail?: string;
}> {
  let token = "";
  try {
    const { stdout } = await ghRunFile(
      "gh",
      ["auth", "token", "--hostname", GITHUB_GIT_HOST],
      ghCliStoredAuthOptions(),
    );
    token = stdout.trim();
  } catch (err) {
    const available = (err as { code?: string }).code !== "ENOENT";
    const signedOut = ghCliSignedOut(err);
    return {
      available,
      configured: false,
      credential: null,
      health: available && !signedOut ? "unavailable" : "not-connected",
      ...(available && !signedOut
        ? { detail: "GitHub CLI authentication could not be checked." }
        : {}),
    };
  }
  if (!token) {
    return {
      available: true,
      configured: false,
      credential: null,
      health: "not-connected",
    };
  }
  const unverifiedCredential: GithubCredential = {
    method: "gh-cli",
    accessToken: token,
    gitHost: GITHUB_GIT_HOST,
    gitHttpUsername: GITHUB_GIT_HTTP_USERNAME,
  };
  const octokit = await octokitFactory(token);
  try {
    const { data } = await octokit.users.getAuthenticated();
    // Deliberately does NOT rememberLogin(): this probes the gh CLI's own
    // credential, which since the three-way auth split is not necessarily the
    // ACTIVE one. Caching a login from here would let a signed-out CLI account
    // prefix branches for the App/PAT account actually in use. getAuthStatus()
    // is the only writer, because it is the only probe of the active
    // credential.
    return {
      available: true,
      configured: true,
      credential: {
        ...unverifiedCredential,
        login: data.login,
      },
      health: "connected",
      login: data.login,
    };
  } catch (error) {
    const classified = wrapApiError(
      error,
      "GitHub CLI authentication could not be checked",
    );
    if (classified.code === "NOT_AUTHENTICATED") {
      return {
        available: true,
        configured: true,
        credential: null,
        health: "invalid",
        detail: "GitHub rejected the GitHub CLI credential.",
      };
    }
    const health: GithubCredentialHealth =
      classified.code === "GITHUB_RATE_LIMITED"
        ? "rate-limited"
        : classified.code === "GITHUB_SSO_REQUIRED"
          ? "sso-required"
          : "unavailable";
    return {
      available: true,
      configured: true,
      // A transient health probe must not erase or withhold the CLI-owned
      // token. Git/gh can retry it directly when connectivity recovers.
      credential: unverifiedCredential,
      health,
      detail: classified.message,
    };
  }
}

/** Read the CLI-owned credential without persisting it elsewhere.
 *  Main uses this private-channel result to seed the active engine credential.
 *  This path intentionally does not add a `/user` request in front of every
 *  Git/gh operation: the remote operation is the authoritative validation and
 *  its one-shot rejection path disconnects an invalid token. Settings health
 *  uses detectGhCli(), which does verify the identity and returns no secret. */
export async function readGhCliCredential(options?: { requireAnswer: boolean }): Promise<GithubCredential | null> {
  try {
    const { stdout } = await ghRunFile(
      "gh",
      ["auth", "token", "--hostname", GITHUB_GIT_HOST],
      ghCliStoredAuthOptions(),
    );
    const accessToken = stdout.trim();
    if (!accessToken && options?.requireAnswer) throw new Error("Empty GitHub CLI reply.");
    return accessToken
      ? {
          method: "gh-cli",
          accessToken,
          gitHost: GITHUB_GIT_HOST,
          gitHttpUsername: GITHUB_GIT_HTTP_USERNAME,
        }
      : null;
  } catch (error) {
    // An automatic choice needs evidence of a missing CLI or a signed-out
    // login. A timeout or a locked keychain cannot supply that evidence.
    if (options?.requireAnswer && (error as { code?: string })?.code !== "ENOENT" && !ghCliSignedOut(error)) {
      throw new Error("GitHub CLI authentication could not be checked.");
    }
    return null;
  }
}

/** Pure health probe for the primary auth method. It never adopts or replaces
 *  the selected credential as a side effect of opening Settings or Refresh. */
export async function detectGhCli(): Promise<GhCliResult> {
  const probe = await probeGhCliCredential();
  return {
    available: probe.available,
    authenticated: probe.health === "connected",
    configured: probe.configured,
    health: probe.health,
    ...(probe.login ? { login: probe.login } : {}),
    ...(probe.detail ? { detail: probe.detail } : {}),
  };
}

/** Validate a candidate token without mutating the selected credential. */
export async function verifyGithubToken(
  token: string,
): Promise<{ login: string; githubUserId: string }> {
  const trimmed = typeof token === "string" ? token.trim() : "";
  if (!trimmed) {
    throw new GitError({
      code: "VALIDATION_FAILED",
      message: "GitHub token must be a non-empty string",
    });
  }
  const octokit = await octokitFactory(trimmed);
  try {
    const { data } = await octokit.users.getAuthenticated();
    // No rememberLogin() here either: this validates a CANDIDATE token and
    // deliberately does not mutate the selected credential, so it is not
    // evidence about the active account.
    if (!Number.isSafeInteger(data.id) || data.id <= 0) {
      throw new Error("GitHub did not return a valid account ID.");
    }
    return { login: data.login, githubUserId: String(data.id) };
  } catch (err) {
    throw wrapApiError(err, "GitHub rejected the token");
  }
}

/** Get the cached Octokit instance, or lazy-init from the persisted
 *  token. Throws NOT_AUTHENTICATED if no token is present. */
async function getOctokit(): Promise<OctokitClass> {
  // Consult the token store on EVERY call so a sign-out / token swap can never
  // be served by a stale cached client. The cache is reused only when the
  // current token still matches the one the client was built with.
  const token = await tokenStore.get();
  if (!token) {
    clearOctokitCache();
    throw new GitError({
      code: "NOT_AUTHENTICATED",
      message: "Not signed in to GitHub",
      remediation: "Connect GitHub in Settings → Integrations.",
    });
  }
  return currentCredentialClient(token);
}

/** Prefer the persisted GitHub credential, but permit a public-data client
 *  when the user has not signed in. Account profiles are normally public, so
 *  this lets an SSH-cloned private repository still resolve its owner avatar;
 *  authenticated access also covers restricted Enterprise Managed Users.
 *  Unauthenticated clients are deliberately not put in the auth cache, whose
 *  token-identity invariant must remain exact. */
async function getOptionalAuthOctokit(): Promise<OctokitClass> {
  const token = await tokenStore.get();
  if (!token) {
    clearOctokitCache();
    return octokitFactory("");
  }
  return currentCredentialClient(token);
}

type GithubResponseHeaders = Record<
  string,
  string | number | string[] | undefined
>;

interface GithubErrorClassification {
  code: GitErrorCode;
  message: string;
  remediation?: string;
  context?: Record<string, unknown>;
}

function githubStatus(err: unknown): number | undefined {
  if (!err || typeof err !== "object") return undefined;
  const shaped = err as {
    status?: number;
    response?: { status?: number };
  };
  return shaped.status ?? shaped.response?.status;
}

function githubHeaders(err: unknown): GithubResponseHeaders {
  if (!err || typeof err !== "object") return {};
  const response = (err as { response?: { headers?: unknown } }).response;
  if (!response?.headers || typeof response.headers !== "object") return {};
  return response.headers as GithubResponseHeaders;
}

function githubHeader(
  headers: GithubResponseHeaders | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const wanted = name.toLowerCase();
  for (const [key, raw] of Object.entries(headers)) {
    if (key.toLowerCase() !== wanted || raw == null) continue;
    return Array.isArray(raw) ? raw.join(", ") : String(raw);
  }
  return undefined;
}

function parseAcceptedPermissions(
  header: string | undefined,
): Record<string, string> | undefined {
  if (!header) return undefined;
  const entries = header
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const separator = part.indexOf("=");
      if (separator < 1) return null;
      return [
        part.slice(0, separator).trim(),
        part.slice(separator + 1).trim(),
      ] as const;
    })
    .filter((entry): entry is readonly [string, string] => entry !== null);
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function parseSsoHeader(header: string | undefined): {
  authorizeUrl?: string;
  partialResults?: true;
  organizationIds?: string[];
} | null {
  if (!header) return null;
  const authorizeUrl = header.match(/(?:^|[;,]\s*)url=([^;,\s]+)/i)?.[1];
  const organizationIds = header
    .match(/(?:^|[;,]\s*)organizations=([0-9,\s]+)/i)?.[1]
    ?.split(",")
    .map((id) => id.trim())
    .filter(Boolean);
  const partialResults = /(?:^|[;,\s])partial-results(?:[;,\s]|$)/i.test(
    header,
  );
  return {
    ...(authorizeUrl ? { authorizeUrl } : {}),
    ...(partialResults ? { partialResults: true as const } : {}),
    ...(organizationIds && organizationIds.length > 0
      ? { organizationIds }
      : {}),
  };
}

function partialSsoWarning(
  headers: GithubResponseHeaders | undefined,
): AuthStatusResult["warning"] | undefined {
  const details = parseSsoHeader(githubHeader(headers, "x-github-sso"));
  if (!details?.partialResults) return undefined;
  return {
    code: "GITHUB_SSO_REQUIRED",
    context: details,
  };
}

/** Only an explicit credential rejection is destructive. A 403 is normally a
 *  capability, policy, SSO, installation, or rate-limit response and must
 *  never sign the user out. GitHub has returned "Bad credentials" as a 403 in
 *  some edge paths, so retain that narrow message-based exception. */
function isCredentialInvalid(err: unknown): boolean {
  const status = githubStatus(err);
  if (status === 401) return true;
  if (status !== 403) return false;
  return /bad credentials|token.{0,40}(?:expired|revoked)/i.test(
    githubApiMessage(err) ?? "",
  );
}

function classifyGithubError(err: unknown): GithubErrorClassification | null {
  const status = githubStatus(err);
  const headers = githubHeaders(err);
  const apiMessage = githubApiMessage(err) ?? "";
  const rateLimitRemaining = Number(
    githubHeader(headers, "x-ratelimit-remaining"),
  );
  const rateLimitResetSeconds = Number(
    githubHeader(headers, "x-ratelimit-reset"),
  );
  const retryAfterSeconds = Number(githubHeader(headers, "retry-after"));

  if (isCredentialInvalid(err)) {
    return {
      code: "NOT_AUTHENTICATED",
      message: "GitHub no longer accepts this connection.",
      remediation: "Reconnect GitHub in Settings → Integrations.",
    };
  }

  if (
    status === 429 ||
    rateLimitRemaining === 0 ||
    Number.isFinite(retryAfterSeconds) ||
    /(?:secondary |api )?rate limit/i.test(apiMessage)
  ) {
    return {
      code: "GITHUB_RATE_LIMITED",
      message: "GitHub is temporarily rate-limiting requests.",
      remediation: "Wait for GitHub's limit to reset, then try again.",
      context: {
        ...(Number.isFinite(rateLimitRemaining) ? { rateLimitRemaining } : {}),
        ...(Number.isFinite(rateLimitResetSeconds)
          ? {
              rateLimitResetAt: new Date(
                rateLimitResetSeconds * 1000,
              ).toISOString(),
            }
          : {}),
        ...(Number.isFinite(retryAfterSeconds) ? { retryAfterSeconds } : {}),
      },
    };
  }

  const sso = parseSsoHeader(githubHeader(headers, "x-github-sso"));
  if (sso || /saml|single sign-on|\bsso\b/i.test(apiMessage)) {
    return {
      code: "GITHUB_SSO_REQUIRED",
      message: "GitHub requires organization sign-in for this connection.",
      remediation: sso?.authorizeUrl
        ? "Authorize this connection with your organization on GitHub."
        : "Sign in to your organization on GitHub, then reconnect.",
      context: sso ?? undefined,
    };
  }

  if (
    /installation.{0,40}suspend|suspend.{0,40}installation/i.test(apiMessage)
  ) {
    return {
      code: "GITHUB_INSTALLATION_SUSPENDED",
      message: "This GitHub App installation is suspended.",
      remediation:
        "Ask the account owner who suspended the installation to restore it on GitHub.",
    };
  }

  if (status === 404) {
    return {
      code: "GITHUB_REPO_NOT_INSTALLED",
      message:
        "This repository or GitHub resource is not available to the selected connection.",
      remediation:
        "Grant the GitHub connection access to this repository, or verify that the remote still points to the right repository.",
    };
  }

  if (
    status === 403 &&
    /resource not accessible|insufficient permission|permission/i.test(
      apiMessage,
    )
  ) {
    const acceptedPermissions = parseAcceptedPermissions(
      githubHeader(headers, "x-accepted-github-permissions"),
    );
    return {
      code: "GITHUB_FORBIDDEN_SCOPE",
      message: "This GitHub connection does not have access to that action.",
      remediation:
        "Update the connection's repository permissions on GitHub, then try again.",
      context: acceptedPermissions ? { acceptedPermissions } : undefined,
    };
  }

  return null;
}

function isNetworkError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: string }).code;
  if (code === "ENOTFOUND" || code === "ECONNRESET" || code === "ETIMEDOUT") {
    return true;
  }
  const msg = (err as Error).message ?? "";
  return /network|fetch|getaddrinfo/i.test(msg);
}

/** Pull GitHub's descriptive message out of an Octokit error for internal
 * classification only. Octokit's
 *  RequestError exposes the API message on `.response.data.message` plus a
 *  per-field `errors[]` array (e.g. the 422 "No commits between …" detail).
 *  Those strings can contain repository and branch names, so they must never
 *  be forwarded as renderer copy or analytics. */
function githubApiMessage(err: unknown): string | undefined {
  if (!err || typeof err !== "object") return undefined;
  const e = err as {
    response?: {
      data?: { message?: string; errors?: Array<{ message?: string }> };
    };
    message?: string;
  };
  const data = e.response?.data;
  const detail = (data?.errors ?? [])
    .map((x) => x?.message)
    .filter((m): m is string => !!m)
    .join("; ");
  const combined = [data?.message, detail].filter(Boolean).join(" — ");
  return combined || e.message || undefined;
}

function wrapApiError(err: unknown, fallbackMessage: string): GitError {
  if (isGitError(err)) return err;
  const classified = classifyGithubError(err);
  if (classified) {
    return new GitError({
      code: classified.code,
      message: classified.message,
      cause: err,
      remediation: classified.remediation,
      context: classified.context,
    });
  }
  if (isNetworkError(err)) {
    return new GitError({
      code: "NETWORK_ERROR",
      message: "Could not reach github.com",
      cause: err,
    });
  }
  // 4xx (esp. 422 Unprocessable) — classify GitHub's message into fixed,
  // metadata-only copy. The raw message can carry repository and branch names.
  const status = (err as { status?: number }).status;
  if (typeof status === "number" && status >= 400 && status < 500) {
    const ghMsg = githubApiMessage(err);
    const lower = (ghMsg ?? "").toLowerCase();
    let message = fallbackMessage;
    let remediation: string | undefined;
    let context: Record<string, unknown> | undefined;
    if (status === 409 && /head branch was modified/.test(lower)) {
      return new GitError({
        code: "PR_CHANGED",
        message: "The pull request changed on GitHub.",
        remediation:
          "Someone pushed to this pull request after your last pull, so Zeros stopped instead of merging commits you haven't seen.",
      });
    }
    if (/no commits between/.test(lower)) {
      message = "This branch has no commits beyond its base.";
      remediation =
        "The branch has no commits beyond its base. Commit your work, then open the PR.";
    } else if (/already exist|pull request.*exists/.test(lower)) {
      message = "A pull request already exists for this branch.";
      remediation =
        "A pull request already exists for this branch — open it instead.";
    } else if (
      /draft/.test(lower) &&
      /(not|cannot|unsupported|isn't)/.test(lower)
    ) {
      message = "Draft pull requests aren't available for this repository.";
      remediation =
        "This repository or plan doesn't support draft pull requests — create a normal PR instead.";
      context = { reason: "draft-unsupported" };
    } else if (/head.*could not|no ref|sha.*can.?t be found/.test(lower)) {
      message = "GitHub couldn't find the pushed branch.";
      remediation = "Push the branch to the remote first, then open the PR.";
    } else if (status === 422) {
      message = "GitHub couldn't process this pull request.";
      remediation =
        "GitHub couldn't process the request — check the branch is pushed and the base/head refs are valid.";
    }
    return new GitError({
      code: "GITHUB_API_ERROR",
      message,
      remediation,
      context,
    });
  }
  return new GitError({
    code: "GITHUB_API_ERROR",
    message: fallbackMessage,
    cause: err,
  });
}

/** Wrap an Octokit call with a one-shot credential retry. A first 401 can be
 *  transient on GitHub's side, so rebuild the client from the still-stored
 *  token and try once more. Only a second explicit credential rejection may
 *  clear the durable credential. */
async function withAuthRetry<T>(
  fn: (octokit: OctokitClass) => Promise<T>,
  readKey?: readonly unknown[],
): Promise<T> {
  const oct = await getOctokit();
  const rejectedToken = cachedOctokitToken;
  try {
    return await readWithClient(oct, readKey, () => fn(oct));
  } catch (err) {
    if (!isCredentialInvalid(err)) {
      throw wrapApiError(err, "GitHub API call failed");
    }

    const replacement =
      rejectedToken && tokenStore.refreshAfterRejection
        ? await tokenStore
            .refreshAfterRejection(rejectedToken)
            .catch(() => null)
        : undefined;
    clearOctokitCache();
    // A rotating credential owner handled this rejection but could not safely
    // provide a replacement. Preserve its durable state and surface the
    // original rejection instead of clearing or immediately reusing it.
    if (replacement === null) {
      throw wrapApiError(err, "GitHub API call failed");
    }
    let retryToken: string | null = null;
    try {
      const retryOctokit = await getOctokit();
      retryToken = cachedOctokitToken;
      return await readWithClient(retryOctokit, readKey, () => fn(retryOctokit));
    } catch (retryErr) {
      if (isCredentialInvalid(retryErr)) {
        clearOctokitCache();
        // GitHub has now rejected this credential twice, so whatever login it
        // once proved is no longer evidence of anything — drop it here rather
        // than only in getAuthStatus. This path is the one reachable from
        // ordinary background traffic (gh.prSync and every other gh.* op),
        // and without it `cachedGithubLogin()` keeps returning the
        // signed-out account while `resolveNewBranchPrefix` stamps it onto
        // every branch created from here on. That direction is permanent;
        // falling back to `zeros/` until the next getAuthStatus re-learns the
        // login is not (see forgetGithubLogin).
        //
        // Unconditional, and deliberately not gated on whether the CAS below
        // actually cleared: `false` there means a concurrent reconnect won
        // with a NEWER credential, which may well belong to a different
        // account — the one case where the cached login is most certainly
        // stale.
        rememberLogin(null);
        if (retryToken && tokenStore.clearAfterRejection) {
          await tokenStore.clearAfterRejection(retryToken);
        } else if (retryToken && (await tokenStore.get()) === retryToken) {
          await tokenStore.clear();
        }
      }
      throw wrapApiError(retryErr, "GitHub API call failed");
    }
  }
}

// ── Parse owner/repo from origin URL ─────────────────────

/** Derive { owner, repo } from a GitHub origin URL. Used by every PR
 *  call. We don't infer this from `repoSlug` because the slug
 *  lowercases everything and joins with hyphens, which mangles
 *  case-sensitive owners (e.g. "AcmeCorp"). */
export function parseGitHubRemote(originUrl: string): {
  owner: string;
  repo: string;
} {
  const input = originUrl.trim();
  let host = "";
  let rawPath = "";

  // scp-like SSH: git@github.com:owner/repo.git or the valid userless form
  // github.com:owner/repo.git.
  const scpMatch = input.includes("://")
    ? null
    : input.match(/^(?:[^@/:\s]+@)?([^:/\s]+):(.+)$/);
  if (scpMatch) {
    host = scpMatch[1];
    rawPath = scpMatch[2];
  } else {
    let url: URL;
    try {
      url = new URL(input);
    } catch {
      throw new GitError({
        code: "VALIDATION_FAILED",
        message: "The configured remote is not a valid GitHub URL.",
      });
    }
    if (!["http:", "https:", "ssh:", "git:"].includes(url.protocol)) {
      throw new GitError({
        code: "VALIDATION_FAILED",
        message: "The configured remote uses an unsupported Git protocol.",
      });
    }
    // A password in the URL is a real bypass of the selected method. A bare
    // username is not — `https://alice@github.com/o/r.git` is a widespread
    // legacy remote that carries no secret, and refusing it made every GitHub
    // API operation (including Create PR) fail on those repositories.
    if (url.password) {
      throw new GitError({
        code: "VALIDATION_FAILED",
        message:
          "The configured GitHub remote contains an embedded credential.",
        remediation: "Remove the password from the remote URL, then try again.",
      });
    }
    host = url.hostname;
    rawPath = url.pathname;
  }

  const normalizedHost = host.toLowerCase().replace(/\.$/, "");
  if (
    normalizedHost !== "github.com" &&
    normalizedHost !== "www.github.com" &&
    normalizedHost !== "ssh.github.com"
  ) {
    throw new GitError({
      code: "VALIDATION_FAILED",
      message: "The configured remote does not point to github.com.",
    });
  }

  const parts = rawPath
    .replace(/^\/+|\/+$/g, "")
    .split("/")
    .filter(Boolean);
  if (parts.length !== 2) {
    throw new GitError({
      code: "VALIDATION_FAILED",
      message:
        "Could not parse an owner and repository from the GitHub remote.",
    });
  }

  let owner: string;
  let repo: string;
  try {
    owner = decodeURIComponent(parts[0]);
    repo = decodeURIComponent(parts[1]).replace(/\.git$/i, "");
  } catch {
    throw new GitError({
      code: "VALIDATION_FAILED",
      message:
        "Could not parse an owner and repository from the GitHub remote.",
    });
  }
  if (!owner || !repo || /[/\\]/.test(owner) || /[/\\]/.test(repo)) {
    throw new GitError({
      code: "VALIDATION_FAILED",
      message:
        "Could not parse an owner and repository from the GitHub remote.",
    });
  }
  return { owner, repo };
}

export interface GithubRepositoryOwnerAvatar {
  login: string;
  type: "user" | "org" | null;
  avatarUrl: string;
}

/** Load the canonical owner avatar from GitHub's account payload. GitHub's
 *  `/users/{username}` resource represents both individual and organization
 *  accounts, so this does not need repository visibility or a guessed avatar
 *  URL. This is a best-effort UI read: callers decide whether an API/network
 *  failure should be surfaced or degraded to a repository initial. */
export async function getRepositoryOwnerAvatar(
  originUrl: string,
): Promise<GithubRepositoryOwnerAvatar | null> {
  const { owner } = parseGitHubRemote(originUrl);
  const oct = await getOptionalAuthOctokit();
  try {
    const account = (await oct.users.getByUsername({ username: owner })).data;
    const avatarUrl = account?.avatar_url?.trim();
    if (!avatarUrl) return null;

    let parsed: URL;
    try {
      parsed = new URL(avatarUrl);
    } catch {
      return null;
    }
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
      return null;
    }

    const rawType = account?.type?.toLowerCase();
    return {
      login: account?.login || owner,
      type:
        rawType === "organization" ? "org" : rawType === "user" ? "user" : null,
      avatarUrl: parsed.href,
    };
  } catch (err) {
    throw wrapApiError(err, "Could not load the repository owner avatar");
  }
}

// ── PR operations ────────────────────────────────────────

type OctoPerson = { login: string; avatar_url?: string | null } | null;

function prPeople(raw: readonly OctoPerson[] | null | undefined): PrPerson[] | undefined {
  if (!raw) return undefined;
  return raw.flatMap((person) =>
    person?.login ? [{ login: person.login, avatarUrl: person.avatar_url ?? null }] : [],
  );
}

function prLabels(
  raw: readonly (string | { name?: string | null; color?: string | null })[] | null | undefined,
): PrLabel[] | undefined {
  if (!raw) return undefined;
  return raw.flatMap((label) => {
    const name = typeof label === "string" ? label : label.name;
    const color = typeof label === "string" ? null : label.color ?? null;
    return name ? [{ name, color: color && /^[0-9a-f]{6}$/i.test(color) ? color : null }] : [];
  });
}

function octoPrToPr(p: {
  number: number;
  html_url: string;
  state: string;
  draft?: boolean | null;
  title: string;
  body: string | null;
  user: { login: string; avatar_url?: string | null } | null;
  additions?: number;
  deletions?: number;
  changed_files?: number;
  requested_reviewers?: readonly OctoPerson[] | null;
  assignees?: readonly OctoPerson[] | null;
  labels?: readonly (string | { name?: string | null; color?: string | null })[] | null;
  base: { ref: string; repo?: { private?: boolean } | null };
  head: { ref: string; sha: string; repo?: { full_name?: string | null } | null };
  mergeable?: boolean | null;
  mergeable_state?: string;
  created_at: string;
  updated_at: string;
  merged_at?: string | null;
  merge_commit_sha?: string | null;
}): PR {
  let state: PrState;
  if (p.merged_at) state = "merged";
  else if (p.state === "closed") state = "closed";
  else if (p.draft) state = "draft";
  else state = "ready";
  return {
    number: p.number,
    url: p.html_url,
    state,
    title: p.title,
    body: p.body ?? "",
    authorLogin: p.user?.login ?? "",
    baseBranch: p.base.ref,
    ...(p.base.repo?.private !== undefined ? { baseRepositoryPrivate: p.base.repo.private } : {}),
    headBranch: p.head.ref,
    headSha: p.head.sha,
    headRepository: p.head.repo?.full_name ?? null,
    mergeableState: p.mergeable_state ?? "unknown",
    isMergeable: p.mergeable ?? null,
    createdAt: new Date(p.created_at).getTime(),
    updatedAt: new Date(p.updated_at).getTime(),
    mergedAt: p.merged_at ? new Date(p.merged_at).getTime() : null,
    mergeCommitSha: p.merge_commit_sha ?? null,
    ...(typeof p.additions === "number" ? { additions: p.additions } : {}),
    ...(typeof p.deletions === "number" ? { deletions: p.deletions } : {}),
    ...(typeof p.changed_files === "number" ? { changedFiles: p.changed_files } : {}),
    authorAvatarUrl: p.user?.avatar_url ?? null,
    ...(p.requested_reviewers ? { requestedReviewers: prPeople(p.requested_reviewers) } : {}),
    ...(p.assignees ? { assignees: prPeople(p.assignees) } : {}),
    ...(p.labels ? { labels: prLabels(p.labels) } : {}),
  };
}

/** Look up the workspace's GitHub remote → { owner, repo }. Shells out
 *  to git so we don't have to plumb the remote URL through the workspace
 *  record. */
async function workspaceRemote(workspaceId: string): Promise<{
  owner: string;
  repo: string;
  remote: string;
  identity: GithubRemoteIdentity | null;
}> {
  const ws = getWorkspace(workspaceId);
  // The repo's configured `git.remote` (the "Remote origin" setting, default
  // "origin") — every PR op targets the same remote as push/pull/create.
  // Settings-sourced, so guard it before it reaches git as a positional.
  const { remote } = resolveRepoGit(ws.repoRoot, ws);
  assertSafeGitRef(remote, "workspaceRemote.remote");
  let stdout: string;
  try {
    const read = () => runFile(
      "git",
      ["-C", ws.repoRoot, "remote", "get-url", remote],
      { maxBufferBytes: 1024 * 1024 },
    );
    ({ stdout } = await shareRead(remoteReadFlights, JSON.stringify([ws.repoRoot, remote]), read));
  } catch (err) {
    // No such remote (or git failed) — `git remote get-url` exits 128 with a
    // raw child-process error. Without this it escapes BEFORE withAuthRetry's
    // classification and surfaces as an unstructured WORKSPACE_OP_FAILED.
    throw new GitError({
      code: "VALIDATION_FAILED",
      message: `This repository has no '${remote}' remote on GitHub.`,
      remediation:
        remote === "origin"
          ? "Publish the repository to GitHub (or add an 'origin' remote) before opening a pull request."
          : `Add a '${remote}' remote, or pick a different remote in the repo's Git settings, before opening a pull request.`,
      cause: err,
    });
  }
  const url = stdout.trim();
  let repository: ReturnType<typeof parseGitHubRemote>;
  try {
    repository = parseGitHubRemote(url);
  } catch (error) {
    const alias = await githubSshAliasUrl(url, ws.repoRoot);
    if (!alias) throw error;
    repository = parseGitHubRemote(alias);
  }
  return { ...repository, remote, identity: githubRemoteIdentity(ws.repoRoot, remote, url) };
}

/** Resolve GitHub's current identity, including transfers, renames and casing.
 * Share concurrent reads only: a later refresh must observe another move. */
export async function canonicalGithubRepository(
  { owner, repo }: { owner: string; repo: string },
  identity?: Pick<GithubRemoteIdentity, "repositoryId" | "nodeId"> | null,
) {
  if (identity) {
    const { node } = await withAuthRetry(oct => oct.graphql<{
      node: { databaseId: number; id: string; name: string; owner: { login: string } } | null;
    }>(`query RepositoryIdentity($id: ID!) {
      node(id: $id) { ... on Repository { databaseId id name owner { login } } }
    }`, { id: identity.nodeId }), ["repository.node", identity.nodeId]);
    if (!node || String(node.databaseId) !== identity.repositoryId) {
      throw new GitError({ code: "VALIDATION_FAILED", message: "The connected GitHub account cannot verify this repository's saved identity.",
        remediation: "Check the repository access of the selected connection in Settings → Integrations." });
    }
    return { owner: node.owner.login, repo: node.name, id: node.databaseId, nodeId: node.id };
  }
  const { data } = await withAuthRetry(
    (oct) => oct.repos.get({ owner, repo }),
    ["repos.get", owner, repo],
  );
  return { owner: data.owner.login, repo: data.name, id: data.id, nodeId: data.node_id };
}

/** A background repair may use only the connection that began its observation.
 * Rotation is conservative too: a later refresh can retry with the new token. */
export async function githubRepositorySelection(): Promise<() => Promise<boolean>> {
  const store = tokenStore, generation = store.generation?.();
  const token = await store.get();
  if (!token) throw new GitError({ code: "NOT_AUTHENTICATED", message: "Not signed in to GitHub",
    remediation: "Connect GitHub in Settings → Integrations." });
  return async () => tokenStore === store && (await store.get()) === token &&
    store.generation?.() === generation;
}

/** Resolve the configured hosted-review target once at the adapter boundary.
 * A redirected PR carries its canonical URL, so validating it against the old
 * remote spelling rejects a valid review. Keep that validation strict and
 * resolve the canonical target before any hosted operation. The pre-resolved
 * target also avoids re-reading settings/remote after identity validation. */
export async function resolveGithubWorkspaceRepository(
  workspaceId: string,
): Promise<{ owner: string; repo: string; remote: string }> {
  const target = await workspaceRemote(workspaceId);
  const { owner, repo } = await canonicalGithubRepository(target, target.identity);
  return { owner, repo, remote: target.remote };
}

function githubRepositoryFor(
  workspaceId: string,
  repository?: { owner: string; repo: string },
): Promise<{ owner: string; repo: string }> {
  return repository
    ? Promise.resolve(repository)
    : workspaceRemote(workspaceId);
}

// ── Repository access preflight ──────────────────────────

/** Can the selected connection open a pull request on this workspace's remote? */
export interface GithubRepoAccess {
  /** `blocked` is a DEFINITE refusal — the same request with the same
   *  connection cannot succeed. `unknown` means the probe itself failed
   *  (offline, rate limited, 5xx) and is deliberately not a refusal: callers
   *  must fall through to the real operation rather than ground it for a
   *  reason the user cannot act on. */
  state: "ok" | "blocked" | "unknown";
  /** Whether any GitHub credential is selected and readable. Absent when the
   *  probe never got as far as the credential store. */
  connected?: boolean;
  code?: GitErrorCode;
  message?: string;
  remediation?: string;
}

/** Refusals that survive a retry. Everything else — a rate limit, a dropped
 *  connection, a GitHub 5xx — is a failure of the PROBE, not evidence about
 *  access, and must never be reported as one. */
const BLOCKING_ACCESS_CODES = new Set<GitErrorCode>([
  "NOT_AUTHENTICATED",
  "GITHUB_REPO_NOT_INSTALLED",
  "GITHUB_FORBIDDEN_SCOPE",
  "GITHUB_SSO_REQUIRED",
  "GITHUB_INSTALLATION_SUSPENDED",
]);

/** One `GET /repos/{owner}/{repo}` against the workspace's CONFIGURED remote —
 *  cheap next to the push + `pulls.create` it guards, and the only way to tell
 *  "not signed in" apart from "signed in, but this repository is outside the
 *  connection's reach".
 *
 *  Those two states are otherwise indistinguishable to every caller: GitHub
 *  answers both with a 404, and `git push` answers the second with "remote:
 *  Repository not found", which classifyGitTransportError has to read as
 *  NOT_AUTHENTICATED so the credential-rotation retry still fires. Without this
 *  probe, a user with a connected GitHub App that simply doesn't include this
 *  repository was told to connect GitHub.
 *
 *  Never throws — the caller uses the result to CHOOSE a message, and a probe
 *  that failed for its own reasons must not become that message. */
export async function getWorkspaceRepoAccess(
  workspaceId: string,
): Promise<GithubRepoAccess> {
  let connected: boolean;
  try {
    connected = Boolean(await tokenStore.get());
  } catch {
    return { state: "unknown" };
  }
  let owner: string;
  let repo: string;
  try {
    ({ owner, repo } = await workspaceRemote(workspaceId));
  } catch (err) {
    // No configured remote, a non-github.com host, an embedded credential —
    // definite and fixable, and none of them needs a GitHub round trip.
    if (!isGitError(err)) return { state: "unknown", connected };
    return {
      state: "blocked",
      connected,
      code: err.code,
      message: err.message,
      ...(err.remediation ? { remediation: err.remediation } : {}),
    };
  }
  if (!connected) {
    return {
      state: "blocked",
      connected: false,
      code: "NOT_AUTHENTICATED",
      message: "Not signed in to GitHub",
      remediation: "Connect GitHub in Settings → Integrations.",
    };
  }
  try {
    const response = await withAuthRetry((oct) =>
      oct.repos.get({ owner, repo }),
    );
    // `permissions.push === false` is the authenticated account's own write
    // bit: definite, so it blocks. `true` is NOT a guarantee (an App
    // installation can hold narrower `contents` permission than the user who
    // authorized it), so it never blocks — this probe may only ever remove a
    // wrong message, never a pull request that would have worked.
    if (response.data.permissions?.push === false) {
      return {
        state: "blocked",
        connected: true,
        code: "GITHUB_FORBIDDEN_SCOPE",
        message: "This GitHub connection cannot push to this repository.",
        remediation:
          "A pull request has to push its branch first. Ask for write access on GitHub, or connect an account that has it.",
      };
    }
    return { state: "ok", connected: true };
  } catch (err) {
    const wrapped = wrapApiError(
      err,
      "Could not check GitHub repository access",
    );
    if (!BLOCKING_ACCESS_CODES.has(wrapped.code)) {
      return { state: "unknown", connected: true };
    }
    return {
      state: "blocked",
      connected: true,
      code: wrapped.code,
      message: wrapped.message,
      ...(wrapped.remediation ? { remediation: wrapped.remediation } : {}),
    };
  }
}

export interface CreatePrOptions {
  workspaceId: string;
  title: string;
  body: string;
  draft?: boolean;
}

/** Does this error indicate the repo/plan rejects DRAFT pull requests? GitHub
 *  returns a 422 ("Draft pull requests are not supported …"). Matches both the
 *  raw Octokit error and our fixed-copy wrapped GitError. Used to retry once
 *  as a normal PR rather than fail outright. */
function isDraftUnsupported(err: unknown): boolean {
  const e = err as {
    status?: number;
    code?: string;
    message?: string;
    context?: { reason?: unknown };
  };
  if (e?.context?.reason === "draft-unsupported") return true;
  const msg = (e?.message ?? "").toLowerCase();
  const looksLikeApi = e?.status === 422 || e?.code === "GITHUB_API_ERROR";
  return (
    looksLikeApi &&
    /draft/.test(msg) &&
    /(not|cannot|unsupported|isn't)/.test(msg)
  );
}

/** Test seam: createPr pushes the head branch before opening the PR. Tests stub
 *  this so they don't make a real network push (mirrors the octokit/tokenStore
 *  injection seams). Defaults to the real `push` op. */
let pushImpl: typeof push = push;
export function setPushForTesting(fn: typeof push | null): void {
  pushImpl = fn ?? push;
}

export async function createPr(
  opts: CreatePrOptions,
  repository?: { owner: string; repo: string },
): Promise<PR> {
  const ws = getWorkspace(opts.workspaceId);
  const continued = await workspacePushTarget(ws.repoRoot, ws.branch).catch(() => null);
  if (continued?.fork) throw forkPushError(continued);
  const settingsRemote = resolveRepoGit(ws.repoRoot, ws).remote;
  // Before publishing anything: the PR's repository and head must be the continued source's.
  if (continued?.remote && continued.remote !== settingsRemote)
    throw pushRemoteMismatchError(continued, settingsRemote);
  // Validate the GitHub remote up front (clear error if there's no origin).
  const { owner, repo } = await githubRepositoryFor(
    opts.workspaceId,
    repository,
  );
  // Legacy direct callers publish first for backward compatibility. The forge
  // adapter passes an already-resolved repository and keeps raw Git transport
  // outside the hosted-review operation.
  if (!repository) {
    await pushImpl({ workspaceId: opts.workspaceId, setUpstream: true });
  }

  const wantDraft = opts.draft ?? true;
  const head = continued?.branch ?? ws.branch;
  const createWith = (draft: boolean) =>
    withAuthRetry((oct) =>
      oct.pulls.create({
        owner,
        repo,
        title: opts.title,
        body: opts.body,
        head,
        base: ws.baseBranch,
        draft,
      }),
    );

  let pr;
  try {
    pr = await createWith(wantDraft);
  } catch (err) {
    // Repo/plan doesn't allow draft PRs → retry once as a normal PR so the user
    // still gets a PR instead of an opaque 422.
    if (wantDraft && isDraftUnsupported(err)) {
      pr = await createWith(false);
    } else {
      throw err;
    }
  }

  const parsed = octoPrToPr(pr.data);
  updateWorkspace(opts.workspaceId, {
    prNumber: parsed.number,
    prState: parsed.state,
    prUrl: parsed.url,
    prTitle: parsed.title,
  });
  // Opening a PR moves the workspace to "in-review" (unless it was manually
  // cancelled / is archived — advanceLifecycle guards that).
  advanceLifecycle(opts.workspaceId, "in-review");
  return parsed;
}

/** Detect the pull request for a workspace's branch on GitHub and reconcile the
 *  workspace row (prNumber/prState/prUrl + lifecycle status).
 *
 *  This is the reconciliation path for PRs whose lifecycle happens OUTSIDE our
 *  create/merge buttons — e.g. the agent runs `gh pr create` in its own shell
 *  (the Zeros "Create PR" flow hands the agent a brief), or the user opens/merges
 *  a PR from the terminal / github.com. Those never touch the engine, so the row
 *  would otherwise never learn its prNumber (→ the island stays hidden) or that
 *  the PR merged (→ the workspace would sit in "in-review" forever).
 *
 *  Finds open PRs before historical ones and reconciles a recorded PR by its
 *  number. Lifecycle moves go through
 *  advanceLifecycle, so a manually-cancelled / archived row is never disturbed.
 *
 *  Idempotent + best-effort: returns the PR when one is found (stamping the row
 *  only if something changed, to avoid needless DB_CHANGED churn), else null.
 *  A missing GitHub remote or matching PR returns null. Authentication and API
 *  failures reject: an unavailable observation cannot prove that no PR exists.
 *
 *  `headSha`: find only the PR whose newest commit this is. Two branches can
 *  share a name, never a commit. */
export async function syncWorkspacePr(workspaceId: string, opts: { headSha?: string } = {}): Promise<PR | null> {
  const ws = getWorkspace(workspaceId);
  let remote: Awaited<ReturnType<typeof workspaceRemote>>;
  try {
    remote = await workspaceRemote(workspaceId);
  } catch {
    return null; // no GitHub origin → nothing to sync
  }
  let { owner, repo } = remote;
  const readDetail = (number: number) => withAuthRetry(
    (oct) => oct.pulls.get({ owner, repo, pull_number: number }),
    ["pulls.get", owner, repo, number],
  );
  let parsed: PR;
  if (ws.prNumber != null) {
    // A PR number is scoped to its repository. Preserve the recorded URL's
    // repository if Git remotes change; GitHub still follows its redirects.
    // Legacy rows without a URL fall back to the configured remote.
    if (ws.prUrl) {
      const recorded = /^https:\/\/github\.com\/([^/?#]+)\/([^/?#]+)\/pull\/([1-9][0-9]*)\/?$/i.exec(ws.prUrl);
      if (!recorded || Number(recorded[3]) !== ws.prNumber) {
        throw new GitError({ code: "VALIDATION_FAILED", message: "The recorded pull request URL does not match its number." });
      }
      ({ owner, repo } = parseGitHubRemote(`https://github.com/${recorded[1]}/${recorded[2]}`));
    }
    // Retain adopted fork PRs and closed PRs with a deleted head repository.
    // A newer PR on this branch cannot replace it; Continue clears the link.
    parsed = octoPrToPr((await readDetail(ws.prNumber)).data);
  } else {
    // GitHub redirects an old repository URL after a transfer/rename, but the
    // `head=owner:branch` query survives that redirect verbatim. Resolve the
    // canonical owner before building it or a valid PR looks absent forever.
    // Share only concurrent reads so a later transfer is visible on refresh.
    const repository = await canonicalGithubRepository({ owner, repo }, remote.identity);
    owner = repository.owner;
    repo = repository.repo;
    const repositoryId = repository.id;
    // A workspace continuing a branch publishes under that branch's name.
    const continued = await workspacePushTarget(ws.repoRoot, ws.branch).catch(() => null);
    const head = continued?.branch ?? ws.branch;
    const list = (state: "open" | "all") => withAuthRetry((oct) =>
      oct.pulls.list({
        owner,
        repo,
        state,
        head: `${owner}:${head}`,
        per_page: 10,
      }),
      ["pulls.list", owner, repo, state, `${owner}:${head}`, 10],
    );
    // A fork can carry the same branch name. Validate the stable repository
    // identity even if GitHub ignores the head filter. Open-first discovery
    // prevents newer closed PRs from pushing a live PR beyond the first page.
    const matches = (rows: Awaited<ReturnType<typeof list>>) => rows.data.filter(
      (p) => p.head?.ref === head && p.head.repo?.id === repositoryId &&
        (opts.headSha === undefined || p.head.sha === opts.headSha),
    );
    // One commit's PR is among the newest, so a single list answers for both.
    const newest = opts.headSha === undefined ? null : matches(await list("all"));
    const open = (newest ?? matches(await list("open"))).find((p) => p.state === "open");
    // A continued branch may carry an older, merged PR that never saw this
    // workspace's commits; only an open PR can be the one it continues.
    const chosen = open ?? (continued ? undefined : (newest ?? matches(await list("all")))[0]);
    if (!chosen) return null;
    if (chosen.state === "open") {
      parsed = octoPrToPr({
        ...chosen, merged_at: null, mergeable: null, mergeable_state: undefined,
      });
    } else {
      // Do not invent "closed" when detail is unavailable: this may be merged.
      parsed = octoPrToPr((await readDetail(chosen.number)).data);
    }
  }

  // Async GitHub reads can outlive a remote edit, Continue, owner reassignment
  // or deletion. Recheck the configured target, then the captured row without
  // yielding again before durable publication.
  let currentRemote;
  try { currentRemote = await workspaceRemote(workspaceId); } catch { return null; }
  if (
    currentRemote.remote !== remote.remote ||
    currentRemote.owner.toLowerCase() !== remote.owner.toLowerCase() ||
    currentRemote.repo.toLowerCase() !== remote.repo.toLowerCase()
  ) return null;
  let current;
  try { current = getWorkspace(workspaceId); } catch { return null; }
  if (
    current.branch !== ws.branch || current.path !== ws.path ||
    current.repoRoot !== ws.repoRoot || current.organizationId !== ws.organizationId ||
    current.placement !== ws.placement || current.archivedAt !== ws.archivedAt ||
    current.prNumber !== ws.prNumber || current.prState !== ws.prState ||
    current.prUrl !== ws.prUrl
  ) return null;

  // A closed-unmerged PR is historical, not an active review. When the workspace
  // has no recorded PR yet, do not backfill it: doing so hides the Create PR
  // affordance and leaves only "Archive" for a branch that may need a new PR.
  if (parsed.state === "closed" && ws.prNumber == null) {
    return null;
  }

  recordWorkspacePr(ws, parsed);
  return parsed;
}

/** Bring a workspace row in line with GitHub's PR. True when the row changed.
 *  `mergeWaits`: a merged one stays in review until `syncWorkspacePr`, which the
 *  window's Archive on merge starts with. */
export function recordWorkspacePr(
  ws: Pick<Workspace, "id" | "prNumber" | "prState" | "prUrl" | "prTitle"> & Partial<Pick<Workspace, "status">>,
  pr: Pick<PR, "number" | "state" | "url" | "title">,
  opts: { mergeWaits?: boolean } = {},
): boolean {
  const changed =
    ws.prNumber !== pr.number ||
    ws.prState !== pr.state ||
    ws.prUrl !== pr.url ||
    (ws.prTitle ?? null) !== pr.title;
  if (changed) {
    updateWorkspace(ws.id, {
      prNumber: pr.number,
      prState: pr.state,
      prUrl: pr.url,
      prTitle: pr.title,
    });
  }
  // A merged PR → "done"; a live PR (draft/ready) → "in-review". A closed-unmerged
  // PR leaves status untouched (the user decides whether to cancel it).
  if (pr.state === "merged") {
    if (!opts.mergeWaits || ws.status !== "in-review") advanceLifecycle(ws.id, "done");
  } else if (pr.state !== "closed") {
    advanceLifecycle(ws.id, "in-review");
  }
  return changed;
}

// ── Publish a local repo to GitHub (create private repo + push) ──────────
//
// The "Publish to GitHub" offer: turn a local-only project into a GitHub repo.
// Keyed on a bare repoRoot (NOT a workspaceId) — a freshly added local project
// has no workspace row. Handles both screenshot states: a non-git folder
// (git-init + commit first) and a git-but-remoteless folder (create + push).
// The push relies on the user's git credential helper (gh), same as the
// existing workspace push.

export interface GithubOwner {
  login: string;
  type: "user" | "org";
  avatarUrl: string | null;
}

/** Publish targets: the authed user + every org they belong to (the dialog's
 *  Owner dropdown). Org listing needs `read:org`; if absent we return user-only. */
export async function listGithubOwners(): Promise<GithubOwner[]> {
  return withAuthRetry(async (oct) => {
    const me = await oct.users.getAuthenticated();
    const owners: GithubOwner[] = [
      {
        login: me.data.login,
        type: "user",
        avatarUrl: me.data.avatar_url ?? null,
      },
    ];
    try {
      const orgs = await oct.orgs.listForAuthenticatedUser({ per_page: 100 });
      for (const o of orgs.data) {
        owners.push({
          login: o.login,
          type: "org",
          avatarUrl: o.avatar_url ?? null,
        });
      }
    } catch {
      /* no org scope — user-only is fine */
    }
    return owners;
  });
}

/** Whether `<owner>/<name>` is free to create (the dialog's "name is available"
 *  check). 404 → available; 200 → taken. */
export async function checkRepoNameAvailable(opts: {
  owner: string;
  name: string;
}): Promise<{ available: boolean }> {
  const oct = await getOctokit();
  try {
    await oct.repos.get({ owner: opts.owner, repo: opts.name });
    return { available: false };
  } catch (err) {
    if ((err as { status?: number }).status === 404) return { available: true };
    throw wrapApiError(err, "Could not check repository name availability");
  }
}

export interface PublishRepoOptions {
  /** Absolute path to the folder to publish (git-init'd in place if needed). */
  repoRoot: string;
  /** New repository name on GitHub. */
  name: string;
  /** Owner login — the authed user (default) or an org the user belongs to. */
  owner?: string;
  /** Create a private repo (default true). */
  private?: boolean;
}

export interface PublishRepoResult {
  /** https clone URL added as `origin`. */
  originUrl: string;
  /** Browser URL of the new repo. */
  htmlUrl: string;
  owner: string;
  repo: string;
}

/** Result of {@link initRepoInPlace}. */
export interface InitRepoInPlaceResult {
  /** Branch HEAD ended up on (e.g. "main"). */
  branch: string;
  /** True when this call ran `git init` (the folder wasn't a repo before). */
  initialized: boolean;
}

/** Turn an EXISTING folder into a local git repo: `git init` (if it isn't one
 *  already) + an initial commit of the current tree (if there's no HEAD yet).
 *  No remote, no GitHub — the local-only half of {@link publishRepoToGithub},
 *  which delegates here so the two paths share one implementation. Idempotent:
 *  a folder that's already a repo with a commit is returned unchanged. */
export async function initRepoInPlace(
  repoRoot: string,
): Promise<InitRepoInPlaceResult> {
  if (!repoRoot || typeof repoRoot !== "string") {
    throw new GitError({
      code: "VALIDATION_FAILED",
      message: "initRepoInPlace: repoRoot is required",
    });
  }
  const initialized = !(await isRepo(repoRoot));
  if (initialized) {
    await runGit(repoRoot, ["init", "-q", "-b", "main"]);
  }
  // Personal files can predate Git initialization. Exclude them before the
  // initial add/commit (and therefore before any later GitHub publication).
  ensureLocalSettingsIgnored(repoRoot);
  ensureLocalSettingsIgnored(repoRoot, ".zeros/skills/");
  await ensureGitIdentity(repoRoot);
  if (!(await refExists(repoRoot, "HEAD"))) {
    await runGit(repoRoot, ["add", "-A"]);
    // --allow-empty: plain `git commit` exits 1 with "nothing to commit" when
    // the index is empty, which failed Initialize Git on exactly the folders
    // that need it most — an empty folder, or one where every file is
    // gitignored. An empty root commit is a perfectly good worktree base, so
    // the repo ends up workspace-ready either way. Files present still commit
    // normally; the flag only widens what's accepted.
    await runGit(repoRoot, [
      "commit",
      "--allow-empty",
      "-q",
      "-m",
      "Initial commit",
    ]);
  }
  const branch =
    (
      await runGit(repoRoot, ["symbolic-ref", "--quiet", "HEAD"])
    ).stdout.trim().replace(/^refs\/heads\//, "") || "main";
  return { branch, initialized };
}

/** git-init (if needed) + commit the current tree (if no HEAD) + create the
 *  GitHub repo + add it as `origin` + push the current branch. The dialog must
 *  check name availability first — a name collision surfaces as a GITHUB_API_ERROR. */
export async function publishRepoToGithub(
  opts: PublishRepoOptions,
): Promise<PublishRepoResult> {
  const { repoRoot, name } = opts;
  if (!repoRoot || typeof repoRoot !== "string") {
    throw new GitError({
      code: "VALIDATION_FAILED",
      message: "publishRepoToGithub: repoRoot is required",
    });
  }
  if (!name || typeof name !== "string") {
    throw new GitError({
      code: "VALIDATION_FAILED",
      message: "publishRepoToGithub: name is required",
    });
  }

  // 1. Ensure the folder is a git repo with at least one commit on a branch
  //    (shared with the local-only "Initialize Git" path).
  const { branch } = await initRepoInPlace(repoRoot);

  // 2. Create the repo on GitHub (under the user or an org).
  const me = await withAuthRetry((oct) => oct.users.getAuthenticated());
  const authedLogin = me.data.login;
  const isOrg = !!opts.owner && opts.owner !== authedLogin;
  const isPrivate = opts.private ?? true;
  const created = await withAuthRetry((oct) =>
    isOrg
      ? oct.repos.createInOrg({
          org: opts.owner!,
          name,
          private: isPrivate,
        })
      : oct.repos.createForAuthenticatedUser({ name, private: isPrivate }),
  );
  const data = created.data as {
    clone_url?: string;
    html_url?: string;
    owner?: { login?: string };
    name?: string;
  };
  const originUrl = data.clone_url ?? "";
  const createdOwner = data.owner?.login ?? opts.owner ?? authedLogin;
  const createdRepo = data.name ?? name;

  // 3. Wire the repository's configured remote + push the current branch (set
  //    upstream). Capture the old URL so this multi-system mutation can roll
  //    back both sides if transport fails: leaving a newly-created but empty
  //    GitHub repository (and a local remote pointing at it) makes retrying
  //    impossible without manual cleanup.
  const { remote } = resolveRepoGit(repoRoot);
  assertSafeGitRef(remote, "publish.remote");
  let previousRemoteUrl: string | null = null;
  try {
    previousRemoteUrl = (
      await runGit(repoRoot, ["remote", "get-url", remote])
    ).stdout.trim();
  } catch {
    /* no configured remote yet */
  }
  let remoteMutated = false;
  try {
    if (!originUrl) {
      throw new GitError({
        code: "GITHUB_API_ERROR",
        message: "GitHub did not return a clone URL for the new repository",
      });
    }
    if (previousRemoteUrl !== null) {
      await runGit(repoRoot, ["remote", "set-url", remote, originUrl]);
    } else {
      await runGit(repoRoot, ["remote", "add", remote, originUrl]);
    }
    remoteMutated = true;
    await runGit(repoRoot, ["push", "-u", remote, `refs/heads/${branch}`], {
      timeoutMs: 60_000,
      mapErrorCode: (stderr) =>
        classifyGitTransportError(stderr) ?? "GIT_COMMAND_FAILED",
    });
  } catch (error) {
    // Best-effort compensation, ordered so a partial rollback cannot strand the
    // user. Deleting the repository needs `delete_repo` / `Administration:
    // write`, which none of the selectable methods requests (`gh auth login`
    // grants repo, read:org, gist, workflow), so this DELETE commonly 403s.
    // Unwiring the local remote anyway would leave an orphan repo on GitHub AND
    // no remote locally — worse than doing nothing, because the name is now
    // taken and there is no remote left to retry the push against. Roll the
    // remote back only once the repository is confirmed gone.
    const deleted = await withAuthRetry((oct) =>
      oct.repos.delete({ owner: createdOwner, repo: createdRepo }),
    ).then(
      () => true,
      () => false,
    );
    if (deleted && remoteMutated) {
      await (
        previousRemoteUrl === null
          ? runGit(repoRoot, ["remote", "remove", remote])
          : runGit(repoRoot, ["remote", "set-url", remote, previousRemoteUrl])
      ).catch(() => {
        // Preserve the primary push/configuration error below.
      });
    }
    throw error;
  }

  return {
    originUrl,
    htmlUrl: data.html_url ?? "",
    owner: createdOwner,
    repo: createdRepo,
  };
}

/** Ensure a local committer identity so `git commit` works on fresh installs
 *  without global git config. Only sets values that are MISSING — never
 *  clobbers an existing user.name/user.email. */
async function ensureGitIdentity(repoRoot: string): Promise<void> {
  const pairs: ReadonlyArray<[string, string]> = [
    ["user.email", "noreply@zeros.design"],
    ["user.name", "Zeros"],
  ];
  for (const [key, val] of pairs) {
    try {
      const { stdout } = await runGit(repoRoot, ["config", "--get", key]);
      if (stdout.trim()) continue; // already set — leave it
    } catch {
      /* unset → set below */
    }
    try {
      await runGit(repoRoot, ["config", key, val]);
    } catch {
      /* best effort */
    }
  }
}

export interface UpdatePrOptions {
  workspaceId: string;
  prNumber: number;
  title?: string;
  body?: string;
}

export async function updatePr(
  opts: UpdatePrOptions,
  repository?: { owner: string; repo: string },
): Promise<PR> {
  const { owner, repo } = await githubRepositoryFor(
    opts.workspaceId,
    repository,
  );
  const pr = await withAuthRetry((oct) =>
    oct.pulls.update({
      owner,
      repo,
      pull_number: opts.prNumber,
      ...(opts.title !== undefined ? { title: opts.title } : {}),
      ...(opts.body !== undefined ? { body: opts.body } : {}),
    }),
  );
  const parsed = octoPrToPr(pr.data);
  // A rename shows in the sidebar now; only the row's own PR records its title.
  const ws = getWorkspace(opts.workspaceId);
  updateWorkspace(opts.workspaceId, {
    prState: parsed.state,
    ...(ws.prNumber === parsed.number && ws.prUrl === parsed.url ? { prTitle: parsed.title } : {}),
  });
  return parsed;
}

export interface MarkReadyOptions {
  workspaceId: string;
  prNumber: number;
}

/** GitHub's REST API can't toggle a PR from draft to ready — that
 *  capability is GraphQL-only via `markPullRequestReadyForReview`. We
 *  resolve the PR's node_id first, then run the mutation. */
export async function markPrReady(
  opts: MarkReadyOptions,
  repository?: { owner: string; repo: string },
): Promise<PR> {
  const { owner, repo } = await githubRepositoryFor(
    opts.workspaceId,
    repository,
  );
  const pr = await withAuthRetry((oct) =>
    oct.pulls.get({ owner, repo, pull_number: opts.prNumber }),
  );
  const nodeId = (pr.data as { node_id: string }).node_id;
  await withAuthRetry((oct) =>
    oct.graphql(
      `mutation($id: ID!) {
        markPullRequestReadyForReview(input: { pullRequestId: $id }) {
          pullRequest { id }
        }
      }`,
      { id: nodeId },
    ),
  );
  // Re-fetch so the returned PR reflects the new state.
  const after = await withAuthRetry((oct) =>
    oct.pulls.get({ owner, repo, pull_number: opts.prNumber }),
  );
  const parsed = octoPrToPr(after.data);
  updateWorkspace(opts.workspaceId, { prState: parsed.state });
  return parsed;
}

export interface GetPrOptions {
  workspaceId: string;
  prNumber: number;
}

/** behind-by counts per `owner/repo#pr`, keyed to the PR's head SHA (a push
 *  invalidates immediately) with a TTL bound on base-branch movement. Bounded:
 *  entries exist only for PRs currently in the "behind" state. */
const behindByCache = new Map<
  string,
  { baseRef: string; headSha: string; at: number; value: number | null }
>();
const BEHIND_BY_TTL_MS = 5 * 60_000;
const MAX_BEHIND_BY_ENTRIES = 128;

async function getBehindBy(
  owner: string,
  repo: string,
  prNumber: number,
  baseRef: string,
  headLabel: string,
  headSha: string,
): Promise<number | null> {
  const key = `${owner}/${repo}#${prNumber}`;
  const cached = behindByCache.get(key);
  if (
    cached &&
    cached.baseRef === baseRef &&
    cached.headSha === headSha &&
    Date.now() - cached.at < BEHIND_BY_TTL_MS
  ) {
    return cached.value;
  }
  let value: number | null = null;
  try {
    const cmp = await withAuthRetry((oct) =>
      oct.repos.compareCommitsWithBasehead({
        owner,
        repo,
        basehead: `${baseRef}...${headLabel}`,
        per_page: 1,
      }),
    );
    value = cmp.data.behind_by ?? null;
  } catch {
    value = null;
  }
  behindByCache.delete(key);
  behindByCache.set(key, { baseRef, headSha, at: Date.now(), value });
  while (behindByCache.size > MAX_BEHIND_BY_ENTRIES) {
    const oldest = behindByCache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    behindByCache.delete(oldest);
  }
  return value;
}

export function resetBehindByCacheForTesting(): void {
  behindByCache.clear();
}

type RepositorySettings = Awaited<ReturnType<OctokitClass["repos"]["get"]>>["data"];
const repositorySettingsCache = new WeakMap<OctokitClass, Map<string, {
  data: RepositorySettings;
  expires: number;
}>>();
const REPOSITORY_SETTINGS_TTL_MS = 2 * 60_000;

function readRepositorySettings(owner: string, repo: string): Promise<RepositorySettings | null> {
  const key = `${owner.toLowerCase()}/${repo.toLowerCase()}`;
  return withAuthRetry(async (oct) => {
    let cache = repositorySettingsCache.get(oct);
    if (!cache) {
      cache = new Map();
      repositorySettingsCache.set(oct, cache);
    }
    const previous = cache.get(key);
    if (previous && previous.expires > Date.now()) return previous.data;
    const { data } = await readWithClient(oct, ["repos.get", owner, repo], () =>
      oct.repos.get({ owner, repo }),
    );
    cache.set(key, { data, expires: Date.now() + REPOSITORY_SETTINGS_TTL_MS });
    while (cache.size > 128) cache.delete(cache.keys().next().value!);
    return data;
  }).catch(() => null);
}

const PR_MERGE_STATE_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewDecision mergeQueueEntry { position }
      autoMergeRequest { mergeMethod enabledAt } viewerCanEnableAutoMerge viewerCanDisableAutoMerge
    }
  }
}`;

type PrMergeStateReply = {
  repository?: {
    pullRequest?: {
      reviewDecision?: string | null;
      mergeQueueEntry?: { position?: number | null } | null;
      autoMergeRequest?: { mergeMethod?: string | null; enabledAt?: string | null } | null;
      viewerCanEnableAutoMerge?: boolean;
      viewerCanDisableAutoMerge?: boolean;
    } | null;
  } | null;
};

/** GitHub's review decision, merge queue entry and auto-merge state, which REST does not report.
 *  A field GitHub refuses (a token without merge queue access) reads as null;
 *  a failed read leaves them unknown. */
function readPrMergeState(
  owner: string,
  repo: string,
  number: number,
): Promise<ReturnType<typeof projectPrMergeState>> {
  return withAuthRetry(
    (oct) =>
      oct
        .graphql<PrMergeStateReply | undefined>(PR_MERGE_STATE_QUERY, { owner, name: repo, number })
        .catch((error: unknown) => {
          const partial = (error as { data?: PrMergeStateReply } | null)?.data;
          if (partial?.repository?.pullRequest) return partial;
          throw error;
        }),
    ["pulls.mergeState", owner, repo, number],
  ).then(
    (reply) => projectPrMergeState(reply?.repository?.pullRequest),
    () => ({}),
  );
}

export async function getPr(
  opts: GetPrOptions,
  repository?: { owner: string; repo: string },
): Promise<PR> {
  const { owner, repo } = await githubRepositoryFor(
    opts.workspaceId,
    repository,
  );
  const [pr, settings, mergeState] = await Promise.all([
    withAuthRetry((oct) =>
      oct.pulls.get({ owner, repo, pull_number: opts.prNumber }),
      ["pulls.get", owner, repo, opts.prNumber],
    ),
    readRepositorySettings(owner, repo),
    readPrMergeState(owner, repo, opts.prNumber),
  ]);
  const parsed = octoPrToPr(pr.data);
  if (parsed.state === "ready") Object.assign(parsed, mergeState);
  if (settings) {
    parsed.baseRepositoryPrivate ??= settings.private;
    const push = settings.permissions?.push;
    const admin = settings.permissions?.admin;
    if (push === true || admin === true) parsed.canMerge = true;
    else if (push === false) parsed.canMerge = false;
    const methods = {
      squash: settings.allow_squash_merge,
      merge: settings.allow_merge_commit,
      rebase: settings.allow_rebase_merge,
    } as const;
    const available = (Object.keys(methods) as Array<keyof typeof methods>)
      .filter((method) => methods[method] === true);
    if (available.length > 0 || Object.values(methods).every((allowed) => allowed === false))
      parsed.allowedMergeMethods = available;
  }
  // "behind" = the repo requires branches to be current before merging and the
  // base has moved on. Fetch the real commit count from GitHub's compare (the
  // local remote-tracking ref can be fetch-stale) — only in this state, so the
  // common path avoids an extra compare. `head.label` (owner:branch) keeps
  // fork PRs correct. Best-effort: the label renders count-less on failure.
  // The count is TTL-cached per PR head SHA — the island polls getPr every
  // minute and a behind-state PR is exactly the one left open longest, so
  // without the cache every poll of a behind PR would repeat the compare.
  if (parsed.mergeableState === "behind") {
    parsed.behindBy = await getBehindBy(
      owner,
      repo,
      opts.prNumber,
      pr.data.base.ref,
      (pr.data.head as { label: string; sha: string }).label,
      (pr.data.head as { label: string; sha: string }).sha,
    );
  }
  // Reconcile an EXTERNAL merge (merged on github.com / the CLI, not via our
  // Merge button) into the persisted lifecycle. getPr is the island's live
  // refresh read, so this flips a known-PR workspace to "done" with no extra API
  // call. Guarded + idempotent: write prState only if it changed, and
  // advanceLifecycle no-ops once done / when cancelled / when archived.
  if (parsed.state === "merged") {
    const ws = getWorkspace(opts.workspaceId);
    if (ws && ws.prState !== "merged") {
      updateWorkspace(opts.workspaceId, { prState: "merged" });
    }
    advanceLifecycle(opts.workspaceId, "done");
  }
  return parsed;
}

export interface GithubBranch { name: string; isDefault: boolean }

/** Only delete a remote head whose open PRs can be completely checked.
 * Fork heads may have PRs against other repositories. Keep those heads. */
export async function canDeletePublishedBranch(url: string, branch: string): Promise<boolean> {
  const target = parseGitHubRemote(url);
  const repository = await withAuthRetry(oct => oct.repos.get(target));
  if (repository.data.fork !== false || branch === repository.data.default_branch) return false;
  const prs = await withAuthRetry(oct => oct.pulls.list({ ...target, head: `${target.owner}:${branch}`, state: "open", per_page: 1 }));
  if (prs.data.length) return false;
  const stacked = await withAuthRetry(oct => oct.pulls.list({ ...target, base: branch, state: "open", per_page: 1 }));
  return stacked.data.length === 0;
}

export async function repositoryDefaultBranch(repository: { owner: string; repo: string }): Promise<string> {
  return (await withAuthRetry(oct => oct.repos.get(repository))).data.default_branch;
}
/** Desktop GitHub access, without a checkout. One bounded page; pickers search
 * these rows and obtain the default independently from create-options. */
export async function listRepositoryBranches(opts: { owner: string; repo: string }): Promise<GithubBranch[]> {
  if (![opts.owner, opts.repo].every(value => /^[A-Za-z0-9_.-]{1,100}$/.test(value) && value !== "." && value !== ".."))
    throw new GitError({ code: "VALIDATION_FAILED", message: "Choose a valid GitHub repository." });
  const repository = await withAuthRetry(oct => oct.repos.get(opts));
  const branches = await withAuthRetry(oct => oct.repos.listBranches({ ...opts, per_page: 100, page: 1 }));
  return branches.data.slice(0, 100).map(branch => ({
    name: branch.name, isDefault: branch.name === repository.data.default_branch,
  }));
}

export interface GithubRepositoryRow { owner: string; name: string; private: boolean; pushedAt: string | null }

/** The signed-in account's own repositories, most recently pushed first: one
 *  bounded page for the clone dialog's list. Archived and disabled ones are left out. */
export async function listUserRepositories(): Promise<GithubRepositoryRow[]> {
  const rows = await withAuthRetry(oct => oct.repos.listForAuthenticatedUser({ sort: "pushed", direction: "desc", per_page: 100, page: 1 }));
  return rows.data.slice(0, 100).filter(row => !row.archived && !row.disabled).map(row => ({
    owner: row.owner.login, name: row.name, private: row.private, pushedAt: row.pushed_at ?? null,
  }));
}

const readIssues: GithubIssueRead = (path, schema) => withAuthRetry(async oct => {
  try { return schema.parse((await oct.request(`GET ${path}`)).data); } catch (error) {
    // The repository was just read, so this is an issue that was deleted.
    if (githubStatus(error) === 404 || githubStatus(error) === 410) return null;
    throw error;
  }
});
async function issueRepository(repository: { owner: string; repo: string }) {
  const { data } = await withAuthRetry(oct => oct.repos.get(repository));
  return { path: `/repos/${data.full_name}`, fullName: data.full_name, hasIssues: data.has_issues };
}

export async function listIssues(opts: { owner: string; repo: string; search?: string }): Promise<GithubIssueList> {
  const list = await readGithubIssueList(readIssues, await issueRepository({ owner: opts.owner, repo: opts.repo }), opts.search);
  if (!list) throw new GitError({ code: "NETWORK_ERROR", message: "Issues couldn't be loaded. Try again." });
  return list;
}

export async function getIssue(opts: { owner: string; repo: string; number: number }): Promise<GithubIssue> {
  const issue = await readGithubIssue(readIssues, await issueRepository({ owner: opts.owner, repo: opts.repo }), opts.number);
  if (!issue) throw new GitError({ code: "VALIDATION_FAILED", message: "This issue is no longer in this repository." });
  return issue;
}

export interface ListPrsOptions {
  /** Owner/repo from the originUrl. Different IPC shape from PR write
   *  ops because the listing isn't tied to a single workspace. */
  owner: string;
  repo: string;
  state?: "open" | "closed" | "all";
}

export async function listPrs(opts: ListPrsOptions): Promise<PR[]> {
  const prs = await withAuthRetry((oct) =>
    oct.pulls.list({
      owner: opts.owner,
      repo: opts.repo,
      state: opts.state ?? "open",
      per_page: 50,
    }),
  );
  return prs.data.map((p) =>
    octoPrToPr({
      ...p,
      // pulls.list rows don't carry merged_at; the field exists only on
      // pulls.get responses. Treat closed-with-no-merged as "closed",
      // closed-with-merge handled at PR-detail time.
      merged_at: null,
      mergeable: null,
      mergeable_state: undefined,
    }),
  );
}

// ── PR review data (checks / commits / reviews / comments) ───

export interface PrCheck {
  name: string;
  /** queued | in_progress | completed (check runs) or state (statuses). */
  status: string;
  /** success | failure | neutral | cancelled | … (null while running). */
  conclusion: string | null;
  detailsUrl: string | null;
  /** Epoch ms — check-run timing for the Checks tab's duration column.
   *  Commit statuses don't report timing, so both stay null there. */
  startedAt: number | null;
  completedAt: number | null;
  /** Branch protection or a ruleset requires it before merging. Absent when
   *  the base branch's requirements could not be read. */
  required?: boolean;
  /** A GitHub Actions run, which Re-run failed can start again. */
  rerunnable?: boolean;
  /** The check run's ID, for reading its annotations; absent for commit statuses. */
  checkRunId?: number;
  /** Why a failed, cancelled, timed-out or never-started run ended, as plain text from its output title and
   *  summary. Absent for other runs, commit statuses, and older engines. */
  reason?: string;
}

export interface PrDeployment {
  /** Context label, e.g. "cloudflare-workers-and-pages". */
  environment: string;
  state: string;
  description: string | null;
  url: string | null;
}

/** What a list without GitHub's Checks API holds: GitHub Actions jobs and commit statuses. */
export interface PrChecksPartial {
  /** Permissions the token is missing; each would add checks to the list. */
  refused: Array<"actions" | "statuses">;
  /** Required checks missing from the list: not reported yet, or not readable with this token. */
  unseen: string[];
}

export interface PrChecksResult {
  checks: PrCheck[];
  deployments: PrDeployment[];
  total: number;
  passed: number;
  failed: number;
  pending: number;
  /** Required checks that have not reported on the head commit yet. Absent from a partial list, which cannot tell. */
  expected?: Array<{ name: string }>;
  /** Present when the token cannot read every check. */
  partial?: PrChecksPartial;
}

/** The check names the base branch requires, from classic branch protection
 *  and from rulesets. Null when neither could be read: a missing or private
 *  setting must never fail the checks themselves. */
async function requiredCheckNames(owner: string, repo: string, branch: string): Promise<Set<string> | null> {
  const [protection, rules] = await Promise.allSettled([
    withAuthRetry((oct) => oct.repos.getBranch({ owner, repo, branch }), ["repos.getBranch", owner, repo, branch]),
    withAuthRetry(
      (oct) => oct.request("GET /repos/{owner}/{repo}/rules/branches/{branch}", { owner, repo, branch }),
      ["rules.branch", owner, repo, branch],
    ),
  ]);
  if (protection.status === "rejected" && rules.status === "rejected") return null;
  const names = new Set<string>();
  if (protection.status === "fulfilled") {
    const required = (protection.value.data as {
      protection?: { required_status_checks?: { contexts?: string[]; checks?: Array<{ context: string }> } };
    }).protection?.required_status_checks;
    for (const context of required?.contexts ?? []) names.add(context);
    for (const check of required?.checks ?? []) names.add(check.context);
  }
  if (rules.status === "fulfilled") {
    const list = rules.value.data as Array<{
      type?: string;
      parameters?: { required_status_checks?: Array<{ context: string }> };
    }>;
    for (const rule of Array.isArray(list) ? list : [])
      if (rule.type === "required_status_checks")
        for (const check of rule.parameters?.required_status_checks ?? []) names.add(check.context);
  }
  return names;
}

const RERUNNABLE_CONCLUSIONS = new Set(["failure", "timed_out", "cancelled", "startup_failure"]);

/** Start the failed jobs of the head commit's failed GitHub Actions runs
 *  again. Refuses when the pull request has moved past `headSha`, so it only
 *  re-runs the failures the caller saw. */
export async function rerunFailedPrChecks(opts: {
  workspaceId: string;
  prNumber: number;
  headSha: string;
}): Promise<{ rerun: number }> {
  const { owner, repo } = await workspaceRemote(opts.workspaceId);
  const pr = await withAuthRetry((oct) => oct.pulls.get({ owner, repo, pull_number: opts.prNumber }));
  const sha = (pr.data as { head: { sha: string } }).head.sha;
  if (sha !== opts.headSha) {
    throw new GitError({
      code: "VALIDATION_FAILED",
      message: "The pull request has new commits. Refresh its checks before re-running them.",
    });
  }
  const runs = await withAuthRetry((oct) =>
    oct.actions.listWorkflowRunsForRepo({ owner, repo, head_sha: sha, per_page: 100 }),
  );
  const failed = runs.data.workflow_runs.filter(
    (run) => run.head_sha === sha && run.status === "completed" && RERUNNABLE_CONCLUSIONS.has(run.conclusion ?? ""),
  );
  // One refused run (too old to re-run, or already restarted) must not hide
  // the ones that did restart; only a total refusal is an error.
  const results = await Promise.allSettled(
    failed.map((run) => withAuthRetry((oct) => oct.actions.reRunWorkflowFailedJobs({ owner, repo, run_id: run.id }))),
  );
  const rerun = results.filter((result) => result.status === "fulfilled").length;
  const refused = results.find((result) => result.status === "rejected");
  if (rerun === 0 && refused) throw refused.reason;
  return { rerun };
}

/** The head commit's GitHub deployments, read with the PR's GraphQL ID. Empty when they cannot be read (a token
 *  without deployment access, say): they never fail the checks. */
async function headCommitDeployments(nodeId: string, sha: string): Promise<GithubDeploymentNode[]> {
  const reply = await withAuthRetry(
    (oct) => oct.graphql<{ node?: { commits?: { nodes?: Array<{ commit?: { oid?: string; deployments?: { nodes?: GithubDeploymentNode[] } | null } }> } } | null }>(
      `query($id:ID!){node(id:$id){... on PullRequest{commits(last:1){nodes{commit{oid ${DEPLOYMENTS_SELECTION}}}}}}}`,
      { id: nodeId },
    ),
    ["graphql.headDeployments", nodeId, sha],
  );
  const commit = reply.node?.commits?.nodes?.[0]?.commit;
  return commit?.oid === sha ? commit.deployments?.nodes ?? [] : [];
}

/** GitHub offers fine-grained tokens no Checks permission, so it refuses them check runs in private repositories
 *  whatever the person allows. Any other connection's refusal can be fixed on GitHub and stays an error. */
function refusedToFineGrainedToken(error: unknown): boolean {
  return isGitError(error) && error.code === "GITHUB_FORBIDDEN_SCOPE" &&
    cachedOctokitToken?.startsWith("github_pat_") === true;
}

// Bounds on reading a commit's checks as GitHub Actions jobs. Keep in sync with apps/control-plane/src/cloud/github-api.ts.
const MAX_JOB_RUNS = 30;
const MAX_JOB_PAGES = 3;
const JOB_READ_CONCURRENCY = 6;
/** Finished runs' jobs, per credential. A re-run is a new attempt, so an attempt's finished jobs never change. */
const finishedRunJobs = new WeakMap<OctokitClass, Map<string, PrCheck[]>>();

async function workflowRunJobs(
  oct: OctokitClass,
  owner: string,
  repo: string,
  run: { id: number; run_attempt?: number; status: string | null },
): Promise<PrCheck[]> {
  let finished = finishedRunJobs.get(oct);
  if (!finished) finishedRunJobs.set(oct, finished = new Map());
  const key = JSON.stringify([owner, repo, run.id, run.run_attempt ?? 1]);
  const known = run.status === "completed" ? finished.get(key) : undefined;
  if (known) return known.map((check) => ({ ...check }));
  const checks: PrCheck[] = [];
  for (let page = 1; page <= MAX_JOB_PAGES; page++) {
    const { data } = await oct.actions.listJobsForWorkflowRun({
      owner, repo, run_id: run.id, filter: "latest", per_page: 100, page,
    });
    for (const job of data.jobs) {
      checks.push({
        name: job.name,
        checkRunId: job.id,
        status: job.status,
        conclusion: job.conclusion,
        detailsUrl: job.html_url,
        startedAt: job.started_at ? new Date(job.started_at).getTime() : null,
        completedAt: job.completed_at ? new Date(job.completed_at).getTime() : null,
        rerunnable: true,
      });
    }
    if (data.jobs.length < 100) break;
  }
  // A run held for approval also reads as completed, with no jobs until someone approves it.
  if (run.status === "completed" && checks.length > 0 && checks.every((check) => check.conclusion !== null)) {
    finished.set(key, checks.map((check) => ({ ...check })));
    while (finished.size > 128) finished.delete(finished.keys().next().value!);
  }
  return checks;
}

/** The commit's GitHub Actions jobs as checks, newest first. A job and its check run share their ID, name, status and
 *  conclusion, and jobs need only the Actions permission. */
async function workflowJobChecks(owner: string, repo: string, sha: string): Promise<PrCheck[]> {
  const runs = await withAuthRetry(
    (oct) => oct.actions.listWorkflowRunsForRepo({ owner, repo, head_sha: sha, per_page: MAX_JOB_RUNS }),
    ["actions.listWorkflowRunsForRepo", owner, repo, sha, MAX_JOB_RUNS],
  );
  const jobs = await mapBounded(runs.data.workflow_runs, JOB_READ_CONCURRENCY, (run) =>
    withAuthRetry(
      (oct) => workflowRunJobs(oct, owner, repo, run),
      ["actions.workflowRunJobs", owner, repo, run.id, run.run_attempt ?? 1, run.status],
    ));
  return jobs.flat().sort((a, b) => b.checkRunId! - a.checkRunId!);
}

/** CI checks + deploy/preview statuses for a PR's head commit. Combines
 *  the Checks API (GitHub Actions etc.) with commit statuses (where
 *  external preview-deploy providers report, carrying target_url) and the
 *  commit's GitHub deployments. A fine-grained token that is refused the
 *  Checks API gets the Actions jobs in its place, marked `partial`. */
export async function getPrChecks(opts: {
  workspaceId: string;
  prNumber: number;
}): Promise<PrChecksResult> {
  const { owner, repo } = await workspaceRemote(opts.workspaceId);
  const began = performance.now(), prState = getWorkspaceById(opts.workspaceId)?.prState ?? null;
  const pr = await withAuthRetry((oct) =>
    oct.pulls.get({ owner, repo, pull_number: opts.prNumber }),
    ["pulls.get", owner, repo, opts.prNumber],
  );
  const sha = (pr.data as { head: { sha: string } }).head.sha;
  const base = (pr.data as { base?: { ref?: string } }).base?.ref;
  const nodeId = (pr.data as { node_id?: string }).node_id;
  const head = await readHeadChecks(owner, repo, sha, {
    required: base ? requiredCheckNames(owner, repo, base).catch(() => null) : Promise.resolve(null),
    deployments: nodeId ? headCommitDeployments(nodeId, sha).catch(() => []) : Promise.resolve([]),
  });
  try {
    pullRequestRead?.({ owner, repo, began, row: { workspaceId: opts.workspaceId, prState }, pr: octoPrToPr(pr.data), ...head });
  } catch {
    // The window's answer never depends on the engine's own reader.
  }
  return head.checks;
}

/** One finished read of a pull request, for the engine's reader. */
export interface PullRequestRead extends HeadChecks {
  owner: string;
  repo: string;
  /** When the read began, by `performance.now()`: a read that began later is the newer truth. */
  began: number;
  /** The workspace it was for, as its row was then. */
  row: { workspaceId: string; prState: PrState | null };
  pr: ObservedPullRequest;
}
let pullRequestRead: ((read: PullRequestRead) => void) | null = null;
export function setPullRequestReadObserver(observer: ((read: PullRequestRead) => void) | null): void {
  pullRequestRead = observer;
}

async function readHeadChecks(owner: string, repo: string, sha: string, opts: {
  required: Promise<ReadonlySet<string> | null>;
  deployments: Promise<GithubDeploymentNode[]>;
  /** GitHub is known to refuse this token the list of checks. */
  checksRefused?: boolean;
}): Promise<HeadChecks> {
  const refused = { checks: false, actions: false, statuses: false };
  const allowRefusal = (read: keyof typeof refused) => (error: unknown): null => {
    if (!refusedToFineGrainedToken(error)) throw error;
    refused[read] = true;
    return null;
  };
  if (opts.checksRefused) refused.checks = true;
  const [runs, statuses, required, deploymentNodes] = await Promise.all([
    opts.checksRefused ? workflowJobChecks(owner, repo, sha).catch(allowRefusal("actions")) : withAuthRetry((oct) =>
      oct.checks.listForRef({ owner, repo, ref: sha, per_page: 100 }),
      ["checks.listForRef", owner, repo, sha, 100],
    ).then((reply) => reply.data.check_runs.map((c): PrCheck => {
      const reason = checkRunReason(c.conclusion, c.output);
      return {
        name: c.name,
        checkRunId: c.id,
        status: c.status,
        conclusion: c.conclusion,
        detailsUrl: c.details_url ?? c.html_url ?? null,
        startedAt: c.started_at ? new Date(c.started_at).getTime() : null,
        completedAt: c.completed_at ? new Date(c.completed_at).getTime() : null,
        rerunnable: c.app?.slug === "github-actions",
        ...(reason ? { reason } : {}),
      };
    })).catch(allowRefusal("checks"))
      .then((checks) => checks ?? workflowJobChecks(owner, repo, sha).catch(allowRefusal("actions"))),
    withAuthRetry((oct) =>
      oct.repos.listCommitStatusesForRef({
        owner,
        repo,
        ref: sha,
        per_page: 100,
      }),
      ["repos.listCommitStatusesForRef", owner, repo, sha, 100],
    ).catch(allowRefusal("statuses")),
    opts.required,
    opts.deployments,
  ]);
  const checks: PrCheck[] = runs ?? [];
  const failedAt = new Map(checks.flatMap((check): Array<[string, number]> =>
    check.conclusion && check.completedAt !== null ? [[check.name, check.completedAt]] : []));
  // Commit statuses: keep only the latest per context (the API returns
  // newest-first). Surface deploy-like contexts as deployment cards.
  const seen = new Set<string>();
  const statusDeployments: PrDeployment[] = [];
  for (const s of statuses?.data ?? []) {
    if (seen.has(s.context)) continue;
    seen.add(s.context);
    const isDeployment = DEPLOYMENT_CONTEXT.test(s.context);
    if (isDeployment) {
      statusDeployments.push({
        environment: s.context,
        state: s.state,
        description: s.description ?? null,
        url: s.target_url ?? null,
      });
    }
    if (!isDeployment || required?.has(s.context)) {
      checks.push({
        name: s.context,
        status: s.state === "pending" ? "in_progress" : "completed",
        conclusion: s.state === "pending" ? null : s.state,
        detailsUrl: s.target_url ?? null,
        startedAt: null,
        completedAt: null,
      });
      if (s.state !== "pending" && s.created_at) failedAt.set(s.context, new Date(s.created_at).getTime());
    }
  }
  const deployments = mergeDeploymentCards(statusDeployments, deploymentNodes);
  let missing: string[] | undefined;
  if (required) {
    for (const check of checks) check.required = required.has(check.name);
    const reported = new Set(checks.map((check) => check.name));
    missing = [...required].filter((name) => !reported.has(name));
  }
  const partial: PrChecksPartial | undefined = refused.checks || refused.statuses
    ? { refused: (["actions", "statuses"] as const).filter((read) => refused[read]), unseen: missing ?? [] }
    : undefined;
  return {
    checks: {
      checks,
      deployments,
      ...prCheckCounts(checks),
      ...(partial ? { partial } : missing ? { expected: missing.map((name) => ({ name })) } : {}),
    },
    failedAt,
    ...(required ? { requiredNames: [...required] } : {}),
  };
}

/** A failed check run's annotations as one plain-text reason, null when GitHub has none with text. Read only when
 *  someone opens the check. */
export async function getCheckRunAnnotations(opts: {
  workspaceId: string;
  checkRunId: number;
}): Promise<{ reason: string | null }> {
  const { owner, repo } = await workspaceRemote(opts.workspaceId);
  const annotations = await withAuthRetry(
    (oct) => oct.checks.listAnnotations({ owner, repo, check_run_id: opts.checkRunId, per_page: CHECK_ANNOTATIONS_PAGE }),
    ["checks.listAnnotations", owner, repo, opts.checkRunId, CHECK_ANNOTATIONS_PAGE],
  );
  return { reason: checkRunAnnotationsReason(annotations.data) ?? null };
}

/** A GitHub Actions job's log (its check run ID is the job's), read only when someone opens the check: its end, or null
 *  when the log is too large to read. */
export async function getCheckRunLog(opts: {
  workspaceId: string;
  checkRunId: number;
}): Promise<{ log: string | null; truncated: boolean }> {
  const { owner, repo } = await workspaceRemote(opts.workspaceId);
  // GitHub answers with a redirect to the log's storage; the body is read as it streams, keeping only its end.
  return withAuthRetry(async (oct) => {
    const response = await oct.request("GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs", {
      owner, repo, job_id: opts.checkRunId, request: { parseSuccessResponseBody: false },
    });
    return checkLogTail(response.data as unknown as ReadableStream<Uint8Array> | null);
  });
}

export interface PrCommitAuthor {
  name: string;
  avatarUrl: string | null;
}

export interface PrCommitSummary {
  sha: string;
  abbreviatedSha: string;
  message: string;
  authorName: string;
  authorLogin: string | null;
  authorAvatarUrl: string | null;
  date: number;
  /** Additional authors (Co-authored-by) beyond the primary one. */
  coAuthors: PrCommitAuthor[];
  /** Diff stats. Null when the stats lookup fails — the UI hides them. */
  additions: number | null;
  deletions: number | null;
  changedFiles: number | null;
  /** The commit's combined check result; null when nothing reported on it
   *  or the lookup failed. Absent from older readers. */
  checks?: PrCommitChecks | null;
}

export type PrCommitChecks = "passed" | "failed" | "pending";

/** GitHub's combined status for a commit (StatusCheckRollupState). Expected
 *  required checks count as still running. */
export function commitChecksFromRollup(state: string | null | undefined): PrCommitChecks | null {
  if (state === "SUCCESS") return "passed";
  if (state === "FAILURE" || state === "ERROR") return "failed";
  if (state === "PENDING" || state === "EXPECTED") return "pending";
  return null;
}

/** Shape of the per-commit stats GraphQL query below. */
interface PrCommitStatsQuery {
  repository: {
    pullRequest: {
      commits: {
        nodes: Array<{
          commit: {
            oid: string;
            additions: number;
            deletions: number;
            changedFilesIfAvailable: number | null;
            statusCheckRollup?: { state: string } | null;
            authors: {
              nodes: Array<{
                name: string | null;
                user: { login: string; avatarUrl: string } | null;
              }>;
            };
          };
        }>;
      } | null;
    } | null;
  } | null;
}

export async function getPrCommits(opts: {
  workspaceId: string;
  prNumber: number;
}): Promise<PrCommitSummary[]> {
  const { owner, repo } = await workspaceRemote(opts.workspaceId);
  // The REST list (rows) + one GraphQL query (per-commit ±stats, file counts,
  // co-authors — REST would need an API call per commit). Stats are cosmetic,
  // so a GraphQL failure degrades to null stats instead of failing the list.
  const [r, stats] = await Promise.all([
    withAuthRetry((oct) =>
      oct.pulls.listCommits({
        owner,
        repo,
        pull_number: opts.prNumber,
        per_page: 100,
      }),
    ),
    withAuthRetry(async (oct) => {
      const q = await oct.graphql<PrCommitStatsQuery>(
        `query ($owner: String!, $repo: String!, $number: Int!) {
          repository(owner: $owner, name: $repo) {
            pullRequest(number: $number) {
              commits(first: 100) {
                nodes {
                  commit {
                    oid
                    additions
                    deletions
                    changedFilesIfAvailable
                    statusCheckRollup { state }
                    authors(first: 6) {
                      nodes { name user { login avatarUrl } }
                    }
                  }
                }
              }
            }
          }
        }`,
        { owner, repo, number: opts.prNumber },
      ).catch((error: unknown) => {
        // A token refused the check rollups still gets every other field beside the error.
        const partial = (error as { data?: PrCommitStatsQuery } | null)?.data;
        if (partial?.repository?.pullRequest?.commits) return partial;
        throw error;
      });
      return (q.repository?.pullRequest?.commits?.nodes ?? []).filter((node) => node?.commit);
    }).catch(() => []),
  ]);
  const bySha = new Map(stats.map((n) => [n.commit.oid, n.commit]));
  return r.data.map((c) => {
    const s = bySha.get(c.sha);
    const authorName = c.commit.author?.name ?? c.author?.login ?? "";
    const authorLogin = c.author?.login ?? null;
    // Everyone GraphQL lists beyond the primary author is a co-author.
    const coAuthors: PrCommitAuthor[] = (s?.authors.nodes ?? [])
      .map((a) => ({
        name: a.name ?? a.user?.login ?? "",
        avatarUrl: a.user?.avatarUrl ?? null,
        login: a.user?.login ?? null,
      }))
      .filter(
        (a) =>
          a.name && a.name !== authorName && a.login !== (authorLogin ?? " "),
      )
      .map(({ name, avatarUrl }) => ({ name, avatarUrl }));
    return {
      sha: c.sha,
      abbreviatedSha: c.sha.slice(0, 7),
      message: c.commit.message,
      authorName,
      authorLogin,
      authorAvatarUrl: c.author?.avatar_url ?? null,
      date: new Date(c.commit.author?.date ?? 0).getTime(),
      coAuthors,
      additions: s?.additions ?? null,
      deletions: s?.deletions ?? null,
      changedFiles: s?.changedFilesIfAvailable ?? null,
      checks: commitChecksFromRollup(s?.statusCheckRollup?.state),
    };
  });
}

export interface PrTimelineItem {
  kind: "review" | "comment";
  id: number;
  author: string;
  authorAvatarUrl: string | null;
  /** Review state (APPROVED / CHANGES_REQUESTED / COMMENTED) or "". */
  state: string;
  body: string;
  url: string | null;
  createdAt: number;
  /** When the body was last edited. REST reports no edit time for a review,
   *  so reviews carry null; older engines omit the field. */
  editedAt?: number | null;
}

/** A conversation comment's `updated_at` moves only when it is edited. */
function githubEditedAt(createdAt: string, updatedAt: string | undefined): number | null {
  const created = Date.parse(createdAt), updated = updatedAt ? Date.parse(updatedAt) : NaN;
  return updated > created ? updated : null;
}

/** Merged review + comment timeline for a PR, oldest-first. Covers the
 *  reviews (verdicts + bodies — e.g. an automated-review card) and the
 *  PR conversation comments. Inline threads and check annotations use the
 *  separate exact-PR aggregate from getPrInlineReview. */
export async function getPrReviews(opts: {
  workspaceId: string;
  prNumber: number;
}): Promise<PrTimelineItem[]> {
  const { owner, repo } = await workspaceRemote(opts.workspaceId);
  const [reviews, comments] = await Promise.all([
    withAuthRetry((oct) =>
      oct.pulls.listReviews({
        owner,
        repo,
        pull_number: opts.prNumber,
        per_page: 100,
      }),
      ["pulls.listReviews", owner, repo, opts.prNumber, 100],
    ),
    withAuthRetry((oct) =>
      oct.issues.listComments({
        owner,
        repo,
        issue_number: opts.prNumber,
        per_page: 100,
      }),
      ["issues.listComments", owner, repo, opts.prNumber, 100],
    ),
  ]);
  const items: PrTimelineItem[] = [];
  for (const r of reviews.data) {
    if (r.state === "PENDING") continue;
    items.push({
      kind: "review",
      id: r.id,
      author: r.user?.login ?? "",
      authorAvatarUrl: r.user?.avatar_url ?? null,
      state: r.state ?? "",
      body: r.body ?? "",
      url: r.html_url ?? null,
      createdAt: new Date(r.submitted_at ?? 0).getTime(),
      editedAt: null,
    });
  }
  for (const c of comments.data) {
    items.push({
      kind: "comment",
      id: c.id,
      author: c.user?.login ?? "",
      authorAvatarUrl: c.user?.avatar_url ?? null,
      state: "",
      body: c.body ?? "",
      url: c.html_url ?? null,
      createdAt: new Date(c.created_at).getTime(),
      editedAt: githubEditedAt(c.created_at, c.updated_at),
    });
  }
  return items.sort((a, b) => a.createdAt - b.createdAt);
}

/** Post a top-level comment on the PR conversation. */
export async function addPrComment(
  opts: {
    workspaceId: string;
    prNumber: number;
    body: string;
  },
  repository?: { owner: string; repo: string },
): Promise<{
  id: number;
  url: string;
}> {
  if (!opts.body || !opts.body.trim()) {
    throw new GitError({
      code: "VALIDATION_FAILED",
      message: "Comment body is empty",
    });
  }
  const { owner, repo } = await githubRepositoryFor(
    opts.workspaceId,
    repository,
  );
  const r = await withAuthRetry((oct) =>
    oct.issues.createComment({
      owner,
      repo,
      issue_number: opts.prNumber,
      body: opts.body,
    }),
  );
  return { id: r.data.id, url: r.data.html_url };
}

const REQUIRED_NAMES_TTL_MS = 10 * 60_000;
const requiredNamesCache = new WeakMap<OctokitClass, Map<string, { names: ReadonlySet<string> | null; expires: number }>>();

/** `requiredCheckNames`, remembered for ten minutes: the engine's reader asks again and again. */
export async function readRequiredCheckNames(owner: string, repo: string, base: string): Promise<ReadonlySet<string> | null> {
  return withAuthRetry(async (oct) => {
    let cache = requiredNamesCache.get(oct);
    if (!cache) requiredNamesCache.set(oct, cache = new Map());
    const key = JSON.stringify([owner.toLowerCase(), repo.toLowerCase(), base]);
    const known = cache.get(key);
    if (known && known.expires > Date.now()) return known.names;
    const names = await requiredCheckNames(owner, repo, base);
    cache.delete(key);
    cache.set(key, { names, expires: Date.now() + REQUIRED_NAMES_TTL_MS });
    while (cache.size > 128) cache.delete(cache.keys().next().value!);
    return names;
  });
}

/** Asks GitHub what is left of this hour, which it doesn't count. */
export async function readGithubRateLimits(): Promise<void> {
  noteGithubRateLimits((await withAuthRetry((oct) => oct.rateLimit.get())).data.resources);
}

export const readPullRequestHead = createPullRequestHeadReader({ withAuth: withAuthRetry });
export const readPullRequestBatch = createPullRequestBatchReader({
  withAuth: withAuthRetry,
  checksWithoutRollup: (owner, repo, sha, base) => readHeadChecks(owner, repo, sha, {
    required: base ? readRequiredCheckNames(owner, repo, base).catch(() => null) : Promise.resolve(null),
    deployments: Promise.resolve([]),
    checksRefused: true,
  }),
});

const inlineReview = createGithubInlineReviewService({
  repository: workspaceRemote,
  withAuth: withAuthRetry,
  refusedToToken: refusedToFineGrainedToken,
});
export const getPrInlineReview = inlineReview.get;
export const getPrReviewDiff = inlineReview.diff;
export const postPrLineComment = inlineReview.post;
export const replyPrReviewThread = inlineReview.reply;
export const setPrReviewThreadResolved = inlineReview.setResolved;
export const approvePr = inlineReview.approve;

export interface MergePrOptions {
  workspaceId: string;
  prNumber: number;
  method: "squash" | "merge" | "rebase";
  /** The head the person reviewed; GitHub refuses the merge if the PR has moved since. */
  expectedHeadSha?: string;
  commitTitle?: string;
  commitMessage?: string;
  /** Delete the remote head branch once merged (Settings › Git & PR › Merging). Never fails the merge. */
  deleteBranch?: boolean;
}

export async function mergePr(
  opts: MergePrOptions,
  repository?: { owner: string; repo: string },
): Promise<{ sha: string; branchDeletion?: PrBranchDeletion }> {
  const { owner, repo } = await githubRepositoryFor(
    opts.workspaceId,
    repository,
  );
  const result = await withAuthRetry((oct) =>
    oct.pulls.merge({
      owner,
      repo,
      pull_number: opts.prNumber,
      merge_method: opts.method,
      ...(opts.expectedHeadSha !== undefined ? { sha: opts.expectedHeadSha } : {}),
      ...(opts.commitTitle !== undefined
        ? { commit_title: opts.commitTitle }
        : {}),
      ...(opts.commitMessage !== undefined
        ? { commit_message: opts.commitMessage }
        : {}),
    }),
  );
  updateWorkspace(opts.workspaceId, { prState: "merged" });
  advanceLifecycle(opts.workspaceId, "done");
  if (!opts.deleteBranch) return { sha: result.data.sha };
  const branchDeletion = await deleteMergedHeadBranch(owner, repo, opts.prNumber).catch(
    (error: unknown): PrBranchDeletion => ({
      status: "failed",
      reason: isGitError(error) ? error.message : "GitHub didn't delete the branch.",
    }),
  );
  if (branchDeletion.status === "deleted") forgetPublishedBranch(opts.workspaceId, branchDeletion.branch);
  return { sha: result.data.sha, branchDeletion };
}

/** Deletes a merged PR's head branch on GitHub, as GitHub's own Delete branch button does. Leaves it when the
 *  repository deletes head branches itself, the head is a fork, the default or a protected branch, has moved since the
 *  merge, or is still the head or base of another open PR. */
async function deleteMergedHeadBranch(owner: string, repo: string, prNumber: number): Promise<PrBranchDeletion> {
  const [{ data: pull }, settings] = await Promise.all([
    withAuthRetry((oct) => oct.pulls.get({ owner, repo, pull_number: prNumber })),
    readRepositorySettings(owner, repo),
  ]);
  const branch = pull.head.ref;
  const skipped = (reason: string): PrBranchDeletion => ({ status: "skipped", branch, reason });
  if (!pull.merged_at) return skipped("not-merged");
  if (pull.head.repo?.full_name?.toLowerCase() !== `${owner}/${repo}`.toLowerCase()) return skipped("fork");
  if (settings?.delete_branch_on_merge === true) return skipped("repository");
  if (branch === (settings?.default_branch ?? pull.base.repo?.default_branch)) return skipped("default");
  const head = await withAuthRetry((oct) =>
    oct.repos.getBranch({ owner, repo, branch }).then(
      ({ data }) => ({ protected: data.protected === true, sha: data.commit?.sha }),
      (error: unknown) => {
        if (githubStatus(error) === 404) return null;
        throw error;
      },
    ),
  );
  if (!head) return skipped("gone");
  if (head.protected) return skipped("protected");
  if (head.sha !== pull.head.sha) return skipped("moved");
  for (const filter of [{ head: `${owner}:${branch}` }, { base: branch }]) {
    const open = await withAuthRetry((oct) => oct.pulls.list({ owner, repo, state: "open", per_page: 1, ...filter }));
    if (open.data.length > 0) return skipped("open-pull-requests");
  }
  await withAuthRetry((oct) =>
    oct.git.deleteRef({ owner, repo, ref: `heads/${branch}` }).catch((error: unknown) => {
      // GitHub deleted it first (the repository's own setting, or another client).
      if (githubStatus(error) !== 422 && githubStatus(error) !== 404) throw error;
    }),
  );
  return { status: "deleted", branch };
}

export interface PrAutoMergeOptions {
  workspaceId: string;
  prNumber: number;
  enable: boolean;
  /** Required to turn it on: the method GitHub merges with once the PR can merge. */
  method?: "squash" | "merge" | "rebase";
  /** The head the person saw; GitHub refuses to arm auto-merge for a PR that has moved since. */
  expectedHeadSha?: string;
}

const ENABLE_AUTO_MERGE = `mutation($id: ID!, $method: PullRequestMergeMethod!, $head: GitObjectID) {
  enablePullRequestAutoMerge(input: { pullRequestId: $id, mergeMethod: $method, expectedHeadOid: $head }) {
    pullRequest { autoMergeRequest { mergeMethod enabledAt } }
  }
}`;
const DISABLE_AUTO_MERGE = `mutation($id: ID!) {
  disablePullRequestAutoMerge(input: { pullRequestId: $id }) { pullRequest { autoMergeRequest { mergeMethod enabledAt } } }
}`;

/** GitHub's refusal to arm auto-merge, in plain words. Keep in sync with autoMergeRefusal in
 *  apps/control-plane/src/cloud/github-api.ts. */
export function autoMergeRefusal(message: string | undefined): string {
  const lower = (message ?? "").toLowerCase();
  if (/auto.?merge.*(not allowed|disabled|not enabled)|allow auto.?merge/.test(lower))
    return "Auto-merge is turned off for this repository.";
  if (/clean status|is in (a )?clean/.test(lower)) return "This pull request can be merged now.";
  if (/permission|not authorized|forbidden|resource not accessible/.test(lower))
    return "Your GitHub connection can't turn on auto-merge here.";
  if (/head (sha|oid|ref).*(changed|expected|not match)|expected head/.test(lower))
    return "The pull request changed. Refresh and try again.";
  return "GitHub couldn't turn on auto-merge for this pull request.";
}

/** Turns GitHub auto-merge on (with a merge method) or off for an open PR, and returns the request now armed. */
export async function setPrAutoMerge(
  opts: PrAutoMergeOptions,
  repository?: { owner: string; repo: string },
): Promise<{ autoMerge: PR["autoMerge"] }> {
  const { owner, repo } = await githubRepositoryFor(opts.workspaceId, repository);
  const { data: pull } = await withAuthRetry((oct) => oct.pulls.get({ owner, repo, pull_number: opts.prNumber }));
  if (opts.expectedHeadSha && pull.head.sha !== opts.expectedHeadSha) {
    throw new GitError({ code: "PR_CHANGED", message: "The pull request changed on GitHub." });
  }
  if (opts.enable && !opts.method) {
    throw new GitError({ code: "VALIDATION_FAILED", message: "Choose a merge method for auto-merge." });
  }
  type Reply = Record<string, { pullRequest?: { autoMergeRequest?: unknown } | null } | null | undefined>;
  let reply: Reply | undefined;
  try {
    reply = await withAuthRetry((oct) =>
      oct.graphql<Reply>(opts.enable ? ENABLE_AUTO_MERGE : DISABLE_AUTO_MERGE, {
        id: pull.node_id,
        ...(opts.enable ? { method: opts.method!.toUpperCase(), head: pull.head.sha } : {}),
      }),
    );
  } catch (error) {
    if (isGitError(error) && error.code !== "GITHUB_API_ERROR") throw error;
    const cause = isGitError(error) ? (error as { cause?: unknown }).cause : error;
    const message = (cause as { errors?: Array<{ message?: string }> } | null)?.errors?.[0]?.message ??
      (cause instanceof Error ? cause.message : undefined);
    throw new GitError({
      code: "GITHUB_API_ERROR",
      message: opts.enable ? autoMergeRefusal(message) : "GitHub couldn't turn off auto-merge for this pull request.",
      context: { reason: "auto-merge-refused" },
    });
  }
  const pullRequest = reply?.[opts.enable ? "enablePullRequestAutoMerge" : "disablePullRequestAutoMerge"]?.pullRequest;
  return { autoMerge: projectPrMergeState({ autoMergeRequest: pullRequest?.autoMergeRequest ?? null }).autoMerge ?? null };
}

/** Archive's own remote cleanup has nothing left to delete once the merged branch is gone. */
function forgetPublishedBranch(workspaceId: string, branch: string | undefined): void {
  try {
    const record = getWorkspaceMeta(workspaceId, "published_branch");
    if (record && (JSON.parse(record) as { branch?: unknown }).branch === branch)
      setWorkspaceMeta(workspaceId, "published_branch", "");
  } catch {
    // A missing workspace row or unreadable record leaves archive to try, and tolerate, the deletion.
  }
}
