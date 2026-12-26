import { execFileSync, spawn } from "node:child_process";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as path from "node:path";

export interface GitServer {
  url: string;
  requests: string[];
  /** Holds each object transfer open, unanswered, until released. `held` settles once one waits. */
  hold(): { held: Promise<void>; release(): void };
  /** From now on each answer says nothing more after its first `bytes`, and stays open. */
  stall(bytes: number): void;
  close(): Promise<void>;
}

/** Git's own smart HTTP over loopback, with an optional login or a redirect in front of it. */
export async function gitServer(root: string, options: {
  login?: { user: string; password: string }; redirect?: string;
  /** As GitLab does: an address without `.git` redirects to the one with it. */
  addsGit?: true;
} = {}): Promise<GitServer> {
  const backend = path.join(execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(), "git-http-backend" + (process.platform === "win32" ? ".exe" : ""));
  const requests: string[] = [];
  let gate: Promise<void> | null = null;
  let enter: (() => void) | null = null, most = Infinity;
  const server = http.createServer((request, response) => {
    const url = new URL(request.url!, "http://host");
    requests.push(`${request.method} ${url.pathname}`);
    if (options.redirect) {
      response.writeHead(302, { Location: options.redirect + request.url });
      response.end();
      return;
    }
    const bare = /^((?:\/(?!info\/|git-)[^/]+)+?)(?<!\.git)(\/(?:info\/refs|git-upload-pack))$/.exec(url.pathname);
    if (options.addsGit && bare) {
      response.writeHead(301, { Location: `http://${request.headers.host}${bare[1]}.git${bare[2]}${url.search}` });
      response.end();
      return;
    }
    const expected = options.login && "Basic " + Buffer.from(`${options.login.user}:${options.login.password}`).toString("base64");
    if (expected && request.headers.authorization !== expected) {
      response.writeHead(401, { "WWW-Authenticate": 'Basic realm="fixture"' });
      response.end();
      return;
    }
    const serve = () => {
      const child = spawn(backend, [], { env: {
        PATH: process.env.PATH, GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: "1", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
        PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1), REQUEST_METHOD: request.method, CONTENT_TYPE: request.headers["content-type"] ?? "",
        HTTP_CONTENT_ENCODING: request.headers["content-encoding"] as string ?? "", GIT_PROTOCOL: request.headers["git-protocol"] as string ?? "", REMOTE_ADDR: "127.0.0.1",
      } });
      child.stdin.on("error", () => undefined);
      // Whoever asked can be gone. This one would wait for ever then, and hold its folder on Windows.
      const end = () => void child.kill();
      if (request.socket.destroyed) end(); else response.once("close", end);
      request.pipe(child.stdin);
      let head = Buffer.alloc(0), started = false, said = 0;
      const say = (chunk: Buffer) => { if (said < most) response.write(chunk.subarray(0, most - said)); said += chunk.length; };
      child.stdout.on("data", (chunk: Buffer) => {
        if (started) { say(chunk); return; }
        head = Buffer.concat([head, chunk]);
        const end = head.indexOf("\r\n\r\n");
        if (end < 0) return;
        started = true;
        const headers = Object.fromEntries(head.subarray(0, end).toString().split("\r\n").map(line => line.split(/:\s*/, 2) as [string, string]));
        const status = Number((headers.Status ?? "200").slice(0, 3));
        delete headers.Status;
        response.writeHead(status, headers);
        say(head.subarray(end + 4));
      });
      child.on("close", () => { if (said <= most) response.end(); });
    };
    if (gate && url.pathname.endsWith("/git-upload-pack")) {
      enter?.();
      void gate.then(serve);
    } else serve();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    hold() {
      let release!: () => void;
      gate = new Promise(resolve => { release = () => { gate = null; resolve(); }; });
      return { held: new Promise(resolve => { enter = resolve; }), release };
    },
    stall(bytes) { most = bytes; },
    async close() {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}
