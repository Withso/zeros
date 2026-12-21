import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, it, vi } from "vitest";
import { authorizeDevConnection, internalCall, internalFetch, internalResource } from "../dev-acceptance/internal-session.mjs";
import { Unverified } from "../dev-acceptance/run.mjs";

const origin = "https://internal.zeros.build";
const metadata = {
  issuer: origin, zeros_scopes_supported: ["zeros:dev"],
  grant_types_supported: ["authorization_code", "refresh_token"], token_endpoint_auth_methods_supported: ["none"],
  authorization_endpoint: origin + "/oauth/authorize", token_endpoint: origin + "/oauth/token",
  registration_endpoint: origin + "/oauth/register", code_challenge_methods_supported: ["S256"],
};
const sample = (version: number) => ({
  token_type: "Bearer", scope: "zeros:dev", expires_in: 900,
  refresh_token: "test-refresh-" + version, access_token: "test-access-" + version,
});
function harness() {
  let now = 0;
  const exchange = vi.fn(async (params: URLSearchParams) => {
    if (params.get("grant_type") === "authorization_code") {
      expect(params.get("redirect_uri")).toBe(redirect);
      expect(createHash("sha256").update(params.get("code_verifier")!).digest("base64url")).toBe(challenge);
    }
    return Response.json(sample(exchange.mock.calls.length));
  });
  let redirect = "", challenge = "";
  const browser = vi.fn(async (url: URL) => {
    const params = url.searchParams;
    expect(url.origin + url.pathname).toBe(metadata.authorization_endpoint);
    expect(params.get("resource")).toBe(origin + "/mcp");
    expect(params.get("scope")).toBe("zeros:dev");
    expect(params.get("code_challenge_method")).toBe("S256");
    challenge = params.get("code_challenge")!;
    const callback = new URL(params.get("redirect_uri")!);
    expect(callback.toString()).toBe(redirect);
    expect(callback.hostname).toBe("127.0.0.1");
    callback.searchParams.set("code", "one-time-code");
    callback.searchParams.set("iss", origin);
    callback.searchParams.set("state", "unrelated");
    expect((await fetch(callback)).status).toBe(400);
    callback.searchParams.set("state", params.get("state")!);
    expect((await fetch(callback)).ok).toBe(true);
  });
  const request = vi.fn(async (url: string, init: RequestInit) => {
    expect(init.redirect).toBe("error");
    if (url === origin + "/.well-known/oauth-authorization-server") return Response.json(metadata);
    if (url === metadata.registration_endpoint) {
      redirect = JSON.parse(String(init.body)).redirect_uris[0];
      return Response.json({ client_id: "test-client", redirect_uris: [redirect] });
    }
    if (url !== metadata.token_endpoint) throw new Error();
    const params = new URLSearchParams(String(init.body));
    expect(params.get("resource")).toBe(origin + "/mcp");
    expect(params.get("client_id")).toBe("test-client");
    return exchange(params);
  });
  const connect = () => authorizeDevConnection({ request, browser, now: () => now });
  return { browser, request, exchange, connect, advance: () => { now += 890_000; } };
}

it("admits only the pinned server advertising the dedicated Dev scope before asking for consent", async () => {
  for (const override of [
    { zeros_scopes_supported: undefined }, { token_endpoint: "https://example.org" }, { issuer: "https://example.org" },
    { grant_types_supported: ["authorization_code"] }, { token_endpoint_auth_methods_supported: [] },
  ]) {
    const h = harness();
    h.request.mockResolvedValueOnce(Response.json({ ...metadata, ...override }));
    await expect(h.connect()).rejects.toThrow(Unverified);
    expect(h.browser).not.toHaveBeenCalled();
    expect(h.request).toHaveBeenCalledOnce();
  }
});

it("uses PKCE, rotates once for concurrent callers and forgets the connection on close", async () => {
  const h = harness();
  const session = await h.connect();
  expect(await session.access()).toBe(sample(1).access_token);
  h.advance();
  expect(await Promise.all([session.access(), session.access()])).toEqual([sample(2).access_token, sample(2).access_token]);
  h.advance();
  expect(await session.access()).toBe(sample(3).access_token);
  expect(h.exchange.mock.calls.slice(1).map(([params]) => params.get("refresh_token"))).toEqual([sample(1).refresh_token, sample(2).refresh_token]);
  session.close();
  await expect(session.access()).rejects.toThrow(Unverified);
});

it("never resends an uncertain refresh or accepts a broader token", async () => {
  for (const failure of ["ambiguous", "scope", "rotation"]) {
    const h = harness();
    const session = await h.connect();
    if (failure === "ambiguous") h.exchange.mockRejectedValueOnce(new Error("request lost"));
    else h.exchange.mockResolvedValueOnce(Response.json(failure === "scope" ? { ...sample(2), scope: "alpha" } : sample(1)));
    h.advance();
    await expect(session.access()).rejects.toThrow(Unverified);
    await expect(session.access()).rejects.toThrow(Unverified);
    expect(h.exchange).toHaveBeenCalledTimes(2);
  }
});

