// Local stand-ins for every external service the control plane calls: Boat
// (VM lifecycle, commands and protected routes), GitHub (the creator's user
// credential), WorkOS (management API and token keys). The control plane's
// egress guard rewrites those origins to this server; nothing leaves the host.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import net from "node:net";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import { githubReply } from "./seed.ts";

export type SandboxEvents = {
  /** Token delivery: the worker unit restarts with this token and boot settings. */
  started(sandboxId: string, token: string, env: Record<string, string>): void;
  /** The worker unit is switched off, or the VM stopped. */
  stopped(sandboxId: string): void;
};

type Sandbox = { state: "running" | "stopped" | "archived"; stoppedAt: string | null; snapshotAt: string };
const TOKEN_FILE = /printf %s '([A-Za-z0-9+/=]+)' \| base64 -d > [^ ]*worker-token[^ ]*\.tmp/;
const ENV_FILE = /printf %s '([A-Za-z0-9+/=]*)' \| base64 -d > [^ ]*\.env\.tmp/;

export class ExternalFakes {
  readonly counts = new Map<string, number>();
  private readonly sandboxes = new Map<string, Sandbox>();
  /** Route host → simulated worker listener port. */
  readonly routes = new Map<string, number>();
  private server?: Server;
  private routeServer?: net.Server;
  private signingKey: CryptoKey | undefined;
  private jwk?: Record<string, unknown>;
  port = 0;
  routePort = 0;

  constructor(private readonly events: SandboxEvents, private readonly options: { issuer: string; audience: string; desktopClientId: string;
    workerPort: number; tokenTtlSeconds: number }) {}

  private count(key: string): void { this.counts.set(key, (this.counts.get(key) ?? 0) + 1); }

  sandbox(id: string): Sandbox {
    let value = this.sandboxes.get(id);
    if (!value) { value = { state: "stopped", stoppedAt: new Date(Date.now() - 3_600_000).toISOString(), snapshotAt: new Date(Date.now() - 3_600_000).toISOString() };
      this.sandboxes.set(id, value); }
    return value;
  }
  routeHost(sandboxId: string): string { return `${sandboxId.replace(/_/g, "-")}-${this.options.workerPort}.on.boat.dev`; }

