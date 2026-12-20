// Checks that a Cloud mirror service survives a reboot, a power loss or a
// network loss on a real machine. Each takes three runs, because the
// machine restarts in between:
//   node scripts/check-internal-mirror-reboot.mjs prepare <package-directory> <state-folder> --cloud <workspace-id> --preview <slot>/<lease> --folder <new-absolute-folder>
//   (reboot, cut the power, or drop the network and bring it back)
//   node scripts/check-internal-mirror-reboot.mjs verify <package-directory> <state-folder> [--network]
//   node scripts/check-internal-mirror-reboot.mjs cleanup <package-directory> <state-folder>
// Before prepare, sign in with `zeros login --preview <slot>/<lease>` and
// store the CLI login key with `zeros login unlock-key store --preview …`.
// The workspace must be a running single-repository Cloud workspace; keep
// it running across the reboot. The state folder must be new or empty and
// survive a reboot (not /tmp on Linux); the mirror folder must not exist
// yet, its parent must. The package must live outside the temporary folder.
// prepare connects the folder once in the foreground, then enables the
// service. cleanup disconnects the mirror, disables the service (which
// removes the stored key when no other service uses it) and removes only
// what prepare made. On Linux, a start before signing in needs lingering
// (`sudo loginctl enable-linger <user>`); `verify` reports which applies.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, uptime } from "node:os";
import { dirname, isAbsolute, join, parse, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const [step, pkgArg, stateArg, ...rest] = process.argv.slice(2);
const usage = "Usage: node scripts/check-internal-mirror-reboot.mjs prepare|verify|cleanup <package-directory> <state-folder> " +
  "[--cloud <workspace-id> --preview <slot>/<lease> --folder <new-absolute-folder>] [--network]";
if (!["prepare", "verify", "cleanup"].includes(step) || !pkgArg || !stateArg) {
  console.error(usage);
  process.exit(2);
}
const pkg = resolve(pkgArg), state = resolve(stateArg), record = join(state, "mirror-reboot-check.json");
const MARK = "zeros-mirror-reboot-check";
const launcher = ["--no-global-search-paths", join(pkg, "zeros.cjs")];
const services = join(homedir(), ".zeros-cli-dev", "services");

function zeros(...argv) {
  const result = spawnSync(process.execPath, [...launcher, ...argv], { cwd: state, timeout: 120_000, encoding: "utf8" });
  return { status: result.status, output: (result.stdout ?? "") + (result.stderr ?? "") };
}
const flag = name => { const at = rest.indexOf(name); return at >= 0 ? rest[at + 1] : undefined; };
const read = file => { try { return readFileSync(file, "utf8"); } catch { return ""; } };
/** This mirror's service folder, found by the folder its settings name. */
function serviceFolder(folder) {
  let names = [];
  try { names = readdirSync(services); } catch { return null; }
  const real = (() => { try { return realpathSync.native(folder); } catch { return folder; } })();
  const name = names.find(entry => entry.startsWith("build.zeros.mirror.") && (() => {
    try { return JSON.parse(read(join(services, entry, "service.json"))).folder === real; } catch { return false; }
  })());
  return name ? join(services, name) : null;
}
/** The supervisor's current child: its pid, spawn and start time, from the file the supervisor keeps. */
const child = dir => { try { return JSON.parse(read(join(dir, "child"))); } catch { return null; } };

if (step === "prepare") {
  const cloud = flag("--cloud"), preview = flag("--preview"), folder = flag("--folder");
  assert.ok(cloud && preview && folder && isAbsolute(folder), usage);
  assert.ok(!lstatSync(folder, { throwIfNoEntry: false }), "Choose a mirror folder that does not exist yet: " + folder);
  assert.ok(lstatSync(dirname(folder), { throwIfNoEntry: false })?.isDirectory(), "The mirror folder's parent must exist.");
  if (existsSync(state) && readdirSync(state).length) {
    console.error(`${state} is not empty. Give prepare a new or empty folder; cleanup removes it again.`);
    process.exit(1);
  }
  mkdirSync(state, { recursive: true });
  // Written first: cleanup disconnects and removes only what a marked record names.
  writeFileSync(record, JSON.stringify({ kind: MARK, cloud, preview, folder, preparedAt: null }), { flag: "wx" });
  // A service only resumes a mirror: the first connect enrolls the folder; ending its stdin stops it and keeps the registration.
  const first = spawn(process.execPath, [...launcher, "connect", "--cloud", cloud, "--preview", preview, "--folder", folder,
    "--service", "--stop-on-stdin-close", "--stored-unlock"], { cwd: state, stdio: ["pipe", "pipe", "pipe"] });
  let said = "";
  for (const stream of [first.stdout, first.stderr]) stream.on("data", chunk => {
    said += chunk;
    if (/^Cloud mirror connected\.\r?$/m.test(said)) first.stdin.end();
  });
  const timer = setTimeout(() => first.kill(), 10 * 60_000);
  const code = await new Promise(done => first.once("close", done));
  clearTimeout(timer);
  assert.equal(code, 0, "The first connect did not finish:\n" + said);
  const enable = zeros("mirror", "service", "enable", "--cloud", cloud, "--preview", preview, "--folder", folder);
  assert.equal(enable.status, 0, enable.output);
  console.log(enable.output.trim());
  const deadline = Date.now() + 5 * 60_000;
  while (zeros("mirror", "service", "status", "--cloud", cloud, "--folder", folder).status !== 0) {
    assert.ok(Date.now() < deadline, "The mirror service did not connect within five minutes.");
    await sleep(3000);
  }
  const before = child(serviceFolder(folder));
  writeFileSync(record, JSON.stringify({ kind: MARK, cloud, preview, folder, preparedAt: new Date().toISOString(), spawn: before?.spawn ?? null }));
  console.log(`Prepared and connected. Restart the machine (or cut its power, or drop its network and bring it back), then run: ` +
    `node scripts/check-internal-mirror-reboot.mjs verify ${pkgArg} ${stateArg}`);
} else if (step === "verify") {
  const prepared = JSON.parse(readFileSync(record, "utf8"));
  assert.ok(prepared.kind === MARK && prepared.preparedAt, "Run prepare first.");
  const selector = ["--cloud", prepared.cloud, "--folder", prepared.folder];
  const deadline = Date.now() + 5 * 60_000;
  let status;
  for (;;) {
    status = zeros("mirror", "service", "status", ...selector);
    if (status.status === 0 || Date.now() > deadline) break;
    await sleep(5000);
  }
  const dir = serviceFolder(prepared.folder);
  const log = dir ? read(join(dir, "logs", "service.log")) : "";
  console.log(status.output.trim());
  console.log("Last service log lines:\n" + log.trim().split("\n").slice(-20).join("\n"));
  if (process.platform === "linux") {
    const linger = spawnSync("/usr/bin/loginctl", ["show-user", String(process.getuid()), "--property=Linger", "--value"], { encoding: "utf8" });
    console.log(linger.stdout?.trim() === "yes" ? "Lingering is on: the mirror started at boot." : "Lingering is off: the mirror started at sign-in.");
  }
  assert.equal(status.status, 0, "The mirror is not connected five minutes after verify started.");
  assert.match(status.output, /running \(supervisor process \d+\), connected\./);
  assert.doesNotMatch(status.output, /Stopped at/);
  const serving = zeros("mirror", "service", "status", ...selector, "--serving");
  assert.equal(serving.output.trim(), "connected", serving.output);
  const now = child(dir);
  assert.ok(now, "The supervisor names no current mirror.");
  if (rest.includes("--network")) {
    // The same machine session: the mirror rode out the outage, either in the same child or after a restart.
    console.log(now.spawn === prepared.spawn ? "The same mirror process kept running through the outage and connected again."
      : `The mirror restarted during the outage (started ${new Date(now.started).toISOString()}) and connected again.`);
  } else {
    const booted = Date.now() - uptime() * 1000;
    assert.ok(now.started > booted, "The mirror that runs started before this boot: the machine did not restart.");
  }
  console.log("Cloud mirror service came back on", process.platform);
} else {
  const real = path => { try { return realpathSync.native(path); } catch { return resolve(path); } };
  const target = real(state);
  if ([real(homedir()), real(pkg)].includes(target) || parse(target).root === target) {
    console.error(`Refusing to clean up ${state}: it is the home folder, a root folder or the package.`);
    process.exit(1);
  }
  let prepared = null;
  try { prepared = JSON.parse(readFileSync(record, "utf8")); } catch { /* not marked */ }
  if (prepared?.kind !== MARK) {
    console.error(`${state} is not a folder this check prepared (no ${record}), so nothing was removed.`);
    process.exit(1);
  }
  const { cloud, preview, folder } = prepared;
  // Disconnect first: the disable that follows may remove the stored key disconnect uses.
  const disconnect = zeros("disconnect", "--cloud", cloud, "--preview", preview, "--stored-unlock");
  console.log(disconnect.output.trim());
  const disabled = zeros("mirror", "service", "disable", "--cloud", cloud, "--folder", folder);
  console.log(disabled.output.trim());
  if (disabled.status !== 0) console.error("Remove the service by hand: zeros mirror service disable --cloud " + cloud + " --folder " + folder);
  // Only what prepare made: the mirror folder, the marker, then the state folder once nothing else is in it.
  rmSync(folder, { recursive: true, force: true });
  rmSync(record, { force: true });
  const left = readdirSync(state);
  if (left.length) console.log(`Kept ${state}: it also holds ${left.join(", ")}.`);
  else rmdirSync(state);
  console.log("Disconnected the mirror, removed its service and the check's files.");
}
