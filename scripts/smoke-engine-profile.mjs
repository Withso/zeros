// node scripts/smoke-engine-profile.mjs [--bun <path> | --binary <path>] [--slow-start | --long-sleep]
// macOS keeps the attachment key in the login Keychain, so a Mac also needs
// --disposable-mac, on a disposable account. Its one item is removed at the end.
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as wait } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import Database from "better-sqlite3";
import { WebSocket } from "ws";
import { lifecycleCases, processRow } from "./engine-lifecycle-cases.mjs";
import { readRegularFile } from "./exclusive-file-lock.mjs";

const flags = process.argv.slice(2);
if (process.platform !== "linux" && !(process.platform === "darwin" && flags.includes("--disposable-mac")))
  throw new Error("Use Linux, or a disposable macOS account with --disposable-mac.");
const bun = flags.includes("--bun");
const binary = flags.includes("--binary");
const runtime = bun || binary ? resolve(flags[flags.indexOf(bun ? "--bun" : "--binary") + 1]) : process.execPath;
const entry = resolve(bun ? "apps/desktop/src/cli.ts" : "dist-engine/cli.js");
let earlier;
const root = realpathSync(mkdtempSync("/tmp/zp-"));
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

function launch(command, extra = {}, project = repo, preload) {
  const legacy = command === "serve";
  const pipe = legacy || command === "attach";
  const child = spawn(runtime, [
    ...(preload ? [bun ? "--preload" : "--import", preload] : []), ...(binary ? [] : [earlier ?? entry]), ...(legacy ? ["serve"] : ["engine", command, "--allow-user-file"]),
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
  const render = () => open("ws://127.0.0.1:" + port + "/ws?token=" + encodeURIComponent(published.token), health.instance);
  return { ...proc, ...published, render, ...await render() };
}

async function open(url, instance) {
  const socket = new WebSocket(url);
  sockets.add(socket);
  const pending = new Map();
  const send = fields => {
    const id = randomUUID();
    socket.send(JSON.stringify({ id, timestamp: Date.now(), source: "browser", ...fields }));
    return id;
  };
  const closed = new Promise(resolve => socket.once("close", resolve));
  const received = [];
  await bounded(new Promise((resolve, reject) => {
    socket.on("error", () => reject(new Error("loopback admission failed")));
    socket.on("message", frame => {
      const msg = JSON.parse(frame);
      if (msg.type === "ENGINE_READY") {
        if (!msg.instanceId || msg.instanceId !== instance) {
          reject(new FixtureError("Local bridge did not identify the serving engine"));
          return;
        }
        send({ type: "CONNECTED", capabilities: [], protocolVersion: 3 });
        resolve();
      }
      received.push(msg);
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
  const ask = (fields, message = fields.type + " deadline", ms) => bounded(new Promise(resolve => pending.set(send(fields), resolve)), message, ms);
  return { socket, closed, snapshot, request, terminal, send, ask, received };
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

function removeKeychainItem() {
  if (process.platform !== "darwin") return;
  const entry = readRegularFile(dir("data/engine-service/desktop.key"));
  if (entry) execFileSync("/usr/bin/security", ["delete-generic-password", "-a", JSON.parse(entry).account, "-s", "build.zeros.engine-service"], { stdio: "ignore" });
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
  execFileSync("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@invalid", "commit", "-q", "--allow-empty", "-m", "fixture"], { cwd: repo, env });
  const cases = lifecycleCases({ root, repo, lock, env, launch, attach, detach, stop, check, bounded, eventually });
  const long = flags.includes("--slow-start") ? () => cases.slowStart(true) : flags.includes("--long-sleep") ? () => cases.sleep(65_000) : undefined;
  if (long) {
    phase = "long case";
    await long();
    console.log("[profile] long case passed.");
  } else {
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
    await eventually(() => /^(Z|$)/.test(processRow(shellPid, "stat")), "ownerless terminal");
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
      const profileProtocol = /\bPROFILE_PROTOCOL_VERSION = (\d+);/;
      const version = Number(profileProtocol.exec(built)?.[1]);
      check(version > 1, "profile protocol constant not found");
      // Beside the real bundle, so its helpers and dependencies resolve.
      const copy = earlier = join(dirname(entry), "cli-earlier-" + randomUUID() + ".js");
      writeFileSync(copy, built.replace(profileProtocol, "PROFILE_PROTOCOL_VERSION = " + (version - 1) + ";"), { flag: "wx" });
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

    phase = "desktop gone during a turn";
    await cases.desktopLeaves();
    phase = "engine gone during a turn";
    await cases.engineLeaves();
    phase = "sleep";
    await cases.sleep(12_000);
    if (!binary) {
      phase = "clock";
      await cases.clock();
      phase = "slow first start";
      await cases.slowStart();
    }
    phase = "two desktops";
    await cases.twoDesktops();
    console.log("[profile] " + (binary ? "Standalone" : bun ? "Bun source" : "Node bundle") + " passed race, admission, reconnect, turns, sleep, crash recovery, shutdown and rollback.");
  }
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
    removeKeychainItem();
    rmSync(root, { recursive: true, force: true });
  }
}
