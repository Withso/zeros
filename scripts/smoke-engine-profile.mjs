// Linux only. The fixture must never write to a developer's login Keychain.
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as wait } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import Database from "better-sqlite3";
import { WebSocket } from "ws";
import { readRegularFile } from "./exclusive-file-lock.mjs";

if (process.platform !== "linux") throw new Error("Use a disposable Linux test profile.");
const bun = process.argv[2] === "--bun";
const binary = process.argv[2] === "--binary";
const runtime = bun || binary ? resolve(process.argv[3]) : process.execPath;
const entry = resolve(bun ? "apps/desktop/src/cli.ts" : "dist-engine/cli.js");
let earlier;
const root = mkdtempSync("/tmp/zp-");
const dir = name => join(root, name);
const repo = dir("repo");
const lock = dir("data/engine-owner.lock");
const children = new Set();
const sockets = new Set();
const env = {
  HOME: dir("home"), TMPDIR: dir("tmp"), LANG: "C.UTF-8", CI: "true", SHELL: "/bin/bash",
  ZEROS_PTY_HOST_RUNTIME: process.execPath,
  ZEROS_PTY_HOST_SCRIPT: resolve("apps/desktop/src/engine/pty/pty-host.cjs"),
  PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(":"),
  ZEROS_DATA_DIR: dir("data"), ZEROS_USER_SETTINGS_DIR: dir("settings"),
  ZEROS_WORKSPACES_DIR: dir("workspaces"), ZEROS_DEV: "1", ZEROS_CHANNEL: "dev",
  ZEROS_INSTANCE: createHash("sha256").update(repo).digest("hex").slice(0, 16), ZEROS_LOCAL_DEVELOPMENT: "1", ZEROS_REQUIRE_ACCOUNT: "0",
};

class FixtureError extends Error {}
function check(value, message) {
  if (!value) throw new FixtureError(message);
}
async function bounded(promise, message, ms = 20000) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, fail) => {
      timer = setTimeout(() => fail(new FixtureError(message)), ms);
    })]);
  } finally { clearTimeout(timer); }
}

function launch(command, extra = {}, project = repo) {
  const legacy = command === "serve";
  const pipe = legacy || command === "attach";
  const child = spawn(runtime, [
    ...(binary ? [] : [earlier ?? entry]), ...(legacy ? ["serve"] : ["engine", command, "--allow-user-file"]),
    "--root", project, "--port", env.ZEROS_ENGINE_BASE_PORT, "--port-span", "1",
  ], {
    env: { ...env, ...(pipe ? { ZEROS_CONTROL_FD: "3" } : {}), ...extra },
    cwd: repo, stdio: ["pipe", "pipe", "pipe", pipe ? "pipe" : "ignore"],
  });
  children.add(child);
  const exit = once(child, "exit").then(([code]) => { children.delete(child); return code; });
  const lines = createInterface({ input: child.stdout });
  child.stderr.resume();
  let instance, token, pid, running;
  const ready = new Promise(resolve => {
    const publish = () => {
      if (running && (!pipe || token)) resolve({ token, instance, pid });
    };
    lines.on("line", line => {
      if (legacy ? line.includes("Engine ready on port") : line === "Local profile service ready") running = true;
      publish();
    });
    if (pipe) createInterface({ input: child.stdio[3] }).on("line", line => {
      const msg = JSON.parse(line);
      if (msg.type === "engine.profileReady") {
        instance = msg.instance;
        pid = msg.ownerPid;
        running = true;
      }
      if (msg.type === "engine.localAuthority") token = msg.token;
      publish();
    });
  });
  return { child, exit, ready };
}

