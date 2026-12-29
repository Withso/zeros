// ──────────────────────────────────────────────────────────
// Line-delimited JSON-RPC 2.0 client over stdio.
// ──────────────────────────────────────────────────────────
//
// Framing: one JSON object per line on stdin/stdout. No length-prefix
// (LSP-style) — that's what the Codex app-server speaks.
//
// Bidirectional: we send requests + notifications; the agent sends
// responses to our requests, agent-initiated requests (e.g.
// item/commandExecution/requestApproval), and notifications
// (e.g. turn/completed).
//
// Request lifecycle:
//   1. send({ jsonrpc:"2.0", id, method, params })
//   2. agent responds with { jsonrpc:"2.0", id, result } or
//      { jsonrpc:"2.0", id, error: { code, message, data? } }
//   3. pending Map<id, deferred> resolves; per-request timeout cleared.
//
// Default request timeout 60s. Long agent turns should not be modeled as one
// long JSON-RPC request timeout; callers keep the request ACK short and wait
// for streaming completion with their own progress/inactivity watchdog.
//
// ──────────────────────────────────────────────────────────

import type { ChildProcess } from "node:child_process";

const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;

/** Return this from an inbound request handler when the peer has already
 * retired the request (for example via Codex `serverRequest/resolved`). The
 * handler Promise still needs to settle so local closures can be released,
 * but writing a late JSON-RPC response would target an id the peer no longer
 * owns. */
export const JSON_RPC_NO_RESPONSE = Symbol("json-rpc-no-response");

/** Hard cap on a single un-newlined JSON-RPC line, mirroring the NDJSON
 *  parser's 8 MB cap. A line that exceeds it is dropped (resync to next newline)
 *  so a runaway CLI can't OOM the engine and kill every in-flight chat. */
const MAX_JSONRPC_LINE_BYTES = 8 * 1024 * 1024;

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer?: NodeJS.Timeout;
  method: string;
  oversizedResponseMessage?: string;
}

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export class JsonRpcRequestError extends Error {
  readonly code: number;
  readonly data: unknown;
  readonly method: string;
  constructor(method: string, error: JsonRpcError) {
    super(`${method}: ${error.message}`);
    this.name = "JsonRpcRequestError";
    this.code = error.code;
    this.data = error.data;
    this.method = method;
  }
}

/** The client's stream ended, or it was closed, before the answer: the process may still be ending. */
export class JsonRpcClosedError extends Error {
  readonly name = "JsonRpcClosedError";
}

export interface InboundRequestContext {
  /** The peer-authored JSON-RPC id. Exposing it lets adapters correlate a
   * later serverRequest/resolved notification with the UI resolver they
   * minted for this request. */
  id: number | string;
  method: string;
}

export type RequestHandler = (
  params: unknown,
  context: InboundRequestContext,
) => unknown | Promise<unknown>;
export type NotificationHandler = (params: unknown) => void;

export interface JsonRpcClientOptions {
  /** Tag emitted into log lines (e.g. "codex"). */
  logTag?: string;
  /** Forward every line we write to stdin (off by default). */
  onOutbound?: (line: string) => void;
  /** Forward every line we read from stdout (off by default). */
  onInbound?: (line: string) => void;
  /** Reject incomplete streams instead of ignoring malformed or oversized lines. */
  strictFrames?: boolean;
  /** Override the default 60s request timeout. */
  defaultTimeoutMs?: number;
}

/** Minimal line-delimited JSON-RPC 2.0 client. Created against an
 *  already-spawned ChildProcess; the caller owns the subprocess
 *  lifecycle. */
export class JsonRpcStdioClient {
  private nextId = 1;
  // Keyed on the STRINGIFIED request id. Outbound ids are numbers, but a
  // spec-loose agent may echo the id as a string; stringifying both ends keeps
  // number↔string echoes correlated (Number(id) coercion would miss on NaN).
  private readonly pending = new Map<string, PendingRequest>();
  private readonly requestHandlers = new Map<string, RequestHandler>();
  private readonly notificationHandlers = new Map<
    string,
    NotificationHandler
  >();
  private stdoutBuffer = "";
  private discardingLine = false;
  private closed = false;
  private inboundRequests = 0;

