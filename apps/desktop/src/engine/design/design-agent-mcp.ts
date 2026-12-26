import { randomUUID, timingSafeEqual } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";

import { reportMcpProgress } from "@zeros/protocol/mcp-progress";
import type { McpServerRegistration } from "../agents/types";
import { DesignAgentCapabilityManager } from "./design-agent-capability";

export const DESIGN_AGENT_CAPABILITY_ENV =
  "ZEROS_DESIGN_AGENT_CAPABILITY" as const;
const SERVER_NAME = "design-draft";
const SERVER_VERSION = "1.0.0";
const MAX_MCP_SESSIONS = 8;
const MAX_MCP_BODY_BYTES = 4 * 1024 * 1024;
const MAX_MCP_HEADER_BYTES = 16 * 1024;
const MAX_CONCURRENT_REQUESTS = 4;
const MAX_WAITING_TOOL_CALLS = 24;

class McpBodyTooLargeError extends Error {}
class McpInvalidJsonError extends Error {}

/** Trusted engine adapter. The transport owns authentication and resource
 * bounds; the handler owns exact workspace/document authority. */
export interface DesignMcpToolHandler {
  assertActive(token: string): void;
  listTools(): Tool[];
  callTool(
    name: string,
    input: unknown,
    signal: AbortSignal,
  ): Promise<CallToolResult>;
  /** For tools whose call waits for a free place instead of being refused:
   * what ends the wait, also when the client says nothing. */
  waitForPlace?(name: string): AbortSignal | undefined;
}

const EMPTY_INPUT = {
  type: "object",
  properties: {},
  additionalProperties: false,
} as const;

const TOOLS = [
  {
    name: "design_document_open",
    description:
      "Refresh the bound Design document and return its current draft revision.",
    inputSchema: EMPTY_INPUT,
  },
  {
    name: "design_source_read",
    description: "Read one source file from the bound Design draft revision.",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string" },
        expectedRevision: { type: "string" },
      },
      required: ["file"],
      additionalProperties: false,
    },
  },
  {
    name: "design_foundation_read",
    description: "Read tokens, manifest, and authored keyframes.",
    inputSchema: {
      type: "object",
      properties: { expectedRevision: { type: "string" } },
      additionalProperties: false,
    },
  },
  {
    name: "design_projection_read",
    description: "Read a bounded semantic node projection of the Design draft.",
    inputSchema: {
      type: "object",
      properties: {
        expectedRevision: { type: "string" },
        cursor: { type: "string" },
        limit: { type: "integer" },
        maxDepth: { type: "integer" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "design_provenance_read",
    description: "Resolve the authored provenance of one node style property.",
    inputSchema: {
      type: "object",
      properties: {
        nodeId: { type: "string" },
        property: { type: "string" },
        expectedRevision: { type: "string" },
        computedValue: { type: ["string", "null"] },
        matched: { type: "array", items: { type: "object" } },
      },
      required: ["nodeId", "property"],
      additionalProperties: false,
    },
  },
  {
    name: "design_transaction_apply",
    description:
      "Validate and atomically apply a semantic Design transaction at its exact base revision.",
    inputSchema: {
      type: "object",
      properties: {
        transaction: { type: "object" },
        dryRun: { type: "boolean" },
      },
      required: ["transaction"],
      additionalProperties: false,
    },
  },
  {
    name: "design_history_undo",
    description: "Undo the latest transaction owned by this Design-agent run.",
    inputSchema: EMPTY_INPUT,
  },
  {
    name: "design_history_redo",
    description: "Redo the latest transaction undone by this Design-agent run.",
    inputSchema: EMPTY_INPUT,
  },
] as const;

function objectArguments(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Design tool arguments must be an object.");
  }
  return value as Record<string, unknown>;
}

function exactArguments(
  input: Record<string, unknown>,
  allowed: readonly string[],
  required: readonly string[] = [],
): void {
  const permitted = new Set(allowed);
  if (Object.keys(input).some((key) => !permitted.has(key))) {
    throw new Error("Design tool arguments contain an unsupported field.");
  }
  if (required.some((key) => input[key] === undefined)) {
    throw new Error("Design tool arguments are incomplete.");
  }
}

function optionalString(
  input: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = input[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new Error(`Design tool ${key} must be a string.`);
  }
  return value;
}

function requiredString(input: Record<string, unknown>, key: string): string {
  const value = optionalString(input, key);
  if (!value) throw new Error(`Design tool ${key} is required.`);
  return value;
}

function optionalInteger(
  input: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = input[key];
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value)) {
    throw new Error(`Design tool ${key} must be an integer.`);
  }
  return value as number;
}

