import { HttpError } from "../../authz.js";
import { CodexRenewalRefused } from "./errors.js";
import type { CloudExecutionContexts } from "./store.js";
import type { OpenAiModelAvailability } from "../model-availability.js";

/** A passing check also releases chunks that arrive within this many ms of the check's start (owner decision
 * 2026-11-18): data can reach the worker at most this long after a removal commits, for one transaction per window
 * instead of one per upstream read. Idle streams are still re-checked at least every 5 s. */
export const PROXY_CHECK_COVERS_MS = 250;
export const PROXY_MAX_REQUEST_BYTES = 32 * 1024 * 1024;

const codes = new WeakMap<Response, string>();
/** A refusal by Zeros itself, never the provider's: the worker classifies it by this closed code. */
export function zerosProxyFailure(status: 400 | 401 | 404 | 413 | 503, code: string, message: string): Response {
  const response = Response.json({ error: { type: "zeros_proxy_error", code, message } }, { status });
  codes.set(response, code);
  return response;
}
/** The closed code of a reply built by zerosProxyFailure, read without its body. */
export const zerosProxyFailureCode = (response: Response): string | undefined => codes.get(response);
export const loginExpired = () => zerosProxyFailure(401, "agent_login_expired", "Reconnect Codex in Settings → Agents");
/** Only a vault refusal asks for a reconnect; any other renewal failure may pass on a retry. */
export const renewalRefused = (error: unknown) => error instanceof CodexRenewalRefused ||
  (error instanceof HttpError && error.code === "codex_auth_reconnect_required");

/** One line per non-2xx reply: the Zeros code or the upstream status and a workspace prefix. Never a header, body,
 * token or path. */
export function logProxyReply(logger: Pick<Console, "warn"> | undefined, workspaceId: string | undefined, response: Response): Response {
  if (response.status >= 200 && response.status < 300) return response;
  const code = codes.get(response);
  logger?.warn(`[cloud-v2] proxy reply status=${response.status} ${code ? `code=${code}` : "upstream"} workspace=${workspaceId?.slice(0, 8) ?? "unknown"}`);
  return response;
}

/** A ChatGPT login is replayed once after a renewal, so its request body is read before the first upstream call.
 * null: larger than the proxy accepts. */
export async function bufferedProxyBody(request: Request): Promise<Uint8Array | null> {
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader(), chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > PROXY_MAX_REQUEST_BYTES) { await reader.cancel().catch(() => {}); return null; }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
  return body;
}

const rejected = (error: unknown) => error instanceof HttpError && error.status < 500
  ? zerosProxyFailure(401, "proxy_token_invalid", "Execution credential expired or was revoked")
  : zerosProxyFailure(503, "agent_credentials_unavailable", "Execution credentials are temporarily unavailable");

/** Every upstream boundary is fenced against the token's pinned context. A
 * renew may extend that context, never replace the person or selected login. */