  /** A parked provider request (including host authentication) is live work
   * even when no outgoing request or model turn is outstanding. */
  get idle(): boolean {
    return !this.closed && !this.pending.size && !this.inboundRequests && !this.stdoutBuffer && !this.discardingLine;
  }

  private readonly strictFrames: boolean;
  private readonly defaultTimeoutMs: number;
  private readonly logTag: string;
  private readonly onOutbound?: (line: string) => void;
  private readonly onInbound?: (line: string) => void;

  constructor(
    private readonly child: ChildProcess,
    options: JsonRpcClientOptions = {},
  ) {
    this.strictFrames = options.strictFrames === true;
    this.logTag = options.logTag ?? "jsonrpc";
    this.defaultTimeoutMs =
      options.defaultTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.onOutbound = options.onOutbound;
    this.onInbound = options.onInbound;

    if (!child.stdin || !child.stdout) {
      throw new Error("JsonRpcStdioClient requires stdin + stdout to be piped");
    }

    child.stdout.setEncoding("utf-8");
    child.stdout.on("data", (chunk: string) => this.feedStdout(chunk));
    child.stdout.on("end", () => this.handleClose("stdout closed"));
    child.on("close", () => this.handleClose("child closed"));
    child.on("error", (err) => this.handleClose(`child error: ${err.message}`));
  }