function result(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
  };
}

function sameBearer(actual: string | undefined, token: string): boolean {
  if (!actual?.startsWith("Bearer ")) return false;
  const supplied = Buffer.from(actual.slice("Bearer ".length));
  const expected = Buffer.from(token);
  return (
    supplied.length === expected.length && timingSafeEqual(supplied, expected)
  );
}

function readBoundedJsonBody(request: http.IncomingMessage): Promise<unknown> {
  const declaredLength = request.headers["content-length"];
  if (
    declaredLength !== undefined &&
    (!/^\d+$/.test(declaredLength) ||
      Number(declaredLength) > MAX_MCP_BODY_BYTES)
  ) {
    request.resume();
    return Promise.reject(
      /^\d+$/.test(declaredLength)
        ? new McpBodyTooLargeError()
        : new McpInvalidJsonError(),
    );
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let received = 0;
    let settled = false;
    const cleanup = () => {
      request.removeListener("data", onData);
      request.removeListener("end", onEnd);
      request.removeListener("error", onError);
      request.removeListener("aborted", onAborted);
    };
    const fail = (error: Error, drain = false) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (drain) request.resume();
      reject(error);
    };
    const onData = (raw: Buffer | string) => {
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      received += chunk.byteLength;
      if (received > MAX_MCP_BODY_BYTES) {
        chunks.length = 0;
        fail(new McpBodyTooLargeError(), true);
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        resolve(JSON.parse(Buffer.concat(chunks, received).toString("utf8")));
      } catch {
        reject(new McpInvalidJsonError());
      }
    };
    const onError = (error: Error) => fail(error);
    const onAborted = () => fail(new Error("MCP request was aborted."));
    request.on("data", onData);
    request.once("end", onEnd);
    request.once("error", onError);
    request.once("aborted", onAborted);
  });
}

function endStatus(response: http.ServerResponse, statusCode: number): void {
  if (response.writableEnded) return;
  response.statusCode = statusCode;
  response.setHeader("Cache-Control", "no-store");
  response.end();
}

/** One engine-hosted loopback MCP endpoint per admitted execution. Shared
 * conversations retain it across mode changes; the handler checks mode and
 * authority. Every HTTP request must present the scoped capability. The class
 * name also serves the retained capability API compatibility path. */
export class DesignAgentMcpServer {
  private port = 0;
  private httpServer: http.Server | null = null;
  private activeRequests = 0;
  private activeToolCalls = 0;
  /** Calls that wait for a place, in the order in which they came. */
  private readonly waitingToolCalls: (() => void)[] = [];
  private readonly sessions = new Map<string, StreamableHTTPServerTransport>();
  private readonly initializing = new Set<StreamableHTTPServerTransport>();
  private listed = false;

  constructor(
    private readonly options: {
      token: string;
      /** Other product tool sets (agent control) reuse this transport under
       * their own provider-visible name and credential variable. */
      name?: string;
      credentialEnv?: string;
      /** Provider-side wait for one tool call, for tools that can wait on a
       * person (website approvals). */
      toolTimeoutSec?: number;
    } & (
      | { manager: DesignAgentCapabilityManager; handler?: never }
      | { handler: DesignMcpToolHandler; manager?: never }
    ),
  ) {}

  get name(): string {
    return this.options.name ?? SERVER_NAME;
  }

  /** The provider holding this capability listed the tools, which is the
   * evidence that it connected. */
  get listedTools(): boolean {
    return this.listed;
  }

  get url(): string {
    if (!this.httpServer || this.port < 1) {
      throw new Error("The Design-agent MCP server is not running.");
    }
    return `http://127.0.0.1:${this.port}/mcp`;
  }

  /** The single-call route shell commands use beside `/mcp`. */
  get callUrl(): string {
    return this.url.replace(/\/mcp$/, "/call");
  }

  get registration(): Extract<McpServerRegistration, { transport: "http" }> {
    return {
      name: this.name,
      transport: "http",
      url: this.url,
      headersFromEnv: {
        Authorization: this.options.credentialEnv ?? DESIGN_AGENT_CAPABILITY_ENV,
      },
      ...(this.options.toolTimeoutSec
        ? { toolTimeoutSec: this.options.toolTimeoutSec }
        : {}),
    };
  }

