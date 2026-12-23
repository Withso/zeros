// A mirror's service across a sign-in that ends, on Linux or macOS: the built
// `zeros` command in this account's real home, the platform's own service
// manager, and Zeros' own routes over a test PostgreSQL. Imitated: the sign-in
// provider (WorkOS), whose sign-ins last three minutes, and the workspace's
// machine, which holds one file.
//
//   ZEROS_TEST_MIRROR_LIVE=1 TEST_DATABASE_URL=postgres://… npx vitest run --config vitest.config.ts
//     apps/desktop/electron/remote-hosts/__tests__/mirror-live.test.ts
//
// Everything a test does here a person can type. It refuses a home where
// Zeros' command was used before, removes only what it made, and leaves the
// database it was given filled: use an empty one of its own.
import { execFileSync, spawn as start } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { createLocalJWKSet, type JSONWebKeySet } from "jose";
import { spawn } from "node-pty";
import { expect, it, onTestFinished } from "vitest";
import { WebSocketServer } from "ws";
import { SYNC_BRIDGE_PATH, SYNC_BRIDGE_PROTOCOL } from "@zeros/protocol/workspace-sync";
import { PREVIEW_DESKTOP_CLIENT_ID, PREVIEW_WEB_CLIENT_ID } from "../../dev-workos-auth-policy";
import { deviceSignIn } from "./fixtures/device-sign-in";
import { pause } from "./relay-journey-handover";

const LEASE = "zd-1/0123456789ab", DATABASE = process.env.TEST_DATABASE_URL, SECONDS = 1000, MINUTES = 60 * SECONDS;
const linux = process.platform === "linux";
type Pool = { query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>; end(): Promise<void> };
type App = { use(path: string, handler: (c: Context, next: () => Promise<void>) => Promise<unknown>): void; route(path: string, routes: unknown): void;
  onError(handler: (error: Error & { status?: number; code?: string }, c: Context) => unknown): void; request(path: string, init: object): Response | Promise<Response> };
type Context = { req: { header(name: string): string | undefined; method: string; path: string }; set(key: string, value: unknown): void; json(body: unknown, status?: number): Response };
interface Fixture { owner: { id: string; email: string; identity: { subject: string } }; workspaceId: string; cp: { routes: { cliMirrors?: boolean } }; hello(): unknown; close(): Promise<void> }
type Authenticated = { user: unknown } | { status: number; body: object };
const load = createRequire(resolve("apps/control-plane/package.json"));
// Compiled with the control plane's own settings, never with the desktop's.
const server = <T>(file: string) => import(pathToFileURL(resolve("apps/control-plane/src", file)).href) as Promise<T>;

