// The only way out for pages of another computer. Their session on this Mac sends everything here, and nothing else can use it:
// each request needs a password that only that session was given. Neither it nor an address is ever written down.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { Agent, createServer, request as ask, type ClientRequest, type IncomingMessage, type RequestOptions, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { connectPublic, pageTarget, type PageTarget } from "./page-address";
import { PageRefused, type PageConnection } from "./page-line";

/** A server that ends idle connections usually does so after five seconds. */
const IDLE_MS = 4_000, IDLE = 6, HEAD = 256 * 1024;
/** Of one hop only. */
const HOP = new Set(["connection", "keep-alive", "proxy-connection", "proxy-authorization", "proxy-authenticate", "te", "transfer-encoding", "upgrade", "host"]);
const REPEATS = new Set(["GET", "HEAD"]);

export interface PageRoutes {
  /** A connection to that computer. It fails with a {@link PageRefused}, now or later. */
  computer(port: number, family?: 4 | 6): Promise<PageConnection>;
  public?: (name: string, port: number) => Promise<Duplex>;
  /** What a page didn't get. No address: a public one is only `address`. */
  refused?(port: number | null, why: PageRefused): void;
}
export interface PageProxy {
  readonly port: number;
  readonly username: string;
  readonly password: string;
  /** Answered here with nothing: proof that whoever asked came through with the password. */
  readonly probe: string;
  close(): Promise<void>;
}

type Via = PageTarget & { host: string };
/** Keeps a few connections for the page's next requests, for less time than a server does. */
class Connections extends Agent {
  constructor(private readonly routes: PageRoutes) { super({ keepAlive: true, maxFreeSockets: IDLE }); }
  override createConnection(options: RequestOptions & { via?: Via }, done: (error: Error | null, socket: Duplex) => void): undefined {
    leads(this.routes, options.via!).then(socket => { socket.once("close", () => clearTimeout(this.idle.get(socket))); done(null, socket); }, (error: Error) => done(error, undefined as never));
    return undefined;
  }
  override getName(options?: RequestOptions & { via?: Via }): string { const { via } = options!; return via!.kind === "computer" ? `${via!.port}/${via!.family ?? ""}` : `${via!.name}/${via!.port}`; }
  override keepSocketAlive(socket: Duplex): boolean {
    this.idle.set(socket, setTimeout(() => socket.destroy(), IDLE_MS));
    return true;
  }
  override reuseSocket(socket: Duplex, request: ClientRequest): void { clearTimeout(this.idle.get(socket)); super.reuseSocket(socket, request); }
  private readonly idle = new WeakMap<Duplex, ReturnType<typeof setTimeout>>();
}

const leads = (routes: PageRoutes, target: PageTarget): Promise<Duplex> => target.kind === "computer" ? routes.computer(target.port, target.family) : (routes.public ?? connectPublic)(target.name, target.port);
const digest = (text: string) => createHash("sha256").update(text).digest();
const headers = (raw: readonly string[]) => {
  // It may name more of its own.
  const own = new Set(raw.flatMap((name, at) => at % 2 === 0 && name.toLowerCase() === "connection" ? raw[at + 1]!.toLowerCase().split(",").map(one => one.trim()) : []));
  return raw.flatMap((name, at) => at % 2 === 0 && !HOP.has(name.toLowerCase()) && !own.has(name.toLowerCase()) ? [name, raw[at + 1]!] : []);
};

