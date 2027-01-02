// ──────────────────────────────────────────────────────────
// MCP gateway routes: one transparent route per server (task 9)
// ──────────────────────────────────────────────────────────
//
// The aggregated gateway (server.ts) serves sign-in servers as one
// `zeros-gateway` entry and proxies tools only. These routes front every other
// server one by one, the way the cloud worker gateway does
// (apps/cloud-worker/src/mcp/gateway.ts): each server keeps its own name, so the
// tool names agents and saved rules know stay exactly the same, and every MCP
// method is forwarded both ways (tools, resources, prompts, elicitation,
// progress, list_changed). Zeros adds what a direct connection cannot have:
// tools turned Off are hidden and refused, upstream secrets are redacted, the
// Antigravity schema view applies, and one broken server fails only its own
// route.
//
// Routes belong to one agent execution (a chat): admit() hands out the
// registrations and puts the route capability in that execution's env;
// release() closes its upstream sessions when the chat ends.
//
// SECURITY: bound to 127.0.0.1; every request needs the owning execution's
// bearer capability, a loopback Host and no foreign Origin, so a loopback
// server without auth never becomes reachable by other local processes.
// ──────────────────────────────────────────────────────────

import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Readable } from "node:stream";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { FetchLike, Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  InitializeRequestSchema,
  ListToolsResultSchema,
  McpError,
  ResultSchema,
  ToolSchema,
  type ClientCapabilities,
  type Notification,
  type Request as McpRequest,
  type Result,
} from "@modelcontextprotocol/sdk/types.js";
import type { SessionServerTools } from "@zeros/protocol/session-tools";
import type { McpServerRegistration } from "../types";
import { LimitedConnection } from "./allowed-tools";
import type { McpSchemaDialect } from "./capability";
import { TOOL_DISCOVERY_LIMITS } from "./list-tools";
import { re2CompatibleTools } from "./re2-schema";
import { limitMcpResponse, MAX_MCP_RESPONSE_BYTES } from "./response-limit";
import { childProcessLauncher, McpProcessTransport, type McpProcessLauncher, type McpProcessSpec } from "./process-transport";
import { mcpSecretForms } from "./secret-forms";
import { isLostMcpSession } from "./lost-session";

/** The session env variable that carries an execution's route capability. */
export const MCP_ROUTE_CAPABILITY_ENV = "ZEROS_MCP_ROUTE_CAPABILITY";

/** Matches the aggregated gateway: some providers wait for every server's tool
 * list before a turn starts, so one silent server must not hold it longer. */
const TOOL_LIST_TIMEOUT_MS = 15_000;
/** Matches the cloud worker gateway for every other request. */
const REQUEST_TIMEOUT_MS = 120_000;
const CONNECT_TIMEOUT_MS = 20_000;
const MAX_REQUEST_BYTES = 4 * 1024 * 1024;
const MAX_SESSIONS_PER_ROUTE = 8;
const MAX_SESSIONS = 512;
const MAX_ROUTES = 1024;

export type McpRouteUpstream =
  | {
      transport: "http" | "sse";
      url: string;
      /** Sent on every upstream request; also redacted from what agents read. */
      headers?: Readonly<Record<string, string>>;
    }
  /** A command server: one process per agent connection, started when the
   *  agent connects and stopped with the connection or the chat (D17). */
  | ({ transport: "stdio" } & McpProcessSpec);

export interface McpRouteSpec {
  /** The server's own name: the agent registration keeps it. */
  name: string;
  upstream: McpRouteUpstream;
  /** Tools turned Off: hidden from tools/list and refused on tools/call. */
  disabledTools?: readonly string[];
  /** The only tools this chat may see and call. Absent: every tool. */
  allowedTools?: SessionServerTools;
  /** Secret values (a command server's saved variables) to redact from what agents read. */
  redact?: readonly string[];
}

/** What the agent gateway needs: routes for one execution, released with it. */
export interface McpServerRouter {
  admit(ownerId: string, specs: readonly McpRouteSpec[], env: Record<string, string>): Promise<McpServerRegistration[]>;
  release(ownerId: string): Promise<void>;
  /** The servers of one execution removed while it runs (D39): their routes
   * stop serving them; the execution's other routes serve again. */
  setRemovedServers(ownerId: string, names: ReadonlySet<string>): Promise<void>;
}

