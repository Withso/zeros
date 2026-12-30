import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { InitializeRequestSchema, ListToolsResultSchema, McpError, ResultSchema, ToolSchema, type Notification, type Progress, type Request as McpRequest, type Result } from "@modelcontextprotocol/sdk/types.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { Readable } from "node:stream";
import { RuntimeMcpServerSchema, cloudFailureMessage, type CloudMcpFailure, type RuntimeMcpServer } from "@zeros/protocol/cloud-v2-relay";
import { reportMcpProgress, type McpProgressToken } from "@zeros/protocol/mcp-progress";
import { McpHttpLauncher, resolveMcpCwd } from "./launcher";
import { limitMcpResponse, MAX_MCP_RESPONSE_BYTES } from "./response-limit";
import { mcpFailure, mcpFailureError } from "./failure";
import { CLOUD_INPUT_TIMEOUT_MS, MCP_INPUT_BUDGET_MS } from "../drivers/shared/native-input";
import { McpRuntimeActivity } from "./runtime-activity";
import { mcpToolMode, type McpToolApprovalRequest, type McpToolDecision, type McpToolMode } from "./tool-permissions";

export interface McpAuthorization { headers: Record<string, string>; expiresAt?: number }
export type McpAuthorizationRequest = (id: string, force?: boolean, signal?: AbortSignal, contextId?: string) => Promise<McpAuthorization>;
/** Native providers receive only a worker-local capability, never upstream
 * OAuth refresh tokens, API headers or environment secrets. */
export type DriverMcpServers = Record<string, { type: "http"; url: string; headers: Record<string, string> }>;
/** How one execution's latest connection to a server ended. */
export type McpConnectionOutcome = "connected" | CloudMcpFailure;
/** "tool-call": the agent's own tools/call failed, the one case a chat toast follows (B17).
 * "sign-in-wait": its sign-in expired and the call waits for the person to sign in again (D36). */
export type McpFailureDuring = "tool-call" | "sign-in-wait";
interface Options { workspaceRoot: string; authorization?: McpAuthorizationRequest; fetch?: FetchLike;
  onFailure?: (executionId: string, failure: CloudMcpFailure, during?: McpFailureDuring) => void;
  onConnection?: (executionId: string, serverId: string, outcome: McpConnectionOutcome) => void; admit?: () => Promise<() => void>; toolListTimeoutMs?: number;
  /** Asks the execution's chat before a tool set to Ask runs. */
  approve?: (executionId: string, request: McpToolApprovalRequest, signal: AbortSignal) => Promise<McpToolDecision>;
  /** D36: how long a call whose sign-in expired waits for the person to sign in again, and how often it checks. */
  signInWaitMs?: number; signInPollMs?: number;
  /** How long one call may run once it is sent. A sign-in wait comes before it, never inside it. */
  toolCallTimeoutMs?: number;
  /** U11: takes the output of each process a server runs (a launched server's stdout and stderr, a stdio server's
   * stderr; its stdout is the protocol), with the values to mask in it. It must read every stream. Without it the
   * output stays closed. */
  output?: (serverId: string, streams: readonly Readable[], secrets: readonly string[]) => void }
/** The name a native provider knows a gateway server by. */
export function driverMcpKey(server: { id: string; name: string }): string {
  return `${server.name.replace(/[^A-Za-z0-9_-]/g, "_").slice(0,80)}_${server.id.replaceAll("-", "")}`;
}
// Matches Local tool discovery. Some providers wait for every server's tool
// list before a turn starts, so one silent server must not hold it for the
// two minutes a tool call may take.
const TOOL_LIST_TIMEOUT_MS = 15_000;
/** D36: as long as a chat's card waits for an answer (CLOUD_INPUT_TIMEOUT_MS). */
const SIGN_IN_WAIT_MS = 15 * 60_000;
/** Each check is one authorization read (two short transactions), so a wait stays
 * at ≤4 a minute, half a busy agent's budget (agents/zstack/playbooks/cloud-cost.md). */
const SIGN_IN_POLL_MS = 5_000, SIGN_IN_POLL_MAX_MS = 30_000;
const TOOL_CALL_TIMEOUT_MS = 120_000;

