// Updates an installed internal host while a host service runs from it, on
// a real machine with its real service manager (LaunchAgent, systemd user
// unit). Run as the signed-in user on macOS or Linux, from a checkout:
// node scripts/check-internal-service-update.mjs
// It builds two releases with a throwaway issuer, installs the first under
// the home folder (a service must not run from the temporary folder),
// enables a host service, updates to the second and checks that the
// service stopped, came back and serves the new version. On a failure it
// first prints the service logs and what launchd or systemd says about the
// service. Everything it creates is removed again, also when a step fails.
// Windows hosts only through Relay, so its update path is covered by the
// unit tests and check-internal-host-service.mjs.
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

assert.ok(process.platform === "darwin" || process.platform === "linux", "Run this on macOS or Linux.");
const pty = createRequire(import.meta.url)("node-pty");
const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "su-")));
const kept = realpathSync.native(mkdtempSync(join(homedir(), "host-update-check-")));
const install = join(kept, "install"), profile = join(kept, "profile");
const signer = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" });
const phrase = randomBytes(32).toString("hex");
const launcher = ["--no-global-search-paths", join(install, "zeros.cjs")];

function build(n) {
  const folder = join(scratch, "r" + n);
  const child = spawnSync(process.execPath, ["scripts/build-internal-release.mjs", String(n), folder], { input: signer, encoding: "utf8", timeout: 300_000 });
  assert.equal(child.status, 0, "release build " + n + "\n" + child.stderr);
  return folder;
}
function zeros(...args) {
  const run = spawnSync(process.execPath, [...launcher, ...args], { cwd: kept, encoding: "utf8", timeout: 300_000 });
  const output = (run.stdout ?? "") + (run.stderr ?? "");
  assert.ok(!output.includes(phrase), "The phrase was printed");
  return { status: run.status, output };
}
function init() {
  const child = pty.spawn(process.execPath, [...launcher, "host", "init", "--profile", profile], { cwd: kept, cols: 220, rows: 50 });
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
    if (zeros("host", "status", "--profile", profile).status === 0) return true;
  }
  return false;
}

/** On a failure, before cleanup removes them: the service logs and what the service manager says. */
function diagnostics() {
  const section = (title, text) => console.error(`--- ${title}\n${String(text ?? "").trim().split("\n").slice(-60).join("\n")}`);
  const read = file => { try { return readFileSync(file, "utf8"); } catch (error) { return error.code; } };
  const logs = join(profile, "logs");
  let names = [];
  try { names = readdirSync(logs); } catch { /* none yet */ }
  for (const name of names.sort()) section(join(logs, name), read(join(logs, name)));
  section("host service status", zeros("host", "service", "status", "--profile", profile).output);
  const tool = (file, ...args) => {
    const run = spawnSync(file, args, { encoding: "utf8", timeout: 30_000 });
    return `exit ${run.status}\n${run.stdout ?? ""}${run.stderr ?? ""}`;
  };
  if (process.platform === "darwin") {
    const agents = join(homedir(), "Library", "LaunchAgents");
    let plists = [];
    try { plists = readdirSync(agents).filter(name => name.startsWith("build.zeros.host.") && read(join(agents, name)).includes(profile)); } catch { /* none */ }
    for (const plist of plists) section("launchctl print " + plist, tool("/bin/launchctl", "print", `gui/${process.getuid()}/${plist.replace(/\.plist$/, "")}`));
    if (!plists.length) section("LaunchAgents", "No LaunchAgent names this profile.");
  } else {
    const units = join(homedir(), ".config", "systemd", "user");
    let found = [];
    try { found = readdirSync(units).filter(name => name.startsWith("build.zeros.host.") && read(join(units, name)).includes(profile)); } catch { /* none */ }
    for (const unit of found) {
      section("systemctl --user status " + unit, tool("/usr/bin/systemctl", "--user", "status", unit, "--no-pager", "-l"));
      section("journalctl --user -u " + unit, tool("/usr/bin/journalctl", "--user", "-u", unit, "-n", "60", "--no-pager"));
    }
    if (!found.length) section("systemd units", "No user unit names this profile.");
  }
}

let enabled = false, installed = false;
try {
  const first = build(1), second = build(2);
  const installRun = spawnSync(process.execPath, ["--no-global-search-paths", join(first, "manager.cjs"), "install", install, first], { encoding: "utf8" });
  assert.equal(installRun.status, 0, installRun.stdout + installRun.stderr);
  installed = true;
  assert.equal((await init()).status, 0);
  const enable = zeros("host", "service", "enable", "--profile", profile);
  assert.equal(enable.status, 0, enable.output);
  enabled = true;
  assert.ok(await serving(), "The service did not start the host\n" + zeros("host", "service", "status", "--profile", profile).output);
  const before = JSON.parse(zeros("host", "status", "--profile", profile, "--json").output.trim().split("\n").pop());

  const update = zeros("update", second);
  assert.equal(update.status, 0, update.output);
  assert.match(update.output, new RegExp(`Stopped the host service for ${profile.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.`));
  assert.match(update.output, /on version 2\./);
  assert.match(zeros("build-version").output, /version 2/);
  assert.ok(await serving(10_000), "The host is not serving after the update");
  const after = JSON.parse(zeros("host", "status", "--profile", profile, "--json").output.trim().split("\n").pop());
  assert.notEqual(after.pid, before.pid, "The host was not restarted");
  assert.match(zeros("host", "service", "status", "--profile", profile).output, /running \(supervisor process \d+\)/);

  assert.equal(zeros("host", "service", "disable", "--profile", profile).status, 0);
  enabled = false;
  console.log("Service-aware update checks passed on", process.platform);
} catch (error) {
  try { diagnostics(); } catch (failure) { console.error("Could not collect diagnostics:", failure); }
  throw error;
} finally {
  if (enabled) zeros("host", "service", "disable", "--profile", profile);
  if (existsSync(join(profile, "unlock-key"))) zeros("host", "unlock-key", "remove", "--profile", profile);
  if (installed) zeros("uninstall");
  rmSync(kept, { recursive: true, force: true });
  rmSync(scratch, { recursive: true, force: true });
}