it("refuses an ambiguous authorization response and never sends a credential to a different resource", async () => {
  const h = harness();
  h.exchange.mockResolvedValueOnce(Response.json({ ...sample(1), scope: "zeros:dev alpha" }));
  await expect(h.connect()).rejects.toThrow(Unverified);
  const session = await harness().connect();
  const request = vi.fn(async (_url: unknown, _init?: RequestInit) => Response.json({ ok: true }));
  const send = internalFetch(session, request);
  await expect(send("https://example.org/mcp", {})).rejects.toThrow(Unverified);
  await expect(send(origin + "/mcp?other=1", {})).rejects.toThrow(Unverified);
  expect(request).not.toHaveBeenCalled();
  await send(new URL(origin + "/mcp"), { method: "POST", headers: { "mcp-session-id": "fixture" } });
  expect(request).toHaveBeenCalledOnce();
  const init = request.mock.calls[0]![1]!;
  expect(init.redirect).toBe("error");
  expect(new Headers(init.headers).get("mcp-session-id")).toBe("fixture");
  expect(new Headers(init.headers).get("authorization")).toBe("Bearer " + sample(1).access_token);
  session.close();
});

it("uses the renewed bearer for teardown through the MCP transport without resending the operation", async () => {
  const h = harness();
  const session = await h.connect();
  const calls: string[] = [];
  const client = new Client({ name: "test", version: "1" });
  const request = vi.fn(async (_url: URL, init: RequestInit) => {
    if (init.method === "GET") return new Response(null, { status: 405 });
    const { method, id, params } = JSON.parse(String(init.body));
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    const headers = new Headers(init.headers);
    const version = method === "initialize" ? 1 : 2;
    expect(headers.get("Authorization")).toBe("Bearer " + sample(version).access_token);
    calls.push(params.name ?? method);
    const result = method === "initialize" ? {
      protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" },
    } : { content: [], structuredContent: { ok: true } };
    return Response.json({ jsonrpc: "2.0", id, result });
  });
  try {
    const transport = new StreamableHTTPClientTransport(new URL(internalResource), { fetch: internalFetch(session, request) });
    await client.connect(transport);
    h.advance();
    const response = await client.callTool({ name: "zeros_dev_down", arguments: { environment: "dev" } });
    expect(response.structuredContent).toEqual({ ok: true });
    expect(calls).toEqual(["initialize", "zeros_dev_down"]);
  } finally {
    await client.close();
    session.close();
  }
});

it("retires an in-flight renewal on close and rejects a stale response", async () => {
  const h = harness();
  const session = await h.connect();
  h.advance();
  const pending = session.access();
  session.close();
  await expect(pending).rejects.toThrow(Unverified);
  await expect(session.access()).rejects.toThrow(Unverified);
  expect(h.exchange).toHaveBeenCalledTimes(2);
});

it("does not dispatch a cancelled grant after a shared renewal, and keeps teardown independent", async () => {
  const h = harness();
  const session = await h.connect();
  const client = new Client({ name: "test", version: "1" });
  const calls: string[] = [];
  const request = vi.fn(async (_url: URL, init: RequestInit) => {
    if (init.method === "GET") return new Response(null, { status: 405 });
    const { method, id, params } = JSON.parse(String(init.body));
    if (method.startsWith("notifications/")) return new Response(null, { status: 202 });
    calls.push(params.name ?? method);
    const result = method === "initialize" ? {
      protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" },
    } : { content: [], structuredContent: { ok: true } };
    return Response.json({ jsonrpc: "2.0", id, result });
  });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(internalResource), { fetch: internalFetch(session, request) }));
    h.advance();
    let finish!: (value: Response) => void;
    h.exchange.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }));
    const stop = new AbortController();
    const grant = internalCall(client, "zeros_dev_grant", {}, stop.signal);
    await vi.waitFor(() => expect(h.exchange).toHaveBeenCalledTimes(2));
    stop.abort();
    await expect(grant).rejects.toThrow();
    const down = internalCall(client, "zeros_dev_down", {});
    finish(Response.json(sample(2)));
    await down;
    expect(calls).toEqual(["initialize", "zeros_dev_down"]);
    expect(h.exchange).toHaveBeenCalledTimes(2);
  } finally {
    await client.close();
    session.close();
  }
});

it.each(["before", "after"])("handles cancellation %s the preview admission POST reaches the network", async when => {
  const h = harness();
  const session = await h.connect();
  const client = new Client({ name: "test", version: "1" });
  const stop = new AbortController();
  let dispatched = 0;
  const request = vi.fn(async (_url: URL, init: RequestInit) => {
    if (init.method === "GET") return new Response(null, { status: 405 });
    const { method, id, params } = JSON.parse(String(init.body));
    if (method.startsWith("notifications/")) return new Response(null, { status: 202 });
    if (method === "initialize") return Response.json({ jsonrpc: "2.0", id, result: {
      protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" },
    } });
    dispatched++;
    stop.abort();
    init.signal?.throwIfAborted();
    return Response.json({ jsonrpc: "2.0", id, result: { content: [], structuredContent: { id: "preview1" } } });
  });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(internalResource), { fetch: internalFetch(session, request) }));
    h.advance();
    h.exchange.mockImplementationOnce(async () => {
      if (when === "before") stop.abort();
      return Response.json(sample(2));
    });
    const up = internalCall(client, "zeros_dev_up", {}, stop.signal);
    if (when === "before") await expect(up).rejects.toThrow();
    else await expect(up).resolves.toMatchObject({ structuredContent: { id: "preview1" } });
    expect(dispatched).toBe(when === "before" ? 0 : 1);
  } finally {
    await client.close();
    session.close();
  }
});