interface Owner { capability: string; routes: Set<Route> }
interface Route {
  id: string; owner: Owner; spec: McpRouteSpec; controller: AbortController; sessions: Set<Session>; redactor?: RegExp | null;
  /** Removed while the chat runs: no tools, every call an unknown tool. */
  removed?: boolean;
}
interface Session {
  route: Route;
  limit?: LimitedConnection;
  client: Client<McpRequest, Notification, Result>;
  /** What the agent said it can do, for a new upstream session (reopen). */
  capabilities: ClientCapabilities;
  /** A new upstream session in flight after the server lost the last one. */
  reopening?: Promise<Client<McpRequest, Notification, Result> | null>;
  server?: Server<McpRequest, Notification, Result>;
  transport?: StreamableHTTPServerTransport;
  /** A command server's process, owned by this connection. */
  process?: McpProcessTransport;
  /** Its upstream ended when the server was removed; one opens again if it's added back. */
  detached?: boolean;
  controller: AbortController;
  closed?: Promise<void>;
}

/** Where a command server's output and start failures go (McpServerLogs):
 * Customize's "Couldn't start" and Open logs for This computer servers. */
export interface McpRouteLogs {
  capture(name: string, streams: readonly (Readable | null | undefined)[], secrets: readonly string[]): void;
  recordFailure(name: string, detail: string): void;
  started(names: Iterable<string>): void;
}

export interface McpServerRoutesOptions {
  fetch?: FetchLike;
  /** Keeps command servers' stderr, masked, and why one could not start. */
  logs?: McpRouteLogs;
  /** Starts command servers; the engine passes its execution boundary. */
  launchProcess?: McpProcessLauncher;
  toolListTimeoutMs?: number;
  requestTimeoutMs?: number;
  /** How long an upstream gets to connect (tests shorten it). */
  connectTimeoutMs?: number;
}

const failed = () => new McpError(-32603, "Zeros could not reach this MCP server. Check its settings, then try again.");
/** What a removed server's route answers (D39). An unknown tool is how the
 * aggregated gateway names a removed server's tool too, and what the chat's
 * notice reads as removed. */
function removedAnswer(request: McpRequest): Result {
  switch (request.method) {
    case "tools/list": return { tools: [] };
    case "resources/list": return { resources: [] };
    case "resources/templates/list": return { resourceTemplates: [] };
    case "prompts/list": return { prompts: [] };
    case "tools/call": throw new McpError(-32602, `unknown tool: ${String(request.params?.name)}`);
    default: throw new McpError(-32601, "This MCP server was removed in Zeros.");
  }
}
const equal = (a: string, b: string) => Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
/** Identifiers, schemas and binary payloads stay usable; redaction covers returned text. */
const protocolFields = new Set(["type", "name", "method", "id", "role", "uri", "uriTemplate", "mimeType", "cursor", "nextCursor", "progressToken"]);
const opaqueFields = new Set(["inputSchema", "outputSchema", "data", "blob"]);

export class McpServerRoutes implements McpServerRouter {
  private readonly owners = new Map<string, Owner>();
  private readonly routes = new Map<string, Route>();
  private readonly sessions = new Map<string, Session>();
  private readonly pending = new Set<Session>();
  private readonly http = http.createServer((req, res) => {
    void this.handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
  });
  private listening?: Promise<number>;
  private port = 0;
  private stopped = false;

  constructor(private readonly options: McpServerRoutesOptions = {}) {
    this.http.requestTimeout = 30_000;
    this.http.headersTimeout = 10_000;
    this.http.keepAliveTimeout = 5_000;
  }