it.runIf((linux || process.platform === "darwin") && process.env.ZEROS_TEST_MIRROR_LIVE === "1" && !!DATABASE)("goes on with a mirror's service after a new sign-in, and not after a sign-out", async ({ signal: cancelled }) => {
  const home = realpathSync(homedir()), vault = join(home, ".zeros-cli-dev"), services = join(home, ...linux ? [".config", "systemd", "user"] : ["Library", "LaunchAgents"]);
  const installed = () => existsSync(services) ? readdirSync(services).filter(name => /zeros/i.test(name)) : [];
  const used = [vault, join(home, ".local-zeros")].filter(path => lstatSync(path, { throwIfNoEntry: false }));
  if (used.length || installed().length) throw new Error("Zeros' command was used in this home before. Use an account of its own.");
  let late = AbortSignal.any([cancelled, AbortSignal.timeout(9 * MINUTES)]);
  const say = (line: string) => console.error(`[mirror-live] ${line}`);

  const work = mkdtempSync(join(home, "mirror-live-")), pkg = join(work, "zeros"), folder = join(work, "mirror");
  onTestFinished(() => rmSync(work, { recursive: true, force: true }));
  say("build zeros");
  execFileSync(process.execPath, ["scripts/build-internal-host.mjs", pkg], { stdio: "ignore", timeout: 5 * MINUTES });

  // Zeros: its own routes and sign-in check, and the person's organization and running workspace.
  const { Pool } = load("pg") as { Pool: new (options: object) => Pool };
  const pool = new Pool({ connectionString: DATABASE, max: 8 });
  onTestFinished(() => pool.end());
  const { syncFixture } = await server<{ syncFixture(pool: Pool, options: object): Promise<Fixture> }>("cloud/workspace-sync/test-fixture.ts");
  const { createRequestAuthenticator } = await server<{ createRequestAuthenticator(config: object, pool: Pool, a: undefined, b: undefined, keys: unknown): (request: object) => Promise<Authenticated> }>("auth.ts");
  const { createCloudV2Routes } = await server<{ createCloudV2Routes(deps: object): unknown }>("cloud/routes.ts");
  const { createRoutes } = await server<{ createRoutes(pool: Pool): unknown }>("routes.ts");
  const { createAccountSessionRoutes } = await server<{ createAccountSessionRoutes(pool: Pool, provider: undefined, preview: true): unknown }>("account-sessions.ts");
  const { ingestWorkOSManagementEvent } = await server<{ ingestWorkOSManagementEvent(pool: Pool, event: object, source: string): Promise<{ status: string }> }>("workos-sync-events.ts");
  const f = await syncFixture(pool, { preview: true });
  onTestFinished(() => f.close());
  let endsAt = 0;
  const signIns = deviceSignIn<"owner">(async () => {
    const sessionId = "session_" + randomUUID(), now = new Date().toISOString();
    endsAt = Date.now() + 3 * MINUTES;
    // As WorkOS tells Zeros about each new sign-in, with its end.
    expect(await ingestWorkOSManagementEvent(pool, { id: "event_" + randomUUID(), event: "session.created", createdAt: now,
      data: { id: sessionId, userId: f.owner.identity.subject, updatedAt: now, expiresAt: new Date(endsAt).toISOString() } }, "webhook")).toEqual({ status: "applied" });
    return { subject: f.owner.identity.subject, email: f.owner.email, sessionId, endsAt };
  }, 90);
  const keys = await (await signIns.answer(`/workos/sso/jwks/${PREVIEW_WEB_CLIENT_ID}`, ""))!.json() as JSONWebKeySet;
  const authenticate = createRequestAuthenticator({ auth: { issuer: `https://api.workos.com/user_management/${PREVIEW_WEB_CLIENT_ID}`, audience: "https://dev-api.zeros.build",
    webClientId: PREVIEW_WEB_CLIENT_ID, desktopClientId: PREVIEW_DESKTOP_CLIENT_ID } }, pool, undefined, undefined, createLocalJWKSet(keys));
  const app = new (load("hono") as { Hono: new () => App }).Hono();
  app.onError((error, c) => c.json({ error: { code: error.code ?? "internal" } }, error.status ?? 500));
  app.use("*", async (c, next) => {
    const found = await authenticate({ authorization: c.req.header("authorization"), method: c.req.method, path: c.req.path });
    if ("status" in found) return c.json(found.body, found.status);
    c.set("user", found.user);
    return next();
  });
  for (const routes of [createRoutes(pool), createAccountSessionRoutes(pool, undefined, true), createCloudV2Routes(f.cp.routes)]) app.route("/", routes);

  const at = `/preview/p/${LEASE}`;
  const zeros = createServer((request, response) => void (async () => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString();
    const headers = Object.entries(request.headers).filter(([key, value]) => typeof value === "string" && !["host", "connection", "content-length", "transfer-encoding"].includes(key));
    const reply = await signIns.answer(request.url!, body) ?? await app.request(request.url!.slice(at.length), { method: request.method!, headers: Object.fromEntries(headers), ...(body && { body }) });
    response.writeHead(reply.status, Object.fromEntries(reply.headers));
    if (reply.body) Readable.fromWeb(reply.body as never).on("error", () => response.destroy()).pipe(response); else response.end();
  })().catch(() => { if (!response.headersSent) response.writeHead(500); response.end(); }));
  // The workspace's machine: one file, whatever `text` says now.
  let text = "one";
  const machine = new WebSocketServer({ server: zeros, path: SYNC_BRIDGE_PATH, handleProtocols: offered => offered.has(SYNC_BRIDGE_PROTOCOL) && SYNC_BRIDGE_PROTOCOL });
  machine.on("connection", socket => socket.on("message", raw => {
    const { id, op } = JSON.parse(String(raw)) as { id?: string; op?: string }, bytes = Buffer.from(text);
    if (!id) return;
    const result = op === "sync.snapshot" ? { full: [{ path: "note.txt", size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), mode: 420, mtimeMs: 1 }], seq: 1, epoch: randomUUID() }
      : { bytes: bytes.length, base64: bytes.toString("base64") };
    socket.send(JSON.stringify({ type: "WORKSPACE_RESPONSE", requestId: id, source: "engine", result }));
  }));
  zeros.listen(0, "127.0.0.1");
  await once(zeros, "listening");
  onTestFinished(() => { for (const socket of machine.clients) socket.terminate(); zeros.closeAllConnections(); zeros.close(); });

  // The command as it is built, with Zeros, WorkOS and the machine at this address; the service starts the same file.
  const launcher = join(pkg, "zeros.cjs"), { port } = zeros.address() as AddressInfo;
  writeFileSync(launcher, `const real = fetch, tls = require("node:tls"), dial = tls.connect;
globalThis.fetch = (input, init) => {
  const url = new URL(input), to = { "https://api.workos.com": "/workos", "https://dev-api.zeros.build": "/preview" }[url.origin];
  if (!to) throw Error("Unexpected address");
  return real("http://127.0.0.1:${port}" + to + url.pathname + url.search, init);
};
tls.connect = (options, ...rest) => options?.host === "worker.example.test" ? require("node:net").connect(${port}, "127.0.0.1") : dial(options, ...rest);
` + readFileSync(launcher, "utf8").replace(/^#!.*\n/, ""));

  const phrase = randomBytes(24).toString("hex"), open = new Set<ReturnType<typeof spawn>>();
  /** One command in a terminal of its own. Its last words name no address or code. */
  function terminal(...args: string[]) {
    const child = spawn(process.execPath, ["--no-global-search-paths", launcher, ...args], { cwd: work, env: process.env as Record<string, string>, cols: 4000 });
    open.add(child);
    let log = "", code: number | undefined;
    child.onData(chunk => { log += chunk; });
    child.onExit(({ exitCode }) => { open.delete(child); code = exitCode; });
    const shown = () => stripVTControlCharacters(log), told = () => shown().replace(/https:\S+|[A-Z0-9]{4}-[A-Z0-9]{4}/g, "…").trim().slice(-600);
    return {
      shown, type: (line: string) => child.write(line + "\r"), interrupt: () => child.write("\u0003"),
      async says(words: RegExp) {
        for (;; await pause(100, late)) {
          const found = words.exec(shown());
          if (found) return found;
          if (code !== undefined) throw new Error(`zeros ${args[0]} ended: ${told()}`);
        }
      },
      async ended(expected = 0) {
        while (code === undefined) await pause(100, late);
        if (code !== expected) throw new Error(`zeros ${args[0]} ended with ${code}: ${told()}`);
        return shown();
      },
    };
  }
  // Ctrl-C or a crash ends this process before its own clean-up. This one waits for its end, and cleans up if the folder is still there.
  start("/bin/sh", ["-c", `while kill -0 "$1" 2>/dev/null; do sleep 1; done
[ -d "$2" ] || exit 0
"$3" "$2/zeros/zeros.cjs" mirror service disable --cloud "$4" --folder "$2/mirror"
"$3" "$2/zeros/zeros.cjs" login unlock-key remove --preview "$5" --without-phrase
rm -rf "$2" "$6"`, "sh", String(process.pid), work, process.execPath, f.workspaceId, LEASE, vault], { detached: true, stdio: "ignore" }).unref();

  const preview = ["--preview", LEASE], cloud = ["--cloud", f.workspaceId], mirror = [...cloud, "--folder", folder];
  const service = (verb: string, ...more: string[]) => terminal("mirror", "service", verb, ...mirror, ...more);
  const status = async (words: RegExp, ms = 2 * MINUTES) => {
    const signal = AbortSignal.any([late, AbortSignal.timeout(ms)]);
    for (let shown = ""; ; await pause(2 * SECONDS, signal).catch(() => { throw new Error(`The service didn't say ${words}: ${shown}`); })) {
      const asked = service("status");
      await asked.says(/^Mirror service: .*\.\s/m);
      while (open.size) await pause(100, late);
      shown = asked.shown();
      if (words.test(shown)) return shown;
    }
  };
  const copied = async (expected: string) => { while (readFileSync(join(folder, "note.txt"), "utf8") !== expected) await pause(200, AbortSignal.any([late, AbortSignal.timeout(MINUTES)])); };
  const login = async () => {
    const asked = terminal("login", ...preview);
    await asked.says(/Choose a CLI unlock phrase/);
    asked.type(phrase);
    await asked.says(/Confirm the phrase/);
    asked.type(phrase);
    signIns.approve((await asked.says(/enter ([A-Z0-9]{4}-[A-Z0-9]{4})\./))[1]!, "owner");
    await asked.ended();
    signedIn = true;
  };
  const withPhrase = async (...args: string[]) => {
    const asked = terminal(...args);
    await asked.says(/CLI unlock phrase/);
    asked.type(phrase);
    return asked.ended();
  };
  let signedIn = false, enabled = false;
  onTestFinished(async () => {
    say("clean up");
    late = AbortSignal.timeout(90 * SECONDS);
    for (const child of open) child.kill();
    if (enabled) await service("disable").ended().catch(error => say(String(error)));
    if (signedIn) await withPhrase("logout", ...preview).catch(error => say(String(error)));
    rmSync(vault, { recursive: true, force: true });
    if (installed().length) throw new Error("A service of this run is still there.");
  }, 2 * MINUTES);

  say("sign in, connect the folder once, enable its service");
  await login();
  await withPhrase("login", "unlock-key", "store", ...preview);
  const first = terminal("connect", ...cloud, ...preview, "--folder", folder, "--service");
  await first.says(/CLI unlock phrase/);
  first.type(phrase);
  await first.says(/Cloud mirror connected\./);
  first.interrupt();
  await first.ended();
  enabled = true;
  await service("enable", ...preview).ended();
  await status(/, connected\./);
  text = "two";
  await copied("two");

  say("wait for the end of the sign-in");
  expect(await status(/Stopped at /, endsAt - Date.now() + 2 * MINUTES)).toContain("This computer's sign-in ran out. Run zeros login");
  expect(Date.now()).toBeGreaterThan(endsAt - MINUTES);
  text = "three";

  say("sign in again and start the service");
  await login();
  await service("start").ended();
  await status(/, connected\./);
  await copied("three");
  expect(readdirSync(work).sort()).toEqual(["mirror", "zeros"]);

  say("sign out and start the service");
  await withPhrase("logout", ...preview);
  signedIn = false;
  await status(/Stopped at /);
  text = "four";
  await service("start").ended();
  const stopped = await status(/not running, not connected\.[^]*Stopped at /);
  say(stopped.slice(stopped.indexOf("Stopped at ")).trim().replaceAll(work, "…"));
  expect(readFileSync(join(folder, "note.txt"), "utf8")).toBe("three");
}, 10 * MINUTES);
