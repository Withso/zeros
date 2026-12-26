import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, appendFileSync, mkdirSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { internalHostCursorFiles } from "./internal-host-runtimes.mjs";

const pty = createRequire(import.meta.url)("node-pty");
const cursorFiles = internalHostCursorFiles();

/**
 * The requests the package's Cursor host script makes through the package's
 * SDK, to a loopback backend that refuses the synthetic key. No Cursor server
 * or login is used.
 */
async function cursorHostReaches(dir) {
  const seen = [];
  const backend = createServer((req, res) => {
    seen.push(req.method + " " + req.url.split("?")[0]);
    req.resume();
    res.writeHead(401, { "content-type": "application/json" }).end('{"error":"unauthenticated"}');
  });
  backend.listen(0, "127.0.0.1");
  await once(backend, "listening");
  const child = spawn(process.execPath, ["--no-global-search-paths", join(dir, cursorFiles.script)], {
    cwd: temp, stdio: ["pipe", "pipe", "ignore"],
    env: { ...env, ZEROS_CURSOR_SDK_ENTRY: join(dir, cursorFiles.sdkEntry), CURSOR_BACKEND_URL: `http://127.0.0.1:${backend.address().port}`, NO_PROXY: "127.0.0.1" },
  });
  try {
    let out = "";
    child.stdout.setEncoding("utf8");
    child.stdin.write(JSON.stringify({ k: "req", id: 1, op: "models.list", args: { opts: { apiKey: "synthetic-offline-only" } } }) + "\n");
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error("The package's Cursor host script did not answer")), 30_000);
      child.stdout.on("data", chunk => {
        out += chunk;
        if (out.split("\n").some(line => line.startsWith('{"k":"res","id":1,'))) { clearTimeout(timer); resolve(); }
      });
    });
    return seen;
  } finally {
    child.kill();
    backend.close();
    backend.closeAllConnections();
  }
}
const pkg = resolve(process.argv[2]);
// Windows TEMP can be an 8.3 alias, which host init refuses; the native realpath expands it.
// The controller socket is the longer host endpoint. Count the six random
// characters mkdtemp adds and keep the same 103-byte bound as preparePrivateSocket.
const parent = realpathSync.native(tmpdir());
const needsShortRoot = process.platform !== "win32" &&
  Buffer.byteLength(join(parent, "ih-XXXXXX", "h", "runtime", "remote", "controller.sock")) > 103;
const temp = mkdtempSync(join(needsShortRoot ? realpathSync.native("/tmp") : parent, "ih-"));
const home = join(temp, "home");
mkdirSync(home);
const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: temp, TEMP: temp, TMP: temp,
  ...(process.platform === "win32" && { SystemRoot: process.env.SystemRoot, ProgramFiles: process.env.ProgramFiles,
    ProgramW6432: process.env.ProgramW6432, "ProgramFiles(x86)": process.env["ProgramFiles(x86)"], APPDATA: join(home, "Roaming"), LOCALAPPDATA: join(home, "Local") }) };
const phrase = randomBytes(32).toString("hex");
const launcher = ["--no-global-search-paths", join(pkg, "zeros.cjs")];
const args = ["--profile", join(temp, "h")];

function run(...argv) {
  const result = spawnSync(process.execPath, [...launcher, ...argv], { cwd: temp, env, timeout: 60_000, encoding: "utf8" });
  assert.equal(result.status, 0, "Command failed: " + argv[0]);
  return result.stdout;
}

async function interact(command, answer, expected) {
  const child = pty.spawn(process.execPath, [...launcher, "host", command, ...args], { cwd: temp, env, cols: 180, rows: 50 });
  let output = "", sent = 0, ready = false, id;
  // init then offers to store the unlock key; the check declines, so nothing reaches the Keychain.
  const prompts = command === "init" ? ["New host unlock phrase", "Confirm host unlock phrase", "Store the unlock key"] : ["Host unlock phrase"];
  const replies = command === "init" ? [answer, answer, "n"] : [answer];
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(Error("Timed out: " + command));
    }, 90_000);
    child.onExit(({ exitCode }) => {
      clearTimeout(timer);
      // On natural exit node-pty 1.1.0 closes the Windows output socket
      // but leaves its reader worker and input pipe alive. Release only
      // those test handles. Calling kill() here could target a reused PID.
      if (process.platform === "win32") {
        child._agent.inSocket.destroy();
        child._agent._conoutSocketWorker.dispose();
      }
      if (exitCode !== expected || output.includes(answer) || sent !== prompts.length) reject(Error("Unexpected result: " + command));
      else resolve();
    });
    child.onData(chunk => {
      output += chunk;
      if (sent < prompts.length && output.includes(prompts[sent])) {
        child.write(replies[sent] + "\r");
        sent++;
      }
      if (!ready && output.includes("Zeros host is running")) {
        ready = true;
        try {
          id = JSON.parse(run("host", "status", "--json", ...args)).hostId;
          run("devices", "--json", ...args);
          run("host", "stop", ...args);
        } catch (error) {
          child.kill();
          reject(error);
        }
      }
    });
  });
  return id;
}