  /** Send a JSON-RPC request and await its response. */
  request<T = unknown>(
    method: string,
    params: unknown,
    opts: {
      /** A null deadline delegates liveness and cancellation to the adapter. */
      timeoutMs?: number | null;
      oversizedResponseMessage?: string;
      /** Submission only, after stdin.write returns (including backpressure).
       * Native acknowledgement is owned by the matching response. */
      onWritten?: () => void;
    } = {},
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(
        new JsonRpcClosedError(`[${this.logTag}] cannot send ${method}: client is closed`),
      );
    }
    const id = this.nextId++;
    const frame = { jsonrpc: "2.0", id, method, params };
    const timeoutMs = opts.timeoutMs === undefined ? this.defaultTimeoutMs : opts.timeoutMs;
    return new Promise<T>((resolve, reject) => {
      const timer = timeoutMs === null ? undefined : setTimeout(() => {
        this.pending.delete(String(id));
        reject(
          new Error(
            `[${this.logTag}] request "${method}" timed out after ${timeoutMs}ms`,
          ),
        );
      }, timeoutMs);
      this.pending.set(String(id), {
        resolve: (v) => resolve(v as T),
        reject,
        timer,
        method,
        oversizedResponseMessage: opts.oversizedResponseMessage,
      });
      this.writeFrame(frame, opts.onWritten);
    });
  }

  /** Send a JSON-RPC notification (no response expected). */
  notify(method: string, params: unknown): void {
    if (this.closed) return;
    this.writeFrame({ jsonrpc: "2.0", method, params });
  }

  /** Register a handler for inbound requests from the agent. The
   *  handler's return value (or thrown error) is sent back as the
   *  JSON-RPC response. Throwing a JsonRpcRequestError preserves the
   *  code; any other error becomes code -32000. */
  onRequest(method: string, handler: RequestHandler): void {
    this.requestHandlers.set(method, handler);
  }

  /** Register a handler for inbound notifications from the agent. */
  onNotification(method: string, handler: NotificationHandler): void {
    this.notificationHandlers.set(method, handler);
  }

  /** Settle every pending request with the given error and stop
   *  accepting new ones. Does NOT kill the subprocess — the caller
   *  owns the lifecycle. */
  close(reason = "client closed"): void {
    if (this.closed) return;
    this.closed = true;
    const err = new JsonRpcClosedError(`[${this.logTag}] ${reason}`);
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(err);
      this.pending.delete(id);
    }
  }

  // ── internals ──────────────────────────────────────────

  private writeFrame(frame: unknown, onWritten?: () => void): void {
    const line = JSON.stringify(frame) + "\n";
    this.onOutbound?.(line.trimEnd());
    const stdin = this.child.stdin;
    if (this.closed || !stdin?.writable) return;
    stdin.write(line);
    try { onWritten?.(); } catch { /* observation cannot change the request */ }
  }

  private feedStdout(chunk: string): void {
    if (this.strictFrames && this.closed) return;
    if (this.discardingLine) {
      const end = chunk.indexOf("\n");
      if (end === -1) return;
      this.discardingLine = false;
      chunk = chunk.slice(end + 1);
    }
    this.stdoutBuffer += chunk;
    while (this.stdoutBuffer) {
      const nl = this.stdoutBuffer.indexOf("\n");
      const length = nl === -1 ? this.stdoutBuffer.length : nl + 1;
      if (length > MAX_JSONRPC_LINE_BYTES) {
        if (this.strictFrames) {
          this.stdoutBuffer = "";
          return this.close("oversized JSON-RPC frame");
        }
        // Only a leading response envelope can identify a request before the
        // line ends. A notification or nested payload can also contain an id.
        const id = /^\s*\{\s*(?:"jsonrpc"\s*:\s*"2\.0"\s*,\s*)?"id"\s*:\s*(\d+)\s*,\s*"result"\s*:/.exec(this.stdoutBuffer.slice(0, 64))?.[1];
        const pending = id && this.pending.get(id);
        if (pending && pending.oversizedResponseMessage) {
          this.pending.delete(id);
          clearTimeout(pending.timer);
          pending.reject(new Error(pending.oversizedResponseMessage));
        }
        console.warn(`[${this.logTag}] JSON-RPC line exceeded ${MAX_JSONRPC_LINE_BYTES} bytes — dropped + resynced`);
        this.discardingLine = nl === -1;
        this.stdoutBuffer = this.stdoutBuffer.slice(length);
        continue;
      }
      if (nl === -1) return;
      const line = this.stdoutBuffer.slice(0, nl);
      this.stdoutBuffer = this.stdoutBuffer.slice(length);
      if (line.trim()) this.handleLine(line);
      if (this.strictFrames && this.closed) return;
    }
  }

  private handleLine(line: string): void {
    this.onInbound?.(line);
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(line) as Record<string, unknown>;
    } catch {
      if (this.strictFrames) return this.close("invalid JSON-RPC frame");
      // Some agents print non-JSON banners on first connect — ignore.
      return;
    }

    if (this.strictFrames && (!frame || typeof frame !== "object" || Array.isArray(frame) ||
      (typeof frame.method !== "string" && frame.id == null))) {
      return this.close("invalid JSON-RPC frame");
    }
    if (!frame || typeof frame !== "object") return;
    const id = frame.id as number | string | null | undefined;
    const method = frame.method as string | undefined;
    const result = "result" in frame ? frame.result : undefined;
    const error = frame.error as JsonRpcError | undefined;

    if (id != null && method == null) {
      // Response to one of our requests. Key on the stringified id so an agent
      // that echoes the id as a string (or otherwise re-typed) still correlates.
      const key = String(id);
      const pending = this.pending.get(key);
      if (!pending) return;
      this.pending.delete(key);
      clearTimeout(pending.timer);
      if (error) {
        pending.reject(new JsonRpcRequestError(pending.method, error));
      } else {
        pending.resolve(result);
      }
      return;
    }

    if (id != null && method) {
      // Inbound request — agent asks us something.
      void this.handleInboundRequest(id, method, frame.params);
      return;
    }

    if (method) {
      // Notification.
      const handler = this.notificationHandlers.get(method);
      if (handler) {
        try {
          handler(frame.params);
        } catch {
          /* notifications are fire-and-forget; swallow */
        }
      }
    }
  }

  private async handleInboundRequest(
    id: number | string,
    method: string,
    params: unknown,
  ): Promise<void> {
    const handler = this.requestHandlers.get(method);
    if (!handler) {
      this.writeFrame({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `method not found: ${method}` },
      });
      return;
    }
    this.inboundRequests++;
    try {
      const result = await handler(params, { id, method });
      if (result === JSON_RPC_NO_RESPONSE) return;
      this.writeFrame({ jsonrpc: "2.0", id, result: result ?? null });
    } catch (err) {
      const jrErr =
        err instanceof JsonRpcRequestError
          ? { code: err.code, message: err.message, data: err.data }
          : {
              code: -32000,
              message: err instanceof Error ? err.message : String(err),
            };
      this.writeFrame({ jsonrpc: "2.0", id, error: jrErr });
    } finally {
      this.inboundRequests--;
    }
  }

  private handleClose(reason: string): void {
    this.close(reason);
  }
}