async function attach(legacy = false) {
  const proc = launch(legacy ? "serve" : "attach");
  proc.child.stdin.write(JSON.stringify({ type: "host.mcpVault", data: {} }) + "\n");
  const published = await bounded(Promise.race([proc.ready, proc.exit]), "attachment deadline");
  check(published?.token, "attachment exited early");
  const port = env.ZEROS_ENGINE_BASE_PORT;
  const health = await (await fetch("http://127.0.0.1:" + port + "/health", { signal: globalThis.AbortSignal.timeout(3000) })).json();
  check(health.status === "ok" && (legacy || health.instance === published.instance), "wrong health identity");
  const socket = new WebSocket("ws://127.0.0.1:" + port + "/ws?token=" + encodeURIComponent(published.token));
  sockets.add(socket);
  const pending = new Map();
  const send = fields => {
    const id = randomUUID();
    socket.send(JSON.stringify({ id, timestamp: Date.now(), source: "browser", ...fields }));
    return id;
  };
  const closed = new Promise(resolve => socket.once("close", resolve));
  await bounded(new Promise((resolve, reject) => {
    socket.on("error", () => reject(new Error("loopback admission failed")));
    socket.on("message", frame => {
      const msg = JSON.parse(frame);
      if (msg.type === "ENGINE_READY") {
        if (!msg.instanceId || msg.instanceId !== health.instance) {
          reject(new FixtureError("Local bridge did not identify the serving engine"));
          return;
        }
        send({ type: "CONNECTED", capabilities: [], protocolVersion: 3 });
        resolve();
      }
      pending.get(msg.requestId)?.(msg);
      pending.delete(msg.requestId);
    });
  }), "renderer deadline");
  async function request(op, params = {}) {
    const reply = new Promise(resolve => {
      pending.set(send({ type: "WORKSPACE_REQUEST", op, params }), resolve);
    });
    const msg = await bounded(reply, op + " deadline");
    if (msg.type === "WORKSPACE_ERROR") return { error: msg.code, message: msg.message };
    check(msg.type === "WORKSPACE_RESPONSE", op + " invalid response");
    return msg.result;
  }
  async function snapshot() {
    const { workspaces } = await request("workspace.list");
    const workspaceId = workspaces[0].id;
    const file = await request("file.read", { workspaceId, path: "file.txt" });
    const missing = await request("file.read", { workspaceId });
    const git = await request("git.status", { workspaceId, includeTracking: false });
    const { chats } = await request("chats.list");
    check(JSON.stringify(file).includes("fixture-content"), "file value");
    check(missing.message, "missing file error");
    check(!git.error, "Git status");
    return { workspaceId, file, missing, git, chats };
  }
  const terminal = sessionId => bounded(new Promise(resolve => {
    pending.set(send({ type: "PTY_CREATE", sessionId, cwd: repo, cols: 100, rows: 24 }), resolve);
  }), "terminal admission");
  return { ...proc, ...published, socket, closed, snapshot, request, terminal, send };
}

async function command(name, expected, ...args) {
  const result = await bounded(launch(name, ...args).exit, name + " deadline", 28000);
  check(result === expected, name + " unexpected outcome");
}
async function stop() {
  await command("stop", 0);
  check(!existsSync(lock), "writer not released");
}
async function detach(client, signal) {
  if (signal) client.child.kill(signal);
  else client.child.stdin.end();
  await bounded(Promise.all([client.exit, client.closed]), "renderer not retired");
}

async function eventually(probe, message) {
  for (let i = 0; i < 200; i++) {
    if (probe()) return;
    await wait(50);
  }
  throw new FixtureError(message);
}

