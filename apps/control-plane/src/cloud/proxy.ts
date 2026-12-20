// The Zeros model proxy for Codex, like Conductor's ChatGPT proxy. Codex on a
// cloud v2 VM calls these routes with a short-lived workspace proxy token; the
// proxy swaps in the creator's login from the vault, so a ChatGPT refresh token
// never reaches the VM. The upstream host is fixed; a caller picks only the path.
import { bufferedProxyBody, loginExpired, logProxyReply, proxyExecution, PROXY_MAX_REQUEST_BYTES, renewalRefused, zerosProxyFailure } from "./execution/proxy.js";
import { HttpError } from "../authz.js";
import type { CloudExecutionContexts } from "./execution/store.js";
import { Hono, type Context } from "hono";
import type { CloudV2AgentLogins } from "./agent-logins.js";
import type { CloudV2Workspace } from "./store.js";
import type { ProxyTokenWorkspace } from "./authority-revision-cache.js";
import { isCloudV2Token } from "./tokens.js";
import { credentialVerified } from "./credential-admission.js";
import { OpenAiModelAvailability } from "./model-availability.js";
import type { CloudSourceContinuation, CloudSourceProof } from "./source-authority.js";

export const CLOUD_V2_PROXY_PREFIX = "/v2/cloud/proxy";
/** Renew a ChatGPT login this long before it expires. */
const RENEW_BEFORE_MS = 5 * 60_000;
/** Hop-by-hop and identity headers that must not cross the proxy. */
const DROP = new Set([
  "authorization", "x-api-key", "host", "connection", "keep-alive", "content-length", "transfer-encoding", "te", "trailer",
  "upgrade", "cookie", "proxy-authorization", "proxy-connection", "chatgpt-account-id", "forwarded", "via",
]);

export type CloudV2ProxyDeps = {
  execution?: CloudExecutionContexts;
  /** The store, or proxyTokenVerifier (authority-revision-cache.ts). */
  store: { verifyProxyToken(token: string): Promise<ProxyTokenWorkspace | null> };
  logins: CloudV2AgentLogins;
  authorizeSource?(workspace: CloudV2Workspace): Promise<void>;
  continueSource?(workspace: CloudV2Workspace, proof?: CloudSourceProof): Promise<CloudSourceContinuation>;
  /** Renews the creator's ChatGPT login through the vault's single-use refresh. */
  refreshCodex?: (ownerUserId: string, organizationId: string) => Promise<void>;
  fetch?: typeof fetch;
  now?: () => number;
  /** One line per non-2xx reply (logProxyReply). Defaults to the console. */
  logger?: Pick<Console, "warn">;
};

const failure = zerosProxyFailure;
const unavailable = () => failure(503, "agent_credentials_unavailable", "Execution credentials are temporarily unavailable");
/** A vault or database failure while renewing may pass on a retry; a refusal or a stale login needs a reconnect. */
const transient = (error: unknown) => !renewalRefused(error) && !(error instanceof HttpError && error.status < 500);

function forwardHeaders(source: Headers): Headers {
  const headers = new Headers();
  source.forEach((value, name) => {
    const key = name.toLowerCase();
    if (!DROP.has(key) && !key.startsWith("x-forwarded-") && !key.startsWith("cf-")) headers.set(name, value);
  });
  return headers;
}

function bearer(request: Request): string {
  const header = request.headers.get("authorization") ?? "";
  return header.startsWith("Bearer ") ? header.slice(7) : "";
}

