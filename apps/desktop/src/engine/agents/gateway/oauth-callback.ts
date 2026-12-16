import http from "node:http";
import type { AddressInfo } from "node:net";
import { SIGN_IN_PAGE_CSP, signInPage } from "./sign-in-outcome";

/** A sign-in that owns a callback: its server's name for the page, and
 * whether the code was exchanged (D35). */
export interface McpCallbackClaim { name: string; done: Promise<boolean> }

/** One redirect address per engine/channel. Project gateways share this
 * listener so a saved OAuth client never changes redirect URI with the repo. */
export class McpOAuthCallback {
  private server?: http.Server;
  private starting?: Promise<void>;
  private closed = false;
  private readonly handlers = new Set<(query: URLSearchParams) => McpCallbackClaim | false>();
  /** `waitMs`: how long the page waits for the exchange before saying Zeros shows the result. */
  constructor(private port: number, private readonly waitMs = 30_000) {}
  get url(): string { return `http://127.0.0.1:${this.port}/callback`; }
  register(handler: (query: URLSearchParams) => McpCallbackClaim | false): () => void {
    if (this.closed) throw new Error("MCP callback is closed.");
    this.handlers.add(handler);
    return () => { this.handlers.delete(handler); };
  }
  start(): Promise<void> {
    if (this.closed) return Promise.reject(new Error("MCP callback is closed."));
    if (this.starting) return this.starting;
    const server = http.createServer({ maxHeaderSize: 8192 }, (req, res) => {
      res.setHeader("cache-control", "no-store");
      res.setHeader("referrer-policy", "no-referrer");
      res.setHeader("content-security-policy", SIGN_IN_PAGE_CSP);
      res.setHeader("x-content-type-options", "nosniff");
      const host = `127.0.0.1:${this.port}`;
      if (req.method !== "GET" || req.headers.host !== host || (req.url?.length ?? 0) > 8192) {
        res.writeHead(400).end("Invalid callback."); return;
      }
      const url = new URL(req.url ?? "/", this.url);
      if (url.pathname !== "/callback") { res.writeHead(404).end(); return; }
      if (url.searchParams.getAll("state").length !== 1 || !url.searchParams.get("state") ||
          url.searchParams.getAll("code").length > 1 || url.searchParams.getAll("error").length > 1) {
        res.writeHead(400).end("Invalid callback."); return;
      }
      const page = (status: number, outcome: Parameters<typeof signInPage>[0]) =>
        res.writeHead(status, { "content-type": "text/html; charset=utf-8" }).end(signInPage(outcome));
      for (const handler of this.handlers) {
        const claim = handler(url.searchParams);
        if (!claim) continue;
        // The page names the server once the code is exchanged; Zeros updates by itself.
        let timer: ReturnType<typeof setTimeout> | undefined;
        void Promise.race([
          claim.done.catch(() => false),
          new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), this.waitMs); }),
        ]).then(ok => { clearTimeout(timer); page(ok === false ? 400 : 200, { ok, name: claim.name }); });
        return;
      }
      page(400, { ok: false });
    });
    this.server = server;
    this.starting = new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.port, "127.0.0.1", () => {
        server.removeListener("error", reject);
        this.port = (server.address() as AddressInfo).port;
        resolve();
      });
    }).catch(error => { this.server = undefined; this.starting = undefined; throw error; });
    return this.starting;
  }
  async stop(): Promise<void> {
    this.closed = true;
    this.handlers.clear();
    await this.starting?.catch(() => {});
    const server = this.server; this.server = undefined;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}