export async function openPageProxy(routes: PageRoutes): Promise<PageProxy> {
  const username = "zeros", password = randomBytes(32).toString("base64url"), probe = `http://${randomBytes(16).toString("hex")}.invalid/`;
  const right = digest("Basic " + Buffer.from(`${username}:${password}`).toString("base64"));
  const allowed = (request: IncomingMessage) => timingSafeEqual(digest(request.headers["proxy-authorization"] ?? ""), right);
  const connections = new Connections(routes), tunnels = new Set<Duplex>();
  const tell = (target: PageTarget | null, error: unknown) => {
    const why = error instanceof PageRefused ? error : new PageRefused("failed");
    routes.refused?.(target?.kind === "computer" ? target.port : null, why);
  };

  const server = createServer({ maxHeaderSize: HEAD, requestTimeout: 0, keepAliveTimeout: 120_000 }, (request, response) => {
    if (!allowed(request)) return void response.writeHead(407, { "proxy-authenticate": 'Basic realm="Zeros"', "content-length": 0 }).end();
    if (request.url === probe) return void response.writeHead(204).end();
    const [, host = "", path = ""] = /^http:\/\/([^/?#@]+)(.*)$/i.exec(request.url ?? "") ?? [], target = split(host, 80);
    if (!target) { tell(null, new PageRefused("address")); return void response.writeHead(403, { "content-length": 0 }).end(); }
    pass(request, response, { ...target, host }, path.startsWith("/") ? path : `/${path}`);
  });

  function pass(request: IncomingMessage, response: ServerResponse, via: Via, path: string, again = false): void {
    // Without a length and unless it says so, a request has no body.
    const bare = request.headers["content-length"] === undefined && request.headers["transfer-encoding"] === undefined;
    const onward = ask({ agent: connections, via, method: request.method, path, maxHeaderSize: HEAD, headers: ["Host", via.host, ...headers(request.rawHeaders)] } as RequestOptions);
    let answered = false;
    const gone = () => { onward.destroy(); };
    response.once("close", gone);
    onward.on("response", answer => {
      answered = true;
      response.writeHead(answer.statusCode!, answer.statusMessage, headers(answer.rawHeaders));
      // A page that streams hears each piece at once.
      response.flushHeaders();
      answer.on("error", () => {}).once("close", () => { if (!answer.complete) response.destroy(); });
      answer.pipe(response);
    });
    onward.on("error", error => {
      if (response.destroyed) return;
      response.off("close", gone);
      if (answered || response.headersSent) return void response.destroy();
      // The server ended it while it was idle, and hears this request for the first time.
      if (onward.reusedSocket && bare && !again && REPEATS.has(request.method!) && !isRight(error)) return pass(request, response, via, path, true);
      tell(via, error);
      response.writeHead(502, { "content-length": 0 }).end();
    });
    if (bare) onward.end(); else request.on("error", () => onward.destroy()).pipe(onward);
  }

  server.on("connect", (request: IncomingMessage, client: Duplex, head: Buffer) => {
    client.on("error", () => client.destroy());
    const no = (status: string) => client.end(`HTTP/1.1 ${status}\r\nContent-Length: 0\r\n\r\n`);
    if (!allowed(request)) return no('407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="Zeros"\r\nConnection: close');
    const target = split(request.url ?? "", null);
    if (!target) { tell(null, new PageRefused("address")); return no("403 Forbidden"); }
    void (async () => {
      const there = await leads(routes, target);
      if (target.kind === "computer") await stands(there as PageConnection);
      if (client.destroyed) return void there.destroy();
      tunnels.add(client);
      client.once("close", () => { tunnels.delete(client); there.destroy(); });
      there.on("error", () => {}).once("close", () => client.destroy());
      client.write("HTTP/1.1 200 Connection established\r\n\r\n");
      if (head.length) there.write(head);
      client.pipe(there).pipe(client);
    })().catch(error => { tell(target, error); no("502 Bad Gateway"); });
  });
  server.on("clientError", (_, socket) => socket.destroy());

  await new Promise<void>((done, fail) => { server.on("error", fail).listen(0, "127.0.0.1", done); });
  return {
    port: (server.address() as AddressInfo).port, username, password, probe,
    close: () => new Promise(done => {
      server.close(() => done());
      connections.destroy();
      for (const client of tunnels) client.destroy();
      server.closeAllConnections();
    }),
  };
}

/** `host:port`, with an IPv6 address in brackets. */
function split(authority: string, usual: number | null): PageTarget | null {
  const [, host, port] = /^(\[[^\]]+\]|[^:[\]]+)(?::(\d{1,5}))?$/.exec(authority) ?? [];
  return host && (port || usual) ? pageTarget(host, Number(port ?? usual)) : null;
}
/** The computer said no. That isn't a connection which broke. */
const isRight = (error: unknown) => error instanceof PageRefused && error.reason !== "server" && error.reason !== "made-room";
const stands = (connection: PageConnection) => new Promise<void>((done, fail) => {
  if (connection.opened) return done();
  if (connection.destroyed) return fail(connection.errored ?? new PageRefused("failed"));
  connection.once("error", fail).once("connect", () => { connection.off("error", fail); done(); });
});
