import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { join } from "node:path";

export async function startGitFixture(parent: string) {
  const bare = join(parent, "published.git");
  const git = (...args: string[]) => execFileSync("git", args, {
    cwd: parent, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    env: { PATH: process.env.PATH, HOME: parent, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  }).trim();
  git("init", "--bare", bare);
  git("--git-dir", bare, "config", "http.receivepack", "true");
  const calls: string[] = [];
  let drop = false;
  const reads: number[] = [];
  let refuseFor = 0;
  const server = createServer((req, res) => {
    const url = new URL(req.url!, "http://127.0.0.1");
    if (!/^\/published\.git\/(info\/refs|git-receive-pack|git-upload-pack)$/.test(url.pathname) ||
        req.headers.authorization) return void res.writeHead(403).end();
    calls.push(url.pathname);
    if (url.searchParams.get("service") === "git-upload-pack") {
      reads.push(performance.now());
      if (reads.at(-1)! - reads[0]! < refuseFor)
        return void res.writeHead(401, { "WWW-Authenticate": "Basic" }).end();
    }
    const child = spawn("git", ["http-backend"], {
      cwd: parent,
      env: { PATH: process.env.PATH, HOME: parent, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_PROJECT_ROOT: parent, GIT_HTTP_EXPORT_ALL: "1", PATH_INFO: url.pathname,
        CONTENT_TYPE: req.headers["content-type"], CONTENT_LENGTH: req.headers["content-length"],
        QUERY_STRING: url.search.slice(1), REQUEST_METHOD: req.method, REMOTE_ADDR: "127.0.0.1" },
    });
    const chunks: Buffer[] = [];
    child.stdout.on("data", chunk => chunks.push(chunk));
    child.stderr.resume();
    child.stdin.on("error", () => {});
    req.pipe(child.stdin);
    child.once("close", code => {
      if (drop && url.pathname === "/published.git/git-receive-pack") {
        drop = false;
        res.destroy();
        return;
      }
      const bytes = Buffer.concat(chunks);
      const split = bytes.indexOf("\r\n\r\n");
      if (code || split < 0) return void res.writeHead(500).end();
      for (const header of bytes.subarray(0, split).toString().split("\r\n")) {
        const [key, ...value] = header.split(":");
        if (key === "Status") res.statusCode = Number.parseInt(value.join(":"), 10);
        else res.setHeader(key!, value.join(":").trim());
      }
      res.end(bytes.subarray(split + 4));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing listener");
  return { reads, refuseReadsFor(ms: number) { refuseFor = ms; }, dropPushReply: () => { drop = true; }, calls, port: address.port, bare, git, close: () => new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  }) };
}
