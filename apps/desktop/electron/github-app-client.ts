import { previewControlPlaneBase } from "./dev-workos-auth-policy";
import { DevGithubConnectionSchema } from "./dev-github-reference";
// Pure control-plane client for the desktop GitHub App flow.
//
// This module deliberately has no Electron imports so response validation,
// terminal/transient classification, and secret-boundary behavior are unit
// testable. OAuth and refresh tokens are accepted/returned only in main-process
// memory; renderer-facing code receives separate metadata-only events.

import type { GithubCredential } from "@zeros/protocol/github-auth";
import { z } from "zod";
import { mainCloudRequestCensus } from "./cloud-request-census";

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_AUTHORIZATION_WINDOW_MS = 15 * 60_000;
const MAX_INSTALLATIONS = 1_000;
const MAX_TOKEN_LENGTH = 4_096;
const REFRESH_BINDING_RE =
  /^zghrb_v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

type GithubAppCredential = Extract<
  GithubCredential,
  { method: "github-app" }
>;

export type GithubAppFlowKind = "oauth" | "install";
export const sharedGithubTarget = z.object({
  organizationId: z.string().uuid(),
  userId: z.string().uuid(),
  expected: z.string().regex(/^[a-f0-9]{64}$/),
  /** Only against a control plane reporting `workspaceSelection`: Cloud keeps its selected method. */
  keepSelection: z.literal(true).optional(),
}).strict();
export type SharedGithubTarget = z.infer<typeof sharedGithubTarget>;

export interface GithubAppStartResult {
  authorizeUrl: string;
  expiresAtMs: number;
  /** Authoritative server decision. It may differ from this Mac's request when
   * another device already recorded the account-level installation. */
  flowKind: GithubAppFlowKind;
}

export type GithubAppTokenResult = Omit<
  GithubAppCredential,
  "method" | "ownerSub" | "gitHost" | "gitHttpUsername"
>;

export interface GithubAppInstallationAggregate {
  installationCount: number;
  activeInstallationCount: number;
  repositoryCount?: number;
  allRepositories: boolean;
}

export interface GithubAppInstallationRefreshResult
  extends GithubAppInstallationAggregate {
  login: string;
  githubUserId?: string;
  complete: boolean;
}

export class GithubAppClientError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly status: number,
    /** Only a GitHub refresh-token refusal is terminal for the App slot. */
    public readonly terminal: boolean,
    public readonly reason?: string,
  ) {
    super(message);
    this.name = "GithubAppClientError";
  }
}

/** The account connection's short-lived token. Its refresh token stays on the control plane. */
export interface GithubAccountToken {
  accessToken: string;
  expiresAtMs: number;
  login: string;
  githubUserId: string;
  connectionId: string;
}

/** `expired` and `revoked` keep the GitHub user they ended for. */
export type GithubAccountDisconnectedReason = "not_connected" | "expired" | "revoked" | "switched";

export interface GithubAccountConnection {
  enabled: boolean;
  connected: boolean;
  reason?: GithubAccountDisconnectedReason;
  login?: string;
  githubUserId?: string;
  connectionId?: string;
}

export type GithubAccountIntent = "connect" | "reconnect" | "switch";

export type GithubAdoptResult =
  | { outcome: "adopted" | "discarded"; token?: GithubAccountToken }
  | { outcome: "deferred" };

/**
 * - `unsupported`: this control plane has no account connection (feature off or an older deploy).
 * - `reconnect`: the only answer that ends the account connection on this Mac.
 * - `transient`: keep the current token and try again later.
 * - `rejected`: any other refusal; also keeps the token.
 */
export type GithubAccountErrorKind = "unsupported" | "reconnect" | "transient" | "rejected";

export function githubAccountErrorKind(error: unknown): GithubAccountErrorKind {
  if (!(error instanceof GithubAppClientError)) return "transient";
  if (error.status === 404 && (error.code === "github_account_connection_unavailable" || error.code === "not_found")) {
    return "unsupported";
  }
  if (error.status === 409 && error.code === "github_reconnect_required") return "reconnect";
  if (error.code === "network" || error.status === 429 || error.status === 404 || error.status >= 500) return "transient";
  return "rejected";
}

