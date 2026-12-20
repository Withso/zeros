import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, appendFileSync, mkdirSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";

const pty = createRequire(import.meta.url)("node-pty");
const pkg = resolve(process.argv[2]);
// Windows TEMP can be an 8.3 alias, which host init refuses; the native realpath expands it.
const temp = mkdtempSync(join(realpathSync.native(tmpdir()), "ih-"));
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
  if (existsSync(join(pkg, "cursor.cjs"))) {
    const check = fileURLToPath(new URL("./check-internal-cursor.mjs", import.meta.url));
    const load = spawnSync(process.execPath, [check, pkg], { env, cwd: temp, timeout: 20_000, stdio: "ignore" });
    assert.equal(load.status, 0, "Cursor SDK did not load to its network boundary");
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
  console.log("Portable CLI checks passed on", process.platform, process.platform === "win32" ? "(provisioning and integrity only)" : "(including restart)");
} finally {
  rmSync(temp, { recursive: true, force: true });
}