  async start(): Promise<void> {
    const pair = await generateKeyPair("RS256");
    this.signingKey = pair.privateKey;
    this.jwk = { ...(await exportJWK(pair.publicKey)), kid: "load-harness", alg: "RS256", use: "sig" };
    this.server = createServer((request, response) => { void this.handle(request, response).catch(() => { response.statusCode = 500; response.end(); }); });
    this.server.keepAliveTimeout = 65_000;
    await new Promise<void>(resolve => this.server!.listen(0, "127.0.0.1", resolve));
    this.port = (this.server.address() as net.AddressInfo).port;
    // Plain TCP: read the upgrade's Host header, then splice to that worker's listener.
    this.routeServer = net.createServer(socket => {
      let head = Buffer.alloc(0);
      const onData = (chunk: Buffer) => {
        head = Buffer.concat([head, chunk]);
        const end = head.indexOf("\r\n\r\n");
        if (end < 0) { if (head.length > 16_384) socket.destroy(); return; }
        socket.off("data", onData);
        const host = /\r\nhost:\s*([^\r\n:]+)/i.exec(head.subarray(0, end).toString("latin1"))?.[1]?.toLowerCase() ?? "";
        const port = this.routes.get(host);
        this.count(port ? "route:connect" : "route:unknown");
        if (!port) { socket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"); return; }
        const upstream = net.connect({ host: "127.0.0.1", port }, () => { upstream.write(head); socket.pipe(upstream).pipe(socket); });
        upstream.on("error", () => socket.destroy()); socket.on("error", () => upstream.destroy());
      };
      socket.on("data", onData);
    });
    await new Promise<void>(resolve => this.routeServer!.listen(0, "127.0.0.1", resolve));
    this.routePort = (this.routeServer.address() as net.AddressInfo).port;
  }

  get jwksUrl(): string { return `http://127.0.0.1:${this.port}/jwks`; }

  /** A desktop access token as WorkOS would issue it for this person and session. */
  desktopToken(person: { subject: string; email: string; sessionId: string }): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ sid: person.sessionId, client_id: this.options.desktopClientId, auth_time: now,
      "https://zeros.build/email": person.email, "https://zeros.build/email_verified": true, "https://zeros.build/name": "Load" })
      .setProtectedHeader({ alg: "RS256", kid: "load-harness" }).setIssuer(this.options.issuer).setAudience(this.options.audience)
      .setSubject(person.subject).setJti(`j${Math.random().toString(36).slice(2)}${now}`).setIssuedAt(now)
      .setExpirationTime(now + this.options.tokenTtlSeconds).sign(this.signingKey!);
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://fake");
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    const json = (status: number, body: unknown) => {
      response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(body));
    };
    if (url.pathname === "/jwks") { this.count("jwks"); return json(200, { keys: [this.jwk] }); }
    if (url.pathname.startsWith("/github/")) {
      const path = url.pathname.slice("/github".length);
      const reply = githubReply(path);
      this.count(`github:${request.method} ${path.replace(/\/\d+/g, "/:id").replace(/^\/repos\/[^/]+\/[^/]+/, "/repos/:repo")}`);
      return json(reply.status, reply.body);
    }
    if (url.pathname.startsWith("/workos/")) {
      this.count(`workos:${request.method} ${url.pathname.slice("/workos".length).replace(/\/[a-z]+_[A-Za-z0-9]+/g, "/:id")}`);
      return json(200, { object: "list", data: [], list_metadata: { before: null, after: null } });
    }
    if (url.pathname.startsWith("/boat/api/v1/")) return this.boat(request.method ?? "GET", url.pathname.slice("/boat/api/v1".length), raw, json);
    this.count(`unknown:${request.method}`);
    json(404, { message: "not found" });
  }

  private boat(method: string, path: string, raw: string, json: (status: number, body: unknown) => void): void {
    const match = /^\/sandboxes\/(bx_[a-z0-9]+)(\/[a-z]+)?$/.exec(path);
    const op = match ? `${method} /sandboxes/:id${match[2] ?? ""}` : `${method} ${path}`;
    this.count(`boat:${op}`);
    if (!match) return json(200, { ok: true });
    const id = match[1]!, sandbox = this.sandbox(id);
    switch (match[2] ?? "") {
      case "": return method === "GET"
        ? json(200, { ok: true, sandbox: { id, name: id, state: sandbox.state, stoppedAt: sandbox.stoppedAt, hydrated: true, snapshotAvailable: true,
          lastSnapshotAttemptAt: sandbox.snapshotAt, lastSnapshotStatus: "completed" } })
        : json(200, { ok: true });
      case "/resume": sandbox.state = "running"; sandbox.stoppedAt = null; return json(200, { ok: true });
      case "/stop": {
        sandbox.state = "archived"; sandbox.stoppedAt = sandbox.snapshotAt = new Date().toISOString();
        this.events.stopped(id); return json(200, { ok: true });
      }
      case "/host": {
        const token = Buffer.from(`${id}:route-token-load-harness`).toString("base64url");
        return json(200, { url: `https://${this.routeHost(id)}/?_token=${token}`, access: "private", isProtected: true, localhost: true });
      }
      case "/files": return json(200, { ok: true, success: true });
      case "/commands": {
        let command = "";
        try { command = String((JSON.parse(raw) as { command?: unknown }).command ?? ""); } catch { /* empty */ }
        const token = TOKEN_FILE.exec(command)?.[1];
        if (token) {
          const env = Object.fromEntries(Buffer.from(ENV_FILE.exec(command)?.[1] ?? "", "base64").toString("utf8").split("\n")
            .filter(Boolean).map(line => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
          this.count("boat:token-delivery");
          sandbox.state = "running";
          this.events.started(id, Buffer.from(token, "base64").toString("utf8"), env);
        } else if (/systemctl (stop|disable)[^|&;]*zeros-worker/.test(command)) { this.count("boat:worker-off"); this.events.stopped(id); }
        return json(200, { ok: true, exitCode: 0, stdout: "", timedOut: false });
      }
      default: return json(200, { ok: true });
    }
  }

  async stop(): Promise<void> {
    await new Promise<void>(resolve => this.server ? this.server.close(() => resolve()) : resolve());
    this.server?.closeAllConnections();
    await new Promise<void>(resolve => this.routeServer ? this.routeServer.close(() => resolve()) : resolve());
  }
}
