// Checks that a host service survives a reboot, a power loss or a network
// loss on a real machine. Each takes three runs, because the machine
// restarts in between:
//   node scripts/check-internal-host-reboot.mjs prepare <package-directory> <state-folder>
//   (reboot, cut the power, or drop the network and bring it back)
//   node scripts/check-internal-host-reboot.mjs verify <package-directory> <state-folder> [--network]
//   node scripts/check-internal-host-reboot.mjs cleanup <package-directory> <state-folder>
// The state folder must be new or empty and survive a reboot (not /tmp on
// Linux); prepare marks it, and cleanup removes only a marked folder's
// check files. The package must live outside the temporary folder. macOS and Linux serve a
// direct host; on Windows the host needs a Relay room, so `prepare` takes
// the Relay origin and lease (`--relay <origin> --preview <slot>/<lease>`)
// and reserves the room once in a terminal after `zeros login`.
// On Linux, a check before signing in needs lingering
// (`sudo loginctl enable-linger <user>`); `verify` reports which applies.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, uptime } from "node:os";
import { join, parse, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";

const [step, pkgArg, stateArg, ...rest] = process.argv.slice(2);
if (!["prepare", "verify", "cleanup"].includes(step) || !pkgArg || !stateArg) {
  console.error("Usage: node scripts/check-internal-host-reboot.mjs prepare|verify|cleanup <package-directory> <state-folder> " +
    "[--relay <origin> --preview <slot>/<lease>]");
  process.exit(2);
}
const pkg = resolve(pkgArg), state = resolve(stateArg);
// prepare writes the marker first; cleanup removes nothing from a folder without it.
const profile = join(state, "host"), record = join(state, "reboot-check.json");
const MARK = "zeros-host-reboot-check";
const launcher = ["--no-global-search-paths", join(pkg, "zeros.cjs")];
const windows = process.platform === "win32";

function zeros(...argv) {
  const result = spawnSync(process.execPath, [...launcher, ...argv], { cwd: state, timeout: 120_000, encoding: "utf8" });
  return { status: result.status, output: (result.stdout ?? "") + (result.stderr ?? "") };
}
const host = (...argv) => zeros("host", ...argv, "--profile", profile);

function interact(argv, answers) {
  const pty = createRequire(import.meta.url)("node-pty");
  const child = pty.spawn(process.execPath, [...launcher, ...argv], { cwd: state, cols: 220, rows: 50 });
  let output = "";
  return new Promise((done, fail) => {
    const timer = setTimeout(() => { child.kill(); fail(Error("Timed out: " + argv.join(" "))); }, 300_000);
    child.onData(chunk => {
      output += chunk;
      if (answers.length && output.includes(answers[0][0])) child.write(answers.shift()[1] + "\r");
    });
    child.onExit(({ exitCode }) => {
      clearTimeout(timer);
      done({ status: exitCode, output: output.replace(/\r?\n/g, " ") });
    });
  });
}

if (step === "prepare") {
  if (existsSync(state) && readdirSync(state).length) {
    console.error(`${state} is not empty. Give prepare a new or empty folder; cleanup removes it again.`);
    process.exit(1);
  }
  mkdirSync(state, { recursive: true });
  writeFileSync(record, JSON.stringify({ kind: MARK, preparedAt: null, relay: null }), { flag: "wx" });
  const relay = rest[rest.indexOf("--relay") + 1], lease = rest[rest.indexOf("--preview") + 1];
  if (windows) assert.ok(rest.includes("--relay") && rest.includes("--preview"), "Windows needs --relay <origin> --preview <slot>/<lease>.");
  // Used only here; the stored key starts the host from now on.
  const phrase = randomBytes(32).toString("hex");
  const init = await interact(["host", "init", "--profile", profile],
    [["New host unlock phrase", phrase], ["Confirm host unlock phrase", phrase], ["Store the unlock key", "y"]]);
  assert.equal(init.status, 0, init.output);
  if (relay) {
    // Reserves the room once, in this terminal: the CLI login asks for its own phrase.
    console.log("Reserving the Relay room. Type the CLI login phrase when asked; once it says \"online\", press Ctrl-C.");
    // Ctrl-C reaches the host, which stops in order; this script carries on.
    process.on("SIGINT", () => {});
    const reserve = spawnSync(process.execPath, [...launcher, "host", "start", "--relay", relay, "--profile", profile, "--preview", lease],
      { cwd: state, stdio: "inherit", timeout: 600_000, env: { ...process.env } });
    assert.equal(reserve.status, 0, "The Relay room was not reserved.");
  }
  const enable = host("service", "enable", ...(relay ? ["--relay", relay] : []));
  assert.equal(enable.status, 0, enable.output);
  console.log(enable.output.trim());
  writeFileSync(record, JSON.stringify({ kind: MARK, preparedAt: new Date().toISOString(), relay: relay ?? null }));
  console.log(`Prepared. Restart the machine (or cut its power, or drop its network), then run: node scripts/check-internal-host-reboot.mjs verify ${pkgArg} ${stateArg}`);
} else if (step === "verify") {
  const prepared = JSON.parse(readFileSync(record, "utf8"));
  const deadline = Date.now() + 5 * 60_000;
  let status;
  for (;;) {
    status = host("status", "--json");
    if (status.status === 0) break;
    if (Date.now() > deadline) break;
    await sleep(5000);
  }
  const service = host("service", "status").output.trim();
  const log = existsSync(join(profile, "logs", "service.log")) ? readFileSync(join(profile, "logs", "service.log"), "utf8") : "";
  console.log(service);
  console.log("Last service log lines:\n" + log.trim().split("\n").slice(-15).join("\n"));
  if (process.platform === "linux") {
    const linger = spawnSync("/usr/bin/loginctl", ["show-user", String(process.getuid()), "--property=Linger", "--value"], { encoding: "utf8" });
    console.log(linger.stdout?.trim() === "yes" ? "Lingering is on: the host started at boot." : "Lingering is off: the host started at sign-in.");
  }
  assert.equal(status.status, 0, "The host is not running five minutes after verify started:\n" + status.output);
  const running = JSON.parse(status.output.trim().split("\n").pop());
  if (rest.includes("--network")) {
    // The host kept running and found Relay again by itself.
    assert.ok(prepared.relay, "--network checks a Relay host; a direct host does not use the network to start.");
    assert.match(log, /Reconnected to Relay/);
  } else {
    const booted = Date.now() - uptime() * 1000;
    assert.ok(running.startedAt > booted, "The host that runs started before this boot: the machine did not restart");
  }
  assert.match(service, /running \(supervisor process \d+\)/);
  assert.doesNotMatch(service, /Stopped at/);
  if (prepared.relay) assert.match(log, /online through Relay|Reconnected to Relay/);
  console.log("Host service came back on", process.platform);
} else {
  const real = path => { try { return realpathSync.native(path); } catch { return resolve(path); } };
  const target = real(state);
  if ([real(homedir()), real(pkg)].includes(target) || parse(target).root === target) {
    console.error(`Refusing to clean up ${state}: it is the home folder, a root folder or the package.`);
    process.exit(1);
  }
  let marked = false;
  try { marked = JSON.parse(readFileSync(record, "utf8")).kind === MARK; } catch { /* not marked */ }
  if (!marked) {
    console.error(`${state} is not a folder this check prepared (no ${record}), so nothing was removed.`);
    process.exit(1);
  }
  if (existsSync(profile)) {
    const disabled = host("service", "disable");
    console.log(disabled.output.trim());
    if (disabled.status !== 0 && existsSync(join(profile, "unlock-key"))) host("unlock-key", "remove");
  }
  // Only what prepare made: the profile, then the marker, then the folder once nothing else is in it.
  rmSync(profile, { recursive: true, force: true });
  rmSync(record, { force: true });
  const left = readdirSync(state);
  if (left.length) console.log(`Kept ${state}: it also holds ${left.join(", ")}.`);
  else rmdirSync(state);
  console.log("Removed the service, its stored key and the check's files.");
}