export function createCloudV2ProxyRoutes(deps: CloudV2ProxyDeps): Hono {
  const app = new Hono();
  const upstreamFetch = deps.fetch ?? fetch;
  const models = new OpenAiModelAvailability(upstreamFetch, deps.now);
  const logger = deps.logger ?? console;

  app.all(`${CLOUD_V2_PROXY_PREFIX}/:provider/*`, async c => {
    let workspaceId: string | undefined;
    // Both token kinds identify their workspace only once verified, before any upstream call.
    const response = await reply(c, id => { workspaceId = id; credentialVerified(c); });
    return logProxyReply(logger, workspaceId, response);
  });

  async function reply(c: Context, identify: (workspaceId: string) => void): Promise<Response> {
    const provider = c.req.param("provider");
    if (provider !== "openai") return failure(404, "not_found", "Unknown proxy");
    const token = bearer(c.req.raw);
    if (deps.execution && /^zw2q_[A-Za-z0-9_-]{43}$/.test(token)) {
      if (Number(c.req.header("content-length") ?? 0) > PROXY_MAX_REQUEST_BYTES) return failure(413, "payload_too_large", "Request is too large");
      const rest = new URL(c.req.url).pathname.slice(`${CLOUD_V2_PROXY_PREFIX}/${provider}`.length) || "/";
      if (rest.split("/").some(part => part === ".." || part === ".")) return failure(400, "invalid_path", "Invalid proxy path");
      return proxyExecution({ execution: deps.execution, token, request: c.req.raw, rest, headers: forwardHeaders(c.req.raw.headers), fetch: upstreamFetch, models, identify });
    }
    if (!isCloudV2Token(token, "proxy")) return failure(401, "proxy_token_invalid", "Invalid workspace proxy token");
    const workspace = await deps.store.verifyProxyToken(token);
    if (!workspace?.creatorUserId) return failure(401, "proxy_token_invalid", "The workspace proxy token expired or was revoked");
    identify(workspace.id);
    const length = Number(c.req.header("content-length") ?? 0);
    if (length > PROXY_MAX_REQUEST_BYTES) return failure(413, "payload_too_large", "Request is too large");

    const url = new URL(c.req.url);
    const rest = url.pathname.slice(`${CLOUD_V2_PROXY_PREFIX}/${provider}`.length) || "/";
    if (rest.split("/").some(part => part === ".." || part === ".")) return failure(400, "invalid_path", "Invalid proxy path");
    const headers = forwardHeaders(c.req.raw.headers);
    let target: string;

    const expiring = (value: Awaited<ReturnType<CloudV2AgentLogins>>) =>
      value?.kind === "codex-chatgpt" && value.expiresAt * 1000 <= (deps.now?.() ?? Date.now()) + RENEW_BEFORE_MS;
    let login = await deps.logins(workspace.creatorUserId, workspace.organizationId, "codex");
    const current = async () => {
      const after = await deps.store.verifyProxyToken(token);
      return after !== null && after.accessEpoch === workspace.accessEpoch && after.loginRevision === workspace.loginRevision;
    };
    const revoked = () => failure(401, "proxy_token_invalid", "The workspace proxy token expired or was revoked");
    if (rest === "/model-availability") {
      if (c.req.method !== "GET") return new Response(null, { status: 405, headers: { allow: "GET" } });
      if (login?.kind !== "codex-api-key" && login?.kind !== "codex-chatgpt")
        return failure(401, "agent_login_required", "Connect Codex in Settings → Agents for this organization");
      if (!await current()) return revoked();
      return Response.json({ models: login.kind === "codex-api-key" ? await models.read(login.apiKey) : null },
        { headers: { "cache-control": "no-store" } });
    }
    let renewalFailed = false;
    if (expiring(login) && deps.refreshCodex) {
      await deps.refreshCodex(workspace.creatorUserId, workspace.organizationId).catch((error: unknown) => { renewalFailed = transient(error); });
      login = await deps.logins(workspace.creatorUserId, workspace.organizationId, "codex");
    }
    if (login?.kind === "codex-chatgpt") {
      if (login.expiresAt * 1000 <= (deps.now?.() ?? Date.now()) + 30_000)
        return renewalFailed ? unavailable() : loginExpired();
      target = `https://chatgpt.com/backend-api/codex${rest}`;
      headers.set("authorization", `Bearer ${login.accessToken}`);
      headers.set("chatgpt-account-id", login.accountId);
    } else if (login?.kind === "codex-api-key") {
      target = `https://api.openai.com/v1${rest}`;
      headers.set("authorization", `Bearer ${login.apiKey}`);
    } else return failure(401, "agent_login_required", "Connect Codex in Settings → Agents for this organization");

    const method = c.req.method, bodied = method !== "GET" && method !== "HEAD";
    const replayable = login.kind === "codex-chatgpt" && bodied ? await bufferedProxyBody(c.req.raw) : undefined;
    if (replayable === null) return failure(413, "payload_too_large", "Request is too large");
    const send = () => upstreamFetch(target + url.search, {
      method,
      headers: new Headers(headers),
      ...(!bodied ? {} : replayable ? { body: replayable } : { body: c.req.raw.body, duplex: "half" }),
      redirect: "manual",
      signal: c.req.raw.signal,
    } as RequestInit);
    // A vault read or refresh may outlive activation's credential revocation.
    if (!await current()) return revoked();
    let upstream = await send();
    // The provider can reject a stored ChatGPT login before its expiry; Codex on the VM cannot renew it.
    if (upstream.status === 401 && login.kind === "codex-chatgpt") {
      const previous = login.accessToken;
      await upstream.body?.cancel().catch(() => {});
      let renewed: Awaited<ReturnType<CloudV2AgentLogins>> = null, failed = false;
      try {
        await deps.refreshCodex?.(workspace.creatorUserId, workspace.organizationId);
        renewed = await deps.logins(workspace.creatorUserId, workspace.organizationId, "codex");
      } catch (error) { failed = transient(error); }
      if (!await current()) return revoked();
      if (failed) return unavailable();
      if (renewed?.kind !== "codex-chatgpt" || renewed.accessToken === previous ||
        renewed.expiresAt * 1000 <= (deps.now?.() ?? Date.now()) + 30_000) return loginExpired();
      headers.set("authorization", `Bearer ${renewed.accessToken}`);
      headers.set("chatgpt-account-id", renewed.accountId);
      upstream = await send();
    }
    const response = new Headers();
    upstream.headers.forEach((value, name) => {
      const key = name.toLowerCase();
      if (!["connection", "keep-alive", "transfer-encoding", "content-encoding", "content-length", "set-cookie"].includes(key)) response.set(name, value);
    });
    return new Response(upstream.body, { status: upstream.status, headers: response });
  }

  return app;
}