try {
  // Every agent session's provider process starts under it; a host without it refuses to start.
  assert.ok(existsSync(join(pkg, process.argv[3] === "--managed" ? "build-2" : ".", "host-process-supervisor.mjs")),
    "The package has no agent process supervisor");
  assert.equal(JSON.parse(run("host", "doctor", "--json")).git, true);
  await interact("init", phrase, 0);
  assert(!readFileSync(join(args[1], "data", "host.db")).includes(phrase));
  if (process.platform !== "win32") {
    await interact("start", randomBytes(32).toString("hex"), 1);
    const id = await interact("start", phrase, 0);
    assert.ok(id);
    assert.equal(await interact("start", phrase, 0), id);
  }
  const built = join(pkg, process.argv[3] === "--managed" ? "build-2" : ".");
  // What `git` and `gh` run on a person's own computer lies inside the host's own script.
  assert.ok(readFileSync(join(built, "host.cjs"), "utf8").includes("GitHub's gh isn't installed on this computer."), "The package has no program for git and gh");
  const cursor = existsSync(join(built, cursorFiles.sdkEntry));
  if (cursor) {
    const check = fileURLToPath(new URL("./check-internal-cursor.mjs", import.meta.url));
    const load = spawnSync(process.execPath, [check, built], { env, cwd: temp, timeout: 20_000, stdio: "ignore" });
    assert.equal(load.status, 0, "Cursor SDK did not load to its network boundary");
    // Cursor sessions run the SDK in the package's own host script, with its ripgrep.
    for (const name of [cursorFiles.script, cursorFiles.ripgrep])
      assert.ok(existsSync(join(built, name)), "The package has no " + name);
    assert.ok((await cursorHostReaches(built)).includes("POST /auth/exchange_user_api_key"),
      "The package's Cursor host script did not reach its SDK");
  }
  const broken = join(temp, "broken");
  mkdirSync(broken);
  const { cpSync } = await import("node:fs");
  cpSync(pkg, broken, { recursive: true });
  const managed = process.argv[3] === "--managed";
  appendFileSync(join(broken, managed ? "build-2" : ".", "host.cjs"), "\n");
  const tampered = spawnSync(process.execPath, [join(broken, "zeros.cjs"), "--help"], { env, cwd: temp, encoding: "utf8" });
  assert.equal(tampered.status, 1);
  assert.match(tampered.stderr, managed ? /Internal host unavailable/ : /damaged host/);
  // The launcher's signed list covers the supervisor: a package missing it doesn't load.
  const stripped = join(temp, "stripped");
  cpSync(pkg, stripped, { recursive: true });
  rmSync(join(stripped, managed ? "build-2" : ".", "host-process-supervisor.mjs"));
  const missing = spawnSync(process.execPath, [join(stripped, "zeros.cjs"), "--help"], { env, cwd: temp, encoding: "utf8" });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, managed ? /Internal host unavailable/ : /Missing host file host-process-supervisor\.mjs/);
  // And Cursor's host script, which every package has.
  rmSync(stripped, { recursive: true, force: true });
  cpSync(pkg, stripped, { recursive: true });
  rmSync(join(stripped, managed ? "build-2" : ".", cursorFiles.script));
  const noCursor = spawnSync(process.execPath, [join(stripped, "zeros.cjs"), "--help"], { env, cwd: temp, encoding: "utf8" });
  assert.equal(noCursor.status, 1);
  assert.match(noCursor.stderr, managed ? /Internal host unavailable/ : /Missing host file cursor-host\.cjs/);
  console.log("Portable CLI checks passed on", process.platform, process.platform === "win32" ? "(provisioning and integrity only)" : "(including restart)");
} finally {
  rmSync(temp, { recursive: true, force: true });
}
