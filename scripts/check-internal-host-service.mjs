// Starts a host profile with the platform's real service manager: a
// LaunchAgent on macOS, a systemd user unit on Linux, a logon task on
// Windows. Run on the target as the signed-in user, after building the host
// into a folder outside the temporary folder:
// node scripts/check-internal-host-service.mjs <package-directory>
// macOS and Linux serve a direct host; Windows can host only through Relay,
// so there the host stops for the owner (exit 8, no room yet), which shows
// the task, its detached supervisor and the stop record. The service, its
// stored key and the profile are removed again. A failed cleanup retains
// the profile so the operator can finish removing the service or its key.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";

const pty = createRequire(import.meta.url)("node-pty");
const pkg = resolve(process.argv[2] ?? "");
assert.ok(existsSync(join(pkg, "zeros.cjs")), "Usage: node scripts/check-internal-host-service.mjs <package-directory>");
const temp = realpathSync.native(mkdtempSync(join(tmpdir(), "hs-")));
// The CLI refuses to record a launcher inside its temporary folder; this one is the check's own.
const env = { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp };
const phrase = randomBytes(32).toString("hex");
const launcher = ["--no-global-search-paths", join(pkg, "zeros.cjs")];
const profile = join(temp, "h");
const windows = process.platform === "win32";

function run(...argv) {
  const result = spawnSync(process.execPath, [...launcher, "host", ...argv, "--profile", profile], { cwd: temp, env, timeout: 120_000, encoding: "utf8" });
  const output = (result.stdout ?? "") + (result.stderr ?? "");
  assert.ok(!output.includes(phrase), "The phrase was printed");
  return { status: result.status, output };
}

function interact(argv, answers) {
  const child = pty.spawn(process.execPath, [...launcher, "host", ...argv, "--profile", profile], { cwd: temp, env, cols: 220, rows: 50 });
  let output = "";
  return new Promise((done, fail) => {
    const timer = setTimeout(() => { child.kill(); fail(Error("Timed out: " + argv.join(" "))); }, 90_000);
    child.onData(chunk => {
      output += chunk;
      if (answers.length && output.includes(answers[0][0])) child.write(answers.shift()[1] + "\r");
    });
    child.onExit(({ exitCode }) => {
      clearTimeout(timer);
      if (windows) {
        child._agent.inSocket.destroy();
        child._agent._conoutSocketWorker.dispose();
      }
      done({ status: exitCode, output: output.replace(/\r?\n/g, " ") });
    });
  });
}

async function until(what, check, ms = 90_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const result = check();
    if (result) return result;
    if (Date.now() > deadline) throw new Error("Timed out waiting for " + what + "\n" + run("service", "status").output);
    await sleep(1000);
  }
}

const hostRunning = () => run("status").status === 0;
const status = () => run("service", "status").output;
try {
  const init = await interact(["init"], [["New host unlock phrase", phrase], ["Confirm host unlock phrase", phrase], ["Store the unlock key", "y"]]);
  assert.equal(init.status, 0, init.output);
  assert.match(init.output, /Stored the unlock key: /);

  const flags = windows ? ["--relay", "http://127.0.0.1:9"] : [];
  const enable = run("service", "enable", ...flags);
  if (process.platform === "linux" && /systemd user session|user manager is (not reachable|still starting)/.test(enable.output)) {
    throw new Error("This Linux session has no systemd user manager: " + enable.output.trim());
  }
  assert.equal(enable.status, 0, enable.output);
  console.log(enable.output.trim());

  if (windows) {
    // The logon task hands over to a detached supervisor, whose host finds no Relay room and waits for the owner.
    await until("the stop record", () => /Stopped at .*waiting for you/.test(status()));
    assert.match(status(), /Host service: enabled, not running\./);
    // A start runs the task again; it stops the same way, and only once.
    assert.equal(run("service", "start").status, 0);
    await until("the second stop record", () => /Stopped at .*waiting for you/.test(status()) && !/running \(supervisor/.test(status()));
    assert.ok(readFileSync(join(profile, "logs", "service.log"), "utf8").includes("stopped: exit 8"));
  } else {
    await until("the host to serve", hostRunning);
    assert.match(status(), /Host service: enabled, running \(supervisor process \d+\)\./);
    // Stopping drains the host; the supervisor exits and the manager does not start it again.
    const stopped = run("service", "stop");
    assert.equal(stopped.status, 0, stopped.output);
    assert.ok(!hostRunning(), "The host still runs after service stop");
    await sleep(40_000);
    assert.ok(!hostRunning(), "The service manager restarted a stopped service");
    assert.equal(run("service", "start").status, 0);
    await until("the host to serve again", hostRunning);

    // A host killed outright is restarted after the supervisor's 30-second wait.
    const pid = Number(/"pid":(\d+)/.exec(run("status", "--json").output)?.[1]);
    assert.ok(pid > 0);
    process.kill(pid, "SIGKILL");
    await until("the host to come back after it was killed", () => {
      const now = /"pid":(\d+)/.exec(run("status", "--json").output)?.[1];
      return now && Number(now) !== pid;
    }, 120_000);

    // Without its key the host exits 7: the supervisor records it and nothing restarts it.
    assert.equal(run("service", "stop").status, 0);
    assert.equal(run("unlock-key", "remove").status, 0);
    assert.equal(run("service", "start").status, 0);
    await until("the stop record", () => /Stopped at .*stored unlock key cannot be used/.test(status()));
    await sleep(40_000);
    assert.ok(!hostRunning());
    assert.match(status(), /not running\./);
  }

  const disabled = run("service", "disable");
  assert.equal(disabled.status, 0, disabled.output);
  assert.match(status(), /No host service is enabled/);
  assert.ok(!existsSync(join(profile, "unlock-key")), "The stored key was kept");
  console.log("Host service checks passed on", process.platform);
} finally {
  // Enable records its configuration before the OS registers and starts the service.
  const config = join(profile, "service.json");
  const key = join(profile, "unlock-key");
  const disabled = !existsSync(config) || run("service", "disable").status === 0;
  const removed = !existsSync(key) || run("unlock-key", "remove").status === 0;
  if (!disabled || !removed || existsSync(config) || existsSync(key)) {
    console.error("Host service cleanup incomplete. Kept profile for recovery:", profile);
    process.exitCode = 1;
  } else {
    try { rmSync(temp, { recursive: true, force: true }); } catch {
      console.error("Could not remove the host service test folder:", temp);
      process.exitCode = 1;
    }
  }
}