  get localPort(): number {
    if (!this.httpServer || this.port < 1) {
      throw new Error("The Design-agent MCP server is not running.");
    }
    return this.port;
  }

  async start(): Promise<void> {
    if (this.httpServer) return;
    this.assertActive();
    const server = http.createServer(
      {
        headersTimeout: 10_000,
        keepAliveTimeout: 5_000,
        maxHeaderSize: MAX_MCP_HEADER_BYTES,
        requestTimeout: 15_000,
      },
      (request, response) => {
        void this.handle(request, response);
      },
    );
    server.maxConnections = 32;
    await new Promise<void>((resolve, reject) => {
      const onError = (error: unknown) => reject(error);
      server.once("error", onError);
      server.listen(0, "127.0.0.1", () => {
        server.removeListener("error", onError);
        resolve();
      });
    });
    this.port = (server.address() as AddressInfo).port;
    this.httpServer = server;
  }

  async stop(): Promise<void> {
    const server = this.httpServer;
    this.httpServer = null;
    this.port = 0;
    const transports = new Set([
      ...this.sessions.values(),
      ...this.initializing,
    ]);
    this.initializing.clear();
    this.sessions.clear();
    await Promise.allSettled(
      [...transports].map((transport) => transport.close()),
    );
    if (!server) return;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private makeServer(): Server {
    const server = new Server(
      { name: this.name, version: SERVER_VERSION },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      const tools = (this.options.handler?.listTools() ?? TOOLS) as never;
      this.listed = true;
      return { tools };
    });
    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      await this.takeToolPlace(request.params.name, extra.signal);
      try {
        this.assertActive();
        if (this.options.handler) {
          const quiet = reportMcpProgress(extra._meta?.progressToken, (notification) => extra.sendNotification(notification));
          return await this.options.handler.callTool(
            request.params.name,
            request.params.arguments ?? {},
            extra.signal,
          ).finally(quiet);
        }
        const input = objectArguments(request.params.arguments ?? {});
        switch (request.params.name) {
          case "design_document_open": {
            exactArguments(input, []);
            return result(
              await this.options.manager.open(this.options.token),
            ) as never;
          }
          case "design_source_read":
            exactArguments(input, ["file", "expectedRevision"], ["file"]);
            return result(
              await this.options.manager.readSource(this.options.token, {
                file: requiredString(input, "file"),
                expectedRevision: optionalString(input, "expectedRevision"),
              }),
            ) as never;
          case "design_foundation_read":
            exactArguments(input, ["expectedRevision"]);
            return result(
              await this.options.manager.readFoundation(this.options.token, {
                expectedRevision: optionalString(input, "expectedRevision"),
              }),
            ) as never;
          case "design_projection_read":
            exactArguments(input, [
              "expectedRevision",
              "cursor",
              "limit",
              "maxDepth",
            ]);
            return result(
              await this.options.manager.readProjection(this.options.token, {
                expectedRevision: optionalString(input, "expectedRevision"),
                cursor: optionalString(input, "cursor"),
                limit: optionalInteger(input, "limit"),
                maxDepth: optionalInteger(input, "maxDepth"),
              }),
            ) as never;
          case "design_provenance_read": {
            exactArguments(
              input,
              [
                "nodeId",
                "property",
                "expectedRevision",
                "computedValue",
                "matched",
              ],
              ["nodeId", "property"],
            );
            const computedValue = input.computedValue;
            if (
              computedValue !== undefined &&
              computedValue !== null &&
              typeof computedValue !== "string"
            ) {
              throw new Error("Design tool computedValue is invalid.");
            }
            if (
              input.matched !== undefined &&
              (!Array.isArray(input.matched) ||
                input.matched.some(
                  (entry) =>
                    !entry || typeof entry !== "object" || Array.isArray(entry),
                ))
            ) {
              throw new Error("Design tool matched provenance is invalid.");
            }
            return result(
              await this.options.manager.readProvenance(this.options.token, {
                nodeId: requiredString(input, "nodeId"),
                property: requiredString(input, "property"),
                expectedRevision: optionalString(input, "expectedRevision"),
                ...(computedValue !== undefined ? { computedValue } : {}),
                ...(input.matched !== undefined
                  ? { matched: input.matched as never }
                  : {}),
              }),
            ) as never;
          }
          case "design_transaction_apply":
            exactArguments(input, ["transaction", "dryRun"], ["transaction"]);
            if (
              !input.transaction ||
              typeof input.transaction !== "object" ||
              Array.isArray(input.transaction)
            ) {
              throw new Error("Design tool transaction must be an object.");
            }
            if (
              input.dryRun !== undefined &&
              typeof input.dryRun !== "boolean"
            ) {
              throw new Error("Design tool dryRun must be a boolean.");
            }
            return result(
              await this.options.manager.apply(
                this.options.token,
                input.transaction,
                { dryRun: input.dryRun === true },
              ),
            ) as never;
          case "design_history_undo":
            exactArguments(input, []);
            return result(
              await this.options.manager.undo(this.options.token),
            ) as never;
          case "design_history_redo":
            exactArguments(input, []);
            return result(
              await this.options.manager.redo(this.options.token),
            ) as never;
          default:
            throw new Error("Unknown Design tool.");
        }
      } finally {
        this.leaveToolPlace();
      }
    });
    return server;
  }

  private async takeToolPlace(name: string, signal: AbortSignal): Promise<void> {
    if (this.activeToolCalls < MAX_CONCURRENT_REQUESTS) {
      this.activeToolCalls += 1;
      return;
    }
    const waiting = this.waitingToolCalls;
    const ended = this.options.handler?.waitForPlace?.(name);
    if (!ended || waiting.length >= MAX_WAITING_TOOL_CALLS) {
      throw new Error(
        "Design tool capacity reached; wait for an active request to settle.",
      );
    }
    signal = AbortSignal.any([signal, ended]);
    signal.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const take = () => {
        signal.removeEventListener("abort", leave);
        resolve();
      };
      const leave = () => {
        waiting.splice(waiting.indexOf(take), 1);
        reject(signal.reason);
      };
      signal.addEventListener("abort", leave, { once: true });
      waiting.push(take);
    });
  }

  /** The place goes to the call that waits longest, before any new one. */
  private leaveToolPlace(): void {
    const next = this.waitingToolCalls.shift();
    if (next) next();
    else this.activeToolCalls -= 1;
  }

  private allowedRequest(
    request: http.IncomingMessage,
    route: "/mcp" | "/call" = "/mcp",
  ): boolean {
    const host = (request.headers.host ?? "").toLowerCase();
    if (
      host !== `127.0.0.1:${this.port}` &&
      host !== `localhost:${this.port}`
    ) {
      return false;
    }
    if (request.url !== route) return false;
    const origin = request.headers.origin?.toLowerCase();
    if (
      origin !== undefined &&
      origin !== `http://127.0.0.1:${this.port}` &&
      origin !== `http://localhost:${this.port}`
    ) {
      return false;
    }
    if (!sameBearer(request.headers.authorization, this.options.token)) {
      return false;
    }
    try {
      this.assertActive();
      return true;
    } catch {
      return false;
    }
  }

  private assertActive(): void {
    (this.options.handler ?? this.options.manager).assertActive(
      this.options.token,
    );
  }

  /** One product tool per request for shell commands such as
   * `zeros computer open`: the same capability, admission and handler as
   * `/mcp`, without an MCP session. A shell sends no Origin, so any Origin is
   * refused. Only handler-backed servers (agent control) offer it. */
  private async handleCall(
    request: http.IncomingMessage,
    response: http.ServerResponse,
  ): Promise<void> {
    const handler = this.options.handler;
    if (!handler || request.headers.origin !== undefined || !this.allowedRequest(request, "/call")) {
      request.resume();
      endStatus(response, request.headers.origin ? 403 : 401);
      return;
    }
    if (request.method !== "POST") {
      request.resume();
      endStatus(response, 405);
      return;
    }
    if (
      this.activeRequests >= MAX_CONCURRENT_REQUESTS ||
      this.activeToolCalls >= MAX_CONCURRENT_REQUESTS
    ) {
      request.resume();
      endStatus(response, 429);
      return;
    }
    this.activeRequests += 1;
    let body: unknown;
    try {
      body = await readBoundedJsonBody(request);
    } finally {
      this.activeRequests -= 1;
    }
    const call =
      body && typeof body === "object" && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : null;
    const args = call?.arguments ?? {};
    if (
      !call ||
      typeof call.name !== "string" ||
      call.name.length > 64 ||
      !args ||
      typeof args !== "object" ||
      Array.isArray(args)
    ) {
      endStatus(response, 400);
      return;
    }
    if (this.activeToolCalls >= MAX_CONCURRENT_REQUESTS) {
      endStatus(response, 429);
      return;
    }
    // Reading the body yields; the capability may have been revoked meanwhile.
    try {
      this.assertActive();
    } catch {
      endStatus(response, 401);
      return;
    }
    const abort = new AbortController();
    const onClose = () => {
      if (!response.writableFinished) abort.abort();
    };
    response.on("close", onClose);
    this.activeToolCalls += 1;
    try {
      const result = await handler.callTool(call.name, args, abort.signal);
      if (response.writableEnded) return;
      response.statusCode = 200;
      response.setHeader("Content-Type", "application/json");
      response.setHeader("Cache-Control", "no-store");
      response.end(JSON.stringify(result));
    } finally {
      this.leaveToolPlace();
      response.off("close", onClose);
    }
  }

  private async handle(
    request: http.IncomingMessage,
    response: http.ServerResponse,
  ): Promise<void> {
    try {
      if (request.url === "/call") {
        await this.handleCall(request, response);
        return;
      }
      if (!this.allowedRequest(request)) {
        endStatus(response, request.headers.origin ? 403 : 401);
        return;
      }
      const sessionId = request.headers["mcp-session-id"];
      if (Array.isArray(sessionId)) {
        request.resume();
        endStatus(response, 400);
        return;
      }
      let transport: StreamableHTTPServerTransport | undefined;
      if (sessionId !== undefined) {
        transport = this.sessions.get(sessionId);
        if (!transport) {
          request.resume();
          endStatus(response, 404);
          return;
        }
      } else if (request.method !== "POST") {
        request.resume();
        endStatus(response, 400);
        return;
      } else if (
        this.sessions.size + this.initializing.size >=
        MAX_MCP_SESSIONS
      ) {
        request.resume();
        endStatus(response, 429);
        return;
      }

      let parsedBody: unknown;
      if (request.method === "POST") {
        if (this.activeRequests >= MAX_CONCURRENT_REQUESTS) {
          request.resume();
          endStatus(response, 429);
          return;
        }
        this.activeRequests += 1;
        try {
          parsedBody = await readBoundedJsonBody(request);
        } finally {
          // Upload slots do not belong to long-lived SSE streams or running
          // tools. A saturated tool lane must still receive cancellation.
          this.activeRequests -= 1;
        }
      }
      let created: StreamableHTTPServerTransport | null = null;
      if (!transport) {
        // Reading a request body yields. Recheck the limit before allocation
        // so simultaneous initialization requests cannot all claim the last slot.
        this.assertActive();
        if (
          !this.httpServer ||
          this.sessions.size + this.initializing.size >= MAX_MCP_SESSIONS
        ) {
          endStatus(response, 429);
          return;
        }
        const next = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => {
            let id: string;
            do id = randomUUID();
            while (this.sessions.has(id));
            return id;
          },
          onsessioninitialized: (id: string) => {
            this.initializing.delete(next);
            if (!this.httpServer || this.sessions.has(id)) {
              throw new Error("The Design-agent MCP session is unavailable.");
            }
            this.sessions.set(id, next);
          },
        });
        next.onclose = () => {
          this.initializing.delete(next);
          if (next.sessionId) this.sessions.delete(next.sessionId);
        };
        this.initializing.add(next);
        try {
          await this.makeServer().connect(next);
        } catch (error) {
          this.initializing.delete(next);
          await next.close().catch(() => undefined);
          throw error;
        }
        transport = next;
        created = next;
      }
      try {
        await transport.handleRequest(request, response, parsedBody);
      } finally {
        if (
          created &&
          (!created.sessionId ||
            this.sessions.get(created.sessionId) !== created)
        ) {
          this.initializing.delete(created);
          await created.close().catch(() => undefined);
        }
      }
    } catch (error) {
      if (error instanceof McpBodyTooLargeError) {
        endStatus(response, 413);
        return;
      }
      if (error instanceof McpInvalidJsonError) {
        endStatus(response, 400);
        return;
      }
      if (!response.headersSent) response.statusCode = 500;
      if (!response.writableEnded) response.end();
    }
  }
}
