// ──────────────────────────────────────────────────────────
// MCP gateway — the in-engine aggregating server
// ──────────────────────────────────────────────────────────
//
// One localhost Streamable-HTTP MCP server that fronts many backend MCP servers.
// It is simultaneously an MCP SERVER (to the agents, on 127.0.0.1:<port>/mcp) and
// an MCP CLIENT (to each backend). On start it connects to every backend, lists
// its tools, and re-exposes the namespaced union (aggregate.ts); a `tools/call`
// for a namespaced name is routed to the owning backend's client.
//
// Runs IN THE ENGINE (bun) — verified: MCP Streamable HTTP is HTTP/1.1 (a
// node:http server inbound + fetch outbound), none of the node:http2 path that
// breaks bun (the reason the Cursor/PTY hosts are Node subprocesses). So no
// subprocess + fully type-checked.
//
// OAuth-protected backends use a per-backend OAuthClientProvider. A backend that
// still needs authorization is recorded as `needs-auth`; the gateway continues
// serving any other connected backends.
//
// SECURITY: bound to 127.0.0.1 only; it holds tokens and must never listen on a
// public interface. Backend URLs are guarded in oauth-url.ts before connection.
// ──────────────────────────────────────────────────────────

import http from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID, randomBytes, timingSafeEqual } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError, type StreamableHTTPClientTransportOptions } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport, SseError } from "@modelcontextprotocol/sdk/client/sse.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ToolListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  aggregateTools,
  NS_DELIM,
  sanitizeServerName,
  type BackendToolSet,
  type ToolRoute,
  type McpToolLike,
} from "./aggregate";
import { OAuthVault, ZerosOAuthProvider } from "./oauth-provider";
import { canonicalResourceUri, parseAuthorizationCode } from "./oauth-url";
import { safeAuthFetch } from "./safe-fetch";
import { CatalogClient, ToolDiscoveryError } from "./list-tools";
import { mcpResourceHeaders, resolveMcpUrl } from "./resource-headers";
import { McpOAuthCallback } from "./oauth-callback";
import { oauthSignInProblem, readOAuthRejection, type OAuthRejection } from "./sign-in-outcome";
import { openExternalUrl } from "./open-url";
import type { GatewayBackend } from "../mcp-registry";
import type { McpSchemaDialect } from "./capability";
import { re2CompatibleTools } from "./re2-schema";
import { reportedServerIcons, type McpServerIcon } from "./server-icons";
import { gatewayToolMode, isReadOnlyTool, type McpToolMode } from "./tool-permissions";
import { McpGatewayCallers, type McpGatewayCaller } from "./callers";
import { sessionMayUse } from "./allowed-tools";
import { reportMcpProgress } from "@zeros/protocol/mcp-progress";
import { isLostMcpSession } from "./lost-session";

type BackendTransport = StreamableHTTPClientTransport | SSEClientTransport;

interface BackendCatalog {
  backend: GatewayBackend;
  client: Client;
  revision: number;
  signal: AbortSignal;
  tools: McpToolLike[];
  available: boolean;
  dirty: boolean;
  refreshing: boolean;
}

const GATEWAY_NAME = "zeros-gateway";
const GATEWAY_VERSION = "0.1.0";

class ConnectionTimeoutError extends Error {}

function readOnlyToolNames(tools: readonly McpToolLike[]): { readOnlyTools?: string[] } {
  const names = tools.filter(isReadOnlyTool).map((tool) => tool.name);
  return names.length ? { readOnlyTools: names } : {};
}