// Elicitation has its own request id and no parent call id. Pause only calls
// already running on this MCP connection when the question arrives.
function toolDeadline(remaining: number) {
  const controller = new AbortController();
  let started = performance.now(), waiting = 0;
  let timer = setTimeout(() => controller.abort(), remaining);
  return {
    signal: controller.signal,
    pause() {
      if (++waiting === 1) {
        clearTimeout(timer);
        remaining -= performance.now() - started;
      }
    },
    resume() {
      if (--waiting === 0) {
        started = performance.now();
        timer = setTimeout(() => controller.abort(), remaining);
      }
    },
    dispose() { clearTimeout(timer); },
  };
}

interface Entry {
  config: RuntimeMcpServer; signature: string; credential: string; controller: AbortController;
  authorizationEpoch: number;
  launcher?: McpHttpLauncher; authorization?: McpAuthorization; authorizing?: { force: boolean; controller: AbortController; promise: Promise<McpAuthorization> };
  /** The authorization the server last refused (401). A sign-in wait doesn't take it back as a renewed sign-in. */
  refused?: McpAuthorization;
  redactor?: { authorization?: McpAuthorization; pattern: RegExp | null };
  sessions: Set<Session>;
}
interface Session {
  executionId?: string;
  /** Whether each tool this session listed is read-only, for its group default. */
  tools?: Map<string, boolean>;
  entry: Entry; client: Client<McpRequest, Notification, Result>; server?: Server<McpRequest, Notification, Result>;
  transport?: StreamableHTTPServerTransport; controller: AbortController; closed?: Promise<void>;
}
const failed = () => new McpError(-32603, "MCP request could not complete. Check the server connection.");
/** D36: the agent's call never reached the server because its sign-in expired. */
class SignInExpired extends Error { constructor(readonly reason: unknown) { super("MCP sign-in expired."); } }
const signInRequired = () => Object.assign(new Error("MCP sign-in expired."), { code: "mcp_auth_required" });
/** The one tools/call a request body carries, by its JSON-RPC id. */
function toolCallId(body: string): string | number | undefined {
  try {
    const value: unknown = JSON.parse(body);
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const message = value as { method?: unknown; id?: unknown };
    return message.method === "tools/call" && (typeof message.id === "string" || typeof message.id === "number") ? message.id : undefined;
  } catch { return undefined; }
}
const sameAuthorization = (a: McpAuthorization, b?: McpAuthorization) => !!b &&
  JSON.stringify(Object.entries(a.headers).sort()) === JSON.stringify(Object.entries(b.headers).sort());
const equal = (a: string, b: string) => Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const protocolFields = new Set(["type", "name", "method", "id", "role", "uri", "uriTemplate", "mimeType", "cursor", "nextCursor"]);
const opaqueFields = new Set(["inputSchema", "outputSchema", "data", "blob"]);
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) { void promise.catch(() => {}); return Promise.reject(signal.reason); }
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

/** Shared worker boundary for STDIO, launched HTTP and legacy SSE. Connections
 * are lazy and bounded. No OAuth, health or reconnect timer runs while idle. */
export class McpGateway {
  private readonly entries = new Map<string, Entry>();
  private readonly sessions = new Map<string, Session>();
  private readonly pending = new Set<Session>();
  private origin?: string;
  private listening?: Promise<void>;
  private authorizationRevision?: string;
  /** D87: the last configuration while it left out a server a running turn may still call; settle() applies it in full. */
  private retained?: { servers: RuntimeMcpServer[]; authorizationRevision?: string };
  /** D87: the servers kept for turns already running. providers() never hands them to a turn that starts later. */
  private readonly kept = new Set<Entry>();
  private disposed = false;
  private readonly activity: McpRuntimeActivity;
  /** Calls waiting for the person to sign in again (D36). */
  private readonly waitingForSignIn = new Set<Session>();
  /** Marks the answer this gateway gives a call whose sign-in expired, so no server's own error passes for it. */
  private readonly signInMark = randomBytes(16).toString("base64url");
  get runtimeBusy(): boolean { return this.activity.busy || this.pending.size > 0 || this.waitingForSignIn.size > 0 || [...this.entries.values()].some(entry => !!entry.authorizing); }
  private readonly http = createServer((req, res) => { void this.serve(req, res).catch(() => { if (!res.headersSent) res.writeHead(502); res.end("MCP request failed."); }); });

