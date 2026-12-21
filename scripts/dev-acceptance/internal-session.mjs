import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { systemEnvironment } from "../dev-environment/state.mjs";
import { Unverified } from "./run.mjs";

const issuer = "https://internal.zeros.build";
const scope = "zeros:dev";
export const internalResource = issuer + "/mcp";
const authorize = issuer + "/oauth/authorize";
const register = issuer + "/oauth/register";
const exchange = issuer + "/oauth/token";
const nonce = () => randomBytes(32).toString("base64url");

async function openBrowser(url) {
  await promisify(execFile)("/usr/bin/open", [url.href], { env: systemEnvironment(), timeout: 10_000 });
}

function one(params, key) {
  const values = params.getAll(key);
  return values.length === 1 ? values[0] : null;
}

async function consent({ json, browser, signal }) {
  const state = nonce();
  const verifier = nonce();
  const server = createServer();
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening", { signal });
    const redirect = new URL("http://127.0.0.1:" + server.address().port + "/callback");
    const client = await json(register, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "Zeros Dev acceptance", redirect_uris: [redirect.href], token_endpoint_auth_method: "none",
        response_types: ["code"], grant_types: ["authorization_code", "refresh_token"] }), signal });
    if (typeof client.client_id !== "string" || !client.client_id || client.redirect_uris?.length !== 1 ||
        client.redirect_uris[0] !== redirect.href) throw new Unverified();
    const url = new URL(authorize);
    url.search = new URLSearchParams({
      response_type: "code", client_id: client.client_id, redirect_uri: redirect.href, state, scope, resource: internalResource,
      code_challenge_method: "S256", code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    });
    let settled = false;
    signal.throwIfAborted();
    const answer = new Promise((resolve, reject) => {
      server.on("request", (req, res) => {
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("Referrer-Policy", "no-referrer");
        res.setHeader("Content-Type", "text/plain; charset=utf-8");
        const callback = req.url?.startsWith("/callback?") ? new URL(req.url, redirect) : null;
        const params = callback?.searchParams;
        if (settled || req.method !== "GET" || req.headers.host !== redirect.host || !params ||
            one(params, "state") !== state || one(params, "iss") !== issuer) {
          res.writeHead(400).end("Invalid callback.");
          return;
        }
        settled = true;
        const code = one(params, "code");
        if (!code || code.length > 128 || params.has("error")) {
          res.writeHead(400).end("Sign-in declined.");
          reject(new Unverified());
          return;
        }
        res.end("Return to the Zeros Dev acceptance terminal.");
        resolve({ code, clientId: client.client_id, redirect: redirect.href, verifier });
      });
      signal.addEventListener("abort", () => reject(new Unverified()), { once: true });
    });
    const [result] = await Promise.all([answer, browser(url)]);
    return result;
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

export async function authorizeDevConnection({ request = fetch, browser = openBrowser, now = Date.now, signal } = {}) {
  const deadline = globalThis.AbortSignal.timeout(300_000);
  const signIn = signal ? globalThis.AbortSignal.any([signal, deadline]) : deadline;
  const json = async (url, init) => {
    const timeout = globalThis.AbortSignal.timeout(30_000);
    const response = await request(url, { ...init, redirect: "error",
      signal: init.signal ? globalThis.AbortSignal.any([timeout, init.signal]) : timeout });
    if (!response.ok) throw new Unverified();
    return response.json();
  };
  try {
    signIn.throwIfAborted();
    const metadata = await json(issuer + "/.well-known/oauth-authorization-server", { signal: signIn });
    const supports = (values, value) => Array.isArray(values) && values.includes(value);
    if (metadata.issuer !== issuer || metadata.authorization_endpoint !== authorize || metadata.token_endpoint !== exchange ||
        metadata.registration_endpoint !== register || !supports(metadata.zeros_scopes_supported, scope) ||
        !supports(metadata.code_challenge_methods_supported, "S256") || !supports(metadata.grant_types_supported, "authorization_code") ||
        !supports(metadata.grant_types_supported, "refresh_token") || !supports(metadata.token_endpoint_auth_methods_supported, "none"))
      throw new Unverified();
    const { code, clientId, redirect, verifier } = await consent({ json, browser, signal: signIn });
    const issue = async (parameters, signal) => {
      const issued = now();
      const data = await json(exchange, { method: "POST", signal,
        body: new URLSearchParams({ client_id: clientId, resource: internalResource, ...parameters }) });
      if (data.scope !== scope || data.token_type !== "Bearer" || !Number.isSafeInteger(data.expires_in) ||
          data.expires_in <= 90 || data.expires_in > 900 || typeof data.access_token !== "string" || !data.access_token ||
          typeof data.refresh_token !== "string" || !data.refresh_token || data.refresh_token === parameters.refresh_token) throw new Unverified();
      return { access: data.access_token, refresh: data.refresh_token, renewAt: issued + (data.expires_in - 90) * 1000 };
    };
    let current = await issue({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: redirect }, signIn);
    let pending;
    let closed = false;
    return {
      async access() {
        if (closed) throw new Unverified();
        if (current && now() < current.renewAt) return current.access;
        if (!pending) {
          if (!current) throw new Unverified();
          // Reusing a rotated refresh token revokes the connection, including the credential needed for teardown.
          const refresh = current.refresh;
          current = undefined;
          pending = issue({ grant_type: "refresh_token", refresh_token: refresh }).then(tokens => {
            if (!closed) current = tokens;
          }).catch(() => { throw new Unverified(); }).finally(() => { pending = undefined; });
        }
        await pending;
        if (closed || !current) throw new Unverified();
        return current.access;
      },
      close() {
        closed = true;
        current = undefined;
      },
    };
  } catch {
    throw new Unverified();
  }
}

// SDK request cancellation need not abort a transport fetch that is still waiting for renewal.
const operation = new AsyncLocalStorage();

export function internalCall(client, name, args, signal) {
  const timeout = globalThis.AbortSignal.timeout(60_000);
  const active = signal ? globalThis.AbortSignal.any([signal, timeout]) : timeout;
  active.throwIfAborted();
  // Once admission has left, its response is the only source of the id needed for teardown.
  const response = name === "zeros_dev_up" ? timeout : active;
  return operation.run({ active, response }, () =>
    client.callTool({ name, arguments: args }, undefined, { timeout: 60_000, signal: response }));
}

export function internalFetch(session, request = fetch) {
  return async (url, init = {}) => {
    if (String(url) !== internalResource) throw new Unverified();
    const timeout = globalThis.AbortSignal.timeout(60_000);
    const call = operation.getStore();
    const signal = globalThis.AbortSignal.any([timeout, init.signal, call?.response].filter(Boolean));
    call?.active.throwIfAborted();
    signal.throwIfAborted();
    const headers = new Headers(init.headers);
    headers.set("Authorization", "Bearer " + await session.access());
    call?.active.throwIfAborted();
    signal.throwIfAborted();
    return request(url, { ...init, headers, redirect: "error", signal });
  };
}
