import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import { dialWorker, WorkerConnectionFailure, workerSupportsFileLinkFolders, workerSupportsFileLinks, type WorkerRoute } from "../worker-connection.js";
import { addressForgotten } from "../worker-reroute.js";
import {
  FILE_LINK_LIST_OP, FILE_LINK_READ_OP, FILE_LINK_WRITE_OP, FileLinkListResultSchema, FileLinkReadResultSchema, FileLinkWriteResultSchema,
  type FileLinkListResult, type FileLinkReadResult, type FileLinkRole, type FileLinkWriteParams, type FileLinkWriteResult,
} from "./contract.js";

/** The connection ended, timed out or was never made: the next pass tries again. A write whose reply is lost this way
 * is reconciled by its sending digest. */
export class FileLinkTransient extends Error {
  /** `address`: the dial was refused in a way a dead stored address is. */
  constructor(readonly address = false) { super("File link worker unavailable"); }
}
/** The worker answered with an error, refused the link client or broke the contract. `code` is closed: the worker's
 * error code when it matches [A-Z_]{1,64}, else "invalid_reply". */
export class FileLinkWorkerError extends Error {
  /** `end`: whose worker it was. */
  constructor(readonly code: string, public end?: FileLinkRole) { super("File link worker refused"); }
}

/** One open link client: digest reads and content reads (either role), and guarded writes (destination). */
export interface FileLinkWorker {
  /** Sizes and digests only (`contents: false`): no text crosses the connection. */
  digests(paths: readonly string[]): Promise<FileLinkReadResult>;
  read(paths: readonly string[], maxBytes: number): Promise<FileLinkReadResult>;
  /** Digests of what the source's branch began with; only a worker with file-link-v2 can say. */
  started?(paths: readonly string[]): Promise<FileLinkReadResult>;
  write(params: FileLinkWriteParams): Promise<FileLinkWriteResult>;
}
/** A dialed worker, before its link clients open. `supported`: it advertised file-link-v1; `folders`: file-link-v2 too. */
export interface FileLinkConnection {
  readonly supported: boolean;
  readonly folders: boolean;
  open(grant: string, paths: readonly string[]): Promise<FileLinkWorker>;
  /** The files of each folder the grant names, in their order. */
  list(grant: string, folders: readonly string[]): Promise<FileLinkListResult[]>;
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
    catch (error) { if (error instanceof WorkerConnectionFailure) throw new FileLinkTransient(error.reason === "gateway" || addressForgotten(error)); throw error; }
    const waiters = new Map<string, Waiter>(), opening = new Map<string, Waiter>(), clients = new Set<string>();
    let closed = false;
    const fail = (error: Error) => {
      for (const waiter of [...waiters.values(), ...opening.values()]) { clearTimeout(waiter.timer); waiter.reject(error); }
      waiters.clear(); opening.clear();
    };
    const close = () => {
      if (closed) return;
      closed = true;
      if (ws.readyState === WebSocket.OPEN) { try { for (const clientId of clients) ws.send(JSON.stringify({ t: "close", clientId })); } catch { /* closing anyway */ } }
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
      if (t !== "frame" || typeof target !== "string" || !clients.has(target) || !frame || typeof frame !== "object") return;
      const reply = frame as Record<string, unknown>;
      const opened = opening.get(target);
      if (reply.type === "ENGINE_READY" && opened) { opening.delete(target); clearTimeout(opened.timer); opened.resolve(reply); return; }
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
    const request = async (clientId: string, op: string, params: object): Promise<unknown> => {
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
    const folders = workerSupportsFileLinkFolders(ws), v2 = folders ? { v: 2 } : {};
    const client = async (grant: string, names: { paths: readonly string[] } | { folders: readonly string[] }) => {
      const clientId = randomUUID();
      clients.add(clientId);
      const opened = new Promise<Record<string, unknown>>((resolve, reject) => {
        opening.set(clientId, { resolve, reject, timer: setTimeout(() => { opening.delete(clientId); reject(new FileLinkTransient()); close(); }, openTimeoutMs) });
      });
      await send({ t: "link-open", clientId, grant, ...v2, ...names })
        .catch(error => { clearTimeout(opening.get(clientId)?.timer); opening.delete(clientId); throw error; });
      await opened;
      return (op: string, params: object) => request(clientId, op, params);
    };
    return {
      supported: workerSupportsFileLinks(ws), folders,
      close,
      async open(grant, paths) {
        const call = await client(grant, { paths });
        return {
          digests: async requested => parse(FileLinkReadResultSchema, await call(FILE_LINK_READ_OP, { paths: [...requested], contents: false })),
          read: async (requested, maxBytes) => parse(FileLinkReadResultSchema, await call(FILE_LINK_READ_OP, { paths: [...requested], maxBytes })),
          ...(folders ? { started: async (requested: readonly string[]) => parse(FileLinkReadResultSchema, await call(FILE_LINK_READ_OP, { paths: [...requested], start: true })) } : {}),
          write: async params => parse(FileLinkWriteResultSchema, await call(FILE_LINK_WRITE_OP, params)),
        };
      },
      async list(grant, wanted) {
        const call = await client(grant, { folders: wanted }), results: FileLinkListResult[] = [];
        for (const folder of wanted) results.push(parse(FileLinkListResultSchema, await call(FILE_LINK_LIST_OP, { folder })));
        return results;
      },
    };
  };
}
