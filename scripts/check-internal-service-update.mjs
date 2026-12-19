// Updates an installed internal host while a host service runs from it, on
// a real machine with its real service manager (LaunchAgent, systemd user
// unit). Run as the signed-in user on macOS or Linux, from a checkout:
// node scripts/check-internal-service-update.mjs
// It builds two releases with a throwaway issuer, installs the first under
// the home folder (a service must not run from the temporary folder),
// enables a host service, updates to the second and checks that the
// service stopped, came back and serves the new version. Everything it
// creates is removed again, also when a step fails. Windows hosts only
// through Relay, so its update path is covered by the unit tests and
// check-internal-host-service.mjs.
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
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
} finally {
  if (enabled) zeros("host", "service", "disable", "--profile", profile);
  if (existsSync(join(profile, "unlock-key"))) zeros("host", "unlock-key", "remove", "--profile", profile);
  if (installed) zeros("uninstall");
  rmSync(kept, { recursive: true, force: true });
  rmSync(scratch, { recursive: true, force: true });
}