let phase = "fixture";
try {
  for (const name of ["home", "tmp", "data", "repo", "settings", "workspaces", "other"]) mkdirSync(dir(name), { mode: 0o700 });
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  env.ZEROS_ENGINE_BASE_PORT = String(server.address().port);
  await new Promise(resolve => server.close(resolve));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo, env });
  writeFileSync(join(repo, "file.txt"), "fixture-content");
  await command("start", 1, { ZEROS_LOCAL_DEVELOPMENT: "0" });
  check(!existsSync(lock) && !existsSync(dir("data/zeros.db")), "gate touched profile");
  phase = "incompatible schema";
  const newer = dir("incompatible");
  mkdirSync(newer, { mode: 0o700 });
  const db = new Database(join(newer, "zeros.db"));
  db.exec("CREATE TABLE schema_migrations(version INTEGER); INSERT INTO schema_migrations VALUES(99999)");
  db.close();
  await command("start", 1, { ZEROS_DATA_DIR: newer });
  check(!existsSync(join(newer, "engine-service")), "registration preceded schema admission");

  phase = "CLI-first race";
  const owners = [launch("start"), launch("start")];
  const owner = await bounded(Promise.race(owners.map(proc => proc.ready.then(() => proc))), "neither writer started");
  const loser = owners.find(proc => proc !== owner);
  check(await bounded(loser.exit, "two live writers") === 1, "two winners");
  await command("status", 0);
  await command("status", 1, {}, dir("other"));
  await command("serve", 1, {}, dir("other"));

  phase = "attachment";
  const first = await attach();
  check(first.pid === owner.child.pid, "controller attached elsewhere");
  await command("attach", 1);
  const chat = { id: "acknowledged", folder: repo, title: "kept", createdAt: 101, updatedAt: 102 };
  check((await first.request("chats.upsert", { chat })).ok, "no mutation receipt");
  const snapshot = await first.snapshot();
  check(snapshot.chats.some(row => row.id === chat.id), "missing acknowledged chat");
  phase = "live terminal";
  const sessionId = randomUUID();
  const created = await first.terminal(sessionId);
  check(created.type === "PTY_CREATED" && !created.reattached, "fresh shell");
  first.send({ type: "PTY_WRITE", sessionId,
    data: `echo $$ > ${dir("pid")}; while [ ! -f ${dir("continue")} ]; do sleep 0.05; done; printf 'after-%s\\n' detach; touch ${dir("done")}\r` });
  await eventually(() => existsSync(dir("pid")), "shell did not start");
  phase = "client crash";
  await detach(first, "SIGKILL");
  writeFileSync(dir("continue"), "go");
  await eventually(() => existsSync(dir("done")), "shell stopped with desktop");
  const second = await attach();
  check(first.token !== second.token && first.instance === second.instance && first.pid === second.pid, "bad reattach");
  const resumed = await second.terminal(sessionId);
  check(resumed.reattached && resumed.replay.includes("after-detach"), "terminal did not resume");
  const shellPid = Number(readFileSync(dir("pid"), "utf8"));
  check(Number.isSafeInteger(shellPid) && shellPid > 0, "terminal identity");
  check(isDeepStrictEqual(snapshot, await second.snapshot()), "read changed on reconnect");
  await detach(second);

  phase = "writer crash";
  owner.child.kill("SIGKILL");
  await bounded(owner.exit, "writer exit");
  await eventually(() => {
    try { return readFileSync("/proc/" + shellPid + "/stat", "utf8").includes(") Z "); }
    catch (error) { return error.code === "ENOENT"; }
  }, "ownerless terminal");
  check(existsSync(lock), "crash did not exercise stale lock recovery");
  phase = "desktop-first restart";
  const restarted = await attach();
  check(restarted.instance !== first.instance && restarted.pid !== first.pid, "stale boot");
  check(isDeepStrictEqual(snapshot, await restarted.snapshot()), "read changed on restart");
  await stop();
  check(await bounded(restarted.exit, "proxy shutdown") === 0, "unconfirmed client shutdown");

  if (!bun && !binary) {
    phase = "engine from another release";
    const built = readFileSync(entry, "utf8");
    const version = Number(/PROTOCOL_VERSION = (\d+);/.exec(built)?.[1]);
    check(version > 1, "protocol constant not found");
    // Beside the real bundle, so its helpers and dependencies resolve.
    const copy = earlier = join(dirname(entry), "cli-earlier-" + randomUUID() + ".js");
    writeFileSync(copy, built.replace(/PROTOCOL_VERSION = \d+;/, "PROTOCOL_VERSION = " + (version - 1) + ";"), { flag: "wx" });
    let old, idle;
    try {
      idle = launch("start");
      await bounded(Promise.race([idle.ready, idle.exit]), "earlier release did not start");
      const release = earlier;
      earlier = undefined;
      const replaced = await attach();
      check(await bounded(idle.exit, "idle earlier release") === 0 && replaced.pid !== idle.child.pid, "idle earlier release kept the profile");
      check(isDeepStrictEqual(snapshot, await replaced.snapshot()), "read changed after an automatic replacement");
      await stop();
      await bounded(replaced.exit, "replacement shutdown");
      earlier = release;
      old = launch("start");
      await bounded(Promise.race([old.ready, old.exit]), "earlier release did not restart");
      const busy = await attach();
      const held = randomUUID();
      check((await busy.terminal(held)).type === "PTY_CREATED", "earlier release terminal");
      await detach(busy);
    } finally {
      earlier = undefined;
      rmSync(copy, { force: true });
    }
    await command("status", 0);
    const waiting = launch("attach");
    check(await Promise.race([waiting.ready.then(() => "attached"), waiting.exit, wait(6000).then(() => "waiting")]) === "waiting",
      "attached across releases or stopped a live terminal");
    check(old.child.exitCode === null, "owner with a live terminal was replaced");
    waiting.child.kill("SIGKILL");
    await waiting.exit;
    await stop();
    check(await bounded(old.exit, "earlier release shutdown") === 0, "earlier release not stopped cleanly");
    const upgraded = await attach();
    check(isDeepStrictEqual(snapshot, await upgraded.snapshot()), "read changed after replacing the earlier release");
    await stop();
    await bounded(upgraded.exit, "upgraded shutdown");
  }

  phase = "compatible rollback";
  const legacy = await attach(true);
  check(isDeepStrictEqual(snapshot, await legacy.snapshot()), "legacy read or error shape changed");
  legacy.child.kill("SIGTERM");
  legacy.child.kill("SIGINT");
  check(await bounded(legacy.exit, "legacy shutdown") === 0 && !existsSync(lock), "legacy cleanup");
  console.log("[profile] " + (binary ? "Standalone" : bun ? "Bun source" : "Node bundle") + " passed race, admission, reconnect, crash recovery, shutdown and rollback.");
} catch (error) {
  console.error("[profile] failed during " + phase + " (" + (error instanceof FixtureError ? error.message : error.name) + ")");
  process.exitCode = 1;
} finally {
  for (const socket of sockets) socket.terminate();
  try {
    const raw = readRegularFile(lock);
    if (raw && JSON.parse(raw).mode === "service") await stop().catch(() => {});
  } finally {
    for (const child of children) child.kill("SIGKILL");
    rmSync(root, { recursive: true, force: true });
  }
}