  /** Registrations for one execution's servers, in order, each under its own
   * name. Writes the execution's capability into `env` (never into the
   * registration, argv or a URL). Re-admitting an execution replaces its routes. */
  async admit(ownerId: string, specs: readonly McpRouteSpec[], env: Record<string, string>): Promise<McpServerRegistration[]> {
    if (this.stopped) throw new Error("MCP gateway routes are closed.");
    await this.release(ownerId);
    if (specs.length === 0) return [];
    if (this.routes.size + specs.length > MAX_ROUTES) throw new Error("Too many MCP servers are open. Close other chats and try again.");
    const port = await this.listen();
    if (this.stopped) throw new Error("MCP gateway routes are closed.");
    const owner: Owner = { capability: randomBytes(32).toString("base64url"), routes: new Set() };
    this.owners.set(ownerId, owner);
    env[MCP_ROUTE_CAPABILITY_ENV] = `Bearer ${owner.capability}`;
    return specs.map((spec) => {
      const route: Route = { id: randomBytes(16).toString("hex"), owner, spec, controller: new AbortController(), sessions: new Set() };
      owner.routes.add(route);
      this.routes.set(route.id, route);
      return {
        name: spec.name,
        transport: "http" as const,
        url: `http://127.0.0.1:${port}/mcp/r/${route.id}`,
        headersFromEnv: { Authorization: MCP_ROUTE_CAPABILITY_ENV },
        zerosRoute: true as const,
      };
    });
  }

  /** The chat ended: close its upstream sessions and withdraw its routes. */
  async release(ownerId: string): Promise<void> {
    const owner = this.owners.get(ownerId);
    if (!owner) return;
    this.owners.delete(ownerId);
    const routes = [...owner.routes];
    for (const route of routes) { this.routes.delete(route.id); route.controller.abort(); }
    await Promise.all(routes.flatMap((route) => [...route.sessions].map((session) => this.closeSession(session))));
  }

  /** D39: a server removed in Customize leaves the chat at once. Its route
   * keeps the agent's sessions, so the agent's connection doesn't break, but
   * lists nothing and refuses every call as an unknown tool; its upstream
   * session ends and a command server's process stops. Added back, the route
   * serves it again, opening a new upstream on the next request. */
  async setRemovedServers(ownerId: string, names: ReadonlySet<string>): Promise<void> {
    const owner = this.owners.get(ownerId);
    if (!owner) return;
    const detaching: Promise<void>[] = [];
    for (const route of owner.routes) {
      const removed = names.has(route.spec.name);
      if (removed === (route.removed === true)) continue;
      route.removed = removed;
      if (removed) {
        // The upstream closing must not close the agent's side.
        for (const session of route.sessions) session.client.onclose = undefined;
        route.controller.abort();
        for (const session of route.sessions) detaching.push(this.detach(session));
      } else {
        route.controller = new AbortController();
        for (const session of route.sessions) this.listsChanged(session);
      }
    }
    await Promise.all(detaching);
  }

  private async detach(session: Session): Promise<void> {
    session.detached = true;
    const { client, process } = session;
    client.onclose = undefined;
    session.process = undefined;
    const upstream = client.transport;
    if (upstream instanceof StreamableHTTPClientTransport) await upstream.terminateSession().catch(() => {});
    await client.close().catch(() => {});
    await process?.close();
    this.listsChanged(session);
  }

  /** Tells the agent to list the route's tools, resources and prompts again
   * (each only when the server offers it). */
  private listsChanged(session: Session): void {
    const server = session.server;
    if (!server) return;
    for (const send of [() => server.sendToolListChanged(), () => server.sendResourceListChanged(), () => server.sendPromptListChanged()])
      void Promise.resolve().then(send).catch(() => {});
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    await Promise.all([...this.owners.keys()].map((id) => this.release(id)));
    await this.listening?.catch(() => {});
    this.http.closeAllConnections();
    if (this.http.listening) await new Promise<void>((resolve) => this.http.close(() => resolve()));
  }

  private listen(): Promise<number> {
    this.listening ??= new Promise<number>((resolve, reject) => {
      this.http.once("error", reject);
      this.http.listen(0, "127.0.0.1", () => {
        this.http.off("error", reject);
        this.port = (this.http.address() as AddressInfo).port;
        resolve(this.port);
      });
    });
    return this.listening;
  }

