import type { BrowserContext, Request, WebSocketRoute } from "playwright-core";
import WebSocket from "ws";
import { CLOUD_V2_WORKER_PORT } from "@zeros/protocol/cloud-v2-relay";
import { DESIGN_LIMITS } from "@zeros/protocol/cloud-design";

export function vmAddress(address: string) {
  const url = new URL(address);
  if (url.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
      url.username || url.password || Number(url.port) < 1024 || Number(url.port) === CLOUD_V2_WORKER_PORT)
    throw new Error("Unsupported preview address.");
  if (url.hostname === "localhost") url.hostname = "127.0.0.1";
  return url;
}

type Budget = { remaining: number };
type Forward = { method: string; headers: Record<string, string>; body?: Buffer };
export async function readLiveResource(address: string, signal: AbortSignal, limit: number, document: boolean, budget?: Budget, app?: Forward) {
  const response = await fetch(vmAddress(address), { redirect: "error", credentials: "omit",
    ...(app ? { method: app.method, headers: app.headers, body: app.body && new Uint8Array(app.body) } : {}),
    signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]) });
  const type = response.headers.get("content-type");
  const contentType = type?.split(";")[0]?.trim().toLowerCase();
  if ((!app && (!response.ok || !response.body || !contentType)) || (document && contentType !== "text/html") ||
      (response.status >= 300 && response.status < 400)) {
    await response.body?.cancel();
    throw new Error("Unavailable page resource.");
  }
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  if (response.body) {
    const reader = response.body.getReader();
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        // Several responses can be in flight. Charge bytes before retaining each chunk.
        if (budget && (budget.remaining -= chunk.value.byteLength) < 0) throw new Error("Resource limit exceeded.");
        bytes += chunk.value.byteLength;
        if (bytes > limit) throw new Error("Live page too large.");
        chunks.push(chunk.value);
      }
    } finally { await reader.cancel(); }
  }
  return { body: Buffer.concat(chunks), contentType: type || "application/octet-stream", status: response.status,
    cookies: response.headers.getSetCookie() };
}

const MAX_MESSAGE = 512 * 1024;
const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

/** Only the explicitly opened loopback app may see its own browser session.
 * Never pass through desktop, Boat, grant, proxy or ambient worker headers. */
export class LiveNetwork {
  active = true;
  private sockets = new Set<WebSocket>();
  private count = 0;
  private readonly budget = { remaining: 12 * 1024 * 1024 };
  constructor(private context: BrowserContext, private origin: string, private app: boolean, private signal: AbortSignal) {
    signal.addEventListener("abort", () => this.pause(), { once: true });
  }

  pause() {
    this.active = false;
    for (const socket of this.sockets) socket.terminate();
    this.sockets.clear();
  }

  async resource(req: Request) {
    const path = vmAddress(req.url()), method = req.method();
    if (!this.active || path.origin !== this.origin || (!this.app && method !== "GET") ||
        !METHODS.has(method) || ++this.count > 256 || this.budget.remaining <= 0) throw Error();
    const document = req.resourceType() === "document";
    let forward: Forward | undefined;
    if (this.app) {
      const body = req.postDataBuffer() ?? undefined;
      if (body && (body.length > MAX_MESSAGE || (this.budget.remaining -= body.length) < 0)) throw Error();
      const incoming = await req.allHeaders();
      const headers: Record<string,string> = {};
      for (const key of ["accept", "content-type", "cookie", "authorization", "x-csrf-token", "x-xsrf-token", "x-requested-with"]) {
        if (incoming[key]) headers[key] = incoming[key];
      }
      if (incoming.origin || !["GET", "HEAD"].includes(method)) headers.origin = this.origin;
      forward = { method, headers, body };
    }
    if (!this.active) throw Error();
    return readLiveResource(path.href, this.signal, document ? DESIGN_LIMITS.source : 4 * 1024 * 1024, document, this.budget, forward);
  }

  async connect(route: WebSocketRoute) {
    const close = () => { void route.close().catch(() => {}); };
    try {
      const url = new URL(route.url());
      if (!this.app || !this.active || url.protocol !== "ws:" || this.sockets.size >= 4) return close();
      url.protocol = "http:";
      const target = vmAddress(url.href);
      if (target.origin !== this.origin) return close();
      const cookies = await this.context.cookies(target.href);
      if (!this.active || this.sockets.size >= 4) return close();
      target.protocol = "ws:";
      const peer = new WebSocket(target.href, { origin: this.origin, followRedirects: false, handshakeTimeout: 4000,
        maxPayload: MAX_MESSAGE, perMessageDeflate: false,
        headers: cookies.length ? { Cookie: cookies.map(c => c.name + "=" + c.value).join("; ") } : {} });
      this.sockets.add(peer);
      const pending: (string | Buffer)[] = [];
      let queuedBytes = 0;
      const shutdown = () => { this.sockets.delete(peer); close(); };
      peer.once("error", shutdown);
      peer.once("close", shutdown);
      route.onClose(() => { peer.terminate(); });
      route.onMessage(message => {
        const length = Buffer.byteLength(message);
        if (!this.active || length > MAX_MESSAGE || peer.bufferedAmount > MAX_MESSAGE ||
            (this.budget.remaining -= length) < 0) return peer.terminate();
        if (peer.readyState === WebSocket.OPEN) peer.send(message);
        else if (peer.readyState === WebSocket.CONNECTING && (queuedBytes += length) <= MAX_MESSAGE && pending.length < 32)
          pending.push(message);
        else peer.terminate();
      });
      peer.once("open", () => { for (const message of pending.splice(0)) peer.send(message); });
      peer.on("message", (data, binary) => {
        const bytes = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
        if (!this.active || (this.budget.remaining -= bytes.length) < 0) return peer.terminate();
        route.send(binary ? bytes : bytes.toString("utf8"));
      });
    } catch { close(); }
  }
}