export async function proxyExecution(input: { execution: CloudExecutionContexts; token: string; request: Request; rest: string;
  headers: Headers; fetch: typeof fetch; models: OpenAiModelAvailability; identify?: (workspaceId: string) => void }): Promise<Response> {
  const { execution, token, request, rest, headers } = input;
  const controller = new AbortController();
  const aborted = () => controller.abort();
  request.signal.addEventListener("abort", aborted, { once: true });
  if (request.signal.aborted) controller.abort();
  let upstream: Response | undefined;
  const release = () => request.signal.removeEventListener("abort", aborted);
  try {
    // Identified as soon as the token is verified, so a login renewal holds no admission capacity; once either way.
    let identified = false;
    const identify = (workspaceId: string) => { if (!identified) { identified = true; input.identify?.(workspaceId); } };
    const access = await execution.proxyAccess(token, identify);
    identify(access.workspaceId);
    let coveredUntil = access.checkedAt + PROXY_CHECK_COVERS_MS, validUntil = access.expiresAt;
    const covered = () => performance.now() <= coveredUntil && Date.now() < validUntil;
    // With verdicts in memory (authorization-cache.ts) a check is a lookup: every chunk is checked, so a removal stops a
    // stream as soon as its notification arrives rather than after the window.
    const everyChunk = execution.authorizations?.mode === "on";
    const check = async () => {
      const started = performance.now(), expiresAt = await access.check();
      if (started + PROXY_CHECK_COVERS_MS >= coveredUntil) {
        coveredUntil = started + PROXY_CHECK_COVERS_MS;
        validUntil = expiresAt;
      }
      return expiresAt;
    };
    let login = access.login;
    if (rest === "/model-availability") {
      if (request.method !== "GET") { release(); return new Response(null, { status: 405, headers: { allow: "GET" } }); }
      const models = login.kind === "codex-api-key" ? await input.models.read(login.apiKey) : null;
      await check(); release();
      return Response.json({ models }, { headers: { "cache-control": "no-store" } });
    }
    let target: string;
    if (login.kind === "codex-api-key") { target = `https://api.openai.com/v1${rest}`; headers.set("authorization", `Bearer ${login.apiKey}`); }
    else if (login.kind === "codex-chatgpt") {
      target = `https://chatgpt.com/backend-api/codex${rest}`;
      headers.set("authorization", `Bearer ${login.accessToken}`); headers.set("chatgpt-account-id", login.accountId);
    } else throw new HttpError(401, "agent_login_required", "Connect your Codex account");
    const bodied = request.method !== "GET" && request.method !== "HEAD";
    const replayable = login.kind === "codex-chatgpt" && bodied ? await bufferedProxyBody(request) : undefined;
    if (replayable === null) { release(); return zerosProxyFailure(413, "payload_too_large", "Request is too large"); }
    const send = () => input.fetch(target + new URL(request.url).search, { method: request.method, headers: new Headers(headers),
      ...(!bodied ? {} : replayable ? { body: replayable } : { body: request.body, duplex: "half" }),
      redirect: "manual", signal: controller.signal } as RequestInit);
    if (!covered()) await check();
    upstream = await send();
    await check();
    // The provider can reject a stored ChatGPT login before its expiry; Codex on the VM cannot renew it.
    if (upstream.status === 401 && login.kind === "codex-chatgpt") {
      const previous = login.accessToken;
      await upstream.body?.cancel().catch(() => {}); upstream = undefined;
      try { login = await access.renew(); }
      catch (error) {
        if (!renewalRefused(error)) throw error;
        release(); controller.abort(); return loginExpired();
      }
      if (login.kind !== "codex-chatgpt" || login.accessToken === previous || login.expiresAt * 1000 <= Date.now() + 30_000) {
        release(); controller.abort(); return loginExpired();
      }
      headers.set("authorization", `Bearer ${login.accessToken}`); headers.set("chatgpt-account-id", login.accountId);
      await check();
      upstream = await send();
      await check();
    }
    const responseHeaders = new Headers();
    upstream.headers.forEach((value, name) => {
      if (!["connection", "keep-alive", "transfer-encoding", "content-encoding", "content-length", "set-cookie"].includes(name.toLowerCase())) responseHeaders.set(name, value);
    });
    if (!upstream.body) { release(); return new Response(null, { status: upstream.status, headers: responseHeaders }); }
    const reader = upstream.body.getReader();
    let closed = false, timer: NodeJS.Timeout | undefined;
    const close = () => { closed = true; clearTimeout(timer); release(); };
    const stream = new ReadableStream<Uint8Array>({
      start(output) {
        const verify = async () => {
          try {
            const expiresAt = await check();
            if (!closed) timer = setTimeout(() => { void verify(); }, Math.max(1, Math.min(5000, expiresAt - Date.now())));
            timer?.unref();
          } catch { if (!closed) { close(); controller.abort(); void reader.cancel().catch(() => {}); output.error(new Error("Execution authorization ended")); } }
        };
        void verify();
      },
      async pull(output) {
        try {
          const value = await reader.read();
          if (closed) return;
          // Released only under a check that started at most PROXY_CHECK_COVERS_MS before now.
          if (everyChunk || !covered()) await check();
          if (closed) return;
          if (value.done) { close(); output.close(); } else output.enqueue(value.value);
        } catch { if (!closed) { close(); controller.abort(); void reader.cancel().catch(() => {}); output.error(new Error("Execution authorization ended")); } }
      },
      async cancel() { close(); controller.abort(); await reader.cancel().catch(() => {}); },
    });
    return new Response(stream, { status: upstream.status, headers: responseHeaders });
  } catch (error) {
    release(); controller.abort(); await upstream?.body?.cancel().catch(() => {});
    return rejected(error);
  }
}