  /** DNS-rebinding guard, as in the aggregated gateway: exact loopback Host,
   * and an Origin, when present, only our own. */
  private allowed(req: http.IncomingMessage): boolean {
    const host = (req.headers.host ?? "").toLowerCase();
    if (host !== `127.0.0.1:${this.port}` && host !== `localhost:${this.port}`) return false;
    const origin = req.headers.origin?.toLowerCase();
    return origin === undefined || origin === `http://127.0.0.1:${this.port}` || origin === `http://localhost:${this.port}`;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    res.setHeader("Cache-Control", "no-store");
    if (this.stopped) { res.writeHead(503).end(); return; }
    if (!this.allowed(req)) { res.writeHead(403).end(); return; }
    const match = /^\/mcp\/r\/([0-9a-f]{32})(?:\?schema=(re2))?$/.exec(req.url ?? "");
    const route = match ? this.routes.get(match[1]!) : undefined;
    if (!route) { res.writeHead(404).end(); return; }
    const dialect = match?.[2] as McpSchemaDialect | undefined;
    if (!equal(req.headers.authorization ?? "", `Bearer ${route.owner.capability}`)) { res.writeHead(401).end(); return; }
    if (!["GET", "POST", "DELETE"].includes(req.method ?? "")) { res.writeHead(405).end(); return; }
    const sessionId = req.headers["mcp-session-id"];
    if (sessionId !== undefined) {
      const session = typeof sessionId === "string" ? this.sessions.get(sessionId) : undefined;
      if (!session || session.route !== route || session.closed) { res.writeHead(404).end(); return; }
      await session.transport!.handleRequest(req, res, req.method === "POST" ? await this.body(req) : undefined);
      return;
    }
    // A removed server takes no new connection, as a released route doesn't.
    if (route.removed) { res.writeHead(404).end(); return; }
    if (req.method !== "POST") { res.writeHead(400).end(); return; }
    const body = await this.body(req);
    const initialize = InitializeRequestSchema.safeParse(body);
    if (!initialize.success) { res.writeHead(400).end(); return; }
    if (this.sessions.size + this.pending.size >= MAX_SESSIONS || route.sessions.size >= MAX_SESSIONS_PER_ROUTE) { res.writeHead(503).end(); return; }
    const session: Session = {
      route,
      ...(route.spec.allowedTools && route.spec.allowedTools !== "all" ? { limit: new LimitedConnection(route.spec.allowedTools) } : {}),
      controller: new AbortController(),
      // The upstream sees the agent's own capabilities (elicitation, roots, sampling).
      client: new Client({ name: "zeros-gateway", version: "1.0.0" }, { capabilities: initialize.data.params.capabilities }),
      capabilities: initialize.data.params.capabilities,
    };
    this.pending.add(session);
    route.sessions.add(session);
    const abort = () => { if (!res.writableEnded) session.controller.abort(); };
    res.once("close", abort);
    try {
      const deadline = this.options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
      const signal = AbortSignal.any([route.controller.signal, session.controller.signal, AbortSignal.timeout(deadline)]);
      // An SSE upstream that never sends its endpoint holds connect() before
      // the SDK applies the signal, so the deadline races the whole setup.
      let stop = () => {};
      const aborted = new Promise<never>((_, reject) => {
        stop = () => signal.removeEventListener("abort", onAbort);
        const onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
      });
      try {
        await Promise.race([session.client.connect(this.upstream(session), { signal, timeout: deadline }), aborted]);
      } catch (error) {
        await this.recordStartFailure(session);
        throw error;
      } finally {
        stop();
        aborted.catch(() => {});
      }
      signal.throwIfAborted();
      if (session.process) this.options.logs?.started([route.spec.name]);
      const server = this.mirror(session, dialect);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: randomUUID,
        onsessioninitialized: (id) => { this.pending.delete(session); this.sessions.set(id, session); },
        onsessionclosed: () => { void this.closeSession(session); },
      });
      session.transport = transport;
      session.client.onclose = () => { void this.closeSession(session); };
      server.onclose = () => { void this.closeSession(session); };
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
      if (!transport.sessionId) await this.closeSession(session);
    } catch (error) {
      await this.closeSession(session);
      const failure = error instanceof McpError ? error : failed();
      console.warn(`[mcp-gateway] route for "${route.spec.name}" could not connect`);
      if (!res.headersSent) res.writeHead(502, { "Content-Type": "application/json" });
      const id = typeof body === "object" && body !== null && "id" in body && (typeof body.id === "string" || typeof body.id === "number") ? body.id : null;
      res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: failure.code, message: this.redact(route, { message: failure.message }).message } }));
    } finally {
      res.off("close", abort);
    }
  }

  private upstream(session: Session): Transport {
    const { upstream } = session.route.spec;
    if (upstream.transport === "stdio") {
      const launch = this.options.launchProcess ?? childProcessLauncher;
      const signal = AbortSignal.any([session.route.controller.signal, session.controller.signal]);
      const logs = this.options.logs, { name, redact } = session.route.spec;
      return session.process = new McpProcessTransport(() => launch(upstream, signal),
        logs ? (stderr) => logs.capture(name, [stderr], redact ?? []) : undefined);
    }
    const fetch = this.fetch(session);
    return upstream.transport === "sse"
      ? new SSEClientTransport(new URL(upstream.url), { fetch })
      : new StreamableHTTPClientTransport(new URL(upstream.url), {
          fetch,
          reconnectionOptions: { maxRetries: 0, maxReconnectionDelay: 0, initialReconnectionDelay: 0, reconnectionDelayGrowFactor: 1 },
        });
  }

  /** The agent-facing server mirrors the upstream's capabilities and
   * instructions and forwards every request and notification both ways. */
  private mirror(session: Session, dialect: McpSchemaDialect | undefined): Server<McpRequest, Notification, Result> {
    const { route, client, limit } = session;
    const forward = (request: McpRequest, extra: { signal: AbortSignal; sendNotification: (notification: never) => Promise<void> }, upstream: Client<McpRequest, Notification, Result>, timeout: number, token: string | number | undefined) =>
      upstream.request(request, ResultSchema, {
        signal: extra.signal, timeout, maxTotalTimeout: timeout,
        ...(token !== undefined ? {
          onprogress: (progress) => { void extra.sendNotification({ method: "notifications/progress", params: { ...progress, progressToken: token } } as never).catch(() => {}); },
        } : {}),
      });
    const disabled = new Set(route.spec.disabledTools ?? []);
    // The upstream's own serverInfo (title, icons) reaches the agent unchanged.
    const server = new Server<McpRequest, Notification, Result>(client.getServerVersion() ?? { name: route.spec.name, version: "1.0.0" }, {
      capabilities: limit ? limit.capabilities(client.getServerCapabilities() ?? {}) : client.getServerCapabilities() ?? {},
      instructions: this.redact(route, { instructions: client.getInstructions() }).instructions,
    });
    session.server = server;
    server.fallbackRequestHandler = async (request, extra) => {
      if (route.removed) return removedAnswer(request);
      if (request.method === "tools/call" && disabled.has(String(request.params?.name)))
        throw new McpError(-32602, "This MCP tool is turned off in Zeros.");
      if (limit && !limit.passes(request.method)) throw new McpError(-32601, "This chat may only use this server's tools.");
      const timeout = request.method === "tools/list" ? this.options.toolListTimeoutMs ?? TOOL_LIST_TIMEOUT_MS : this.options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
      // Keep the agent's own progress token: the SDK replaces it upstream, so
      // forward each update back under the token the agent chose.
      const token = (request.params?._meta as { progressToken?: string | number } | undefined)?.progressToken;
      try {
        let result: Result;
        // Added back after it was removed: a new upstream first.
        const upstream = session.detached ? await this.reopen(session) : session.client;
        if (!upstream) throw failed();
        const ask = async (to: typeof upstream): Promise<Result> => {
          const offered = limit?.listing();
          const tool = String(request.params?.name);
          if (limit && request.method === "tools/call" && !await limit.mayCall(tool, () => this.learnTools(limit, to, tool, extra.signal)))
            throw new McpError(-32602, "This chat may not use this MCP tool.");
          const answer = await forward(request, extra as never, to, timeout, token);
          if (request.method !== "tools/list") return answer;
          const list = this.usableTools(answer);
          const tools = (offered ? offered(list.tools) : list.tools).filter((tool) => !disabled.has(tool.name));
          return { ...list, tools: dialect === "re2" ? re2CompatibleTools(tools) as typeof tools : tools };
        };
        try {
          result = await ask(upstream);
        } catch (error) {
          // The server restarted since this chat connected (task 9, 1.8): a
          // new upstream session, then the request once more.
          if (!isLostMcpSession(error) || route.spec.upstream.transport === "stdio") throw error;
          const reopened = await this.reopen(session);
          if (!reopened) throw error;
          result = await ask(reopened);
        }
        return this.redact(route, result);
      } catch (error) {
        // Removed while the request ran.
        if (route.removed) return removedAnswer(request);
        if (error instanceof McpError) throw this.redactError(route, error);
        throw failed();
      }
    };
    server.fallbackNotificationHandler = async (notification) => { await session.client.notification(notification).catch(() => {}); };
    this.relayUpstream(session, client, server);
    return server;
  }

  /** What the server sends the agent (elicitation, sampling, notifications)
   * is redacted like its results. */
  private relayUpstream(session: Session, client: Client<McpRequest, Notification, Result>, server: Server<McpRequest, Notification, Result>): void {
    const { route, limit } = session;
    client.fallbackRequestHandler = async (request, extra) =>
      server.request(this.redact(route, request), ResultSchema, { signal: extra.signal, timeout: REQUEST_TIMEOUT_MS });
    client.fallbackNotificationHandler = async (notification) => {
      if (notification.method === "notifications/tools/list_changed") limit?.forget();
      await server.notification(this.redact(route, notification)).catch(() => {});
    };
  }

  /** A new upstream session for an HTTP or SSE server that lost the last one,
   * or for any server added back after it was removed, shared by the requests
   * that found it so. Null when it still can't be reached; the agent's own
   * session stays either way. */
  private reopen(session: Session): Promise<Client<McpRequest, Notification, Result> | null> {
    const stale = session.client;
    if (session.reopening) return session.reopening;
    if (session.route.removed) return Promise.resolve(null);
    const addedBack = session.detached === true;
    const attempt = (async () => {
      const client = new Client<McpRequest, Notification, Result>({ name: "zeros-gateway", version: "1.0.0" }, { capabilities: session.capabilities });
      const deadline = this.options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
      const signal = AbortSignal.any([session.route.controller.signal, session.controller.signal, AbortSignal.timeout(deadline)]);
      try {
        await client.connect(this.upstream(session), { signal, timeout: deadline });
        signal.throwIfAborted();
      } catch {
        await client.close().catch(() => {});
        return null;
      }
      if (session.closed || session.client !== stale || !session.server || session.route.removed) { await client.close().catch(() => {}); return null; }
      session.limit?.forget();
      this.relayUpstream(session, client, session.server);
      client.onclose = () => { if (session.client === client) void this.closeSession(session); };
      session.client = client;
      session.detached = false;
      stale.onclose = undefined;
      void stale.close().catch(() => {});
      console.warn(`[mcp-gateway] route for "${session.route.spec.name}" ${addedBack ? "was added back" : "lost its upstream session"}; reconnected`);
      return client;
    })().finally(() => { session.reopening = undefined; });
    session.reopening = attempt;
    return attempt;
  }

  /** What a limited chat's server says about its tools, up to the one it was called with. */
  private async learnTools(limit: LimitedConnection, client: Session["client"], tool: string, signal: AbortSignal): Promise<void> {
    const offered = limit.listing(), timeout = this.options.toolListTimeoutMs ?? TOOL_LIST_TIMEOUT_MS;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
    for (let page = 0, cursor: string | undefined; page < TOOL_DISCOVERY_LIMITS.pages; page++) {
      const list = this.usableTools(await client.request({ method: "tools/list", ...(cursor === undefined ? {} : { params: { cursor } }) }, ResultSchema, { signal: deadline, timeout }));
      offered(list.tools);
      if (list.nextCursor === undefined || limit.knows(tool)) return;
      cursor = list.nextCursor;
    }
  }

  /** One malformed tool leaves out that tool, not the server's whole list. */
  private usableTools(result: Result) {
    const list = ListToolsResultSchema.safeParse(result);
    if (list.success) return list.data;
    const tools = Array.isArray(result.tools) ? result.tools.flatMap((tool) => { const parsed = ToolSchema.safeParse(tool); return parsed.success ? [parsed.data] : []; }) : [];
    return ListToolsResultSchema.parse({ ...result, tools });
  }

  /** Upstream requests carry the server's own headers, never the agent's
   * capability; redirects are refused and response sizes bounded. */
  private fetch(session: Session): FetchLike {
    return async (input, init) => {
      const request = new Request(input, init);
      const { upstream } = session.route.spec;
      if (upstream.transport === "stdio" || new URL(request.url).origin !== new URL(upstream.url).origin) throw failed();
      // Ending a session (DELETE) still runs after the chat's routes were withdrawn.
      const signal = request.method === "DELETE"
        ? AbortSignal.any([request.signal, AbortSignal.timeout(2_000)])
        : AbortSignal.any([request.signal, session.route.controller.signal, session.controller.signal]);
      const headers = new Headers(request.headers);
      headers.delete("authorization");
      for (const [name, value] of Object.entries(upstream.headers ?? {})) headers.set(name, value);
      const body = ["GET", "HEAD"].includes(request.method) ? undefined : await request.text();
      const response = await (this.options.fetch ?? fetch)(request.url, { method: request.method, headers, redirect: "manual", signal, ...(body === undefined ? {} : { body }) });
      if (response.status >= 300 && response.status < 400) { await response.body?.cancel(); throw failed(); }
      return limitMcpResponse(response, signal);
    };
  }

  /** A command server that did not answer initialize: why, with its last
   * output, unless the agent or the chat went away first. */
  private async recordStartFailure(session: Session): Promise<void> {
    const logs = this.options.logs, process = session.process;
    if (!logs || !process || session.route.controller.signal.aborted || session.controller.signal.aborted) return;
    await process.drained(500);
    logs.recordFailure(session.route.spec.name, process.failure ?? "The server did not answer in time.");
  }

  /** An upstream JSON-RPC error keeps its code and type; its text and data are redacted. */
  private redactError(route: Route, error: McpError): McpError {
    // Error data is never image or schema payload: every string in it is redacted.
    const { message, detail } = this.redact(route, { message: error.message, detail: error.data }, false);
    error.message = message;
    (error as { data?: unknown }).data = detail;
    return error;
  }

  /** `exempt` false: no field is passed through as opaque or protocol data. */
  private redact<T>(route: Route, value: T, exempt = true): T {
    if (route.redactor === undefined) {
      const upstream = route.spec.upstream;
      // Each value, its credential without the auth scheme, and their encoded forms (Basic, base64).
      const secrets = mcpSecretForms([...Object.values(upstream.transport === "stdio" ? {} : upstream.headers ?? {}), ...route.spec.redact ?? []]);
      route.redactor = secrets.length ? new RegExp(secrets.map((secret) => secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g") : null;
    }
    const pattern = route.redactor;
    const opaque = new WeakSet<object>();
    const json = JSON.stringify(value, function (this: object, key, field: unknown) {
      if (exempt && (opaque.has(this) || opaqueFields.has(key))) {
        if (field && typeof field === "object") opaque.add(field);
        return field;
      }
      if ((exempt && protocolFields.has(key)) || typeof field !== "string" || !pattern) return field;
      return field.replace(pattern, "[redacted]");
    });
    if (json === undefined) return value;
    if (Buffer.byteLength(json) > MAX_MCP_RESPONSE_BYTES) throw new McpError(-32603, "The MCP server's response was too large.");
    return JSON.parse(json) as T;
  }

  private async body(req: http.IncomingMessage): Promise<unknown> {
    if (!req.headers["content-type"]?.includes("application/json")) throw failed();
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += Buffer.byteLength(chunk);
      if (size > MAX_REQUEST_BYTES) throw failed();
      chunks.push(Buffer.from(chunk));
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  }

  private closeSession(session: Session): Promise<void> {
    if (session.closed) return session.closed;
    session.controller.abort();
    this.pending.delete(session);
    session.route.sessions.delete(session);
    if (session.transport?.sessionId) this.sessions.delete(session.transport.sessionId);
    return session.closed = Promise.resolve().then(async () => {
      // Ending the upstream Streamable HTTP session lets the server free it.
      const upstream = session.client.transport;
      if (upstream instanceof StreamableHTTPClientTransport) await upstream.terminateSession().catch(() => {});
      await Promise.allSettled([session.server?.close(), session.client.close()]);
      // A command server that never finished connecting has no client transport yet.
      await session.process?.close();
    });
  }
}
