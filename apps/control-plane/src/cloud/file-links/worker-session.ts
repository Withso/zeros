import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import { dialWorker, WorkerConnectionFailure, workerSupportsFileLinks, type WorkerRoute } from "../worker-connection.js";
import {
  FILE_LINK_READ_OP, FILE_LINK_WRITE_OP, FileLinkReadResultSchema, FileLinkWriteResultSchema,
  type FileLinkReadResult, type FileLinkWriteParams, type FileLinkWriteResult,
} from "./contract.js";

/** The connection ended, timed out or was never made: the next pass tries again. A write whose reply is lost this way
 * is reconciled by its sending digest. */
export class FileLinkTransient extends Error {
  constructor() { super("File link worker unavailable"); }
}
/** The worker answered with an error, refused the link client or broke the contract. `code` is closed: the worker's
 * error code when it matches [A-Z_]{1,64}, else "invalid_reply". */
export class FileLinkWorkerError extends Error {
  constructor(readonly code: string) { super("File link worker refused"); }
}

/** One open link client: digest reads and content reads (either role), and guarded writes (destination). */
export interface FileLinkWorker {
  /** Sizes and digests only (`contents: false`): no text crosses the connection. */
  digests(paths: readonly string[]): Promise<FileLinkReadResult>;
  read(paths: readonly string[], maxBytes: number): Promise<FileLinkReadResult>;
  write(params: FileLinkWriteParams): Promise<FileLinkWriteResult>;
}
/** A dialed worker, before its link client opens. `supported`: it advertised file-link-v1. */
export interface FileLinkConnection {
  readonly supported: boolean;
  open(grant: string, paths: readonly string[]): Promise<FileLinkWorker>;
  close(): void;
}
export type FileLinkDial = (route: WorkerRoute, signal: AbortSignal) => Promise<FileLinkConnection>;

type Waiter = { resolve: (frame: Record<string, unknown>) => void; reject: (error: Error) => void; timer: NodeJS.Timeout };
const code = (value: unknown) => typeof value === "string" && /^[A-Z_]{1,64}$/.test(value) ? value : "invalid_reply";

/** Dials a worker over its protected route with a control grant. Nothing on this connection configures the worker,
 * admits work or counts as activity: it carries one link client's reads and writes, then closes. */
export function fileLinkDialer(mintControl: (workspaceId: string, bootId: string) => string,
  options: { requestTimeoutMs?: number; openTimeoutMs?: number } = {}): FileLinkDial {
  const requestTimeoutMs = options.requestTimeoutMs ?? 60_000, openTimeoutMs = options.openTimeoutMs ?? 15_000;
  return async (route, signal) => {
    if (!route.bootId) throw new FileLinkTransient();
    let ws: WebSocket;
    try { ws = await dialWorker(route, mintControl(route.workspace.id, route.bootId), { signal, timeoutMs: 15_000 }); }
    catch (error) { if (error instanceof WorkerConnectionFailure) throw new FileLinkTransient(); throw error; }
    const clientId = randomUUID(), waiters = new Map<string, Waiter>();
    let closed = false, ready: Waiter | undefined;
    const fail = (error: Error) => {
      for (const waiter of [...waiters.values(), ...(ready ? [ready] : [])]) { clearTimeout(waiter.timer); waiter.reject(error); }
      waiters.clear(); ready = undefined;
    };
    const close = () => {
      if (closed) return;
      closed = true;
      if (ws.readyState === WebSocket.OPEN) { try { ws.send(JSON.stringify({ t: "close", clientId })); } catch { /* closing anyway */ } }
      ws.close(1000);
      fail(new FileLinkTransient());
    };
    const abort = () => close();
    signal.addEventListener("abort", abort, { once: true });
    ws.on("close", () => { closed = true; signal.removeEventListener("abort", abort); fail(new FileLinkTransient()); });
    ws.on("error", () => {});
    ws.on("message", (data, binary) => {
      if (binary) return;
      let message: unknown;
      try { message = JSON.parse(data.toString()); } catch { return; }
      if (!message || typeof message !== "object") return;
      const { t, clientId: target, frame } = message as { t?: unknown; clientId?: unknown; frame?: unknown };
      if (t !== "frame" || target !== clientId || !frame || typeof frame !== "object") return;
      const reply = frame as Record<string, unknown>;
      if (reply.type === "ENGINE_READY" && ready) { const opened = ready; ready = undefined; clearTimeout(opened.timer); opened.resolve(reply); return; }
      if (reply.type === "CONNECTION_REJECTED") { fail(new FileLinkWorkerError("CONNECTION_REJECTED")); return; }
      if ((reply.type === "WORKSPACE_RESPONSE" || reply.type === "WORKSPACE_ERROR") && typeof reply.requestId === "string") {
        const waiter = waiters.get(reply.requestId);
        if (!waiter) return;
        waiters.delete(reply.requestId); clearTimeout(waiter.timer); waiter.resolve(reply);
      }
    });
    const send = (value: object) => new Promise<void>((resolve, reject) => {
      if (closed || ws.readyState !== WebSocket.OPEN) { reject(new FileLinkTransient()); return; }
      ws.send(JSON.stringify(value), error => error ? reject(new FileLinkTransient()) : resolve());
    });
    const request = async (op: string, params: object): Promise<unknown> => {
      const id = randomUUID();
      const reply = new Promise<Record<string, unknown>>((resolve, reject) => {
        waiters.set(id, { resolve, reject, timer: setTimeout(() => { waiters.delete(id); reject(new FileLinkTransient()); close(); }, requestTimeoutMs) });
      });
      await send({ t: "frame", clientId, frame: { id, source: "browser", timestamp: Date.now(), type: "WORKSPACE_REQUEST", op, params } })
        .catch(error => { const waiter = waiters.get(id); if (waiter) { clearTimeout(waiter.timer); waiters.delete(id); } throw error; });
      const frame = await reply;
      if (frame.type === "WORKSPACE_ERROR") throw new FileLinkWorkerError(code(frame.code));
      return frame.result;
    };
    const parse = <T>(schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }, value: unknown): T => {
      const parsed = schema.safeParse(value);
      if (!parsed.success) throw new FileLinkWorkerError("invalid_reply");
      return parsed.data;
    };
    return {
      supported: workerSupportsFileLinks(ws),
      close,
      async open(grant, paths) {
        const opened = new Promise<Record<string, unknown>>((resolve, reject) => {
          ready = { resolve, reject, timer: setTimeout(() => { ready = undefined; reject(new FileLinkTransient()); close(); }, openTimeoutMs) };
        });
        await send({ t: "link-open", clientId, grant, paths: [...paths] });
        await opened;
        return {
          digests: async requested => parse(FileLinkReadResultSchema, await request(FILE_LINK_READ_OP, { paths: [...requested], contents: false })),
          read: async (requested, maxBytes) => parse(FileLinkReadResultSchema, await request(FILE_LINK_READ_OP, { paths: [...requested], maxBytes })),
          write: async params => parse(FileLinkWriteResultSchema, await request(FILE_LINK_WRITE_OP, params)),
        };
      },
    };
  };
}
