// Run on a disposable signed-in macOS or Linux account. This exercises
// the native login service and the user's credential store.
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

assert.ok(process.platform === "darwin" || process.platform === "linux", "Run this on macOS or Linux.");
const standalone = process.argv[2] === "--standalone";
assert.equal(process.argv.length, standalone ? 3 : 2, "Expected only [--standalone]");
const pty = createRequire(import.meta.url)("node-pty");
const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "su-")));
const kept = realpathSync.native(mkdtempSync(join(homedir(), "host-update-check-")));
const install = join(kept, "install"), profile = join(kept, "profile");
const signer = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" });
const phrase = randomBytes(32).toString("hex");
const executable = standalone ? join(install, "zeros") : process.execPath;
const launcher = standalone ? [] : ["--no-global-search-paths", join(install, "zeros.cjs")];
const darwin = process.platform === "darwin";
const definitions = darwin ? join(homedir(), "Library", "LaunchAgents") : join(homedir(), ".config", "systemd", "user");
/** Process groups of commands still running. */
const running = new Set();

function build(n) {
  const folder = join(scratch, "r" + n);
  const args = ["scripts/build-internal-release.mjs", String(n), folder];
  if (standalone && n === 1) args.push("--standalone");
  const child = spawnSync(process.execPath, args, { input: signer, encoding: "utf8", timeout: 300_000 });
  assert.equal(child.status, 0, "release build " + n + "\n" + child.stderr);
  return folder;
}
/** Runs the installed launcher in its own process group; a timeout kills the whole group, so nothing it started stays behind. */
function zeros(...args) {
  const ms = args[0] === "update" ? 400_000 : 150_000;
  const child = spawn(executable, [...launcher, ...args], { cwd: kept, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  running.add(child.pid);
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { output += chunk; });
  return new Promise(done => {
    const timer = setTimeout(() => {
      output += `\n[timed out after ${ms / 1000} s; killed its process group]`;
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* gone */ }
    }, ms);
    child.once("close", status => {
      clearTimeout(timer);
      running.delete(child.pid);
      assert.ok(!output.includes(phrase), "The phrase was printed");
      done({ status, output });
    });
  });
}
function init() {
  const child = pty.spawn(executable, [...launcher, "host", "init", "--profile", profile], { cwd: kept, cols: 220, rows: 50 });
  const answers = [["New host unlock phrase", phrase], ["Confirm host unlock phrase", phrase], ["Store the unlock key", "y"]];
  let output = "";
  return new Promise((done, fail) => {
    const timer = setTimeout(() => { child.kill(); fail(Error("host init timed out")); }, 90_000);
    child.onData(chunk => {
      output += chunk;
      if (answers.length && output.includes(answers[0][0])) child.write(answers.shift()[1] + "\r");
    });
    child.onExit(({ exitCode }) => { clearTimeout(timer); done({ status: exitCode, output }); });
  });
}
async function serving(ms = 90_000) {
  for (const deadline = Date.now() + ms; Date.now() < deadline; await sleep(1000)) {
    if ((await zeros("host", "status", "--profile", profile)).status === 0) return true;
  }
  return false;
}
const read = file => { try { return readFileSync(file, "utf8"); } catch (error) { return error.code; } };
const tool = (file, ...args) => {
  const run = spawnSync(file, args, { encoding: "utf8", timeout: 30_000 });
  return { status: run.status, text: `exit ${run.status}\n${run.stdout ?? ""}${run.stderr ?? ""}` };
};
/** The service definitions that name this check's profile, by label. */
function labels() {
  try {
    return readdirSync(definitions).filter(name => name.startsWith("build.zeros.host.") && read(join(definitions, name)).includes(profile))
      .map(name => name.replace(/\.(plist|service)$/, ""));
  } catch { return []; }
}

/** On a failure, before cleanup removes them: the service logs and what the service manager says. */
async function diagnostics() {
  const section = (title, text, head = false) => {
    const lines = String(text ?? "").trim().split("\n");
    console.error(`--- ${title}\n${(head ? lines.slice(0, 200) : lines.slice(-60)).join("\n")}`);
  };
  const logs = join(profile, "logs");
  let names = [];
  try { names = readdirSync(logs); } catch { /* none yet */ }
  for (const name of names.sort()) section(join(logs, name), read(join(logs, name)));
  if (existsSync(executable)) section("host service status", (await zeros("host", "service", "status", "--profile", profile)).output);
  for (const label of labels()) {
    if (darwin) section("launchctl print " + label, tool("/bin/launchctl", "print", `gui/${process.getuid()}/${label}`).text, true);
    else {
      section("systemctl --user status " + label, tool("/usr/bin/systemctl", "--user", "status", label + ".service", "--no-pager", "-l").text);
      section("journalctl --user -u " + label, tool("/usr/bin/journalctl", "--user", "-u", label + ".service", "-n", "60", "--no-pager").text);
    }
  }
  if (!labels().length) section("service definitions", "No service definition names this profile.");
}

