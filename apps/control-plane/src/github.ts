import { devConnectionRuntime } from "./dev-connections/runtime.js";
// The control plane keeps the GitHub client secret out of Electron. Single-use
// OAuth state and PKCE last 10 minutes; the account-bound handoff lasts 90 seconds
// before Electron stores the token pair in safeStorage.

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type pg from "pg";

import type { GithubBackendConfig } from "./config.js";
import { withSystemTx, withUserTx, type Tx } from "./db.js";
import { HttpError, requireOrganizationMembership } from "./authz.js";
import { GithubCloudUserAccess } from "./github-user-access.js";
import { retireGithubPair, type CloudGithubConnections } from "./cloud/github-connections.js";
import { GithubReconnectRequired, syncGithubAuthorization, type GithubAccountIntent } from "./cloud/github-connections-store.js";
import { GithubRepositoryAuthority } from "./github-repository-authority.js";
export { mintGithubInstallationToken } from "./github-installation-tokens.js";
import { createGithubAppJwt } from "./github-app-jwt.js";
import { mountPreviewGithubReceivers, type previewGithubRouter } from "./github-preview-oauth.js";
import { githubCommitProfile, type GithubCommitProfile } from "./github-git-author.js";
import { rateLimit } from "./ratelimit.js";
import { rememberMcpRepositories } from "./mcp/repositories.js";
import { HOSTED_PAGE_STYLE_SOURCE, hostedPage } from "./hosted-page.js";

export { createGithubAppJwt };

const API_VERSION = "2026-03-10";
const OAUTH_STATE_TTL_MS = 10 * 60_000;
/** Allow 30 seconds after the hosted page's one-minute Open Zeros window
 * for Electron to complete the authenticated exchange. */
export const GITHUB_HANDOFF_TTL_MS = 90_000;
const MAX_INSTALLATION_PAGES = 10;
const MAX_REPOSITORY_COUNT_PROBES = 50;
const REPOSITORY_COUNT_CONCURRENCY = 4;
const GITHUB_REQUEST_TIMEOUT_MS = 15_000;
/** Bound the whole inventory conversation: per-call timeouts alone let pages
 * and count probes occupy a handler for minutes. A deadline leaves it incomplete. */
const GITHUB_FLOW_DEADLINE_MS = 30_000;

const NonceSchema = z
  .string()
  .trim()
  .min(32)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/);
const VariantSchema = z.literal("github.com");
const SchemeSchema = z.enum([
  "zeros",
  "zeros-alpha",
  "zeros-dev",
]);
const TokenSchema = z.string().trim().min(1).max(4096);
const RefreshBindingSchema = z
  .string()
  .trim()
  .min(32)
  .max(4096)
  .regex(/^zghrb_v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
const CloudInstallationTokenBodySchema = z
  .object({
    repositories: z
      .array(
        z
          .string()
          .trim()
          .min(1)
          .max(100)
          .regex(/^[A-Za-z0-9._-]+$/),
      )
      .min(1)
      .max(10)
      .refine((items) => new Set(items.map(item => item.toLowerCase())).size === items.length, {
        message: "Repository names must be unique",
      }),
    access: z.enum(["read", "write"]).default("read"),
  })
  .strict();

/** A desktop renews its cached account token this far ahead of expiry. */
const ACCOUNT_TOKEN_MIN_REMAINING_MS = 10 * 60_000;
// Strict response schemas: an account-mode answer never carries a refresh token or binding.
const AccountTokenSchema = z.object({
  accessToken: z.string().min(1).max(4096),
  expiresAtMs: z.number().int().positive(),
  login: z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/),
  githubUserId: z.string().regex(/^[1-9][0-9]{0,15}$/),
  connectionId: z.string().uuid(),
}).strict();
const AccountConnectionSchema = z.object({
  enabled: z.literal(true),
  connected: z.boolean(),
  login: z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/).optional(),
  githubUserId: z.string().regex(/^[1-9][0-9]{0,15}$/).optional(),
  connectionId: z.string().uuid().optional(),
  refreshExpiresAt: z.number().int().positive().optional(),
  reason: z.enum(["not_connected", "expired", "revoked"]).optional(),
}).strict();
const AccountAdoptSchema = z.object({
  outcome: z.enum(["adopted", "discarded", "deferred"]),
  token: AccountTokenSchema.optional(),
}).strict();
const AccountDisconnectSchema = z.object({ disconnected: z.literal(true), remotelyRevoked: z.boolean() }).strict();

type FetchLike = typeof fetch;

export interface GithubRouteDependencies {
  cloudGithub?: CloudGithubConnections;
  fetch?: FetchLike;
  now?: () => number;
  random?: (bytes: number) => Buffer;
  /** Cloud credentials stay server-side; Local keeps its existing handoff. */
  cloudCallback?: (state: string, code: string | undefined, denied: boolean, setupAction?: string) => Promise<"connected" | "updated">;
}

/** Abandoned handoffs can retain live refresh tokens after logical expiry;
 * sweep them without waiting for another user to connect. */
export async function cleanupExpiredGithubOauth(pool: pg.Pool): Promise<void> {
  await withSystemTx(pool, async (tx) => {
    await tx.query(
      `DELETE FROM github_oauth_handoffs WHERE expires_at <= now()`,
    );
    await tx.query(`DELETE FROM github_oauth_states WHERE expires_at <= now()`);
    await tx.query(`DELETE FROM cloud_github_oauth_states WHERE expires_at <= now()`);
  });
}

/** WORKER_EVENT_SCHEDULING: expired rows are at-rest hygiene. Every consumer's DELETE refuses `expires_at <= now()`,
 * and each new flow clears its owner's expired rows. */
export const GITHUB_OAUTH_CLEANUP_EVENT_MS = 10 * 60_000;