const GITHUB_USER_ID_RE = /^[1-9][0-9]{0,15}$/;
const CONNECTION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
// The control plane's own login rule, so no token it serves is refused here.
const GITHUB_LOGIN_RE = /^[A-Za-z0-9_.-]{1,100}$/;
const ACCOUNT_DISCONNECTED_REASONS = new Set(["not_connected", "expired", "revoked", "switched"]);
/** Longer than the Mac's 10-minute renewal lead: the control plane renews a token with less than this left, so a
 *  renewal at the Mac's lead gets a new token even when the two clocks differ by up to a minute. */
export const GITHUB_ACCOUNT_TOKEN_MIN_REMAINING_MS = 11 * 60_000;

function badResponse(message: string): GithubAppClientError {
  return new GithubAppClientError(message, "bad_response", 502, false);
}

function parseAccountToken(raw: unknown, nowMs: number): GithubAccountToken {
  const body = record(raw);
  const accessToken = boundedString(body.accessToken, MAX_TOKEN_LENGTH);
  const expiresAtMs = positiveTimestamp(body.expiresAtMs);
  const { login, githubUserId, connectionId } = body;
  if (
    !accessToken || /[\0\r\n]/.test(accessToken) ||
    !expiresAtMs || expiresAtMs <= nowMs ||
    typeof login !== "string" || !GITHUB_LOGIN_RE.test(login) ||
    typeof githubUserId !== "string" || !GITHUB_USER_ID_RE.test(githubUserId) ||
    typeof connectionId !== "string" || !CONNECTION_ID_RE.test(connectionId)
  ) {
    throw badResponse("The control plane returned an incomplete GitHub token.");
  }
  return { accessToken, expiresAtMs, login, githubUserId, connectionId };
}

function parseAccountConnection(raw: unknown): GithubAccountConnection {
  const body = record(raw);
  if (typeof body.enabled !== "boolean" || typeof body.connected !== "boolean") {
    throw badResponse("The control plane returned an invalid GitHub connection.");
  }
  const login = typeof body.login === "string" && GITHUB_LOGIN_RE.test(body.login) ? body.login : undefined;
  const githubUserId = typeof body.githubUserId === "string" && GITHUB_USER_ID_RE.test(body.githubUserId) ? body.githubUserId : undefined;
  const connectionId = typeof body.connectionId === "string" && CONNECTION_ID_RE.test(body.connectionId) ? body.connectionId : undefined;
  const reason = !body.connected && typeof body.reason === "string" && ACCOUNT_DISCONNECTED_REASONS.has(body.reason)
    ? body.reason as GithubAccountDisconnectedReason : undefined;
  return {
    enabled: body.enabled,
    connected: body.connected,
    ...(reason ? { reason } : {}),
    ...(login ? { login } : {}),
    ...(githubUserId ? { githubUserId } : {}),
    ...(connectionId ? { connectionId } : {}),
  };
}

interface GithubAppClientOptions {
  baseUrl: string;
  fetch?: typeof fetch;
  now?: () => number;
  allowInsecureLoopback?: boolean;
}

function isLoopbackHostname(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "[::1]"
  );
}