/** Processes, other than this one, whose command line names the check's folder. */
function processesIn(folder) {
  const found = tool("/usr/bin/pgrep", "-f", folder);
  return found.status === 0 ? found.text.split("\n").slice(1).map(Number).filter(pid => pid > 0 && pid !== process.pid) : [];
}

async function cleanup(state) {
  for (const group of running) { try { process.kill(-group, "SIGKILL"); } catch { /* gone */ } }
  const found = labels();
  if (state.enabled || found.length) await zeros("host", "service", "disable", "--profile", profile);
  // Whatever disable could not do, by label: unload the service and delete its definition.
  for (const label of labels()) {
    if (darwin) tool("/bin/launchctl", "bootout", `gui/${process.getuid()}/${label}`);
    else tool("/usr/bin/systemctl", "--user", "disable", "--now", label + ".service");
    rmSync(join(definitions, label + (darwin ? ".plist" : ".service")), { force: true });
  }
  if (!darwin && found.length) tool("/usr/bin/systemctl", "--user", "daemon-reload");
  let account;
  try { account = JSON.parse(readFileSync(join(profile, "unlock-key"), "utf8")).account; } catch { /* none stored */ }
  if (existsSync(join(profile, "unlock-key"))) await zeros("host", "unlock-key", "remove", "--profile", profile);
  if (darwin && typeof account === "string" && /^[0-9a-f-]{36}$/.test(account)) {
    // Ignored when remove already deleted it.
    tool("/usr/bin/security", "delete-generic-password", "-s", "build.zeros.host-unlock", "-a", account);
  }
  if (state.installed) await zeros("uninstall");
  // Never delete the folders under a process that still runs from them.
  for (let tries = 0; processesIn(kept).length && tries < 20; tries++) {
    for (const pid of processesIn(kept)) { try { process.kill(pid, tries < 10 ? "SIGTERM" : "SIGKILL"); } catch { /* gone */ } }
    await sleep(500);
  }
  const left = processesIn(kept);
  if (left.length) console.error(`Processes ${left.join(", ")} still run from ${kept}; it was kept. Stop them, then remove it by hand.`);
  else rmSync(kept, { recursive: true, force: true });
  rmSync(scratch, { recursive: true, force: true });
}

const state = { enabled: false, installed: false };
try {
  const first = build(1), second = build(2);
  const installRun = standalone
    ? spawnSync(join(first, "install"), [install], { encoding: "utf8" })
    : spawnSync(process.execPath, ["--no-global-search-paths", join(first, "manager.cjs"), "install", install, first], { encoding: "utf8" });
  assert.equal(installRun.status, 0, installRun.stdout + installRun.stderr);
  state.installed = true;
  assert.equal((await init()).status, 0);
  const enable = await zeros("host", "service", "enable", "--profile", profile);
  assert.equal(enable.status, 0, enable.output);
  state.enabled = true;
  if (standalone) assert.equal(JSON.parse(read(join(profile, "service.json"))).node, join(install, "node"));
  assert.ok(await serving(), "The service did not start the host\n" + (await zeros("host", "service", "status", "--profile", profile)).output);
  const before = JSON.parse((await zeros("host", "status", "--profile", profile, "--json")).output.trim().split("\n").pop());

  const update = await zeros("update", second);
  assert.equal(update.status, 0, update.output);
  assert.match(update.output, new RegExp(`Stopped the host service for ${profile.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.`));
  assert.match(update.output, /on version 2\./);
  assert.match((await zeros("build-version")).output, /version 2/);
  assert.ok(await serving(10_000), "The host is not serving after the update");
  const after = JSON.parse((await zeros("host", "status", "--profile", profile, "--json")).output.trim().split("\n").pop());
  assert.notEqual(after.pid, before.pid, "The host was not restarted");
  assert.equal(after.hostId, before.hostId, "The host identity changed on update");
  if (standalone) assert.equal(JSON.parse(read(join(profile, "service.json"))).node, join(install, "node"));
  assert.match((await zeros("host", "service", "status", "--profile", profile)).output, /running \(supervisor process \d+\)/);

  assert.equal((await zeros("host", "service", "disable", "--profile", profile)).status, 0);
  state.enabled = false;
  console.log("Service-aware update checks passed on", process.platform);
} catch (error) {
  try { await diagnostics(); } catch (failure) { console.error("Could not collect diagnostics:", failure); }
  process.exitCode = 1;
  console.error(error);
} finally {
  await cleanup(state);
}
