import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { createReadStream, existsSync, mkdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { once } from "node:events";

export const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../..");
const git = (cwd, args, env) => execFileSync("git", args, { cwd, env, timeout: 120000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

export function revisions(candidate) {
  if (!/^[0-9a-f]{9,40}$/.test(candidate)) throw new Error("Pass a C commit");
  const resolveCommit = id => git(root, ["rev-parse", "--verify", id + "^{commit}"]);
  const beforeA = resolveCommit("e9be90df6bb6559b4e276cd36b4ddd9e48c5e469");
  const A = resolveCommit("65352d182807f166220786701e8e3f91d7808309");
  const C = resolveCommit(candidate);
  if (C === A || !C.startsWith(candidate)) throw new Error("Wrong candidate");
  git(root, ["merge-base", "--is-ancestor", A, C]);
  return { beforeA, A, C };
}

// Only executable locations are inherited. In particular, no provider, SSH, hosted login or remote-host settings.
export function environment(home) {
  const tmp = join(home, "tmp");
  mkdirSync(tmp, { recursive: true, mode: 0o700 });
  return {
    HOME: home, CFFIXED_USER_HOME: home, TMPDIR: tmp, PATH: process.env.PATH,
    SHELL: "/bin/bash", LANG: "en_US.UTF-8", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0", ZEROS_ISOLATE: "1", ZEROS_NO_ENGINE_HMR: "1", ZEROS_NO_MAIN_HMR: "1",
  };
}

export function makeRepository(folder, home) {
  const env = { ...environment(home), GIT_AUTHOR_DATE: "2025-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2025-01-01T00:00:00Z" };
  mkdirSync(folder, { mode: 0o700 });
  git(folder, ["init", "-q", "-b", "main"], env);
  writeFileSync(join(folder, "README.md"), "# Local speed fixture\n");
  git(folder, ["add", "README.md"], env);
  git(folder, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Notes"], env);
}

// Keep build output and app diagnostics out of the one-line report.
export async function execute(command, args, cwd, env, signal, timeout = 120000) {
  signal?.throwIfAborted();
  const child = spawn(command, args, { cwd, env, stdio: "ignore", detached: true });
  let force;
  const stop = () => {
    if (child.pid && child.exitCode === null) {
      try { process.kill(-child.pid, "SIGTERM"); } catch { return; }
      force ??= setTimeout(() => {
        try { process.kill(-child.pid, "SIGKILL"); } catch { /* exited */ }
      }, 5000);
    }
  };
  signal?.addEventListener("abort", stop, { once: true });
  const timer = setTimeout(stop, timeout);
  try {
    const [code] = await once(child, "close");
    if (code !== 0) throw new Error("Subprocess failed");
  } finally {
    clearTimeout(timer);
    clearTimeout(force);
    signal?.removeEventListener("abort", stop);
  }
}

export async function build(label, sha, session, setStage, signal) {
  const cwd = join(session, label), home = join(session, "build-home");
  mkdirSync(cwd, { mode: 0o700 });
  const archive = join(session, "source.tar");
  setStage("export");
  git(root, ["archive", "--format=tar", "--output=" + archive, sha]);
  const env = environment(home);
  await execute("/usr/bin/tar", ["-xf", archive], cwd, env, signal);
  rmSync(archive);
  setStage("install");
  await execute("pnpm", ["install", "--frozen-lockfile"], cwd, { ...env, CI: "1" }, signal, 1800000);
  const require = createRequire(join(cwd, "package.json"));
  const load = name => import(pathToFileURL(join(cwd, "scripts", name)).href);
  const { checkoutIdentity, localEnvironment, pickLocalPorts } = await load("electron-local.mjs");
  const identity = checkoutIdentity(cwd);
  const ports = await pickLocalPorts(identity.slug);
  const local = from => localEnvironment({ identity, ...ports, environment: from });
  const buildEnv = local(env);
  setStage("compile");
  await execute("pnpm", ["electron:dev:prep"], cwd, buildEnv, signal, 1800000);
  await execute("pnpm", ["build:ui"], cwd, buildEnv, signal, 1200000);
  setStage("isolation");
  await execute(process.execPath, ["scripts/verify-transcript-paint-profile-isolation.mjs"], cwd, env, signal);
  const bundle = require("./scripts/dev-electron-bundle.cjs");
  const paths = bundle.localInstanceBundlePaths({ ...identity, home, layout: "v2" });
  if (![paths.bundlePath, paths.legacyBundleRoot].every(p => p.startsWith(home + sep))) throw new Error("Bundle outside fixture");
  const { binPath } = bundle.prepareLocalInstanceBundle({ ...identity, paths });
  if (!binPath || !realpathSync(binPath).startsWith(home + sep)) throw new Error("Missing Local bundle");
  setStage("history");
  const info = JSON.parse(execFileSync("bun", [join(here, "history.mjs"), join(session, "schemas"), join(session, "notes")],
    { cwd, env: buildEnv, timeout: 60000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
  if (!/^[0-9a-f]{64}$/.test(info.hash) || !Number.isInteger(info.schema)) throw new Error("Bad schema");
  return { info, binPath };
}

export async function prepared(label, session, { info, binPath }) {
  const cwd = join(session, label);
  const template = join(session, "schemas", info.hash + ".db");
  if (!/^[0-9a-f]{64}$/.test(info.hash) || !Number.isInteger(info.schema) || realpathSync(template) !== template ||
      realpathSync(cwd) !== cwd || !realpathSync(binPath).startsWith(join(session, "build-home") + sep))
    throw new Error("Wrong build");
  const require = createRequire(join(cwd, "package.json"));
  const load = name => import(pathToFileURL(join(cwd, "scripts", name)).href);
  const { checkoutIdentity, localEnvironment, pickLocalPorts } = await load("electron-local.mjs");
  const identity = checkoutIdentity(cwd);
  const ports = await pickLocalPorts(identity.slug);
  const local = from => localEnvironment({ identity, ...ports, environment: from });
  // Playwright must be loaded from just one checkout per process.
  const driver = label === "C" ? { measureSwitch: (await load("benchmark-local-transcript-paint.mjs")).measureSwitch,
    electron: require("@playwright/test")._electron } : null;
  return { cwd, local, binPath, info, driver, template };
}

const mime = { ".js": "text/javascript", ".mjs": "text/javascript", ".html": "text/html", ".css": "text/css",
  ".woff2": "font/woff2", ".svg": "image/svg+xml", ".wasm": "application/wasm", ".json": "application/json",
  ".png": "image/png", ".webp": "image/webp" };

// Local's native shell loads a loopback URL. Serve only this revision's production assets, never a development server.
export async function assets(cwd, port = 0) {
  const dist = realpathSync(join(cwd, "dist"));
  const server = createServer((request, response) => {
    try {
      const path = decodeURIComponent(new URL(request.url, "http://127.0.0.1").pathname);
      if (path === "/seed") return response.writeHead(200, { "content-type": "text/html" }).end("<!doctype html>");
      const file = realpathSync(join(dist, path === "/" ? "index.html" : path));
      if (!file.startsWith(dist + sep) || !statSync(file).isFile()) throw new Error("Not an asset");
      response.writeHead(200, { "content-type": mime[extname(file)] ?? "application/octet-stream" });
      createReadStream(file).on("error", () => response.destroy()).pipe(response);
    } catch { response.writeHead(404).end(); }
  });
  if (!existsSync(join(dist, "index.html"))) throw new Error("Missing production renderer");
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return { origin: "http://127.0.0.1:" + server.address().port,
    async close() {
      const done = new Promise(resolve => server.close(resolve));
      server.closeAllConnections();
      await done;
    } };
}