  private async serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    await this.activity.http(req, res, () => this.handle(req, res));
  }

  constructor(private readonly options: Options) {
    this.activity = new McpRuntimeActivity(options.admit);
    this.http.requestTimeout = 30_000; this.http.headersTimeout = 10_000;
    this.http.keepAliveTimeout = 5_000; this.http.maxRequestsPerSocket = 200;
  }

  /** `keep`: servers this configuration leaves out that a turn already running may still call (config.mcpKeepRunning, sent
   * only while such a turn runs). Those this gateway serves stay for those turns until settle(); every other server it
   * leaves out goes at once, and changed and new servers apply at once. A sign-in revision still withdraws every cached
   * authorization, so the control plane decides again whether a kept server may sign in. */
  async configure(servers: readonly RuntimeMcpServer[], authorizationRevision?: string, options: { keep?: ReadonlySet<string> } = {}): Promise<void> {
    if (this.disposed) return;
    if (servers.length > 128 || new Set(servers.map(server => server.id)).size !== servers.length) throw new Error("Invalid MCP configuration.");
    const parsed = servers.map(server => RuntimeMcpServerSchema.parse(server));
    const next = new Map<string, Entry>();
    for (const config of parsed) {
      const signature = JSON.stringify(config), previous = this.entries.get(config.id);
      if (previous?.signature === signature) { next.set(config.id, previous); continue; }
      if (config.transport !== "stdio") {
        const url = new URL(config.url);
        if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash) throw new Error("Invalid MCP endpoint.");
        new Headers(config.headers);
      }
      next.set(config.id, { config, signature, credential: randomBytes(32).toString("base64url"), controller: new AbortController(), authorizationEpoch: 0, sessions: new Set(),
        ...(config.transport === "stdio" && config.listen_url ? { launcher: new McpHttpLauncher({ ...config, workspaceRoot: this.options.workspaceRoot, listenUrl: config.listen_url,
          ...(this.options.output ? { onOutput: (streams: readonly Readable[]) => this.output(config, streams) } : {}) }) } : {}) });
    }
    // Constructors validate launch/endpoints without starting anything. Only a
    // complete valid replacement can withdraw existing connections/secrets.
    this.retained = undefined; this.kept.clear();
    if (options.keep?.size) {
      const kept = [...this.entries.values()].filter(entry => !next.has(entry.config.id) && options.keep!.has(entry.config.id));
      if (kept.length) {
        this.retained = { servers: parsed, authorizationRevision };
        for (const entry of kept) { next.set(entry.config.id, entry); this.kept.add(entry); }
      }
    }
    if (authorizationRevision !== this.authorizationRevision) {
      for (const entry of next.values()) {
        entry.authorizing?.controller.abort();
        entry.authorizationEpoch++; entry.authorization = undefined; entry.authorizing = undefined; entry.redactor = undefined;
      }
      this.authorizationRevision = authorizationRevision;
    }
    const removed = [...this.entries.values()].filter(entry => next.get(entry.config.id) !== entry);
    for (const entry of removed) entry.controller.abort();
    this.entries.clear(); for (const [id, entry] of next) this.entries.set(id, entry);
    await Promise.all(removed.map(entry => this.closeEntry(entry)));
  }

  /** Whether servers a configuration left out are still kept for a running turn. */
  get retaining(): boolean { return !!this.retained; }
  /** Drops the servers kept for a turn that has ended, applying the last configuration in full. */
  async settle(): Promise<void> {
    const retained = this.retained;
    if (retained) await this.configure(retained.servers, retained.authorizationRevision);
  }

  async providers(executionId?: string): Promise<DriverMcpServers> {
    if (executionId !== undefined && !/^[a-f0-9-]{36}$/.test(executionId)) throw new Error("Invalid MCP execution identity.");
    if (this.disposed) throw new Error("MCP gateway is closed.");
    if (!this.entries.size) return {};
    this.listening ??= new Promise<void>((resolve, reject) => {
      this.http.once("error", reject);
      this.http.listen(0, "127.0.0.1", () => {
        this.http.off("error", reject);
        this.origin = `http://127.0.0.1:${(this.http.address() as { port: number }).port}`;
        resolve();
      });
    });
    await this.listening;
    if (this.disposed) throw new Error("MCP gateway is closed.");
    return Object.fromEntries([...this.entries.values()].filter(entry => !this.kept.has(entry)).map(entry => [
      driverMcpKey(entry.config),
      { type: "http" as const, url: `${this.origin}/mcp/${entry.config.id}`, headers: { Authorization: `Bearer ${entry.credential}`,
        ...(executionId ? { "X-Zeros-Mcp-Execution": executionId } : {}) } },
    ]));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader("Cache-Control", "no-store");
    if (this.disposed) { res.writeHead(503).end(); return; }
    if (req.headers.origin || `http://${req.headers.host}` !== this.origin) { res.writeHead(403).end(); return; }
    const id = /^\/mcp\/([a-f0-9-]{36})$/.exec(req.url ?? "")?.[1], entry = id ? this.entries.get(id) : undefined;
    if (!entry) { res.writeHead(404).end(); return; }
    if (!equal(req.headers.authorization ?? "", `Bearer ${entry.credential}`)) { res.writeHead(401).end(); return; }
    const executionId = req.headers["x-zeros-mcp-execution"];
    if (executionId !== undefined && (typeof executionId !== "string" || !/^[a-f0-9-]{36}$/.test(executionId))) { res.writeHead(400).end(); return; }
    if (!["GET", "POST", "DELETE"].includes(req.method ?? "")) { res.writeHead(405).end(); return; }
    const sessionId = req.headers["mcp-session-id"];
    if (sessionId !== undefined) {
      const session = typeof sessionId === "string" ? this.sessions.get(sessionId) : undefined;
      if (!session || session.entry !== entry || session.closed || session.executionId !== executionId) { res.writeHead(404).end(); return; }
      await session.transport!.handleRequest(req, res, req.method === "POST" ? await this.body(req) : undefined);
      return;
    }
    if (req.method !== "POST") { res.writeHead(400).end(); return; }
    const body = await this.body(req), initialize = InitializeRequestSchema.safeParse(body);
    if (!initialize.success) { res.writeHead(400).end(); return; }
    if (this.sessions.size + this.pending.size >= 256 || entry.sessions.size >= 16) { res.writeHead(503).end(); return; }
    const session: Session = { entry, executionId, controller: new AbortController(), client: new Client({ name: "zeros-worker", version: "1.0.0" }, { capabilities: initialize.data.params.capabilities }) };
    this.pending.add(session); entry.sessions.add(session);
    const deadline = setTimeout(() => session.controller.abort(), 20_000); deadline.unref();
    const abort = () => { if (!res.writableEnded) session.controller.abort(); };
    res.once("close", abort);
    try {
      const signal = AbortSignal.any([entry.controller.signal, session.controller.signal, AbortSignal.timeout(20_000)]);
      await entry.launcher?.ensureRunning(signal);
      signal.throwIfAborted();
      const config = entry.config;
      const upstream = config.transport === "stdio" && !entry.launcher ? new StdioClientTransport({ command: config.command, args: config.args,
        env: config.env, cwd: resolveMcpCwd(config.cwd, this.options.workspaceRoot), stderr: this.options.output ? "pipe" : "ignore", maxBufferSize: MAX_MCP_RESPONSE_BYTES })
        : config.transport === "sse" ? new SSEClientTransport(new URL(config.url), { fetch: this.fetch(entry, session) })
        : new StreamableHTTPClientTransport(new URL(entry.launcher?.endpoint ?? (config.transport !== "stdio" ? config.url : "")), {
          fetch: this.fetch(entry, session), reconnectionOptions: { maxRetries: 0, maxReconnectionDelay: 0, initialReconnectionDelay: 0, reconnectionDelayGrowFactor: 1 },
        });
      if (upstream instanceof StdioClientTransport && upstream.stderr) this.output(config, [upstream.stderr as Readable]);
      await session.client.connect(upstream, { signal, timeout: 20_000 });
      signal.throwIfAborted();
      const server = new Server<McpRequest, Notification, Result>({ name: config.name, version: "1.0.0" }, {
        capabilities: session.client.getServerCapabilities() ?? {}, instructions: this.redact(entry, { instructions: session.client.getInstructions() }).instructions,
      });
      session.server = server;
      const calls = new Set<ReturnType<typeof toolDeadline>>();
      const handle = async (request: McpRequest, extra: { signal: AbortSignal; sendNotification(notification: Notification): Promise<void> }, token: McpProgressToken | undefined, quiet: () => void): Promise<Result> => {
        if (request.method === "tools/call") {
          const name = String(request.params?.name), mode = this.toolMode(session, name);
          if (mode === "off") throw new McpError(-32602, "This MCP tool is disabled.");
          // Outside this.call: a person may take minutes to answer, and the
          // chat's pending card already keeps the runtime from going quiet.
          if (mode === "ask") {
            const refused = await this.ask(session, name, request.params?.arguments, extra.signal);
            if (refused) return refused;
          }
        }
        const forward = () => this.call(async () => {
          const timeout = request.method === "tools/list" ? this.options.toolListTimeoutMs ?? TOOL_LIST_TIMEOUT_MS : this.options.toolCallTimeoutMs ?? TOOL_CALL_TIMEOUT_MS;
          const clock = request.method === "tools/call" ? toolDeadline(timeout) : undefined;
          if (clock) calls.add(clock);
          try {
            const signal = clock ? AbortSignal.any([extra.signal, clock.signal]) : extra.signal;
            const result = await session.client.request(request, ResultSchema, { signal, timeout: clock ? timeout + MCP_INPUT_BUDGET_MS : timeout,
              // The SDK sends the server a token of its own, so each update goes back under the agent's.
              ...(token === undefined ? {} : { onprogress: (progress: Progress) => {
                quiet();
                void extra.sendNotification({ method: "notifications/progress", params: { ...this.redact(entry, progress), progressToken: token } }).catch(() => {});
              } }) });
            if (request.method === "tools/list") {
              const list = this.usableTools(session, result);
              session.tools ??= new Map();
              for (const tool of list.tools) session.tools.set(tool.name, tool.annotations?.readOnlyHint === true);
              return this.redact(entry, { ...list, tools: list.tools.filter(tool => this.toolMode(session, tool.name) !== "off") });
            }
            return this.redact(entry, result);
          } catch (error) {
            if (request.method === "tools/call" && error instanceof McpError && (error.data as { zerosSignIn?: unknown } | undefined)?.zerosSignIn === this.signInMark) {
              throw new SignInExpired(signInRequired());
            }
            throw this.failure(session, error, request.method === "tools/call" ? "tool-call" : undefined);
          } finally {
            if (clock) { calls.delete(clock); clock.dispose(); }
          }
        });
        try { return await forward(); } catch (error) {
          if (!(error instanceof SignInExpired)) throw error;
          // D36: the server refused the call's sign-in, or Zeros couldn't get one, so the call never ran. It waits here,
          // before its own timeout starts and only while the agent still waits for it, then runs once.
          const waiting = AbortSignal.any([extra.signal, session.controller.signal, entry.controller.signal]);
          try { await this.waitForSignIn(entry, session, error.reason, waiting); } catch { throw this.failure(session, error.reason, "tool-call"); }
          try { return await forward(); } catch (again) { throw again instanceof SignInExpired ? this.failure(session, again.reason, "tool-call") : again; }
        }
      };
      server.fallbackRequestHandler = async (request, extra) => {
        const token = request.params?._meta?.progressToken;
        const quiet = reportMcpProgress(request.method === "tools/call" ? token : undefined, notification => extra.sendNotification(notification));
        try { return await handle(request, extra, token, quiet); } finally { quiet(); }
      };
      session.client.fallbackRequestHandler = (request, extra) => this.call(async () => {
        const question = request.method === "elicitation/create";
        const paused = question ? [...calls] : [];
        for (const clock of paused) clock.pause();
        try {
          return await server.request(request, ResultSchema, {
            signal: extra.signal, timeout: question ? CLOUD_INPUT_TIMEOUT_MS + TOOL_CALL_TIMEOUT_MS : TOOL_CALL_TIMEOUT_MS,
          });
        } catch (error) { throw this.failure(session, error); }
        finally { for (const clock of paused) if (calls.has(clock)) clock.resume(); }
      });
      server.fallbackNotificationHandler = notification => this.call(() => session.client.notification(notification)).catch(() => {});
      session.client.fallbackNotificationHandler = notification => this.call(() => server.notification(this.redact(entry, notification))).catch(() => {});
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID,
        onsessioninitialized: sessionId => { this.pending.delete(session); this.sessions.set(sessionId, session); },
        onsessionclosed: () => { void this.closeSession(session); },
      });
      this.activity.track(transport);
      session.transport = transport;
      session.client.onclose = () => { void this.closeSession(session); };
      // In particular, stop legacy EventSource's automatic reconnect loop.
      session.client.onerror = () => { void this.closeSession(session); };
      server.onclose = () => { void this.closeSession(session); };
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
      if (!transport.sessionId) await this.closeSession(session);
      else this.connection(session, "connected");
    } catch (error) {
      const failure = this.failure(session, error);
      const cloud = (failure.data as { cloud?: CloudMcpFailure } | undefined)?.cloud;
      if (cloud) this.connection(session, cloud);
      await this.closeSession(session);
      if (!res.headersSent) res.writeHead(502, { "Content-Type": "application/json" });
      const id = body && typeof body === "object" && "id" in body && (typeof body.id === "string" || typeof body.id === "number") ? body.id : null;
      res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: failure.code, message: failure.message, data: failure.data } }));
    } finally { clearTimeout(deadline); res.off("close", abort); }
  }

  private toolMode(session: Session, tool: string): McpToolMode {
    return mcpToolMode(session.entry.config, tool, session.tools?.get(tool));
  }

  /** Undefined when the person allowed the call; otherwise the tool result
   * that tells the agent it did not run. Fails closed without a chat. */
  private async ask(session: Session, tool: string, input: unknown, signal: AbortSignal): Promise<Result | undefined> {
    const { entry, executionId } = session, approve = this.options.approve, server = entry.config.name;
    const refuse = (text: string) => ({ isError: true, content: [{ type: "text", text }] });
    if (!executionId || !approve) return refuse(`${server} needs your approval for ${tool}, and this call didn't come from a Zeros chat. It did not run.`);
    const args = input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : {};
    let decision: McpToolDecision;
    try {
      decision = await approve(executionId, { serverId: entry.config.id, server, tool, readOnly: session.tools?.get(tool) ?? false, arguments: args,
        ...("url" in entry.config && typeof entry.config.url === "string" ? { url: entry.config.url } : {}),
        ...(entry.config.account ? { account: entry.config.account } : {}) },
        AbortSignal.any([signal, session.controller.signal, entry.controller.signal]));
    } catch { decision = "expired"; }
    if (decision === "allow") return undefined;
    if (decision === "expired") return refuse(`${tool} on ${server} waited for approval and got no answer. It did not run.`);
    return refuse(`The person declined ${tool} on ${server}. It did not run. Don't call it again unless they ask.`);
  }

  /** One malformed tool leaves out that tool, not the server's whole catalog. */
  private usableTools(session: Session, result: Result) {
    const list = ListToolsResultSchema.safeParse(result);
    if (list.success) return list.data;
    const tools = Array.isArray(result.tools) ? result.tools.flatMap(tool => { const parsed = ToolSchema.safeParse(tool); return parsed.success ? [parsed.data] : []; }) : [];
    const usable = ListToolsResultSchema.parse({ ...result, tools });
    this.failure(session, mcpFailureError({ source: "mcp", serverId: session.entry.config.id, reason: "server-error" }));
    return usable;
  }

  private async call<T>(action: () => Promise<T>): Promise<T> {
    return this.activity.run(action);
  }

  private failure(session: Session, error: unknown, during?: McpFailureDuring): McpError {
    const cloud = mcpFailure(session.entry.config.id, error);
    if (this.owned(session)) {
      if (during) this.options.onFailure?.(session.executionId!, cloud, during);
      else this.options.onFailure?.(session.executionId!, cloud);
    }
    return new McpError(-32603, cloudFailureMessage(cloud), { cloud });
  }

  private connection(session: Session, outcome: McpConnectionOutcome): void {
    if (this.owned(session)) this.options.onConnection?.(session.executionId!, session.entry.config.id, outcome);
  }

  private owned(session: Session): boolean {
    return !this.disposed && !session.entry.controller.signal.aborted && this.entries.get(session.entry.config.id) === session.entry && !!session.executionId;
  }

  private async body(req: IncomingMessage): Promise<unknown> {
    if (!req.headers["content-type"]?.includes("application/json")) throw failed();
    const chunks: Buffer[] = []; let size = 0;
    for await (const chunk of req) {
      size += Buffer.byteLength(chunk); if (size > 1024 * 1024) throw failed();
      chunks.push(Buffer.from(chunk));
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  }

  /** `fresh`: skip the cached authorization without asking the control plane to renew it, so a sign-in the person
   * renewed without a refresh token is read as it is (D36). */
  private async authorization(entry: Entry, force: boolean, signal: AbortSignal, fresh = false): Promise<McpAuthorization> {
    signal.throwIfAborted();
    const active = entry.authorizing;
    if (active) {
      if (force && !active.force) { await untilAborted(active.promise, signal); return this.authorization(entry, true, signal); }
      return untilAborted(active.promise, signal);
    }
    if (!force && !fresh && entry.authorization && (entry.authorization.expiresAt ?? 0) > Date.now() + 30_000) return entry.authorization;
    const authorize = this.options.authorization;
    if (!authorize) throw failed();
    // Credential work belongs to the entry. A caller may leave while another
    // live session still needs the same read or rotating-token renewal.
    const epoch = entry.authorizationEpoch, controller = new AbortController();
    const sharedSignal = AbortSignal.any([entry.controller.signal, controller.signal]);
    const deadline = setTimeout(() => controller.abort(), 30_000); deadline.unref();
    const flight = untilAborted(Promise.resolve().then(() => {
      sharedSignal.throwIfAborted();
      return authorize(entry.config.id, force, sharedSignal);
    }), sharedSignal).then(value => {
      sharedSignal.throwIfAborted();
      if (entry.authorizationEpoch !== epoch) throw failed();
      if (Object.keys(value.headers).length > 128 || Object.entries(value.headers).some(([key, val]) => !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(key) || typeof val !== "string" || /[\r\n\0]/.test(val) || val.length > 16384)) throw failed();
      return entry.authorization = { headers: value.headers, expiresAt: Math.min(value.expiresAt ?? Date.now() + 300_000, Date.now() + 300_000) };
    }).finally(() => { clearTimeout(deadline); if (entry.authorizing?.promise === flight) entry.authorizing = undefined; });
    entry.authorizing = { force, controller, promise: flight };
    return untilAborted(flight, signal);
  }

  private fetch(entry: Entry, session: Session): FetchLike {
    return async (input, init) => {
      const request = new Request(input, init), config = entry.config;
      const endpoint = new URL(entry.launcher?.endpoint ?? (config.transport !== "stdio" ? config.url : ""));
      if (new URL(request.url).origin !== endpoint.origin) throw failed();
      const signal = AbortSignal.any([request.signal, entry.controller.signal, session.controller.signal]);
      const body = ["GET", "HEAD"].includes(request.method) ? undefined : await request.text();
      const oauth = config.transport !== "stdio" && config.auth === "oauth";
      // D36: the agent's own call whose sign-in expired is answered at once, without reaching the server, so the
      // session stays up and the call waits for the person outside its own timeout (fallbackRequestHandler).
      const call = oauth && body !== undefined ? toolCallId(body) : undefined;
      const signedIn = (force: boolean) => this.authorization(entry, force, signal).catch(error => {
        if (call === undefined || mcpFailure(config.id, error).reason !== "sign-in-required") throw error;
        return undefined;
      });
      const expired = () => new Response(JSON.stringify({ jsonrpc: "2.0", id: call,
        error: { code: -32603, message: "MCP sign-in expired.", data: { zerosSignIn: this.signInMark } } }), { status: 200, headers: { "content-type": "application/json" } });
      let authorization = oauth ? await signedIn(false) : undefined;
      if (oauth && !authorization) return expired();
      const send = async () => {
        signal.throwIfAborted();
        if (oauth && entry.authorization !== authorization) throw failed();
        const headers = new Headers(request.headers);
        for (const [name, value] of Object.entries(authorization?.headers ?? (config.transport !== "stdio" ? config.headers ?? {} : {}))) headers.set(name, value);
        const response = await (this.options.fetch ?? fetch)(request.url, { method: request.method, ...(body === undefined ? {} : { body }), headers, redirect: "manual", signal });
        if (response.status >= 300 && response.status < 400) { await response.body?.cancel(); throw failed(); }
        return limitMcpResponse(response, signal);
      };
      let response = await send();
      if (oauth && response.status === 401) {
        await response.body?.cancel();
        if (authorization) entry.refused = authorization;
        authorization = await signedIn(entry.authorization === authorization);
        if (!authorization) return expired();
        response = await send();
      }
      // GET streams and DELETE are optional in Streamable HTTP; the SDK owns
      // their 405 responses and must keep the ordinary POST session usable.
      if (!response.ok && !(response.status === 405 && (request.method === "GET" || request.method === "DELETE"))) {
        await response.body?.cancel();
        throw mcpFailureError(mcpFailure(config.id, { status: response.status }));
      }
      return response;
    };
  }

  /** D36: a sign-in that expired while the agent called this server. The
   * chat says so once and the call waits, while other tools keep working,
   * until the person signs in again or the wait ends. Any other failure, or a
   * call outside a chat, fails as before. Each check reads the stored sign-in
   * as it is: a forced renewal would refuse a renewed sign-in without a
   * refresh token, and the one the server refused doesn't count. */
  private async waitForSignIn(entry: Entry, session: Session, error: unknown, signal: AbortSignal): Promise<McpAuthorization> {
    const cloud = mcpFailure(entry.config.id, error);
    if (cloud.reason !== "sign-in-required" || !this.owned(session)) throw error;
    this.options.onFailure?.(session.executionId!, cloud, "sign-in-wait");
    const waiting = AbortSignal.any([signal, AbortSignal.timeout(this.options.signInWaitMs ?? SIGN_IN_WAIT_MS)]);
    this.waitingForSignIn.add(session);
    try {
      for (let delay = this.options.signInPollMs ?? SIGN_IN_POLL_MS; ; delay = Math.min(delay * 2, SIGN_IN_POLL_MAX_MS)) {
        await new Promise<void>((resolve, reject) => {
          const abort = () => { clearTimeout(timer); reject(error); };
          const timer = setTimeout(() => { waiting.removeEventListener("abort", abort); resolve(); }, delay); timer.unref?.();
          if (waiting.aborted) abort(); else waiting.addEventListener("abort", abort, { once: true });
        });
        try {
          const renewed = await this.authorization(entry, false, waiting, true);
          if (!sameAuthorization(renewed, entry.refused)) return renewed;
        } catch (next) { if (waiting.aborted || mcpFailure(entry.config.id, next).reason !== "sign-in-required") throw error; }
      }
    } finally { this.waitingForSignIn.delete(session); }
  }

  /** A server process's output, to the sink with the values it was given (U11). */
  private output(config: RuntimeMcpServer, streams: readonly Readable[]): void {
    const secrets = Object.values(config.transport === "stdio" ? config.env ?? {} : config.headers ?? {}).filter(Boolean);
    try { this.options.output?.(config.id, streams, secrets); } catch { for (const stream of streams) stream.resume(); }
  }

  private redact<T>(entry: Entry, value: T): T {
    if (!entry.redactor || entry.redactor.authorization !== entry.authorization) {
      const config = entry.config;
      const secrets = [...new Set([...Object.values(config.transport === "stdio" ? config.env ?? {} : config.headers ?? {}), ...Object.values(entry.authorization?.headers ?? {})]
        .flatMap(value => /^Bearer /i.test(value) ? [value, value.slice(7)] : [value]).filter(Boolean))].sort((a,b) => b.length - a.length);
      entry.redactor = { authorization: entry.authorization,
        pattern: secrets.length ? new RegExp(secrets.map(secret => secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g") : null };
    }
    const pattern = entry.redactor.pattern;
    // Protocol identifiers, schemas and binary payloads must remain usable.
    // Redaction is for returned content, not a sandbox for a trusted server.
    const opaque = new WeakSet<object>();
    const json = JSON.stringify(value, function (this: object, key, field) {
      if (opaque.has(this) || opaqueFields.has(key)) {
        if (field && typeof field === "object") opaque.add(field);
        return field;
      }
      if (protocolFields.has(key)) return field;
      if (typeof field !== "string" || !pattern) return field;
      let bytes = Buffer.byteLength(field);
      return field.replace(pattern, match => {
        bytes += 10 - Buffer.byteLength(match);
        if (bytes > MAX_MCP_RESPONSE_BYTES) throw failed();
        return "[redacted]";
      });
    });
    if (Buffer.byteLength(json) > MAX_MCP_RESPONSE_BYTES) throw failed();
    return JSON.parse(json) as T;
  }

  private closeSession(session: Session): Promise<void> {
    if (session.closed) return session.closed;
    session.controller.abort(); this.pending.delete(session); session.entry.sessions.delete(session);
    if (session.transport?.sessionId) this.sessions.delete(session.transport.sessionId);
    return session.closed = Promise.resolve().then(async () => { await Promise.allSettled([session.server?.close(), session.client.close()]); });
  }
  private async closeEntry(entry: Entry): Promise<void> {
    entry.controller.abort();
    await Promise.all([...entry.sessions].map(session => this.closeSession(session)));
    await entry.launcher?.dispose();
    entry.authorization = undefined;
  }
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    await Promise.all([...this.entries.values()].map(entry => this.closeEntry(entry)));
    this.entries.clear();
    await this.listening?.catch(() => {});
    this.http.closeAllConnections();
    if (this.http.listening) await new Promise<void>(resolve => this.http.close(() => resolve()));
  }
}