export function startGithubOauthCleanup(
  pool: pg.Pool,
  intervalMs = 60_000,
): () => void {
  let running = false;
  const sweep = async () => {
    if (running) return;
    running = true;
    try {
      await cleanupExpiredGithubOauth(pool);
    } catch {
      console.warn("[github] OAuth cleanup failed");
    } finally {
      running = false;
    }
  };
  void sweep();
  const timer = setInterval(() => void sweep(), intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

export interface GithubInstallation {
  installationId: number;
  appVariantKey: string;
  accountLogin: string;
  accountType: "User" | "Organization";
  targetType: string;
  repositoryCount: number | null;
  allRepositories: boolean;
  suspendedAt: string | null;
  createdAt: string | null;
  lastVerifiedAt: string;
  configureUrl: string | null;
}

interface GithubTokenBundle {
  accessToken: string;
  expiresAtMs: number;
  refreshToken: string;
  refreshTokenExpiresAtMs: number;
}

interface GithubInstallationSnapshot {
  installations: GithubInstallation[];
  /** False when the bounded paginator stopped at its safety ceiling. */
  complete: boolean;
}

interface PendingOauthState {
  owner_user_id: string;
  client_nonce: string;
  scheme: string;
  app_variant: string;
  flow_kind: "oauth" | "install";
  pkce_verifier: string | null;
  account_intent: GithubAccountIntent | null;
  expected_github_user_id: string | null;
  created_at: Date;
}

export type GithubOauthFlowKind = "oauth" | "install";

/** Account-level authorization counts as prior setup even when installation
 * inventory is unknown, so a second Mac reconnects instead of reinstalling.
 * Explicit recovery after a confirmed empty inventory may force installation. */
export function resolveGithubOauthFlowKind(input: {
  installRequested: boolean;
  forceInstallRequested: boolean;
  hasAuthorization: boolean;
  hasInstallation: boolean;
}): GithubOauthFlowKind {
  if (input.forceInstallRequested) return "install";
  return input.installRequested &&
    !(input.hasAuthorization || input.hasInstallation)
    ? "install"
    : "oauth";
}

function parse<T>(
  schema: z.ZodType<T, unknown>,
  value: unknown,
): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new HttpError(
      422,
      "invalid_input",
      result.error.issues[0]?.message ?? "Invalid input",
    );
  }
  return result.data;
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function base64url(value: Buffer): string {
  return value.toString("base64url");
}

function pkceChallenge(verifier: string): string {
  // PKCE S256 deliberately uses one SHA-256 digest over a high-entropy random
  // code verifier (RFC 7636); this value is not a user-chosen password.
  return base64url(createHash("sha256").update(verifier, "utf8").digest());
}

// Seal with the desktop nonce, of which Postgres retains only a hash, so
// backups and WAL contain ciphertext without its key. Row expiry cannot bound
// the lifetime of the refresh token inside it.

const HANDOFF_SEAL_INFO = "zeros-github-handoff.v1";
const HANDOFF_SEAL_IV_BYTES = 12;
const HANDOFF_SEAL_TAG_BYTES = 16;

function handoffSealKey(nonce: string): Buffer {
  return Buffer.from(
    hkdfSync(
      "sha256",
      Buffer.from(nonce, "utf8"),
      sha256(HANDOFF_SEAL_INFO),
      HANDOFF_SEAL_INFO,
      32,
    ),
  );
}

function sealHandoffToken(nonce: string, token: string): Buffer {
  const iv = randomBytes(HANDOFF_SEAL_IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", handoffSealKey(nonce), iv);
  const body = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

function openHandoffToken(nonce: string, sealed: Buffer): string {
  if (sealed.length <= HANDOFF_SEAL_IV_BYTES + HANDOFF_SEAL_TAG_BYTES) {
    throw new Error("sealed handoff token is truncated");
  }
  const iv = sealed.subarray(0, HANDOFF_SEAL_IV_BYTES);
  const tag = sealed.subarray(
    HANDOFF_SEAL_IV_BYTES,
    HANDOFF_SEAL_IV_BYTES + HANDOFF_SEAL_TAG_BYTES,
  );
  const decipher = createDecipheriv("aes-256-gcm", handoffSealKey(nonce), iv);
  decipher.setAuthTag(tag);
  return `${decipher.update(
    sealed.subarray(HANDOFF_SEAL_IV_BYTES + HANDOFF_SEAL_TAG_BYTES),
    undefined,
    "utf8",
  )}${decipher.final("utf8")}`;
}

interface RefreshBindingPayload {
  sharedApp?: { organizationId: string; credentialId: string };
  v: 1;
  /** Signing key version. Inside the signed payload because shipped desktops
   *  accept only the three-part `zghrb_v1` envelope. Absent on bindings that
   *  predate the keyring. */
  k?: number;
  ownerUserId: string;
  appVariant: string;
  refreshTokenHash: string;
  grantGeneration: string;
  expiresAtMs: number;
}

function refreshBindingSignature(secret: string, encodedPayload: string): Buffer {
  return createHmac("sha256", secret)
    .update("zeros-github-refresh-binding.v1\0", "utf8")
    .update(encodedPayload, "utf8")
    .digest();
}

function createRefreshBinding(
  config: GithubBackendConfig,
  input: {
    ownerUserId: string;
    appVariant: string;
    refreshToken: string;
    expiresAtMs: number;
    grantGeneration: string;
    sharedApp?: RefreshBindingPayload["sharedApp"];
  },
): string {
  const payload: RefreshBindingPayload = {
    v: 1,
    k: config.currentRefreshBindingKeyVersion,
    ownerUserId: input.ownerUserId,
    appVariant: input.appVariant,
    refreshTokenHash: base64url(sha256(input.refreshToken)),
    ...(input.sharedApp ? { sharedApp: input.sharedApp } : {}),
    grantGeneration: input.grantGeneration,
    expiresAtMs: input.expiresAtMs,
  };
  const encodedPayload = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url",
  );
  const secret = config.refreshBindingKeys[config.currentRefreshBindingKeyVersion]!;
  return `zghrb_v1.${encodedPayload}.${base64url(
    refreshBindingSignature(secret, encodedPayload),
  )}`;
}

function assertRefreshBinding(
  config: GithubBackendConfig,
  binding: string,
  input: {
    ownerUserId: string;
    appVariant: string;
    refreshToken: string;
    nowMs: number;
  },
): RefreshBindingPayload {
  const parts = binding.split(".");
  const [prefix, encodedPayload, encodedSignature] = parts;
  if (
    parts.length !== 3 ||
    prefix !== "zghrb_v1" ||
    !encodedPayload ||
    !encodedSignature
  ) {
    throw new HttpError(
      401,
      "github_binding_invalid",
      "The GitHub refresh authorization is invalid. Reconnect the GitHub App.",
    );
  }
  let signature: Buffer;
  let payload: RefreshBindingPayload;
  try {
    signature = Buffer.from(encodedSignature, "base64url");
    payload = JSON.parse(
      Buffer.from(encodedPayload, "base64url").toString("utf8"),
    ) as RefreshBindingPayload;
  } catch {
    throw new HttpError(
      401,
      "github_binding_invalid",
      "The GitHub refresh authorization is invalid. Reconnect the GitHub App.",
    );
  }
  // A binding from before the keyring carries no version; it was signed with
  // the key that is now version 1, or with the OAuth client secret a seeded
  // keyring copied. Any configured key may verify it.
  const version = payload?.k;
  const candidates =
    version === undefined
      ? Object.values(config.refreshBindingKeys)
      : Number.isSafeInteger(version) && config.refreshBindingKeys[version as number]
        ? [config.refreshBindingKeys[version as number]!]
        : [];
  const validSignature = candidates.some((secret) => {
    const expected = refreshBindingSignature(secret, encodedPayload);
    return signature.length === expected.length && timingSafeEqual(signature, expected);
  });
  const validPayload =
    payload?.v === 1 &&
    payload.ownerUserId === input.ownerUserId &&
    payload.appVariant === input.appVariant &&
    z.string().uuid().safeParse(payload.grantGeneration).success &&
    payload.refreshTokenHash === base64url(sha256(input.refreshToken)) &&
    Number.isSafeInteger(payload.expiresAtMs) &&
    payload.expiresAtMs > input.nowMs;
  if (!validSignature || !validPayload) {
    throw new HttpError(
      401,
      "github_binding_invalid",
      "The GitHub refresh authorization is invalid. Reconnect the GitHub App.",
    );
  }
  // At most once per desktop per rotation: its refresh returns a binding signed
  // with the current key. A retired key is removable once this stops appearing.
  if (version !== config.currentRefreshBindingKeyVersion)
    console.info(
      `[github] refresh binding verified with retired key version ${version ?? "legacy"}; current is ${config.currentRefreshBindingKeyVersion}`,
    );
  return payload;
}

function githubHeaders(token?: string): Record<string, string> {
  return {
    accept: "application/vnd.github+json",
    "x-github-api-version": API_VERSION,
    "user-agent": "zeros-control-plane",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
}

async function fetchWithTimeout(
  fetchImpl: FetchLike,
  input: string,
  init: RequestInit,
  deadlineAtMs?: number,
): Promise<Response> {
  // Never let one call outlive the route's aggregate deadline.
  const budget =
    deadlineAtMs === undefined
      ? GITHUB_REQUEST_TIMEOUT_MS
      : Math.min(GITHUB_REQUEST_TIMEOUT_MS, deadlineAtMs - Date.now());
  if (budget <= 0) {
    throw new HttpError(
      503,
      "github_timeout",
      "GitHub did not answer in time.",
    );
  }
  try {
    return await fetchImpl(input, {
      ...init,
      signal: init.signal ?? AbortSignal.timeout(budget),
    });
  } catch {
    throw new HttpError(
      503,
      "github_unavailable",
      "GitHub is temporarily unavailable.",
    );
  }
}

async function responseJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function stringField(value: unknown, maxLength = 500): string | undefined {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= maxLength
    ? value
    : undefined;
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined;
}

export async function exchangeGithubToken(
  fetchImpl: FetchLike,
  config: GithubBackendConfig,
  params: URLSearchParams,
  nowMs: number,
): Promise<GithubTokenBundle> {
  const response = await fetchWithTimeout(
    fetchImpl,
    `${config.webBaseUrl}/login/oauth/access_token`,
    {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/x-www-form-urlencoded",
        "user-agent": "zeros-control-plane",
      },
      body: params.toString(),
    },
  );
  const raw = await responseJson(response);
  const body =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  if (!response.ok || typeof body.error === "string") {
    // Only GitHub's explicit refresh-token refusal belongs to the user grant.
    // A bad client secret is our deployment problem and must never make the
    // desktop delete an otherwise valid rotating credential.
    const terminal = body.error === "bad_refresh_token";
    throw new HttpError(
      terminal ? 401 : 503,
      terminal ? "github_authorization_expired" : "github_oauth_failed",
      terminal
        ? "The GitHub authorization expired. Connect the GitHub App again."
        : "GitHub could not finish authorization.",
    );
  }

  const accessToken = stringField(body.access_token, 4096);
  if (!accessToken) {
    throw new HttpError(
      503,
      "github_bad_response",
      "GitHub returned an incomplete authorization response.",
    );
  }
  const expiresIn = positiveInteger(body.expires_in);
  const refreshToken = stringField(body.refresh_token, 4096);
  const refreshExpiresIn = positiveInteger(body.refresh_token_expires_in);
  if (
    !expiresIn ||
    !refreshToken ||
    !refreshExpiresIn ||
    refreshExpiresIn <= expiresIn
  ) {
    throw new HttpError(
      503,
      "github_bad_response",
      "GitHub returned a credential that cannot be rotated safely.",
    );
  }
  return {
    accessToken,
    expiresAtMs: nowMs + expiresIn * 1000,
    refreshToken,
    refreshTokenExpiresAtMs: nowMs + refreshExpiresIn * 1000,
  };
}

async function githubUser(
  fetchImpl: FetchLike,
  config: GithubBackendConfig,
  token: string,
): Promise<GithubCommitProfile> {
  const response = await fetchWithTimeout(
    fetchImpl,
    `${config.apiBaseUrl}/user`,
    { headers: githubHeaders(token) },
  );
  if (!response.ok) {
    throw new HttpError(
      response.status === 401 ? 401 : 503,
      response.status === 401
        ? "github_authorization_expired"
        : "github_unavailable",
      response.status === 401
        ? "GitHub rejected this authorization."
        : "GitHub is temporarily unavailable.",
    );
  }
  try { return githubCommitProfile(await responseJson(response)); }
  catch { throw new HttpError(503, "github_bad_response", "GitHub returned an incomplete user profile."); }
}

async function installationRepositoryCount(
  fetchImpl: FetchLike,
  config: GithubBackendConfig,
  token: string,
  installationId: number,
  deadlineAtMs?: number,
): Promise<number | null> {
  try {
    const response = await fetchWithTimeout(
      fetchImpl,
      `${config.apiBaseUrl}/user/installations/${installationId}/repositories?per_page=1`,
      { headers: githubHeaders(token) },
      deadlineAtMs,
    );
    if (!response.ok) return null;
    const raw = await responseJson(response);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const total = (raw as Record<string, unknown>).total_count;
    return typeof total === "number" &&
      Number.isSafeInteger(total) &&
      total >= 0
      ? total
      : null;
  } catch {
    // Repository cardinality enriches the Settings copy; it is not allowed to
    // turn a valid authorization into a failed connection.
    return null;
  }
}

function installationFromGithub(
  value: unknown,
  config: GithubBackendConfig,
  nowIso: string,
): Omit<GithubInstallation, "repositoryCount"> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  const installationId = positiveInteger(input.id);
  const appId = positiveInteger(input.app_id);
  const account =
    input.account && typeof input.account === "object"
      ? (input.account as Record<string, unknown>)
      : null;
  const accountLogin = account ? stringField(account.login, 100) : undefined;
  const accountType = account?.type;
  if (
    !installationId ||
    appId !== config.appId ||
    !accountLogin ||
    (accountType !== "User" && accountType !== "Organization")
  ) {
    return null;
  }
  const targetType = stringField(input.target_type, 100) ?? accountType;
  const selection = input.repository_selection;
  const suspendedAt = stringField(input.suspended_at) ?? null;
  const createdAt = stringField(input.created_at) ?? null;
  const htmlUrl = stringField(input.html_url, 2000) ?? null;
  return {
    installationId,
    appVariantKey: config.variantKey,
    accountLogin,
    accountType,
    targetType,
    allRepositories: selection === "all",
    suspendedAt,
    createdAt,
    lastVerifiedAt: nowIso,
    configureUrl:
      htmlUrl?.startsWith("https://") || htmlUrl?.startsWith("http://")
        ? htmlUrl
        : null,
  };
}

async function listGithubInstallations(
  fetchImpl: FetchLike,
  config: GithubBackendConfig,
  token: string,
  nowMs: number,
  deadlineAtMs = nowMs + GITHUB_FLOW_DEADLINE_MS,
  enrichCounts = true,
): Promise<GithubInstallationSnapshot> {
  const rawInstallations: unknown[] = [];
  let complete = false;
  for (let page = 1; page <= MAX_INSTALLATION_PAGES; page += 1) {
    if (page > 1 && Date.now() >= deadlineAtMs) break;
    const response = await fetchWithTimeout(
      fetchImpl,
      `${config.apiBaseUrl}/user/installations?per_page=100&page=${page}`,
      { headers: githubHeaders(token) },
      deadlineAtMs,
    );
    if (!response.ok) {
      throw new HttpError(
        response.status === 401 ? 401 : 503,
        response.status === 401
          ? "github_authorization_expired"
          : "github_unavailable",
        response.status === 401
          ? "GitHub rejected this authorization."
          : "GitHub installations could not be checked.",
      );
    }
    const raw = await responseJson(response);
    const pageRows =
      raw && typeof raw === "object" && !Array.isArray(raw)
        ? (raw as Record<string, unknown>).installations
        : null;
    if (!Array.isArray(pageRows)) {
      throw new HttpError(
        503,
        "github_bad_response",
        "GitHub returned an incomplete installation list.",
      );
    }
    rawInstallations.push(...pageRows);
    if (pageRows.length < 100) {
      complete = true;
      break;
    }
  }

  const nowIso = new Date(nowMs).toISOString();
  const installations = rawInstallations
    .map((value) => installationFromGithub(value, config, nowIso))
    .filter(
      (value): value is Omit<GithubInstallation, "repositoryCount"> =>
        value !== null,
    );
  // A valid-looking but wrong App ID silently filters out every installation;
  // diagnose that configuration error instead of treating the inventory as empty.
  if (rawInstallations.length > 0 && installations.length === 0) {
    console.warn(
      `[github] GitHub returned ${rawInstallations.length} installation(s) ` +
        `but none match GITHUB_APP_ID=${config.appId} — the configured App id ` +
        "is almost certainly wrong for this registration.",
    );
  }
  const result: GithubInstallation[] = installations.map((installation) => ({
    ...installation,
    repositoryCount: null,
  }));
  // Bound optional count probes by cardinality and concurrency to avoid an API burst.
  const probeCount = enrichCounts ? Math.min(result.length, MAX_REPOSITORY_COUNT_PROBES) : 0;
  for (
    let offset = 0;
    offset < probeCount;
    offset += REPOSITORY_COUNT_CONCURRENCY
  ) {
    // Counts are enrichment: past the deadline the remaining ones stay null
    // rather than extending the handler.
    if (Date.now() >= deadlineAtMs) break;
    const chunk = result.slice(
      offset,
      Math.min(offset + REPOSITORY_COUNT_CONCURRENCY, probeCount),
    );
    const counts = await Promise.all(
      chunk.map((installation) =>
        installationRepositoryCount(
          fetchImpl,
          config,
          token,
          installation.installationId,
          deadlineAtMs,
        ),
      ),
    );
    for (let index = 0; index < counts.length; index += 1) {
      result[offset + index] = {
        ...result[offset + index]!,
        repositoryCount: counts[index] ?? null,
      };
    }
  }
  return { installations: result, complete };
}

async function persistInstallations(
  tx: Tx,
  input: {
    ownerUserId: string;
    appVariant: string;
    installations: GithubInstallation[];
    complete: boolean;
  },
): Promise<void> {
  const installationIds = input.installations.map(
    (installation) => installation.installationId,
  );
  if (input.complete) {
    await tx.query(
      `DELETE FROM github_installations
       WHERE owner_user_id = $1
         AND app_variant = $2
         AND NOT (github_installation_id = ANY($3::bigint[]))`,
      [input.ownerUserId, input.appVariant, installationIds],
    );
  }
  for (const installation of input.installations) {
    await tx.query(
      `INSERT INTO github_installations (
         github_installation_id, app_variant, owner_user_id,
         account_login, account_type, target_type, repository_count,
         all_repositories, suspended_at, github_created_at, last_verified_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())
       ON CONFLICT (
         app_variant, github_installation_id, owner_user_id
       ) WHERE owner_user_id IS NOT NULL
       DO UPDATE SET
         account_login = EXCLUDED.account_login,
         account_type = EXCLUDED.account_type,
         target_type = EXCLUDED.target_type,
         repository_count = EXCLUDED.repository_count,
         all_repositories = EXCLUDED.all_repositories,
         suspended_at = EXCLUDED.suspended_at,
         github_created_at = EXCLUDED.github_created_at,
         last_verified_at = now(),
         updated_at = now()`,
      [
        installation.installationId,
        input.appVariant,
        input.ownerUserId,
        installation.accountLogin,
        installation.accountType,
        installation.targetType,
        installation.repositoryCount,
        installation.allRepositories,
        installation.suspendedAt,
        installation.createdAt,
      ],
    );
  }
}

async function persistAuthorization(
  tx: Tx,
  input: {
    pending: PendingOauthState;
    nonceHash: Buffer;
    bundle: GithubTokenBundle;
    login: string;
    githubUserId: string;
    gitName: string;
    installations: GithubInstallation[];
    installationsComplete: boolean;
    nowMs: number;
    referenceBindingId?: string;
    /** With the account connection, a same-user connect keeps every other device's binding. */
    keepSameUserGrant: boolean;
  },
): Promise<void> {
  const grantGeneration = (await tx.query<{ grant_generation: string }>(
    `INSERT INTO github_authorizations (
       owner_user_id, app_variant, github_login, github_user_id, git_author_name, last_verified_at, grant_generation
     ) VALUES ($1, $2, $3, $4, $5, now(), $6)
     ON CONFLICT (owner_user_id, app_variant)
     DO UPDATE SET
       github_login = EXCLUDED.github_login,
       github_user_id = EXCLUDED.github_user_id,
       git_author_name = EXCLUDED.git_author_name,
       grant_generation = CASE WHEN $7::boolean AND github_authorizations.github_user_id = EXCLUDED.github_user_id
         THEN github_authorizations.grant_generation ELSE EXCLUDED.grant_generation END,
       last_verified_at = now(),
       updated_at = now()
     RETURNING grant_generation`,
    [input.pending.owner_user_id, input.pending.app_variant, input.login, input.githubUserId, input.gitName, randomUUID(),
      input.keepSameUserGrant],
  )).rows[0]!.grant_generation;
  await persistInstallations(tx, {
    ownerUserId: input.pending.owner_user_id, appVariant: input.pending.app_variant,
    installations: input.installations, complete: input.installationsComplete,
  });
  if(input.referenceBindingId)await tx.query(`INSERT INTO dev_github_handoffs(nonce_hash,owner_user_id,binding_id,expires_at) VALUES($1,$2,$3,$4)`,
    [input.nonceHash,input.pending.owner_user_id,input.referenceBindingId,new Date(input.nowMs+GITHUB_HANDOFF_TTL_MS)]);
  else await tx.query(
    `INSERT INTO github_oauth_handoffs (
       nonce_hash, owner_user_id, app_variant, access_token_sealed,
       access_token_expires_at, refresh_token_sealed, refresh_token_expires_at,
       login, installations, installations_complete, expires_at, grant_generation
     )
     VALUES (
       $1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12
     )`,
    [
      input.nonceHash,
      input.pending.owner_user_id,
      input.pending.app_variant,
      sealHandoffToken(input.pending.client_nonce, input.bundle.accessToken),
      new Date(input.bundle.expiresAtMs),
      sealHandoffToken(input.pending.client_nonce, input.bundle.refreshToken),
      new Date(input.bundle.refreshTokenExpiresAtMs),
      input.login,
      JSON.stringify(input.installations),
      input.installationsComplete,
      new Date(input.nowMs + GITHUB_HANDOFF_TTL_MS),
      grantGeneration,
    ],
  );
  await tx.query(
    `INSERT INTO github_audit_log (
       owner_user_id, actor_id, action, subject
     ) VALUES ($1, $1, 'github.authorization.completed', $2::jsonb)`,
    [
      input.pending.owner_user_id,
      JSON.stringify({
        appVariant: input.pending.app_variant,
        installationCount: input.installations.length,
      }),
    ],
  );
}

/** Signed refresh bindings are stateless; the liveness row makes Disconnect
 * terminal. GitHub access-token revocation leaves the refresh grant usable. */
async function assertLiveAuthorization(
  tx: Tx,
  input: { ownerUserId: string; appVariant: string; grantGeneration: string },
  holdUntilCommit = false,
): Promise<void> {
  const live = await tx.query(
    `SELECT 1
     FROM github_authorizations
     WHERE owner_user_id = $1 AND app_variant = $2 AND grant_generation = $3
     ${holdUntilCommit ? "FOR SHARE" : ""}`,
    [input.ownerUserId, input.appVariant, input.grantGeneration],
  );
  if (live.rowCount === 0) {
    throw new HttpError(
      401,
      "github_authorization_expired",
      "The GitHub authorization was disconnected. Connect the GitHub App again.",
    );
  }
}

async function assertAuthorizedGithubLogin(
  tx: Tx,
  input: {
    ownerUserId: string;
    appVariant: string;
    login: string;
    githubUserId: string;
    gitName: string;
  },
): Promise<void> {
  const expected = await tx.query<{ github_login: string; github_user_id: string | null }>(
    `SELECT github_login, github_user_id
     FROM github_authorizations
     WHERE owner_user_id = $1 AND app_variant = $2 FOR UPDATE`,
    [input.ownerUserId, input.appVariant],
  );
  const expectedLogin = expected.rows[0]?.github_login;
  // An absent grant needs the reconnect code; account mismatch is a distinct,
  // non-recoverable credential error for the desktop.
  if (!expectedLogin) {
    throw new HttpError(
      401,
      "github_authorization_expired",
      "The GitHub authorization was disconnected. Connect the GitHub App again.",
    );
  }
  const expectedId = expected.rows[0]?.github_user_id;
  if (expectedId != null ? expectedId !== input.githubUserId : expectedLogin.toLowerCase() !== input.login.toLowerCase()) {
    throw new HttpError(
      403,
      "github_account_mismatch",
      `GitHub signed in as @${input.login}, but this Zeros account uses @${expectedLogin}. Sign in to GitHub as @${expectedLogin}, or disconnect the GitHub App in Personal → Integrations → GitHub first.`,
    );
  }
  await tx.query(
    `UPDATE github_authorizations
     SET github_user_id = $3, git_author_name = $4, github_login = $5, last_verified_at = now(), updated_at = now()
     WHERE owner_user_id = $1 AND app_variant = $2`,
    [input.ownerUserId, input.appVariant, input.githubUserId, input.gitName, input.login],
  );
}

/** GitHub revokes only this access token; the grant, refresh token and
 * installation survive. assertLiveAuthorization enforces local disconnects. */
export async function revokeGithubAccessToken(
  fetchImpl: FetchLike,
  config: GithubBackendConfig,
  accessToken: string,
): Promise<boolean> {
  const response = await fetchWithTimeout(
    fetchImpl,
    `${config.apiBaseUrl}/applications/${encodeURIComponent(
      config.clientId,
    )}/token`,
    {
      method: "DELETE",
      headers: {
        ...githubHeaders(),
        authorization: `Basic ${Buffer.from(
          `${config.clientId}:${config.clientSecret}`,
          "utf8",
        ).toString("base64")}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ access_token: accessToken }),
    },
  );
  // 404 means GitHub has no such token — already gone is success.
  return response.ok || response.status === 404;
}

/** Send browser-only handoff material in the fragment so the hosted completion
 * page can offer an exact-channel Open Zeros link without exposing the nonce
 * to Cloudflare request logs, referrers, or query-string analytics. */
export function githubCompletionUrl(
  completionPageUrl: string,
  pending: Pick<PendingOauthState, "scheme" | "client_nonce">,
  error?: string,
): string {
  const url = new URL(completionPageUrl);
  url.hash = new URLSearchParams({
    scheme: pending.scheme,
    nonce: pending.client_nonce,
    ...(error ? { error } : {}),
  }).toString();
  return url.toString();
}

function installUrl(config: GithubBackendConfig, state?: string): string {
  const url = new URL(
    `/apps/${encodeURIComponent(config.appSlug)}/installations/new`,
    `${config.webBaseUrl}/`,
  );
  if (state) url.searchParams.set("state", state);
  return url.toString();
}

/** Missing App configuration must answer a distinct 503 even before auth,
 * so the desktop can distinguish unavailable sign-in from an expired session. */
export function createGithubUnconfiguredRoutes(): Hono {
  const app = new Hono();
  app.all("/v1/github/*", (c) =>
    c.json(
      {
        error: {
          code: "github_not_configured",
          message:
            "GitHub sign-in is not configured on this Zeros control plane.",
        },
      },
      503,
    ),
  );
  return app;
}

/** Public callback. Mount this before the `/v1/*` authentication middleware. */
export function createGithubPublicRoutes(
  pool: pg.Pool,
  config: GithubBackendConfig,
  dependencies: GithubRouteDependencies = {},
  previewRouter?: ReturnType<typeof previewGithubRouter>,
): Hono {
  const app = new Hono();
  const fetchImpl = dependencies.fetch ?? fetch;
  const now = dependencies.now ?? Date.now;

  app.get("/v1/github/oauth/callback", async (c) => {
    const setupAction = c.req.query("setup_action");
    if (c.req.query("state") === undefined && (setupAction === "install" || setupAction === "update")) {
      // GitHub returns here after repository access changes on its own page. Without
      // a Zeros state there is nothing to exchange, and the change already applied.
      c.header("Content-Security-Policy", `default-src 'none'; style-src ${HOSTED_PAGE_STYLE_SOURCE}; frame-ancestors 'none'`);
      c.header("Referrer-Policy", "no-referrer");
      return c.html(hostedPage(
        "GitHub access updated",
        `<div class="title">GitHub access updated</div>
      <div class="sub">Return to Zeros to continue. You can close this tab.</div>`,
      ));
    }
    // Hash the validated, trimmed nonce; validation and lookup must use the same bytes.
    const parsedState = NonceSchema.safeParse(c.req.query("state") ?? "");
    if (!parsedState.success) {
      throw new HttpError(422, "invalid_oauth_state", "Invalid OAuth state.");
    }
    const state = parsedState.data;
    if (state.startsWith("zcg_") && dependencies.cloudCallback) {
      const outcome = await dependencies.cloudCallback(state, c.req.query("code"), !!c.req.query("error"), setupAction);
      const title = outcome === "updated" ? "GitHub access updated" : "GitHub connected";
      c.header("Content-Security-Policy", `default-src 'none'; style-src ${HOSTED_PAGE_STYLE_SOURCE}; frame-ancestors 'none'`);
      c.header("Referrer-Policy", "no-referrer");
      return c.html(hostedPage(
        title,
        `<div class="title">${title}</div>
      <div class="sub">Return to Zeros to continue. You can close this tab.</div>`,
      ));
    }
    return finishDesktopCallback(c, state, c.req.query("code"), c.req.query("error"));
  });

  async function finishDesktopCallback(c: Context, state: string, code?: string, oauthError?: string) {
    // Keep expiry sweeps off this unauthenticated route to prevent arbitrary
    // table-wide writes. The atomic DELETE and expiry predicate guard this state.
    const pending = await withSystemTx(pool, async (tx) => {
      const result = await tx.query<PendingOauthState>(
        `DELETE FROM github_oauth_states
         WHERE state_hash = $1 AND expires_at > now()
         RETURNING owner_user_id, client_nonce, scheme, app_variant,
                   flow_kind, pkce_verifier, account_intent, expected_github_user_id, created_at`,
        [sha256(state)],
      );
      return result.rows[0] ?? null;
    });
    if (!pending) {
      throw new HttpError(
        422,
        "oauth_state_expired",
        "This GitHub authorization expired. Start again from Zeros.",
      );
    }

    if (oauthError || !code) {
      return c.redirect(
        githubCompletionUrl(
          config.completionPageUrl,
          pending,
          oauthError === "access_denied" ? "access_denied" : "oauth_failed",
        ),
        302,
      );
    }

    try {
      const params = new URLSearchParams({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        code,
        redirect_uri: config.oauthCallbackUrl,
      });
      if (pending.flow_kind === "oauth" && pending.pkce_verifier) {
        params.set("code_verifier", pending.pkce_verifier);
      }
      const nowMs = now();
      const deadlineAtMs = nowMs + GITHUB_FLOW_DEADLINE_MS;
      const bundle = await exchangeGithubToken(
        fetchImpl,
        config,
        params,
        nowMs,
      );
      // The spent code has minted a long-lived credential: record its identity even
      // when optional inventory fails, keeping unknown distinct from confirmed empty.
      const { login, githubUserId, gitName } = await githubUser(fetchImpl, config, bundle.accessToken);
      let installationSnapshot: GithubInstallationSnapshot = {
        installations: [],
        complete: false,
      };
      try {
        installationSnapshot = await listGithubInstallations(
          fetchImpl,
          config,
          bundle.accessToken,
          nowMs,
          deadlineAtMs,
        );
      } catch (error) {
        // A 401 means the token we just minted is already unusable — that is
        // not a partial inventory, so it still fails the flow.
        if (error instanceof HttpError && error.status === 401) throw error;
        console.warn(
          `[github] installation inventory unavailable during connect: ${
            error instanceof HttpError
              ? error.code
              : error instanceof Error
                ? error.name
                : "unknown"
          }`,
        );
      }
      const account = pending.account_intent && config.accountConnection ? dependencies.cloudGithub : undefined;
      if (account && pending.account_intent) {
        // The pair goes straight into the account connection; the desktop's deep link
        // only asks for a token, so no handoff carries a refresh token.
        const installations = installationSnapshot;
        try {
          await account.saveAccount(pending.owner_user_id,
            { intent: pending.account_intent, expectedGithubUserId: pending.expected_github_user_id,
              startedAt: pending.created_at, select: "if-unset" },
            { id: githubUserId, login },
            { method: "github-app", accessToken: bundle.accessToken, refreshToken: bundle.refreshToken,
              expiresAt: bundle.expiresAtMs, refreshExpiresAt: bundle.refreshTokenExpiresAtMs },
            async (tx, saved) => {
              await syncGithubAuthorization(tx, pending.owner_user_id, { id: githubUserId, login, name: gitName }, saved.outcome === "switched");
              await persistInstallations(tx, { ownerUserId: pending.owner_user_id, appVariant: pending.app_variant,
                installations: installations.installations, complete: installations.complete || saved.outcome === "switched" });
            });
        } catch (error) {
          if (error instanceof HttpError && error.code === "github_account_mismatch")
            return c.redirect(githubCompletionUrl(config.completionPageUrl, pending, "github_account_mismatch"), 302);
          // A disconnect since this attempt began ended it: the desktop starts again.
          if (error instanceof HttpError && error.code === "github_authorization_changed")
            return c.redirect(githubCompletionUrl(config.completionPageUrl, pending, "authorization_expired"), 302);
          throw error;
        }
        return c.redirect(githubCompletionUrl(config.completionPageUrl, pending), 302);
      }
      const dev=devConnectionRuntime(pool);
      const reference=dev?await dev.connectGithub(pending.owner_user_id,{kind:'github-app',accessToken:bundle.accessToken,refreshToken:bundle.refreshToken,
        expiresAt:Math.floor(bundle.expiresAtMs/1000),refreshExpiresAt:Math.floor(bundle.refreshTokenExpiresAtMs/1000),accountId:githubUserId,appId:String(config.appId),clientId:config.clientId}):null;
      await withSystemTx(pool, async (tx) => {
        await persistAuthorization(tx, {
          ...(reference?{referenceBindingId:reference.bindingId}:{}),
          pending,
          nonceHash: sha256(pending.client_nonce),
          bundle,
          login, githubUserId, gitName,
          installations: installationSnapshot.installations,
          installationsComplete: installationSnapshot.complete,
          // Start the desktop handoff window after the GitHub round trips.
          nowMs: now(),
          keepSameUserGrant: config.accountConnection === true && !dev,
        });
      });
      return c.redirect(
        githubCompletionUrl(config.completionPageUrl, pending),
        302,
      );
    } catch (error) {
      const kind =
        error instanceof HttpError &&
        error.code === "github_authorization_expired"
          ? "authorization_expired"
          : "github_unavailable";
      // Redirects hide callback failures in HTTP logs; retain only the classification, never tokens or URLs.
      console.error(
        `[github] oauth callback failed (reported as ${kind}): ${
          error instanceof HttpError
            ? `${error.status} ${error.code}`
            : "internal"
        }`,
      );
      return c.redirect(
        githubCompletionUrl(config.completionPageUrl, pending, kind),
        302,
      );
    }
  }

  if (previewRouter) mountPreviewGithubReceivers(app, previewRouter, finishDesktopCallback, dependencies.cloudCallback);

  return app;
}

/** Authenticated routes. Mount after the standard authentication middleware. */
export function createGithubRoutes(
  pool: pg.Pool,
  config: GithubBackendConfig,
  dependencies: GithubRouteDependencies = {},
): Hono {
  const app = new Hono();
  const fetchImpl = dependencies.fetch ?? fetch;
  const now = dependencies.now ?? Date.now;
  const random = dependencies.random ?? randomBytes;


  const dev=devConnectionRuntime(pool);
  const referenceMetadata=async(userId:string,organizationId?:string,bindingId?:string)=>{
    if(!dev)throw new HttpError(404,'not_found','Dev references are unavailable');
    const reference=await dev.githubReference(userId,organizationId,bindingId);
    const access=await dev.githubGrant(userId,reference.org_id,{action:'github:catalog'},reference.binding_id);
    const identity=await githubUser(fetchImpl,config,access.material.accessToken);
    if(identity.githubUserId!==reference.reference.accountId)throw new HttpError(403,'github_authorization_changed','GitHub connection changed');
    const inventory=await listGithubInstallations(fetchImpl,config,access.material.accessToken,now(),now()+GITHUB_FLOW_DEADLINE_MS,false);
    await withSystemTx(pool,async tx=>{
      await requireOrganizationMembership(tx,reference.org_id,userId);
      await persistInstallations(tx,{ownerUserId:userId,appVariant:config.variantKey,installations:inventory.installations,complete:inventory.complete});
      await tx.query(`INSERT INTO github_authorizations(owner_user_id,app_variant,github_login,github_user_id,git_author_name,last_verified_at)
        VALUES($1,$2,$3,$4,$5,now()) ON CONFLICT(owner_user_id,app_variant) DO UPDATE SET github_login=EXCLUDED.github_login,
        github_user_id=EXCLUDED.github_user_id,git_author_name=EXCLUDED.git_author_name,last_verified_at=now(),updated_at=now()`,
      [userId,config.variantKey,identity.login,identity.githubUserId,identity.gitName]);
    });
    const r=reference.reference;
    return {reference:{mode:'dev-reference' as const,bindingId:r.bindingId,connectionId:r.connectionId,generationId:r.generationId,issuer:reference.issuer,
      subject:reference.subject,organization:r.organization,accountId:r.accountId,appScope:r.appScope,backendOrigin:new URL(config.oauthCallbackUrl).origin},
      login:identity.login,variantKey:config.variantKey,installationCount:inventory.installations.length};
  };
  if(dev){
    app.post('/v1/github/dev-reference',bodyLimit({maxSize:4096}),async c=>{
      const input=parse(z.object({organizationId:z.string().uuid().optional()}).strict(),await c.req.json());
      return c.json(await referenceMetadata(c.get('user').id,input.organizationId));
    });
    app.post('/v1/github/dev-reference/reattach',bodyLimit({maxSize:4096}),async c=>{
      const input=parse(z.object({bindingId:z.string().uuid(),organizationId:z.string().uuid()}).strict(),await c.req.json());
      await dev.reattach(c.get('user').id,input.organizationId,input.bindingId);
      return c.json(await referenceMetadata(c.get('user').id,input.organizationId));
    });
    app.post('/v1/github/dev-reference/remove',bodyLimit({maxSize:4096}),async c=>{
      const input=parse(z.object({bindingId:z.string().uuid(),scope:z.enum(['local','organization','global'])}).strict(),await c.req.json());
      const row=await dev.githubReference(c.get('user').id,undefined,input.bindingId);
      return c.json(await dev.remove(c.get('user').id,row.org_id,input.bindingId,input.scope));
    });
  }
  const cloudScope = { organizationId: z.string().uuid() };
  const cloudAuthority=dev?{devReference:z.string().uuid()}:{accessToken:TokenSchema};
  const cloudRequest = z.discriminatedUnion("action", [
    z.object({ ...cloudScope, ...cloudAuthority, action: z.literal("catalog") }).strict(),
    z.object({ ...cloudScope, ...cloudAuthority, action: z.literal("connect"), installationId: z.string().uuid() }).strict(),
    z.object({ ...cloudScope, ...cloudAuthority, action: z.literal("repositories"), installationId: z.string().uuid(), page: z.number().int().min(1).max(100).default(1) }).strict(),
    z.object({ ...cloudScope, ...cloudAuthority, action: z.literal("source"), owner: z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/), repository: z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/), installationId: z.string().uuid().optional() }).strict(),
    z.object({ organizationId: z.string().uuid(), action: z.literal("disconnect"), installationId: z.string().uuid() }).strict(),
  ]);
  app.post("/v1/github/cloud", bodyLimit({ maxSize: 8192 }), rateLimit("github-cloud", 40, 60_000), async c => {
    c.header("Cache-Control", "no-store");
    const parsed = cloudRequest.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) throw new HttpError(422,"invalid_input","Invalid cloud GitHub request.");
    let body = parsed.data;
    const userId = c.get("user").id;
    // Convert a member-bound reference into backend-only access before entering
    // the released permission and constrained write-proxy implementation.
    let devBinding:string|undefined;
    if(dev&&body.action!=='disconnect'){
      devBinding=('devReference' in body ? body.devReference : undefined) as string|undefined;
      if(!devBinding)throw new HttpError(403,'github_authorization_required','Dev GitHub reference required');
      const access=await dev.githubGrant(userId,body.organizationId,{action:'github:catalog'},devBinding);
      body={...body,accessToken:access.material.accessToken};
    }
    const member = (tx: Tx) => requireOrganizationMembership(tx, body.organizationId, userId);
    await withSystemTx(pool, member);
    if (body.action === "disconnect") {
      await withSystemTx(pool, async tx => {
        await member(tx);
        await tx.query("DELETE FROM cloud_github_connections WHERE org_id=$1 AND owner_user_id=$2 AND installation_id=$3", [body.organizationId,userId,body.installationId]);
      });
      return c.json({ disconnected: true });
    }
    const accessToken=('accessToken' in body ? body.accessToken : undefined);
    if(typeof accessToken!=='string')throw new HttpError(403,'github_authorization_required','GitHub access unavailable');
    const { login, githubUserId, gitName } = await githubUser(fetchImpl, config, accessToken);
    if(dev)await withSystemTx(pool,async tx=>{
      await member(tx);
      await tx.query(`INSERT INTO github_authorizations(owner_user_id,app_variant,github_login,github_user_id,git_author_name,last_verified_at)
        VALUES($1,$2,$3,$4,$5,now()) ON CONFLICT(owner_user_id,app_variant) DO UPDATE SET github_login=EXCLUDED.github_login,
        github_user_id=EXCLUDED.github_user_id,git_author_name=EXCLUDED.git_author_name,last_verified_at=now(),updated_at=now()`,[userId,config.variantKey,login,githubUserId,gitName]);
    });
    const authorize = async (tx: Tx) => {
      await member(tx);
      await assertAuthorizedGithubLogin(tx, { ownerUserId: userId, appVariant: config.variantKey, login, githubUserId, gitName });
      const row = (await tx.query<{ fingerprint: string | null }>("SELECT cloud_github_actor_fingerprint($1,$2) AS fingerprint", [body.organizationId,userId])).rows[0];
      if (!row?.fingerprint) throw new HttpError(404,"not_found","Organization GitHub connection is unavailable.");
      return row.fingerprint;
    };
    const fingerprint = await withSystemTx(pool, authorize);
    const live = await listGithubInstallations(fetchImpl, config, accessToken, now(), now() + GITHUB_FLOW_DEADLINE_MS, false);
    const installations = await withSystemTx(pool, async tx => {
      if (await authorize(tx) !== fingerprint) throw new HttpError(409,"github_authorization_changed","GitHub connection changed. Try again.");
      await persistInstallations(tx, { ownerUserId: userId, appVariant: config.variantKey, installations: live.installations, complete: false });
      return (await tx.query<{ id: string; installationId: string; connected: boolean }>(`SELECT installation.id,installation.github_installation_id AS "installationId",
        EXISTS(SELECT 1 FROM cloud_github_connections connection WHERE connection.org_id=$3 AND connection.owner_user_id=$1 AND connection.installation_id=installation.id) AS connected
        FROM github_installations installation WHERE installation.owner_user_id=$1 AND installation.app_variant=$2
          AND installation.github_installation_id=ANY($4::bigint[]) ORDER BY lower(installation.account_login),installation.id`,
      [userId,config.variantKey,body.organizationId,live.installations.map(row => row.installationId)])).rows;
    });
    const rows = installations.flatMap(row => {
      const liveRow = live.installations.find(item => item.installationId === Number(row.installationId));
      return liveRow ? [{ ...liveRow, id: row.id, connected: row.connected }] : [];
    });
    if (body.action === "catalog") return c.json({ login, installations: rows, complete: live.complete, installUrl: `https://github.com/apps/${encodeURIComponent(config.appSlug)}/installations/new` });
    const installation = rows.find(row => (body.action === "source" && !body.installationId)
      ? row.accountLogin.toLowerCase() === body.owner.toLowerCase() : row.id === body.installationId);
    if (!installation) throw new HttpError(404,"github_installation_not_found","This GitHub installation is not available to your account.");
    const api = new GithubCloudUserAccess(config, fetchImpl);
    await api.assertAccount(accessToken, login, installation);
    const repositories = body.action === "repositories" ? await api.repositories(accessToken, installation, body.page) : null;
    const source = body.action === "source" ? await api.source(accessToken, installation, body.owner, body.repository) : null;
    if(source&&dev&&devBinding)await dev.consentGithubRepository(userId,body.organizationId,devBinding,`${source.owner}/${source.name}`,false);
    await withSystemTx(pool, async tx => {
      if (await authorize(tx) !== fingerprint) throw new HttpError(409,"github_authorization_changed","GitHub connection changed. Try again.");
      await tx.query(`INSERT INTO cloud_github_connections(org_id,owner_user_id,installation_id) VALUES($1,$2,$3)
        ON CONFLICT(org_id,owner_user_id,installation_id) DO UPDATE SET verified_at=now()`, [body.organizationId,userId,installation.id]);
      if (source || repositories) await rememberMcpRepositories(tx, { organizationId: body.organizationId, userId,
        installationId: installation.id, fingerprint, repositories: source ? [source] : repositories!.repositories });
    });
    return c.json(source ? { installationId: installation.id, repository: source } : repositories ?? { connected: true, installationId: installation.id });
  });

  app.post(
    "/v1/github/oauth/start",
    rateLimit("github-oauth-start", 20, 10 * 60_000),
    async (c) => {
      const user = c.get("user");
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const nonce = parse(NonceSchema, body.nonce);
      const variant = parse(
        VariantSchema,
        body.variantKey ?? config.variantKey,
      );
      const scheme = parse(SchemeSchema, body.scheme);
      if (!config.desktopSchemes.includes(scheme)) {
        throw new HttpError(
          422,
          "invalid_scheme",
          "Unsupported desktop callback scheme.",
        );
      }
      // Only a control plane with the account connection honours an intent; older
      // behaviour ignores the field, as it ignores any unknown one.
      const accountIntent = config.accountConnection && dependencies.cloudGithub && !dev && body.intent !== undefined
        ? parse(z.enum(["connect", "reconnect", "switch"]), body.intent) : null;
      const expectedAccount = accountIntent === "reconnect"
        ? (await dependencies.cloudGithub!.store.account(user.id))?.row?.githubUserId ?? null : null;
      const forceInstallRequested = body.forceInstall === true;
      const installRequested =
        forceInstallRequested || body.installFlow !== false;
      const state = base64url(random(32));
      const randomPkceVerifier = base64url(random(48));
      const expiresAt = new Date(now() + OAUTH_STATE_TTL_MS);

      const flowKind = await withUserTx(pool, user.id, async (tx) => {
        let hasAuthorization = false;
        let hasInstallation = false;
        if (installRequested) {
          const known = await tx.query<{
            has_authorization: boolean;
            has_installation: boolean;
          }>(
            `SELECT
               EXISTS (
                 SELECT 1 FROM github_authorizations
                 WHERE owner_user_id = $1 AND app_variant = $2
               ) AS has_authorization,
               EXISTS (
                 SELECT 1 FROM github_installations
                 WHERE owner_user_id = $1 AND app_variant = $2
               ) AS has_installation`,
            [user.id, variant],
          );
          hasAuthorization = known.rows[0]?.has_authorization === true;
          hasInstallation = known.rows[0]?.has_installation === true;
        }
        const resolvedFlowKind = resolveGithubOauthFlowKind({
          installRequested,
          forceInstallRequested,
          hasAuthorization,
          hasInstallation,
        });
        const verifier =
          resolvedFlowKind === "oauth" ? randomPkceVerifier : null;
        await tx.query(
          `DELETE FROM github_oauth_states
           WHERE owner_user_id = $1
             AND (expires_at <= now() OR client_nonce = $2)`,
          [user.id, nonce],
        );
        const expectedGithubUserId = accountIntent === "reconnect" ? expectedAccount ?? (await tx.query<{ github_user_id: string | null }>(
          "SELECT github_user_id FROM github_authorizations WHERE owner_user_id=$1 AND app_variant=$2",
          [user.id, variant])).rows[0]?.github_user_id ?? null : null;
        await tx.query(
          `INSERT INTO github_oauth_states (
             state_hash, owner_user_id, client_nonce, scheme, app_variant,
             flow_kind, pkce_verifier, expires_at, account_intent, expected_github_user_id
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [
            sha256(state),
            user.id,
            nonce,
            scheme,
            variant,
            resolvedFlowKind,
            verifier,
            expiresAt,
            accountIntent,
            expectedGithubUserId,
          ],
        );
        return resolvedFlowKind;
      });

      if (flowKind === "install") {
        return c.json({
          authorizeUrl: installUrl(config, state),
          state,
          expiresAt: expiresAt.toISOString(),
          flowKind,
        });
      }
      const url = new URL("/login/oauth/authorize", `${config.webBaseUrl}/`);
      url.searchParams.set("client_id", config.clientId);
      url.searchParams.set("redirect_uri", config.oauthCallbackUrl);
      url.searchParams.set("state", state);
      url.searchParams.set("code_challenge", pkceChallenge(randomPkceVerifier));
      url.searchParams.set("code_challenge_method", "S256");
      return c.json({
        authorizeUrl: url.toString(),
        state,
        expiresAt: expiresAt.toISOString(),
        flowKind,
      });
    },
  );

  app.post(
    "/v1/github/oauth/exchange",
    rateLimit("github-oauth-exchange", 30, 10 * 60_000),
    async (c) => {
      const user = c.get("user");
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const nonce = parse(NonceSchema, body.nonce);
      if(dev){
        if (body.shared) throw new HttpError(409, "dev_reference_required", "This Dev environment uses hosted GitHub references.");
        const handoff=await withSystemTx(pool,async tx=>(await tx.query<{binding_id:string}>(`DELETE FROM dev_github_handoffs
          WHERE nonce_hash=$1 AND owner_user_id=$2 AND expires_at>clock_timestamp() RETURNING binding_id`,[sha256(nonce),user.id])).rows[0]);
        if(!handoff)throw new HttpError(404,'handoff_not_found','This Dev GitHub handoff expired or was already used');
        return c.json(await referenceMetadata(user.id,undefined,handoff.binding_id));
      }
      const row = await withUserTx(pool, user.id, async (tx) => {
        await tx.query(
          `DELETE FROM github_oauth_handoffs
           WHERE owner_user_id = $1 AND expires_at <= now()`,
          [user.id],
        );
        const result = await tx.query<{
          app_variant: string;
          access_token_sealed: Buffer;
          access_token_expires_at: Date;
          refresh_token_sealed: Buffer;
          refresh_token_expires_at: Date;
          login: string;
          installations: GithubInstallation[];
          installations_complete: boolean;
          grant_generation: string | null;
        }>(
          `DELETE FROM github_oauth_handoffs
           WHERE nonce_hash = $1
             AND owner_user_id = $2
             AND expires_at > now()
           RETURNING app_variant, access_token_sealed,
                     access_token_expires_at, refresh_token_sealed,
                     refresh_token_expires_at, login,
                     installations, installations_complete, grant_generation`,
          [sha256(nonce), user.id],
        );
        return result.rows[0] ?? null;
      });
      if (!row) {
        throw new HttpError(
          404,
          "handoff_not_found",
          "This GitHub handoff expired or was already used.",
        );
      }
      if (!row.grant_generation) throw new HttpError(401, "github_binding_invalid", "Reconnect GitHub to renew this authorization.");
      const grant = {
        ownerUserId: user.id,
        appVariant: row.app_variant,
        grantGeneration: row.grant_generation,
      };
      await withUserTx(pool, user.id, tx => assertLiveAuthorization(tx, grant));
      let accessToken: string;
      let refreshToken: string;
      try {
        accessToken = openHandoffToken(nonce, row.access_token_sealed);
        refreshToken = openHandoffToken(nonce, row.refresh_token_sealed);
      } catch (error) {
        // Only this control plane writes these bytes, so a failure here is a bug or
        // corruption, not a client error. The row is already consumed.
        console.error(
          `[github] handoff token could not be opened: ${
            error instanceof Error ? error.name : "unknown"
          }`,
        );
        throw new HttpError(
          503,
          "github_bad_response",
          "This GitHub handoff could not be read. Start the connection again.",
        );
      }
      const refreshTokenExpiresAtMs = new Date(
        row.refresh_token_expires_at,
      ).getTime();
      const expiresAtMs = new Date(row.access_token_expires_at).getTime();
      let sharedApp: RefreshBindingPayload["sharedApp"];
      if (body.shared !== undefined) {
        const shared = parse(z.object({ organizationId: z.string().uuid(), expected: z.string().regex(/^[a-f0-9]{64}$/),
          /** Setup started from the Mac's row: save Cloud's App without changing Cloud's selected method. */
          keepSelection: z.literal(true).optional() }).strict(), body.shared);
        if (!dependencies.cloudGithub) throw new HttpError(503, "github_not_configured", "Cloud GitHub is unavailable.");
        const identity = await githubUser(fetchImpl, config, accessToken);
        const account = config.accountConnection ? await dependencies.cloudGithub.store.account(user.id) : null;
        const material = { method: "github-app" as const, accessToken, refreshToken,
          expiresAt: expiresAtMs, refreshExpiresAt: refreshTokenExpiresAtMs };
        const live = (tx: Tx) => assertLiveAuthorization(tx, grant, true);
        // Every organization's App is the account connection: a same-user exchange replaces its
        // pair in place, so every earlier binding to the row keeps working. The binding names
        // the account row, which lives in Personal.
        const credentialId = account
          ? (await dependencies.cloudGithub.saveAccount(user.id,
            { intent: "legacy", organizationId: shared.organizationId, expected: shared.expected, select: !shared.keepSelection },
            { id: identity.githubUserId, login: identity.login }, material, live)).id
          : await dependencies.cloudGithub.store.save({ organizationId: shared.organizationId, userId: user.id }, shared.expected,
            { id: identity.githubUserId, login: identity.login }, material, live, shared.keepSelection ? { select: false } : {});
        sharedApp = { organizationId: account ? account.scope.organizationId : shared.organizationId, credentialId };
        // The rotating GitHub refresh token has one writer. The Mac holds a random
        // proof of possession bound to the saved row and the Zeros account.
        refreshToken = base64url(random(32));
      }
      return c.json({
        accessToken,
        expiresAtMs,
        ...(sharedApp ? { shared: true } : {}),
        refreshToken,
        refreshTokenExpiresAtMs,
        refreshBinding: createRefreshBinding(config, {
          ownerUserId: user.id,
          appVariant: row.app_variant,
          grantGeneration: row.grant_generation,
          refreshToken,
          expiresAtMs: refreshTokenExpiresAtMs,
          sharedApp,
        }),
        login: row.login,
        variantKey: row.app_variant,
        installations: row.installations,
        installationsComplete: row.installations_complete,
      });
    },
  );

  app.post(
    "/v1/github/oauth/refresh",
    rateLimit("github-oauth-refresh", 30, 60_000),
    async (c) => {
      if(dev)throw new HttpError(409,'dev_connection_connect_once','Connect once into the Dev broker');
      const user = c.get("user");
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const refreshToken = parse(TokenSchema, body.refreshToken);
      const refreshBinding = parse(RefreshBindingSchema, body.refreshBinding);
      const nowMs = now();
      const binding = assertRefreshBinding(config, refreshBinding, {
        ownerUserId: user.id,
        appVariant: config.variantKey,
        refreshToken,
        nowMs,
      });
      // Revoke deletes this row, so it is what makes Disconnect terminal. The
      // sibling /installations/refresh route already requires it.
      await withUserTx(pool, user.id, (tx) =>
        assertLiveAuthorization(tx, {
          ownerUserId: user.id,
          appVariant: config.variantKey,
          grantGeneration: binding.grantGeneration,
        }),
      );
      if (binding.sharedApp) {
        if (!dependencies.cloudGithub) throw new HttpError(503, "github_not_configured", "Cloud GitHub is unavailable.");
        const scope = { organizationId: binding.sharedApp.organizationId, userId: user.id };
        const rejected = body.rejectedTokenHash === undefined ? undefined : parse(z.string().regex(/^[a-f0-9]{64}$/), body.rejectedTokenHash);
        const account = config.accountConnection
          ? await dependencies.cloudGithub.store.account(user.id, binding.sharedApp.credentialId) : null;
        const personal = account?.scope.organizationId === binding.sharedApp.organizationId.toLowerCase();
        // Another organization's row that moved into the account connection keeps its id.
        const moved = !personal && !!account?.row && account.row.id === binding.sharedApp.credentialId;
        const ended = () => new HttpError(401, "github_authorization_expired", "This GitHub connection ended. Connect the GitHub App again.");
        if (personal && account.row?.id !== binding.sharedApp.credentialId) throw ended();
        const app = await dependencies.cloudGithub.deviceAppCredential(moved ? account!.scope : scope, binding.sharedApp.credentialId, rejected)
          .catch((error: unknown) => {
            // With the account connection no organization row is saved again, so a missing one is gone for good.
            throw account && error instanceof HttpError && error.code === "github_connection_required" ? ended() : error;
          });
        await withUserTx(pool, user.id, tx => assertLiveAuthorization(tx, binding));
        return c.json({ accessToken: app.accessToken, expiresAtMs: app.expiresAt, refreshToken,
          refreshTokenExpiresAtMs: app.refreshExpiresAt, refreshBinding: createRefreshBinding(config, {
            ...binding, refreshToken, expiresAtMs: app.refreshExpiresAt,
          }) });
      }
      const bundle = await exchangeGithubToken(
        fetchImpl,
        config,
        new URLSearchParams({
          client_id: config.clientId,
          client_secret: config.clientSecret,
          grant_type: "refresh_token",
          refresh_token: refreshToken,
        }),
        nowMs,
      );
      // Disconnect can commit during token rotation; recheck liveness and revoke
      // the newly issued access token before failing if the grant was removed.
      try {
        await withUserTx(pool, user.id, (tx) =>
          assertLiveAuthorization(tx, {
            ownerUserId: user.id,
            appVariant: config.variantKey,
            grantGeneration: binding.grantGeneration,
          }),
        );
      } catch (error) {
        await revokeGithubAccessToken(
          fetchImpl,
          config,
          bundle.accessToken,
        ).catch(() => undefined);
        throw error;
      }
      // After rotation, a failed audit must not suppress the new pair and leave
      // the desktop holding the consumed refresh token. Binding validation ran first.
      try {
        await withUserTx(pool, user.id, async (tx) => {
          await tx.query(
            `INSERT INTO github_audit_log (
               owner_user_id, actor_id, action, subject
             ) VALUES ($1, $1, 'github.credential.refreshed', $2::jsonb)`,
            [user.id, JSON.stringify({ appVariant: config.variantKey })],
          );
        });
      } catch (error) {
        console.warn(
          `[github] refresh audit failed after token rotation: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      return c.json({
        ...bundle,
        refreshBinding: createRefreshBinding(config, {
          ownerUserId: user.id,
          appVariant: config.variantKey,
          refreshToken: bundle.refreshToken,
          grantGeneration: binding.grantGeneration,
          expiresAtMs: bundle.refreshTokenExpiresAtMs,
        }),
      });
    },
  );

  app.post(
    "/v1/github/oauth/revoke",
    rateLimit("github-oauth-revoke", 10, 10 * 60_000),
    async (c) => {
      const user = c.get("user");
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const accessToken = parse(TokenSchema, body.accessToken);
      const refreshToken = parse(TokenSchema, body.refreshToken);
      const refreshBinding = parse(RefreshBindingSchema, body.refreshBinding);
      const binding = assertRefreshBinding(config, refreshBinding, {
        ownerUserId: user.id,
        appVariant: config.variantKey,
        refreshToken,
        nowMs: now(),
      });

      // The account connection outlives one desktop's legacy disconnect.
      const accountHeld = config.accountConnection && dependencies.cloudGithub
        ? !!(await dependencies.cloudGithub.store.account(user.id))?.row : false;
      // A retry or second device must not revoke or audit an already-disconnected grant again.
      const stillConnected = await withUserTx(pool, user.id, async (tx) => {
        const live = await tx.query(
          `SELECT 1 FROM github_authorizations
           WHERE owner_user_id = $1 AND app_variant = $2 AND grant_generation = $3`,
          [user.id, config.variantKey, binding.grantGeneration],
        );
        return (live.rowCount ?? 0) > 0;
      });
      if (!stillConnected) {
        return c.json({ revoked: true, remotelyRevoked: false });
      }

      let remotelyRevoked = false;
      let remoteFailure: string | null = null;
      if (accountHeld) {
        // The account keeps its GitHub grant and its row. Only the legacy liveness row
        // gets a new generation, before GitHub is asked anything, so every legacy proof
        // and binding ends here even when GitHub is unreachable. Account-mode desktops
        // read the account row and are unaffected.
        await withUserTx(pool, user.id, async (tx) => {
          const rotated = await tx.query(
            `UPDATE github_authorizations SET grant_generation = gen_random_uuid(), updated_at = now()
             WHERE owner_user_id = $1 AND app_variant = $2 AND grant_generation = $3 RETURNING owner_user_id`,
            [user.id, config.variantKey, binding.grantGeneration],
          );
          if (rotated.rowCount !== 1) return;
          await tx.query(
            `INSERT INTO github_audit_log (owner_user_id, actor_id, action, subject)
             VALUES ($1, $1, 'github.authorization.revoked', $2::jsonb)`,
            [user.id, JSON.stringify({ appVariant: config.variantKey, accountConnection: true })],
          );
        });
        // This desktop's own pair is also spent at GitHub (never the grant); a shared
        // pair belongs to the account connection and stays.
        if (!binding.sharedApp) {
          remotelyRevoked = await retireGithubPair(fetchImpl, config, { accessToken, refreshToken });
          if (!remotelyRevoked) remoteFailure = "github_refused";
        }
      } else if (!binding.sharedApp) {
        try {
          remotelyRevoked = await revokeGithubAccessToken(fetchImpl, config, accessToken);
          if (!remotelyRevoked) remoteFailure = "github_refused";
        } catch (error) {
          remoteFailure = error instanceof HttpError ? error.code : "github_unreachable";
        }
      }

      // Local metadata describes the Zeros-side connection, so remove it even
      // when GitHub is offline. The desktop also deletes its encrypted pair;
      // remote revocation remains best-effort and the access token is bounded.
      if (!accountHeld) await withUserTx(pool, user.id, async (tx) => {
        const removed = await tx.query(
          `DELETE FROM github_authorizations
           WHERE owner_user_id = $1 AND app_variant = $2 AND grant_generation = $3 RETURNING owner_user_id`,
          [user.id, config.variantKey, binding.grantGeneration],
        );
        // A reconnect can commit while GitHub is answering the old revoke.
        if (removed.rowCount !== 1) return;
        await tx.query(
          `DELETE FROM github_installations
           WHERE owner_user_id = $1 AND app_variant = $2`,
          [user.id, config.variantKey],
        );
        await tx.query(
          `INSERT INTO github_audit_log (
             owner_user_id, actor_id, action, subject
           ) VALUES ($1, $1, 'github.authorization.revoked', $2::jsonb)`,
          [
            user.id,
            JSON.stringify({
              appVariant: config.variantKey,
              remotelyRevoked,
            }),
          ],
        );
      });
      // Local disconnect already committed and blocks future refreshes; a remote
      // revocation failure must not report that the local operation failed.
      if (remoteFailure) {
        console.warn(
          `[github] local disconnect completed but GitHub token revocation ` +
            `did not (${remoteFailure}); the access token expires on its own.`,
        );
      }
      return c.json({ revoked: true, remotelyRevoked });
    },
  );

  const accountService = config.accountConnection ? dependencies.cloudGithub : undefined;
  const accountRoute = (handler: (c: Context, service: CloudGithubConnections, userId: string) => Promise<Response>) =>
    async (c: Context) => {
      c.header("Cache-Control", "no-store");
      if (!accountService)
        return c.json({ error: { code: "github_account_connection_unavailable", message: "This control plane has no account GitHub connection." } }, 404);
      if (dev) return c.json({ error: { code: "dev_connection_connect_once", message: "Connect once into the Dev broker" } }, 409);
      try {
        return await handler(c, accountService, c.get("user").id);
      } catch (error) {
        if (error instanceof GithubReconnectRequired)
          return c.json({ error: { code: error.code, message: error.message, reason: error.reason } }, 409);
        throw error;
      }
    };
  const accountBody = async (c: Context) => c.req.json().catch(() => ({}));
  const accountBodyLimit = bodyLimit({ maxSize: 16_384, onError: c => {
    c.header("Cache-Control", "no-store");
    return c.json({ error: { code: "payload_too_large", message: "Request is too large." } }, 413);
  } });
  app.post("/v1/github/token", accountBodyLimit, rateLimit("github-account-token", 60, 60_000), accountRoute(async (c, service, userId) => {
    const body = parse(z.object({ minRemainingMs: z.number().int().min(60_000).max(60 * 60_000).optional() }).strict(), await accountBody(c));
    return c.json(AccountTokenSchema.parse(await service.accountToken(userId,
      { minRemainingMs: body.minRemainingMs ?? ACCOUNT_TOKEN_MIN_REMAINING_MS })));
  }));
  app.post("/v1/github/token/report-failure", accountBodyLimit, rateLimit("github-account-token-failure", 10, 10 * 60_000),
    accountRoute(async (c, service, userId) => {
      const body = parse(z.object({ tokenSha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict(), await accountBody(c));
      return c.json(AccountTokenSchema.parse(await service.accountToken(userId,
        { minRemainingMs: ACCOUNT_TOKEN_MIN_REMAINING_MS, rejected: body.tokenSha256 })));
    }));
  app.get("/v1/github/connection", rateLimit("github-account-connection", 60, 60_000), accountRoute(async (c, service, userId) =>
    c.json(AccountConnectionSchema.parse(await service.accountConnection(userId)))));
  app.post("/v1/github/token/disconnect", accountBodyLimit, rateLimit("github-account-disconnect", 10, 10 * 60_000), accountRoute(async (c, service, userId) => {
    parse(z.object({ scope: z.literal("everywhere") }).strict(), await accountBody(c));
    return c.json(AccountDisconnectSchema.parse(await service.disconnectAccount(userId, async (tx) => {
      await tx.query("DELETE FROM github_authorizations WHERE owner_user_id=$1 AND app_variant=$2", [userId, config.variantKey]);
      await tx.query("DELETE FROM github_installations WHERE owner_user_id=$1 AND app_variant=$2", [userId, config.variantKey]);
      await tx.query("DELETE FROM github_oauth_states WHERE owner_user_id=$1", [userId]);
    })));
  }));
  app.post("/v1/github/token/adopt", accountBodyLimit, rateLimit("github-account-adopt", 10, 10 * 60_000), accountRoute(async (c, service, userId) => {
    const body = parse(z.object({ refreshToken: TokenSchema, refreshBinding: RefreshBindingSchema }).strict(), await accountBody(c));
    const ended = () => new HttpError(401, "github_authorization_expired", "This GitHub connection ended. Connect the GitHub App again.");
    let binding: RefreshBindingPayload;
    try {
      binding = assertRefreshBinding(config, body.refreshBinding,
        { ownerUserId: userId, appVariant: config.variantKey, refreshToken: body.refreshToken, nowMs: now() });
    } catch {
      // A binding that no longer verifies can never renew, so the desktop may delete its pair.
      throw ended();
    }
    const known = await withUserTx(pool, userId, async (tx) => {
      await assertLiveAuthorization(tx, { ownerUserId: userId, appVariant: config.variantKey, grantGeneration: binding.grantGeneration });
      const row = (await tx.query<{ github_user_id: string | null; github_login: string }>(
        "SELECT github_user_id,github_login FROM github_authorizations WHERE owner_user_id=$1 AND app_variant=$2",
        [userId, config.variantKey])).rows[0];
      return row?.github_user_id ? { id: row.github_user_id, login: row.github_login } : null;
    });
    if (binding.sharedApp) {
      // Another organization's row moves into the account connection when the account has none.
      const account = await service.store.account(userId, binding.sharedApp.credentialId);
      if (!account) return c.json(AccountAdoptSchema.parse({ outcome: "deferred" }));
      if (account.row?.id === binding.sharedApp.credentialId) {
        const token = await service.accountToken(userId).catch((error: unknown) => {
          throw error instanceof GithubReconnectRequired ? ended() : error;
        });
        return c.json(AccountAdoptSchema.parse({ outcome: "adopted", token }));
      }
      if (account.scope.organizationId === binding.sharedApp.organizationId.toLowerCase()) throw ended();
      // The account already has another connection, which this desktop uses from now on.
      if (account.row) {
        await service.store.discardOrganizationApp({ organizationId: binding.sharedApp.organizationId, userId },
          binding.sharedApp.credentialId);
        const token = await service.accountToken(userId).catch(() => undefined);
        return c.json(AccountAdoptSchema.parse({ outcome: "discarded", ...(token ? { token } : {}) }));
      }
      // The row is renewing (it moves on a later attempt) or is gone.
      return c.json(AccountAdoptSchema.parse({ outcome: "deferred" }));
    }
    return c.json(AccountAdoptSchema.parse(await service.adoptAccountPair(userId, body.refreshToken, known,
      tx => assertLiveAuthorization(tx, { ownerUserId: userId, appVariant: config.variantKey, grantGeneration: binding.grantGeneration }, true))));
  }));

  app.post(
    "/v1/github/installations/refresh",
    rateLimit("github-installations-refresh", 20, 60_000),
    async (c) => {
      const user = c.get("user");
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const accessToken = parse(TokenSchema, body.accessToken);
      const nowMs = now();
      // Verify connection ownership before enumeration so a foreign token cannot
      // spend this service's outbound GitHub budget.
      const { login, githubUserId, gitName } = await githubUser(fetchImpl, config, accessToken);
      await withUserTx(pool, user.id, (tx) =>
        assertAuthorizedGithubLogin(tx, {
          ownerUserId: user.id,
          appVariant: config.variantKey,
          login, githubUserId, gitName,
        }),
      );
      const snapshot = await listGithubInstallations(
        fetchImpl,
        config,
        accessToken,
        nowMs,
        nowMs + GITHUB_FLOW_DEADLINE_MS,
      );
      await withUserTx(pool, user.id, async (tx) => {
        await persistInstallations(tx, {
          ownerUserId: user.id,
          appVariant: config.variantKey,
          installations: snapshot.installations,
          complete: snapshot.complete,
        });
        await tx.query(
          `INSERT INTO github_audit_log (
             owner_user_id, actor_id, action, subject
           ) VALUES (
             $1, $1, 'github.installations.refreshed', $2::jsonb
           )`,
          [
            user.id,
            JSON.stringify({
              appVariant: config.variantKey,
              installationCount: snapshot.installations.length,
              complete: snapshot.complete,
            }),
          ],
        );
      });
      return c.json({
        login,
        githubUserId,
        installations: snapshot.installations,
        complete: snapshot.complete,
      });
    },
  );

  app.get("/v1/github/installations", async (c) => {
    const user = c.get("user");
    const rows = await withUserTx(pool, user.id, (tx) =>
      tx.query<{
        github_installation_id: string;
        app_variant: string;
        account_login: string;
        account_type: "User" | "Organization";
        target_type: string;
        repository_count: number | null;
        all_repositories: boolean;
        suspended_at: Date | null;
        github_created_at: Date | null;
        last_verified_at: Date;
      }>(
        `SELECT github_installation_id, app_variant, account_login,
                account_type, target_type, repository_count,
                all_repositories, suspended_at, github_created_at,
                last_verified_at
         FROM github_installations
         WHERE owner_user_id = $1 AND app_variant = $2
         ORDER BY account_login, github_installation_id`,
        [user.id, config.variantKey],
      ),
    );
    return c.json({
      installations: rows.rows.map((row) => ({
        installationId: Number(row.github_installation_id),
        appVariantKey: row.app_variant,
        accountLogin: row.account_login,
        accountType: row.account_type,
        targetType: row.target_type,
        repositoryCount: row.repository_count,
        allRepositories: row.all_repositories,
        suspendedAt: row.suspended_at?.toISOString() ?? null,
        createdAt: row.github_created_at?.toISOString() ?? null,
        lastVerifiedAt: row.last_verified_at.toISOString(),
        configureUrl:
          row.account_type === "Organization"
            ? `${config.webBaseUrl}/organizations/${encodeURIComponent(
                row.account_login,
              )}/settings/installations/${row.github_installation_id}`
            : `${config.webBaseUrl}/settings/installations/${row.github_installation_id}`,
      })),
    });
  });

  app.post(
    "/v1/github/installations/:id/token",
    rateLimit("github-cloud-installation-token", 10, 60_000),
    async (c) => {
      const user = c.get("user");
      const installationId = Number(c.req.param("id"));
      if (!Number.isSafeInteger(installationId) || installationId < 1) {
        throw new HttpError(
          422,
          "invalid_input",
          "GitHub installation id is invalid.",
        );
      }
      const body = parse(
        CloudInstallationTokenBodySchema,
        await c.req.json().catch(() => ({})),
      );
      const minted = await new GithubRepositoryAuthority(pool, config, fetchImpl).mint({
        userId: user.id, installationId, repositories: body.repositories, access: body.access,
      });
      try {
        await withUserTx(pool, user.id, (tx) =>
          tx.query(
            `INSERT INTO github_audit_log (
               owner_user_id, actor_id, action, subject
             ) VALUES ($1, $1, 'github.cloud_credential.minted', $2::jsonb)`,
            [
              user.id,
              JSON.stringify({
                appVariant: config.variantKey,
                installationId,
                repositoryCount: body.repositories?.length ?? null,
                expiresAt: new Date(minted.expiresAtMs).toISOString(),
              }),
            ],
          ),
        );
      } catch (error) {
        console.warn(
          `[github] cloud credential audit failed after mint: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      return c.json({
        method: "github-app",
        accessToken: minted.token,
        expiresAtMs: minted.expiresAtMs,
        gitHost: "github.com",
        gitHttpUsername: "x-access-token",
        variantKey: config.variantKey,
        ownerSubjectSha256: createHash("sha256")
          // Compatibility field consumed by the deferred cloud-workspace
          // credential protocol. Its v1 wire meaning remains provider subject
          // until that protocol receives an explicit account-ID migration.
          .update(user.identity.subject, "utf8")
          .digest("hex"),
      });
    },
  );

  return app;
}