function secureUrl(
  raw: string,
  context: string,
  allowInsecureLoopback: boolean,
): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${context} is not a valid URL`);
  }
  const allowed =
    url.protocol === "https:" ||
    (allowInsecureLoopback &&
      url.protocol === "http:" &&
      isLoopbackHostname(url.hostname));
  if (!allowed || url.username || url.password) {
    throw new Error(`${context} must use HTTPS`);
  }
  return url;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function boundedString(
  value: unknown,
  maxLength: number,
): string | undefined {
  return typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= maxLength
    ? value.trim()
    : undefined;
}

function positiveTimestamp(value: unknown): number | undefined {
  return typeof value === "number" &&
    Number.isFinite(value) &&
    value > 0
    ? value
    : undefined;
}

function nonNegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0
    ? value
    : undefined;
}

export function aggregateGithubAppInstallations(
  value: unknown,
): GithubAppInstallationAggregate {
  if (!Array.isArray(value) || value.length > MAX_INSTALLATIONS) {
    throw new GithubAppClientError(
      "The control plane returned an invalid installation list.",
      "bad_response",
      502,
      false,
    );
  }
  let activeInstallationCount = 0;
  let knownRepositoryCount = 0;
  let everyRepositoryCountKnown = true;
  let allRepositories = value.length > 0;

  for (const raw of value) {
    const installation = record(raw);
    const suspendedAt = installation.suspendedAt;
    if (
      suspendedAt !== null &&
      suspendedAt !== undefined &&
      typeof suspendedAt !== "string"
    ) {
      throw new GithubAppClientError(
        "The control plane returned invalid installation metadata.",
        "bad_response",
        502,
        false,
      );
    }
    if (typeof suspendedAt === "string" && suspendedAt.length > 0) {
      allRepositories = false;
      continue;
    }
    activeInstallationCount += 1;
    const repositoryCount = nonNegativeInteger(
      installation.repositoryCount,
    );
    if (repositoryCount === undefined) {
      everyRepositoryCountKnown = false;
    } else {
      knownRepositoryCount += repositoryCount;
    }
    if (installation.allRepositories !== true) {
      allRepositories = false;
    }
  }

  return {
    installationCount: value.length,
    activeInstallationCount,
    ...(everyRepositoryCountKnown
      ? { repositoryCount: knownRepositoryCount }
      : {}),
    allRepositories:
      activeInstallationCount > 0 &&
      activeInstallationCount === value.length &&
      allRepositories,
  };
}

function parseTokenResult(
  raw: unknown,
  requireIdentity: boolean,
  nowMs: number,
): GithubAppTokenResult {
  const body = record(raw);
  const accessToken = boundedString(body.accessToken, MAX_TOKEN_LENGTH);
  if (!accessToken) {
    throw new GithubAppClientError(
      "The control plane returned an incomplete GitHub credential.",
      "bad_response",
      502,
      false,
    );
  }
  const refreshToken = boundedString(body.refreshToken, MAX_TOKEN_LENGTH);
  const refreshBinding = boundedString(
    body.refreshBinding,
    MAX_TOKEN_LENGTH,
  );
  const login = boundedString(body.login, 100);
  const variantKey = boundedString(body.variantKey, 200);
  if (
    requireIdentity &&
    (!login ||
      !variantKey ||
      !/^[A-Za-z0-9.-]+$/.test(variantKey))
  ) {
    throw new GithubAppClientError(
      "The control plane returned incomplete GitHub identity metadata.",
      "bad_response",
      502,
      false,
    );
  }
  const expiresAtMs = positiveTimestamp(body.expiresAtMs);
  const refreshTokenExpiresAtMs = positiveTimestamp(
    body.refreshTokenExpiresAtMs,
  );
  if (
    !refreshToken ||
    !refreshBinding ||
    !REFRESH_BINDING_RE.test(refreshBinding) ||
    !expiresAtMs ||
    expiresAtMs <= nowMs ||
    !refreshTokenExpiresAtMs ||
    refreshTokenExpiresAtMs <= expiresAtMs
  ) {
    throw new GithubAppClientError(
      "The control plane returned a GitHub credential that cannot be rotated safely.",
      "bad_response",
      502,
      false,
    );
  }
  const installationsComplete = body.installationsComplete;
  if (
    requireIdentity &&
    typeof installationsComplete !== "boolean"
  ) {
    throw new GithubAppClientError(
      "The control plane omitted installation inventory completeness.",
      "bad_response",
      502,
      false,
    );
  }
  const installations =
    requireIdentity && installationsComplete === true
      ? aggregateGithubAppInstallations(body.installations)
      : null;
  return {
    accessToken,
    ...(refreshToken ? { refreshToken } : {}),
    ...(refreshBinding ? { refreshBinding } : {}),
    ...(login ? { login } : {}),
    ...(variantKey ? { variantKey } : {}),
    ...(expiresAtMs ? { expiresAtMs } : {}),
    ...(refreshTokenExpiresAtMs ? { refreshTokenExpiresAtMs } : {}),
    ...(installations ?? {}),
  };
}

export class GithubAppClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly allowInsecureLoopback: boolean;

  constructor(options: GithubAppClientOptions) {
    this.allowInsecureLoopback = options.allowInsecureLoopback ?? false;
    const controlPlaneUrl = secureUrl(
      options.baseUrl,
      "GitHub control-plane URL",
      this.allowInsecureLoopback,
    );
    // An origin, or a Zeros Dev preview's exact router base.
    const preview = previewControlPlaneBase(controlPlaneUrl);
    if (
      !preview &&
      ((controlPlaneUrl.pathname !== "/" &&
        controlPlaneUrl.pathname !== "") ||
        controlPlaneUrl.search ||
        controlPlaneUrl.hash)
    ) {
      throw new Error("GitHub control-plane URL must be an origin");
    }
    this.baseUrl = preview ?? controlPlaneUrl.origin;
    this.fetchImpl = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
  }

  private async request(
    accessToken: string,
    path: string,
    body: unknown,
    method: "GET" | "POST" = "POST",
  ): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, method === "GET" ? {
        method,
        headers: { authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      } : {
        method,
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new GithubAppClientError(
        "The Zeros control plane is temporarily unavailable.",
        "network",
        0,
        false,
      );
    }
    const raw = await response.json().catch(() => null);
    if (!response.ok) {
      const error = record(record(raw).error);
      const code =
        boundedString(error.code, 100) ?? `http_${response.status}`;
      const message =
        boundedString(error.message, 500) ??
        "The GitHub connection request failed.";
      const reason = boundedString(error.reason ?? record(raw).reason, 40);
      throw new GithubAppClientError(
        message,
        code,
        response.status,
        response.status === 401 &&
          code === "github_authorization_expired",
        ...(reason && /^[a-z_]+$/.test(reason) ? [reason] as const : []),
      );
    }
    return raw;
  }

  async start(
    accessToken: string,
    input: {
      nonce: string;
      variantKey: string;
      scheme: string;
      installFlow: boolean;
      /** Bypass account-level reconnect detection after a complete desktop
       * inventory has confirmed that no installation remains. */
      forceInstall?: boolean;
      /** Only against a control plane with the account connection; the callback then saves into it. */
      intent?: GithubAccountIntent;
    },
  ): Promise<GithubAppStartResult> {
    const body = record(
      await this.request(accessToken, "/v1/github/oauth/start", input),
    );
    const authorizeUrl = boundedString(body.authorizeUrl, 4_096);
    const expiresAtRaw = boundedString(body.expiresAt, 100);
    const flowKindRaw = body.flowKind;
    const flowKind =
      flowKindRaw === undefined
        ? input.installFlow
          ? "install"
          : "oauth"
        : flowKindRaw === "oauth" || flowKindRaw === "install"
          ? flowKindRaw
          : null;
    const expiresAtMs = expiresAtRaw
      ? new Date(expiresAtRaw).getTime()
      : Number.NaN;
    if (
      !authorizeUrl ||
      !flowKind ||
      !Number.isFinite(expiresAtMs) ||
      expiresAtMs <= this.now() ||
      expiresAtMs - this.now() > MAX_AUTHORIZATION_WINDOW_MS
    ) {
      throw new GithubAppClientError(
        "The control plane returned an invalid authorization session.",
        "bad_response",
        502,
        false,
      );
    }
    const parsedAuthorizeUrl = secureUrl(
      authorizeUrl,
      "GitHub authorization URL",
      this.allowInsecureLoopback,
    );
    if (parsedAuthorizeUrl.hostname.toLowerCase() !== "github.com") {
      throw new GithubAppClientError(
        "The control plane returned an unexpected GitHub authorization destination.",
        "bad_response",
        502,
        false,
      );
    }
    return {
      authorizeUrl: parsedAuthorizeUrl.toString(),
      expiresAtMs,
      flowKind,
    };
  }

  async exchangeDevReference(accessToken:string,nonce:string){
    return DevGithubConnectionSchema.parse(await this.request(accessToken,"/v1/github/oauth/exchange",{nonce}));
  }
  async restoreDevReference(accessToken:string,organizationId?:string){
    return DevGithubConnectionSchema.parse(await this.request(accessToken,"/v1/github/dev-reference",organizationId?{organizationId}:{}));
  }
  async removeDevReference(accessToken:string,bindingId:string,scope:"local"|"organization"|"global"){
    await this.request(accessToken,"/v1/github/dev-reference/remove",{bindingId,scope});
  }
  async exchange(
    accessToken: string,
    nonce: string,
    shared?: SharedGithubTarget,
  ): Promise<GithubAppTokenResult> {
    const value = await this.request(accessToken, "/v1/github/oauth/exchange", { nonce,
      ...(shared ? { shared: { organizationId: shared.organizationId, expected: shared.expected,
        ...(shared.keepSelection ? { keepSelection: true } : {}) } } : {}) });
    if (shared && record(value).shared !== true) throw new Error("Update the control plane to connect GitHub for Local and Cloud.");
    return parseTokenResult(value, true, this.now());
  }

  async refresh(
    accessToken: string,
    refreshToken: string,
    refreshBinding: string,
    rejectedTokenHash?: string,
  ): Promise<GithubAppTokenResult> {
    mainCloudRequestCensus.route("github_oauth_refresh");
    return parseTokenResult(
      await this.request(accessToken, "/v1/github/oauth/refresh", {
        refreshToken,
        refreshBinding,
        ...(rejectedTokenHash ? { rejectedTokenHash } : {}),
      }),
      false,
      this.now(),
    );
  }

  async revoke(
    accessToken: string,
    githubAccessToken: string,
    refreshToken: string,
    refreshBinding: string,
  ): Promise<void> {
    await this.request(accessToken, "/v1/github/oauth/revoke", {
      accessToken: githubAccessToken,
      refreshToken,
      refreshBinding,
    });
  }

  async accountToken(accessToken: string): Promise<GithubAccountToken> {
    mainCloudRequestCensus.route("github_account_token");
    return parseAccountToken(await this.request(accessToken, "/v1/github/token", { minRemainingMs: GITHUB_ACCOUNT_TOKEN_MIN_REMAINING_MS }), this.now());
  }

  /** Rotates only when the hash still names the current token; otherwise answers with the current token. */
  async reportAccountTokenFailure(accessToken: string, tokenSha256: string): Promise<GithubAccountToken> {
    if (!/^[a-f0-9]{64}$/.test(tokenSha256)) throw new Error("A rejected GitHub token is reported by its SHA-256");
    mainCloudRequestCensus.route("github_account_token");
    return parseAccountToken(
      await this.request(accessToken, "/v1/github/token/report-failure", { tokenSha256 }),
      this.now(),
    );
  }

  async accountConnection(accessToken: string): Promise<GithubAccountConnection> {
    return parseAccountConnection(await this.request(accessToken, "/v1/github/connection", undefined, "GET"));
  }

  async adoptLegacyPair(accessToken: string, refreshToken: string, refreshBinding: string): Promise<GithubAdoptResult> {
    const body = record(await this.request(accessToken, "/v1/github/token/adopt", { refreshToken, refreshBinding }));
    if (body.outcome === "deferred") return { outcome: "deferred" };
    if (body.outcome !== "adopted" && body.outcome !== "discarded") {
      throw badResponse("The control plane returned an unknown GitHub adoption outcome.");
    }
    return {
      outcome: body.outcome,
      ...(body.token !== undefined && body.token !== null ? { token: parseAccountToken(body.token, this.now()) } : {}),
    };
  }

  async disconnectAccount(accessToken: string): Promise<{ remotelyRevoked: boolean }> {
    const body = record(await this.request(accessToken, "/v1/github/token/disconnect", { scope: "everywhere" }));
    if (body.disconnected !== true) throw badResponse("The control plane did not confirm the GitHub disconnect.");
    return { remotelyRevoked: body.remotelyRevoked === true };
  }

  /** Cloud's own select action, at the organization's current generation: the account callback changed it. */
  async selectCloudGithubApp(accessToken: string, organizationId: string): Promise<void> {
    mainCloudRequestCensus.route("github_connection");
    const status = record(await this.request(accessToken,
      `/v1/cloud-v2/github/connection?organizationId=${encodeURIComponent(organizationId)}`, undefined, "GET"));
    if (status.selectedMethod === "github-app") return;
    if (typeof status.generation !== "string" || !/^[a-f0-9]{64}$/.test(status.generation)) {
      throw badResponse("The control plane returned an invalid Cloud GitHub connection.");
    }
    await this.request(accessToken, "/v1/cloud-v2/github/connection",
      { organizationId, expected: status.generation, action: "select", method: "github-app" });
  }

  async refreshInstallations(
    accessToken: string,
    githubAccessToken: string,
  ): Promise<GithubAppInstallationRefreshResult> {
    const body = record(
      await this.request(
        accessToken,
        "/v1/github/installations/refresh",
        { accessToken: githubAccessToken },
      ),
    );
    const login = boundedString(body.login, 100);
    if (!login || body.complete !== true) {
      throw new GithubAppClientError(
        "The control plane could not return a complete installation inventory.",
        "bad_response",
        502,
        false,
      );
    }
    return {
      login,
      ...(typeof body.githubUserId === "string" && /^[1-9][0-9]{0,15}$/.test(body.githubUserId) ? { githubUserId: body.githubUserId } : {}),
      complete: body.complete,
      ...aggregateGithubAppInstallations(body.installations),
    };
  }
}