function toolText(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

function toolTitle(tool: McpToolLike): string | undefined {
  const own = typeof tool.title === "string" && tool.title.trim() ? tool.title : undefined;
  const annotations = tool.annotations as { title?: unknown } | undefined;
  return own ?? (typeof annotations?.title === "string" && annotations.title.trim() ? annotations.title : undefined);
}

/** OAuth discovery/token fetches share the SDK's fetch callback. Resource
 * headers belong only on the MCP endpoint or its same-origin SSE RPC POSTs. */
function isBackendMcpRequest(backend: GatewayBackend, endpoint: string, input: string | URL | Request, init?: RequestInit): boolean {
  const resource = new URL(endpoint);
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  if (url.origin !== resource.origin) return false;
  if (url.pathname === resource.pathname && url.search === resource.search) return true;
  if (backend.transport !== "sse" || init?.method?.toUpperCase() !== "POST" || typeof init.body !== "string") return false;
  try {
    const message: unknown = JSON.parse(init.body);
    const isRpc = (value: unknown) => typeof value === "object" && value !== null && "jsonrpc" in value && value.jsonrpc === "2.0";
    return Array.isArray(message) ? message.length > 0 && message.every(isRpc) : isRpc(message);
  } catch { return false; }
}

/** A header server's status once its key stopped working mid-chat. */
const API_KEY_REJECTED = "API key was rejected. Edit the server to update its credentials.";
/** What the agent hears when a header server refuses its key: not a sign-in. */
const apiKeyRejectedMessage = (name: string) => `${name}'s API key was rejected. Update it in Zeros, then try again.`;
/** A server that left with the account or organization (D91). */
export const accountChangedMessage = (name: string) => `${name} stopped because your account or organization changed. Start a new chat to use it.`;

function isUnauthorizedTransport(error: unknown): boolean {
  return error instanceof UnauthorizedError ||
    ((error instanceof StreamableHTTPError || error instanceof SseError) && error.code === 401) ||
    // The installed SSE SDK loses the status type on POST failures without an
    // OAuth provider. Match only its transport prefix, never tool-result text.
    (error instanceof Error && /^Error POSTing to endpoint \(HTTP 401\):/.test(error.message));
}

/** Per-backend connection state, for the Settings UI status pill. */
/** Signs in one account of a This computer server: `credentialKey` is its vault entry, `siblings` the server's accounts. */
export interface GatewayAccountSignIn {
  credentialKey: string;
  siblings: ReadonlySet<string>;
}

export interface GatewayBackendStatus {
  name: string;
  url: string;
  state: "connected" | "needs-auth" | "error";
  /** Count of ENABLED tools (after the disabled-tools filter) — what agents see. */
  toolCount: number;
  /** ALL tool names the backend exposes (pre-filter), for the allowlist UI. */
  tools?: string[];
  /** The names in `tools` the backend marks read-only (`readOnlyHint`), for
   * Customize's Read-only and Can make changes groups. */
  readOnlyTools?: string[];
  detail?: string;
  /** Icons the backend reported when it connected (`serverInfo.icons`). */
  icons?: McpServerIcon[];
  /** With "needs-auth": a saved sign-in stopped working ("expired"), or the
   *  server needs its own OAuth app, registered with `callbackUrl` ("client",
   *  D33). Absent: never signed in. */
  reason?: "expired" | "client";
}

export interface McpGatewayOptions {
  port: number;
  /** Loopback port for the OAuth redirect (RFC 8252) — fixed + registered. */
  callbackPort: number;
  callback?: McpOAuthCallback;
  /** Open a URL in the system browser (defaults to the OS opener). */
  openBrowser?: (url: string) => void;
  /** Token vault (pass a persisted one; defaults to in-memory). */
  vault?: OAuthVault;
  /** Allow loopback/private backend URLs (local-dev backends + tests). */
  allowLoopback?: boolean;
  clientMetadataOrigin?: string;
  /** Shared per-chat capabilities and the Ask approver. */
  callers?: McpGatewayCallers;
  /** Save "Always allow" for a backend Zeros stores (`storeId`). */
  saveAlwaysAllow?: (backend: GatewayBackend, tool: string) => Promise<void>;
}
/** The definition a sign-in problem belongs to: another address or client clears it. */
const signInSignature = (backend: GatewayBackend) =>
  JSON.stringify([backend.url, backend.clientId ?? "", backend.clientMode ?? "", [...(backend.scopes ?? [])].sort()]);

export class McpGateway {
  private capability = randomBytes(32).toString("base64url");
  get authorization(): string { return `Bearer ${this.capability}`; }
  // Mutable: when constructed with port 0 (ephemeral), the OS-assigned port is
  // written back after listen() so `url`/`callbackUrl` report the real address.
  private port: number;
  private readonly callback: McpOAuthCallback;
  private readonly ownsCallback: boolean;
  private removeCallback?: () => void;
  private readonly openBrowser: (url: string) => void;
  private readonly vault: OAuthVault;
  /** Permit loopback/private backend URLs (off by default — the SSRF guard blocks
   *  them). On only for a local-dev MCP backend or the gateway's own tests. */
  private readonly allowLoopback: boolean;
  private readonly clientMetadataOrigin?: string;
  private httpServer: http.Server | null = null;
  private authFlight: {
    backend: GatewayBackend;
    provider: ZerosOAuthProvider;
    transport: BackendTransport;
    client: Client;
    abort: AbortController;
    timer: ReturnType<typeof setTimeout>;
    callback: Promise<URLSearchParams>;
    resolve: (query: URLSearchParams) => void;
    reject: (error: Error) => void;
    headless: boolean;
    callbackAccepted: boolean;
    /** The last OAuth error the provider answered during this sign-in. */
    observed: { rejection?: OAuthRejection };
    /** Settles when the code is exchanged (true) or the sign-in ends without it, for the browser page (D35). */
    outcome: Promise<boolean>;
    settle: (ok: boolean) => void;
  } | null = null;
  /** Servers whose sign-in can't work as configured (D33), by backend name,
   *  until it succeeds or the definition changes. */
  private readonly signInProblems = new Map<string, string>();
  private connectionRevision = 0;
  private operationRevision = 0;
  private readonly connectionProviders = new Set<ZerosOAuthProvider>();
  /** Live agent-facing sessions (the gateway's own MCP server transports),
   * each with the chat whose capability opened it. */
  private readonly sessions = new Map<string, { transport: StreamableHTTPServerTransport; caller?: string }>();
  /** Per-chat capabilities and the approver for tools set to Ask. */
  private readonly callers: McpGatewayCallers;
  private readonly saveAlwaysAllow?: (backend: GatewayBackend, tool: string) => Promise<void>;
  /** Tools answered "Always allow" since this backend set connected; the
   * saved rule takes over when the set reloads. */
  private alwaysAllowed = new Map<string, Set<string>>();
  private readonly readyServers = new Set<Server>();
  /** Backend MCP clients, keyed by backend name (the routing target). */
  private readonly backendClients = new Map<string, Client>();
  private readonly connectingClients = new Set<Client>();
  /** One reconnect per lost backend session (reopenBackend). */
  private readonly reopening = new Map<Client, Promise<Client | null>>();
  private backendCatalogs = new Map<string, BackendCatalog>();
  private connectionAbort: AbortController | null = null;
  /** Per-backend call serialization (single-flight). The SDK refreshes tokens
   *  reactively on a 401 with NO single-flight, so two concurrent calls to one
   *  backend whose token just expired would trigger two parallel refreshes — a
   *  rotating-refresh authorization server invalidates the second. Serializing calls per
   *  backend coalesces that; agents call tools sequentially, so the cost is ~nil. */
  private readonly backendLocks = new Map<string, Promise<unknown>>();
  /** The current backend set (for authorize() lookup + reconnect). */
  private backendList: readonly GatewayBackend[] = [];
  /** namespaced tool name → { backend, original tool name }. */
  private route: ReadonlyMap<string, ToolRoute> = new Map();
  /** The aggregated, namespaced tool list served to agents. */
  private aggregated: { name: string }[] = [];
  private re2Aggregated: { name: string }[] = [];
  private readonly catalogGeneration = randomUUID();
  private catalogVersion = 0;
  private statuses: GatewayBackendStatus[] = [];
  /** Servers that left this gateway when the account or organization changed
   * (D91), by their tools' prefix: a chat that still calls one is told why. */
  private readonly withdrawn = new Map<string, string>();

  constructor(opts: McpGatewayOptions) {
    this.clientMetadataOrigin = opts.clientMetadataOrigin;
    this.callers = opts.callers ?? new McpGatewayCallers();
    this.saveAlwaysAllow = opts.saveAlwaysAllow;
    this.port = opts.port;
    this.ownsCallback = !opts.callback;
    this.callback = opts.callback ?? new McpOAuthCallback(opts.callbackPort);
    this.openBrowser = opts.openBrowser ?? openExternalUrl;
    this.vault = opts.vault ?? new OAuthVault();
    this.allowLoopback = opts.allowLoopback ?? false;
  }

  /** The loopback callback URL the AS redirects to (the registered redirect_uri),
   *  shown to paste into a server's own OAuth app (D33). */
  get callbackUrl(): string {
    return this.callback.url;
  }

  /** SSRF guard for every fetch the SDK makes during a backend's OAuth flow — a
   *  malicious backend MUST NOT be able to point discovery/token requests at
   *  internal IPs, NOR escape the guard via an HTTP redirect or a DNS name that
   *  resolves to a private address. `safeAuthFetch` re-validates every hop +
   *  checks DNS resolution + follows redirects manually (safe-fetch.ts). Public
   *  HTTPS only; loopback/private addresses rejected (unless allowLoopback). */
  private readonly guardedFetch = (
    input: string | URL | Request,
    init: RequestInit | undefined,
    sensitiveHeaders: readonly string[],
    allowLoopback: boolean,
  ): Promise<Response> => {
    if (typeof input !== "string" && !(input instanceof URL)) {
      // Defensive: the SDK passes (url, init), never a Request — but if it ever
      // does, re-extract the URL + method/headers so the guard still applies.
      const req = input as Request;
      return safeAuthFetch(
        req.url,
        { method: req.method, headers: req.headers, ...init },
        { allowLoopback, sensitiveHeaders },
      );
    }
    return safeAuthFetch(input, init, { allowLoopback, sensitiveHeaders });
  };

  /** Every backend path (including both sign-in flows) uses the declared
   * transport. The guarded fetch covers SSE GETs, POSTs, and OAuth discovery. */
  private backendTransport(
    backend: GatewayBackend,
    options: Pick<StreamableHTTPClientTransportOptions, "requestInit" | "authProvider">,
    signal?: AbortSignal,
    /** Receives OAuth errors the authorization server answers (never the MCP endpoint's). */
    observed?: { rejection?: OAuthRejection },
  ): BackendTransport {
    const credentialKey = backend.credentialKey ?? canonicalResourceUri(backend.url);
    // A query parameter kept in the vault joins the URL only here, for this connection.
    const endpoint = resolveMcpUrl(backend.url, this.vault.readEntry(credentialKey));
    const rawHeaders = new Headers(backend.headers);
    const credentialHeaders = backend.auth === "header" ? backend.headerNames ?? [backend.headerName ?? "Authorization"] : [];
    // Stored credentials win case-insensitively, then resolve configured
    // variables once. Overlaying raw vault strings afterwards loses expansion.
    for (const name of [...(backend.sealedHeaders ?? []), ...credentialHeaders]) rawHeaders.set(name, "${zeros.secret}");
    const resourceHeaders = new Headers(backend.authorization ? {} : mcpResourceHeaders({ env: backend.variables, headers: Object.fromEntries(rawHeaders) }, this.vault.readEntry(credentialKey)));
    // The selected OAuth credential owns Authorization, including before login.
    if (options.authProvider) resourceHeaders.delete("authorization");
    const sensitiveHeaders = [...resourceHeaders.keys()];
    const allowLoopback = this.allowLoopback || backend.allowLoopback === true;
    const config = {
      ...options,
      // requestInit is also inherited by the SDK's OAuth fetch wrapper. Inject
      // resource headers at the final MCP request boundary instead.
      requestInit: { ...options.requestInit, headers: undefined },
      fetch: async (input: string | URL | Request, init?: RequestInit) => {
        const resourceRequest = isBackendMcpRequest(backend, endpoint, input, init);
        const requestSignal = signal && init?.signal ? AbortSignal.any([signal, init.signal]) : signal ?? init?.signal ?? undefined;
        let originalHeaders: Headers | undefined;
        if (resourceRequest) {
          const headers = new Headers(resourceHeaders);
          const nativeHeaders = init?.headers ?? (typeof input === "object" && !(input instanceof URL) ? input.headers : undefined);
          new Headers(nativeHeaders).forEach((value, name) => headers.set(name, value));
          originalHeaders = new Headers(headers);
          if (backend.authorization) {
            const authorization = await backend.authorization(false, requestSignal);
            new Headers(authorization).forEach((value, name) => headers.set(name, value));
          }
          init = { ...init, headers };
        }
        const protectedHeaders = [...new Set([...sensitiveHeaders, ...new Headers(init?.headers).keys()])];
        const response = await this.guardedFetch(input, { ...init, signal: requestSignal }, protectedHeaders, allowLoopback);
        if (observed && !resourceRequest && !response.ok) {
          const rejection = await readOAuthRejection(init?.method, new Headers(init?.headers).get("content-type"), response);
          if (rejection) observed.rejection = rejection;
        }
        if (response.status !== 401 || !resourceRequest || !backend.authorization) return response;
        await response.body?.cancel();
        const headers = new Headers(originalHeaders);
        new Headers(await backend.authorization(true, requestSignal)).forEach((value, name) => headers.set(name, value));
        return this.guardedFetch(input, { ...init, headers, signal: requestSignal }, [...headers.keys()], allowLoopback);
      },
    };
    return backend.transport === "sse"
      ? new SSEClientTransport(new URL(endpoint), config)
      : new StreamableHTTPClientTransport(new URL(endpoint), config);
  }

  private async connectBackend(client: Client, transport: BackendTransport): Promise<void> {
    // The SDK's request timeout starts after transport.start(). An open SSE
    // stream with no endpoint event otherwise leaves startup waiting forever.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        client.connect(transport),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new ConnectionTimeoutError(`${transport instanceof SSEClientTransport ? "SSE" : "HTTP"} MCP connection timed out`)), 15_000);
        }),
      ]);
    } catch (error) {
      await transport.close().catch(() => {});
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Build an OAuth provider for a backend, keyed by its canonical resource URI. */
  private providerFor(backend: GatewayBackend, openBrowser: (url: string) => void = this.openBrowser): ZerosOAuthProvider {
    return new ZerosOAuthProvider({
      vault: this.vault,
      resourceUri: canonicalResourceUri(backend.url),
      credentialKey: backend.credentialKey,
      clientMode: backend.clientMode,
      clientMetadataOrigin: this.clientMetadataOrigin,
      redirectUrl: this.callbackUrl,
      clientName: "Zeros",
      openBrowser,
      ...(backend.clientId ? { staticClientId: backend.clientId } : {}),
      ...(backend.scopes?.length ? { scope: [...new Set(backend.scopes)].sort().join(" ") } : {}),
    });
  }

  /** Why a This computer server asks to sign in: it needs its own OAuth app,
   *  or a sign-in saved here stopped working; undefined when never signed in. */
  private signInReason(backend: GatewayBackend): GatewayBackendStatus["reason"] {
    if (this.signInProblems.get(backend.name) === signInSignature(backend)) return "client";
    let key: string;
    try { key = backend.credentialKey ?? canonicalResourceUri(backend.url); } catch { return undefined; }
    return this.vault.signInExpired(key) ? "expired" : undefined;
  }

  /** A sign-in that failed because the server can't sign in as configured:
   *  its status says so until the definition changes (D33). */
  private noteSignInFailure(flight: NonNullable<McpGateway["authFlight"]>, error: unknown, callbackError?: string | null): void {
    if (!oauthSignInProblem(error, flight.observed.rejection, callbackError)) return;
    this.signInProblems.set(flight.backend.name, signInSignature(flight.backend));
    this.statuses = this.statuses.map((status) => status.name === flight.backend.name
      ? { ...status, state: "needs-auth" as const, toolCount: 0, reason: "client" as const,
        detail: "This server needs its own OAuth app. Add its client ID under Advanced client identity." } : status);
  }

  /** The URL agents connect to. Injected into each agent as one http server. */
  get url(): string {
    return `http://127.0.0.1:${this.port}/mcp`;
  }
  get running(): boolean {
    return this.httpServer !== null;
  }
  /** Per-backend status for the UI (connected / needs-auth / error + tool count). */
  getStatuses(): readonly GatewayBackendStatus[] {
    return this.statuses;
  }
  get backends(): readonly GatewayBackend[] {
    return this.backendList;
  }
  /** These servers left because the account or organization changed: until
   * one comes back under its name, a call to it says so. */
  withdrawForAccountChange(names: Iterable<string>): void {
    for (const name of names) this.withdrawn.set(sanitizeServerName(name), name);
  }

  /** Changes only with a committed tool/schema change, including withdrawal.
   * The generation prevents a new listener on the same URL reusing an SDK cache. */
  get catalogRevision(): string {
    return `${this.catalogGeneration}:${this.catalogVersion}`;
  }

  /** Bind the local server + the OAuth loopback (idempotent) and connect to
   *  `backends`. */
  async start(backends: readonly GatewayBackend[]): Promise<void> {
    if (this.httpServer) return this.reload(backends);
    this.capability = randomBytes(32).toString("base64url");
    const operation = ++this.operationRevision;
    if (!this.removeCallback) this.removeCallback = this.callback.register(query => {
      const flight = this.authFlight;
      if (!flight || flight.headless || flight.callbackAccepted || !flight.provider.expectedState || query.get("state") !== flight.provider.expectedState) return false;
      flight.callbackAccepted = true;
      flight.resolve(query);
      return { name: flight.backend.name, done: flight.outcome };
    });
    await this.callback.start();
    if (operation !== this.operationRevision) return;
    await this.connectBackends(backends);
    if (operation !== this.operationRevision) return;
    if (!this.httpServer) await this.bind();
  }

  /** Reconnect to a new backend set without dropping the agent-facing server,
   *  so live agent sessions keep their stable gateway endpoint. */
  async reload(backends: readonly GatewayBackend[]): Promise<void> {
    const operation = ++this.operationRevision;
    await this.cancelAuthorization();
    if (operation !== this.operationRevision) return;
    await this.disconnectBackends();
    if (operation !== this.operationRevision) return;
    await this.connectBackends(backends);
  }
  async reconnect(): Promise<void> { await this.reload(this.backendList); }

  async stop(): Promise<void> {
    this.capability = randomBytes(32).toString("base64url");
    if (this.httpServer) this.callers.forgetGateway(this.url);
    this.operationRevision++;
    await this.cancelAuthorization();
    await this.disconnectBackends();
    for (const { transport: t } of this.sessions.values()) {
      try {
        await t.close();
      } catch {
        /* best-effort */
      }
    }
    this.sessions.clear();
    this.readyServers.clear();
    this.aggregated = [];
    this.re2Aggregated = [];
    this.route = new Map();
    this.statuses = [];
    if (this.httpServer) {
      this.httpServer.closeAllConnections();
      await new Promise<void>(resolve => this.httpServer!.close(() => resolve()));
      this.httpServer = null;
    }
    this.removeCallback?.();
    this.removeCallback = undefined;
    if (this.ownsCallback) await this.callback.stop();
  }

  // ── backends (the gateway as client) ─────────────────────

  private async connectBackends(
    backends: readonly GatewayBackend[],
  ): Promise<void> {
    this.backendList = backends;
    this.alwaysAllowed = new Map();
    const revision = ++this.connectionRevision;
    this.connectionAbort?.abort();
    const abort = new AbortController();
    this.connectionAbort = abort;
    const catalogs = new Map<string, BackendCatalog>();
    // Every backend connects at once: one slow or silent server holds startup
    // for its own timeout, not the sum of them all. Statuses keep their order.
    const statuses: (GatewayBackendStatus | undefined)[] = [];
    const connectOne = async (b: GatewayBackend, index: number): Promise<void> => {
      if (revision !== this.connectionRevision) return;
      let transport: BackendTransport | undefined;
      const observed: { rejection?: OAuthRejection } = {};
      const client = new CatalogClient({ name: GATEWAY_NAME, version: GATEWAY_VERSION });
      const catalog: BackendCatalog = { backend: b, client, revision, signal: abort.signal,
        tools: [], available: true, dirty: false, refreshing: false };
      client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
        catalog.dirty = true;
        // Before initial publication, remember the event and revalidate after
        // the whole connection generation has committed its first snapshot.
        void this.refreshBackendCatalog(catalog);
      });
      try {
        if (b.authorization) {
          transport = this.backendTransport(b, {}, abort.signal);
        } else if (b.auth === "header") {
          // Static-header backend: the gateway adds the secret header (held in the
          // vault, engine-only) so the agent connects to localhost with no secret.
          // No OAuth/browser; a missing header is just "error" (set it via Edit) —
          // there's no interactive sign-in to fall back to.
          const headers = this.vault.getHeaders(b.credentialKey ?? canonicalResourceUri(b.url));
          const required = b.headerNames ?? [b.headerName ?? "Authorization"];
          if (required.some(name => !Object.keys(headers).some(key => key.toLowerCase() === name.toLowerCase()))) {
            statuses[index] = {
              name: b.name,
              url: b.url,
              state: "error",
              toolCount: 0,
              detail: "API key not set — edit the server to add it",
            };
            return;
          }
          transport = this.backendTransport(b, {}, abort.signal);
        } else {
          // PASSIVE OAuth connect: the provider is non-interactive, so a missing/
          // expired token yields UnauthorizedError (no browser) → "needs-auth". A
          // token in the vault (from a prior Sign-in) connects + refreshes.
          const provider = this.providerFor(b);
          this.connectionProviders.add(provider);
          transport = this.backendTransport(b, {
            authProvider: provider,
          }, abort.signal, observed);
        }
        this.connectingClients.add(client);
        const activeTransport = transport;
        const { tools } = await this.runOnBackend(b.name, async () => {
          abort.signal.throwIfAborted();
          await this.connectBackend(client, activeTransport);
          return client.getServerCapabilities()?.tools ? client.listTools(undefined, { signal: abort.signal, timeout: 12_000 }) : { tools: [] };
        });
        if (revision !== this.connectionRevision) {
          this.connectingClients.delete(client);
          await client.close();
          return;
        }
        // Filter out the user's disabled tools; report ALL names for the UI so
        // a disabled tool can be re-enabled.
        const allNames = tools.map((t) => t.name);
        catalog.tools = tools;
        catalogs.set(b.name, catalog);
        const enabled = tools.filter((t) => this.toolMode(b, t) !== "off");
        const icons = reportedServerIcons(client.getServerVersion());
        this.signInProblems.delete(b.name);
        statuses[index] = {
          name: b.name,
          url: b.url,
          state: "connected",
          toolCount: enabled.length,
          tools: allNames,
          ...readOnlyToolNames(tools),
          ...(icons ? { icons } : {}),
        };
      } catch (err) {
        this.connectingClients.delete(client);
        const detail = err instanceof ConnectionTimeoutError || err instanceof ToolDiscoveryError
          ? err.message : "Could not connect. Check the server URL and authentication.";
        // No "needs-auth" for header backends — there's no interactive sign-in.
        const unauthorized =
          b.auth !== "header" &&
          isUnauthorizedTransport(err);
        // A server this computer signs in to that needs its own OAuth app
        // (D33) asks for one instead of reading as unreachable.
        const ownSignIn = b.auth === "oauth" && !b.authorization;
        if (ownSignIn && !unauthorized && oauthSignInProblem(err, observed.rejection)) this.signInProblems.set(b.name, signInSignature(b));
        const reason = ownSignIn ? this.signInReason(b) : undefined;
        const needsAuth = unauthorized || reason === "client";
        statuses[index] = {
          name: b.name,
          url: b.url,
          state: needsAuth ? "needs-auth" : "error",
          toolCount: 0,
          detail: reason === "client" ? "This server needs its own OAuth app. Add its client ID under Advanced client identity." : detail,
          ...(needsAuth && reason ? { reason } : {}),
        };
        console.warn(
          `[mcp-gateway] backend "${b.name}" ${needsAuth ? "needs auth" : "failed"}: ${detail}`,
        );
        try {
          await client.close();
          await transport?.close();
        } catch {
          /* best-effort */
        }
      }
    };
    await Promise.all(backends.map(connectOne));
    if (revision !== this.connectionRevision) return;
    // Requests see either the retired generation (disconnected) or this whole
    // replacement. Never route old tool metadata into a newly staged client.
    this.backendClients.clear();
    for (const catalog of catalogs.values()) {
      this.connectingClients.delete(catalog.client);
      this.backendClients.set(catalog.backend.name, catalog.client);
    }
    this.backendCatalogs = catalogs;
    this.statuses = statuses.filter((status) => status !== undefined);
    this.publishCatalog();
    for (const catalog of catalogs.values()) {
      if (catalog.dirty) void this.refreshBackendCatalog(catalog);
    }
  }

  /** A new session to one backend whose server lost the gateway's session,
   * replacing `stale` in place: other backends, routes and this generation's
   * Always allow answers stay. Calls that find the same stale client share
   * one attempt. Null when the server still can't be reached. */
  private reopenBackend(name: string, stale: Client): Promise<Client | null> {
    const current = this.backendClients.get(name);
    if (current && current !== stale) return Promise.resolve(current);
    const inFlight = this.reopening.get(stale);
    if (inFlight) return inFlight;
    const attempt = this.openBackendAgain(name, stale).finally(() => this.reopening.delete(stale));
    this.reopening.set(stale, attempt);
    return attempt;
  }

  private async openBackendAgain(name: string, stale: Client): Promise<Client | null> {
    const catalog = this.backendCatalogs.get(name);
    if (!catalog || catalog.client !== stale || !this.catalogCurrent(catalog)) return null;
    const b = catalog.backend;
    const client = new CatalogClient({ name: GATEWAY_NAME, version: GATEWAY_VERSION });
    const next: BackendCatalog = { ...catalog, client, dirty: false, refreshing: false };
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      next.dirty = true;
      void this.refreshBackendCatalog(next);
    });
    const transport = b.authorization || b.auth === "header"
      ? this.backendTransport(b, {}, catalog.signal)
      : this.backendTransport(b, { authProvider: this.providerFor(b) }, catalog.signal);
    this.connectingClients.add(client);
    try {
      const { tools } = await this.runOnBackend(name, async () => {
        catalog.signal.throwIfAborted();
        await this.connectBackend(client, transport);
        return client.getServerCapabilities()?.tools ? client.listTools(undefined, { signal: catalog.signal, timeout: 12_000 }) : { tools: [] };
      });
      // A reload or sign-in replaced the backend meanwhile: that one wins.
      if (this.backendCatalogs.get(name) !== catalog || this.backendClients.get(name) !== stale || !this.catalogCurrent(catalog)) {
        this.connectingClients.delete(client);
        await client.close().catch(() => {});
        return this.backendClients.get(name) ?? null;
      }
      this.connectingClients.delete(client);
      next.tools = tools;
      next.available = true;
      this.backendCatalogs.set(name, next);
      this.backendClients.set(name, client);
      this.statuses = this.statuses.map((status) => status.name === name ? {
        name: status.name, url: status.url, state: "connected",
        toolCount: tools.filter((tool) => this.toolMode(b, tool) !== "off").length,
        tools: tools.map((tool) => tool.name),
        ...readOnlyToolNames(tools),
        ...(status.icons ? { icons: status.icons } : {}),
      } : status);
      this.publishCatalog();
      void stale.close().catch(() => {});
      console.warn(`[mcp-gateway] backend "${name}" lost its session; reconnected`);
      return client;
    } catch (error) {
      this.connectingClients.delete(client);
      await client.close().catch(() => {});
      console.warn(`[mcp-gateway] backend "${name}" lost its session and could not reconnect: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  private catalogCurrent(catalog: BackendCatalog): boolean {
    return !catalog.signal.aborted && catalog.revision === this.connectionRevision &&
      this.backendCatalogs.get(catalog.backend.name) === catalog &&
      this.backendClients.get(catalog.backend.name) === catalog.client;
  }

  /** Commit metadata, routes and statuses before notifying a connected agent.
   * Reconnecting an unchanged set must not make every chat rediscover tools. */
  private publishCatalog(): void {
    const sets: BackendToolSet[] = [];
    for (const backend of this.backendList) {
      const catalog = this.backendCatalogs.get(backend.name);
      if (!catalog?.available) continue;
      sets.push({ server: backend.name, tools: catalog.tools.filter((tool) => this.toolMode(backend, tool) !== "off") });
    }
    const aggregate = aggregateTools(sets);
    for (const warning of aggregate.warnings) console.warn(`[mcp-gateway] ${warning}`);
    const changed = !isDeepStrictEqual(this.aggregated, aggregate.tools);
    this.aggregated = aggregate.tools;
    if (changed) this.re2Aggregated = re2CompatibleTools(aggregate.tools, (name) =>
      console.warn(`[mcp-gateway] tool "${name}" has no object input; Antigravity cannot load it, so it is left out for Antigravity`));
    this.route = aggregate.route;
    if (changed) {
      this.catalogVersion++;
      for (const server of this.readyServers) void server.sendToolListChanged().catch(() => {
        // A disconnected agent cannot prevent publication to the others.
      });
    }
  }

  /** One read per backend, coalescing notifications received while it is in
   * flight. A superseded read never publishes an intermediate stale catalog. */
  private async refreshBackendCatalog(catalog: BackendCatalog): Promise<void> {
    if (!this.catalogCurrent(catalog) || catalog.refreshing) return;
    catalog.refreshing = true;
    try {
      do {
        catalog.dirty = false;
        try {
          const { tools } = await this.runOnBackend(catalog.backend.name, () => {
            catalog.signal.throwIfAborted();
            return catalog.client.listTools(undefined, { signal: catalog.signal });
          });
          if (!this.catalogCurrent(catalog)) return;
          if (catalog.dirty) continue;
          catalog.tools = tools;
          catalog.available = true;
          const names = tools.map((tool) => tool.name);
          this.statuses = this.statuses.map((status) => status.name === catalog.backend.name ? {
            name: status.name, url: status.url, state: "connected",
            toolCount: tools.filter((tool) => this.toolMode(catalog.backend, tool) !== "off").length,
            tools: names,
            ...readOnlyToolNames(tools),
            ...(status.icons ? { icons: status.icons } : {}),
          } : status);
          this.publishCatalog();
        } catch (error) {
          if (!this.catalogCurrent(catalog)) return;
          const unauthorized = isUnauthorizedTransport(error);
          if (unauthorized) catalog.available = false;
          this.statuses = this.statuses.map((status) => status.name === catalog.backend.name ? {
            ...status,
            ...(unauthorized ? { state: catalog.backend.auth === "oauth" ? "needs-auth" as const : "error" as const, toolCount: 0,
              ...(catalog.backend.auth === "oauth" ? { reason: "expired" as const } : {}) } : {}),
            detail: `Could not refresh tools: ${error instanceof Error ? error.message : String(error)}`,
          } : status);
          // Transient refresh failures retain the last confirmed snapshot;
          // revoked access withdraws tools until an authorized refresh succeeds.
          if (unauthorized) this.publishCatalog();
        }
      } while (catalog.dirty && this.catalogCurrent(catalog));
    } finally { catalog.refreshing = false; }
  }

  private startAuthorization(backendName: string, headless: boolean, account?: GatewayAccountSignIn, openBrowser?: (url: string) => void) {
    if (this.authFlight) throw new Error("Another MCP sign-in is already in progress.");
    const running = this.backendList.find((b) => b.name === backendName);
    if (!running || running.auth !== "oauth" || running.authorization) throw new Error("Connect this server from its MCP settings page.");
    // Another account of the same server signs in under its own vault entry; the running backend's key must be one
    // of that server's accounts, so a name never redirects a sign-in into another server's entry.
    if (account && (!running.credentialKey || !account.siblings.has(running.credentialKey) || !account.siblings.has(account.credentialKey))) {
      throw new Error("This account no longer belongs to this server. Reopen its settings and try again.");
    }
    const backend = account ? { ...running, credentialKey: account.credentialKey } : running;
    const provider = this.providerFor(backend, openBrowser);
    provider.setInteractive(!headless);
    const abort = new AbortController();
    const observed: { rejection?: OAuthRejection } = {};
    const transport = this.backendTransport(backend, { authProvider: provider }, abort.signal, observed);
    const client = new Client({ name: GATEWAY_NAME, version: GATEWAY_VERSION });
    let resolve!: (query: URLSearchParams) => void;
    let reject!: (error: Error) => void;
    const callback = new Promise<URLSearchParams>((yes, no) => { resolve = yes; reject = no; });
    // Cancellation can arrive during discovery, before the callback is awaited.
    void callback.catch(() => {});
    let settle!: (ok: boolean) => void;
    const outcome = new Promise<boolean>((done) => { settle = done; });
    const flight = { backend, provider, transport, client, abort, callback, resolve, reject, headless, callbackAccepted: false, observed, outcome, settle,
      timer: setTimeout(() => { if (this.authFlight === flight) void this.cancelAuthorization(backendName); }, 5 * 60_000) };
    this.authFlight = flight;
    return flight;
  }

  /** Cancels both browser and paste-code flows, including an in-flight exchange.
   * A cancelled provider cannot save a late token response into the vault. */
  async cancelAuthorization(backendName?: string): Promise<void> {
    const flight = this.authFlight;
    if (!flight || (backendName && flight.backend.name !== backendName)) return;
    this.authFlight = null;
    clearTimeout(flight.timer);
    flight.provider.cancel();
    flight.abort.abort();
    flight.settle(false);
    flight.reject(new Error("MCP sign-in cancelled. Start sign-in again."));
    await flight.transport.close().catch(() => {});
    await flight.client.close().catch(() => {});
  }

  private assertFlight(flight: NonNullable<McpGateway["authFlight"]>): void {
    if (this.authFlight !== flight) throw new Error("MCP sign-in was cancelled. Start sign-in again.");
  }

  private async finishAuthorization(flight: NonNullable<McpGateway["authFlight"]>): Promise<GatewayBackendStatus> {
    this.assertFlight(flight);
    const operation = ++this.operationRevision;
    this.authFlight = null;
    clearTimeout(flight.timer);
    flight.provider.cancel();
    flight.abort.abort();
    await flight.client.close().catch(() => {});
    if (operation !== this.operationRevision) throw new Error("MCP configuration changed during sign-in. Reconnect the server.");
    await this.disconnectBackends();
    if (operation !== this.operationRevision) throw new Error("MCP configuration changed during sign-in. Reconnect the server.");
    await this.connectBackends(this.backendList);
    if (operation !== this.operationRevision) throw new Error("MCP configuration changed during sign-in. Reconnect the server.");
    return this.statuses.find((s) => s.name === flight.backend.name) ?? {
      name: flight.backend.name, url: flight.backend.url, state: "error", toolCount: 0,
      detail: "Sign-in finished but the server did not reconnect.",
    };
  }

  /** Sign-in flights lock their own vault entry: another account's flight runs beside the running backend. */
  private runOnFlight<T>(flight: NonNullable<McpGateway["authFlight"]>, fn: () => Promise<T>): Promise<T> {
    return this.vault.exclusive(flight.backend.credentialKey ?? canonicalResourceUri(flight.backend.url), fn);
  }

  async authorize(backendName: string, account?: GatewayAccountSignIn, openBrowser?: (url: string) => void): Promise<GatewayBackendStatus> {
    const flight = this.startAuthorization(backendName, false, account, openBrowser);
    let callbackError: string | null = null;
    try {
      try { await this.runOnFlight(flight, () => this.connectBackend(flight.client, flight.transport)); }
      catch (error) {
        if (!(error instanceof UnauthorizedError)) throw error;
        const query = await flight.callback;
        this.assertFlight(flight);
        callbackError = query.get("error");
        if (callbackError) throw new Error("MCP authorization was denied.");
        const code = query.get("code");
        if (!code || query.get("state") !== flight.provider.expectedState) throw new Error("Invalid MCP authorization callback.");
        await this.runOnFlight(flight, async () => { this.assertFlight(flight); await flight.transport.finishAuth(code); });
      }
      // The browser page can say it's signed in while the server reconnects (D35).
      flight.settle(true);
      this.signInProblems.delete(flight.backend.name);
      return await this.finishAuthorization(flight);
    } catch (error) {
      flight.settle(false);
      this.noteSignInFailure(flight, error, callbackError);
      if (this.authFlight === flight) await this.cancelAuthorization(backendName);
      throw error;
    }
  }

  async disconnect(backendName: string): Promise<void> {
    const operation = ++this.operationRevision;
    await this.cancelAuthorization(backendName);
    if (operation !== this.operationRevision) return;
    const backend = this.backendList.find((b) => b.name === backendName);
    if (backend) this.vault.clear(backend.credentialKey ?? canonicalResourceUri(backend.url));
    await this.disconnectBackends();
    if (operation !== this.operationRevision) return;
    await this.connectBackends(this.backendList);
  }

  /** Whether a chat's Tools list can offer Sign in for `backendName`: one of
   *  This computer's servers that signs in with OAuth through this gateway.
   *  Organization and Myself servers sign in through the control plane, in
   *  Customize. */
  canSignInFromChat(backendName: string): boolean {
    const backend = this.backendList.find((b) => b.name === backendName);
    return backend?.auth === "oauth" && !backend.authorization;
  }

  /** The server a browser sign-in is waiting on, if any. */
  signingIn(): string | null {
    const flight = this.authFlight;
    return flight && !flight.headless ? flight.backend.name : null;
  }

  /** Sign in from a chat's Tools list: the browser flow of `authorize`, except
   *  the caller opens the link. Resolves with the link; the sign-in finishes in
   *  the background when the browser comes back to the loopback callback. */
  signInFromChat(backendName: string): Promise<{ authorizationUrl: string }> {
    if (!this.canSignInFromChat(backendName)) return Promise.reject(new Error("Sign in to this server in Customize."));
    return new Promise((resolve, reject) => {
      let opened = false;
      this.authorize(backendName, undefined, (authorizationUrl) => {
        opened = true;
        resolve({ authorizationUrl });
      }).then(
        () => { if (!opened) reject(new Error("This server is already signed in.")); },
        (error: unknown) => { if (!opened) reject(error instanceof Error ? error : new Error(String(error))); },
      );
    });
  }

  async beginAuthorize(backendName: string, account?: GatewayAccountSignIn): Promise<{ authorizationUrl: string }> {
    const flight = this.startAuthorization(backendName, true, account);
    try {
      try {
        await this.runOnFlight(flight, () => this.connectBackend(flight.client, flight.transport));
        throw new Error("This server is already authorized.");
      } catch (error) { if (!(error instanceof UnauthorizedError)) throw error; }
      this.assertFlight(flight);
      const authorizationUrl = flight.provider.authorizationUrl;
      if (!authorizationUrl) throw new Error("Could not obtain an authorization URL for this server.");
      return { authorizationUrl };
    } catch (error) {
      this.noteSignInFailure(flight, error);
      if (this.authFlight === flight) await this.cancelAuthorization(backendName);
      throw error;
    }
  }

  async completeAuthorize(backendName: string, pasted: string): Promise<GatewayBackendStatus> {
    const flight = this.authFlight;
    if (!flight || !flight.headless || flight.backend.name !== backendName) throw new Error("No pending sign-in for this server — start it again.");
    // Claim the submission before awaiting so duplicate clicks cannot redeem twice.
    flight.headless = false;
    try {
      const { code, state } = parseAuthorizationCode(pasted);
      if (state && state !== flight.provider.expectedState) throw new Error("Authorization state mismatch — start sign-in again.");
      await this.runOnFlight(flight, async () => { this.assertFlight(flight); await flight.transport.finishAuth(code); });
      this.signInProblems.delete(flight.backend.name);
      return await this.finishAuthorization(flight);
    } catch (error) {
      this.noteSignInFailure(flight, error);
      if (this.authFlight === flight) await this.cancelAuthorization(backendName);
      throw error;
    }
  }

  private async disconnectBackends(): Promise<void> {
    this.connectionRevision++;
    this.connectionAbort?.abort();
    this.connectionAbort = null;
    for (const provider of this.connectionProviders) provider.cancel();
    this.connectionProviders.clear();
    // Detach this generation before awaiting close. An old close must never
    // clear or close clients already published by a newer reconnect.
    const retired = [...new Set([...this.backendClients.values(), ...this.connectingClients])];
    this.backendClients.clear();
    this.connectingClients.clear();
    this.backendCatalogs.clear();
    this.backendLocks.clear();
    // Keep the confirmed catalog while replacement connections load. Publish
    // the complete new generation once, including removals and failures.
    for (const c of retired) {
      try {
        await c.close();
      } catch {
        /* best-effort */
      }
    }
  }

  /** Run `fn` after any in-flight call to the same backend completes. The
   *  single-flight lock chain swallows results so one failure never poisons
   *  the queue; the caller still gets `fn`'s real result/rejection. */
  private runOnBackend<T>(server: string, fn: () => Promise<T>): Promise<T> {
    const backend = this.backendList.find(row => row.name === server);
    if (backend?.auth === "oauth" && !backend.authorization) return this.vault.exclusive(backend.credentialKey ?? canonicalResourceUri(backend.url), fn);
    const prev = this.backendLocks.get(server) ?? Promise.resolve();
    const next = prev.then(fn, fn); // run fn whether the previous call resolved or threw
    this.backendLocks.set(
      server,
      next.then(
        () => undefined,
        () => undefined,
      ),
    );
    return next;
  }

  // ── agent-facing server ──────────────────────────────────

  private toolMode(backend: GatewayBackend, tool: McpToolLike): McpToolMode {
    const mode = gatewayToolMode(backend, tool);
    return mode === "ask" && this.alwaysAllowed.get(backend.name)?.has(tool.name) ? "allow" : mode;
  }

  private routed(route: ToolRoute): { backend: GatewayBackend; tool: McpToolLike } | null {
    const catalog = this.backendCatalogs.get(route.server);
    const backend = catalog?.backend ?? this.backendList.find((row) => row.name === route.server);
    return backend ? { backend, tool: catalog?.tools.find((row) => row.name === route.tool) ?? { name: route.tool } } : null;
  }

  /** The gateway is shared, so a chat with its own list of tools is held to it here. */
  private offeredTo(caller: McpGatewayCaller | undefined, route: ToolRoute | undefined): boolean {
    if (!caller?.tools) return true;
    const routed = route && this.routed(route);
    return !!routed && sessionMayUse(caller.tools, routed.backend, routed.tool);
  }

  /** A tool set to Ask waits for the person in the chat that called it,
   * whatever that chat's permission mode (D51). A call from no known chat,
   * a denial or no answer returns a tool error, so the turn goes on. */
  private async askBeforeCall(caller: McpGatewayCaller | undefined, route: ToolRoute, args: Record<string, unknown>, signal: AbortSignal): Promise<ReturnType<typeof toolText> | null> {
    const routed = this.routed(route);
    if (!routed) return null;
    const { backend, tool } = routed;
    if (this.toolMode(backend, tool) !== "ask") return null;
    if (!caller) return toolText(`${backend.name} needs your approval for ${route.tool}, and this call didn't come from a Zeros chat. It did not run.`);
    // This computer servers save in zeros.db; Zeros servers in the control plane, only where the person may change them.
    const canAlwaysAllow = Boolean(backend.alwaysAllow || (this.saveAlwaysAllow && backend.storeId));
    const title = toolTitle(tool);
    let decision: Awaited<ReturnType<McpGatewayCallers["approve"]>>;
    try {
      decision = await this.callers.approve({ caller, server: backend.name, tool: route.tool, ...(title ? { title } : {}), url: backend.url,
        ...(backend.account ? { account: backend.account } : {}),
        readOnly: isReadOnlyTool(tool), arguments: args, canAlwaysAllow, signal });
    } catch {
      decision = "expired";
    }
    // The card named an account. If the server now runs as another one (an
    // account switch reloaded it), the answer was for a different call.
    if (decision === "allow_once" || decision === "allow_always") {
      const now = this.backendCatalogs.get(route.server)?.backend ?? this.backendList.find((row) => row.name === route.server);
      if (now && now.account !== backend.account)
        return toolText(`The account for ${backend.name} changed while you were deciding. ${route.tool} did not run. Try again.`);
    }
    if (decision === "allow_once") return null;
    if (decision === "allow_always" && canAlwaysAllow) {
      const allowed = this.alwaysAllowed.get(backend.name) ?? new Set<string>();
      allowed.add(route.tool);
      this.alwaysAllowed.set(backend.name, allowed);
      // The chat keeps the tool allowed while it saves. The person allowed this call, so it runs even if saving
      // fails; then nothing was saved, and the next call asks again.
      const readOnly = isReadOnlyTool(tool);
      void Promise.resolve().then(() => backend.alwaysAllow ? backend.alwaysAllow(route.tool, readOnly) : this.saveAlwaysAllow!(backend, route.tool)).catch((error: unknown) => {
        if (this.alwaysAllowed.get(backend.name) === allowed) allowed.delete(route.tool);
        console.warn(`[mcp-gateway] could not save Always allow for "${backend.name}": ${error instanceof Error ? error.message : String(error)}`);
      });
      return null;
    }
    if (decision === "allow_always") return null;
    if (decision === "expired") return toolText(`${route.tool} on ${backend.name} waited for approval and got no answer. It did not run.`);
    return toolText(`The person declined ${route.tool} on ${backend.name}. It did not run. Don't call it again unless they ask.`);
  }

  private makeServer(dialect: McpSchemaDialect | undefined, caller?: McpGatewayCaller): Server {
    const server = new Server(
      { name: GATEWAY_NAME, version: GATEWAY_VERSION },
      { capabilities: { tools: { listChanged: true } } },
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      const tools = dialect === "re2" ? this.re2Aggregated : this.aggregated;
      return { tools: (caller?.tools ? tools.filter((tool) => this.offeredTo(caller, this.route.get(tool.name))) : tools) as never };
    });
    server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
      const asked = this.route.get(req.params.name);
      if (!asked || !this.offeredTo(caller, asked)) throw new Error(this.unroutedToolMessage(req.params.name));
      const args = (req.params.arguments ?? {}) as Record<string, unknown>;
      const quiet = reportMcpProgress(extra._meta?.progressToken, (notification) => extra.sendNotification(notification));
      const refused = await this.askBeforeCall(caller, asked, args, extra.signal).finally(quiet);
      if (refused) return refused as never;
      // The backend set can change while a person answers; route again.
      const r = this.route.get(req.params.name);
      if (!r || r.server !== asked.server || r.tool !== asked.tool || !this.offeredTo(caller, r)) throw new Error(this.unroutedToolMessage(req.params.name));
      let client = this.backendClients.get(r.server);
      if (!client) throw new Error(`backend "${r.server}" is not connected`);
      try {
        try {
          return (await this.runOnBackend(r.server, () =>
            client!.callTool({ name: r.tool, arguments: args }),
          )) as never;
        } catch (error) {
          // The server restarted since this chat connected (task 9, 1.8):
          // open a new session to it, then send the call once more.
          if (!isLostMcpSession(error)) throw error;
          const reopened = await this.reopenBackend(r.server, client);
          if (!reopened || !this.offeredTo(caller, r)) throw error;
          client = reopened;
          return (await this.runOnBackend(r.server, () =>
            reopened.callTool({ name: r.tool, arguments: args }),
          )) as never;
        }
      } catch (error) {
        // A live token can be revoked after initial discovery. Retired clients
        // must not overwrite a newer authorized connection's status.
        if (this.backendClients.get(r.server) === client && isUnauthorizedTransport(error)) {
          const oauth = this.backendList.find((backend) => backend.name === r.server)?.auth === "oauth";
          this.statuses = this.statuses.map((status) => status.name === r.server
            ? { ...status, state: oauth ? "needs-auth" : "error", toolCount: 0, ...(oauth ? { reason: "expired" as const } : {}),
              detail: oauth ? "Authorization expired or was revoked. Sign in to reconnect." : API_KEY_REJECTED } : status);
          const catalog = this.backendCatalogs.get(r.server);
          if (catalog) { catalog.available = false; this.publishCatalog(); }
          if (oauth) throw new Error(`${r.server} needs sign-in. Sign in to it in Zeros, then try again.`);
          // Not a sign-in: the chat's notice reads this (mcp-chat-notices.ts, B8).
          throw new Error(apiKeyRejectedMessage(r.server));
        }
        throw error;
      }
    });
    return server;
  }

  /** A tool this gateway doesn't route. The chat's notices (mcp-chat-notices.ts)
   * read this: a server still listed here needs sign-in or failed, and only a
   * name no backend has is "unknown tool", that is, a removed server. */
  private unroutedToolMessage(name: string): string {
    const backend = this.backendList.find((row) => name.startsWith(`${sanitizeServerName(row.name)}${NS_DELIM}`));
    if (!backend) {
      const left = [...this.withdrawn].find(([prefix]) => name.startsWith(`${prefix}${NS_DELIM}`));
      // The chat's notice reads this (mcp-chat-notices.ts, D91).
      return left ? accountChangedMessage(left[1]) : `unknown tool: ${name}`;
    }
    const status = this.statuses.find((row) => row.name === backend.name);
    if (status?.state === "needs-auth") return `${backend.name} needs sign-in. Sign in to it in Zeros, then try again.`;
    if (status?.state === "error" && status.detail === API_KEY_REJECTED) return apiKeyRejectedMessage(backend.name);
    if (status?.state === "error" || !status) return `${backend.name} is unavailable right now. Try again later.`;
    return `${backend.name} doesn't offer ${name.slice(sanitizeServerName(backend.name).length + NS_DELIM.length)} in this chat.`;
  }

  private async bind(): Promise<void> {
    const httpServer = http.createServer((req, res) => {
      void this.handle(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      const onError = (err: unknown) => reject(err);
      httpServer.once("error", onError);
      httpServer.listen(this.port, "127.0.0.1", () => {
        httpServer.removeListener("error", onError);
        resolve();
      });
    });
    this.port = (httpServer.address() as AddressInfo).port; // resolve an ephemeral (0) port
    this.httpServer = httpServer;
  }

  /** DNS-rebinding / cross-origin guard for the agent-facing endpoint. The
   *  gateway holds every brokered token and proxies tool calls with no auth, so
   *  the localhost bind is the only barrier — and a browser page that rebinds
   *  its domain to 127.0.0.1 would defeat it. The agents reach us over loopback
   *  with a loopback `Host` and NO `Origin`; a rebinding page still carries its
   *  own domain in Host/Origin. So: require an exact loopback Host, and reject
   *  any Origin that isn't our own loopback. (The node SDK transport has no
   *  built-in rebind guard — only the web-standard variant does — so we add it.)
   */
  private isAllowedRequest(req: http.IncomingMessage): boolean {
    const host = (req.headers.host ?? "").toLowerCase();
    const allowedHosts = new Set([
      `127.0.0.1:${this.port}`,
      `localhost:${this.port}`,
    ]);
    if (!allowedHosts.has(host)) return false;
    const origin = req.headers.origin;
    if (origin !== undefined) {
      const o = origin.toLowerCase();
      if (
        o !== `http://127.0.0.1:${this.port}` &&
        o !== `http://localhost:${this.port}`
      )
        return false;
    }
    return true;
  }

  private async handle(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    try {
      if (!this.isAllowedRequest(req)) {
        res.statusCode = 403;
        res.end();
        return;
      }
      const supplied = req.headers.authorization;
      const expected = this.authorization;
      const own = typeof supplied === "string" && Buffer.byteLength(supplied) === Buffer.byteLength(expected) &&
        timingSafeEqual(Buffer.from(supplied), Buffer.from(expected));
      const caller = !own && typeof supplied === "string" ? this.callers.callerFor(this.url, supplied) : undefined;
      if (!own && !caller) {
        res.statusCode = 401;
        res.end();
        return;
      }
      const dialect = req.url === "/mcp" ? undefined : req.url === "/mcp?schema=re2" ? "re2" : null;
      if (dialect === null) { res.statusCode = 404; res.end(); return; }
      const sid = req.headers["mcp-session-id"];
      const session = typeof sid === "string" ? this.sessions.get(sid) : undefined;
      // A session answers only to the chat that opened it.
      if (sid && (!session || session.caller !== caller?.executionId)) { res.statusCode = 404; res.end(); return; }
      let transport = session?.transport;
      if (!transport) {
        const server = this.makeServer(dialect, caller);
        const t: StreamableHTTPServerTransport =
          new StreamableHTTPServerTransport({
            sessionIdGenerator: () => randomUUID(),
            onsessioninitialized: (id: string) => {
              this.sessions.set(id, { transport: t, ...(caller ? { caller: caller.executionId } : {}) });
            },
          });
        t.onclose = () => {
          this.readyServers.delete(server);
          if (t.sessionId) this.sessions.delete(t.sessionId);
        };
        server.oninitialized = () => { this.readyServers.add(server); };
        await server.connect(t);
        transport = t;
      }
      await transport.handleRequest(req, res);
    } catch (err) {
      console.error(
        `[mcp-gateway] request error:`,
        err instanceof Error ? err.message : err,
      );
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end();
      }
    }
  }
}
