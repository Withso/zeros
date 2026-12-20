// Keeps a Dev Cloud mirror running with the platform's real service manager:
// a LaunchAgent on macOS, a systemd user unit on Linux, a logon task on
// Windows. Run on the target as the signed-in user, after building the host
// package into a folder outside the temporary folder, signing in with
// `zeros login --preview <slot>/<lease>` and storing the CLI login key with
// `zeros login unlock-key store --preview <slot>/<lease>`:
// node scripts/check-internal-mirror-service.mjs <package-directory> --cloud <workspace-id> --preview <slot>/<lease> --folder <new-absolute-folder> [--documents]
// The workspace must be a running single-repository Cloud workspace. The
// folder must not exist yet; its parent must. The check connects the folder
// once in the foreground (a service only resumes a mirror), stops it by
// closing its stdin, then enables the service, stops and starts it,
// disconnects the mirror while the service runs (which stops it for good),
// and disables the service. On macOS, with --documents, it also repeats the
// first steps for a new folder in ~/Documents, which a LaunchAgent cannot
// read without a privacy grant, and reports how the service stops there.
// Leave it off on a machine nobody watches: the foreground connect may ask
// for that grant for the terminal, and nothing answers it. It disconnects each
// mirror and removes each folder it created again, also when a step fails.
// The last disable removes the stored key when no other service uses it.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

const usage = "Usage: node scripts/check-internal-mirror-service.mjs <package-directory> --cloud <workspace-id> --preview <slot>/<lease> --folder <new-absolute-folder> [--documents]";
const [pkgArg, ...args] = process.argv.slice(2);
const documentsStep = args.includes("--documents");
const rest = args.filter(arg => arg !== "--documents");
assert.ok(!documentsStep || process.platform === "darwin", "--documents checks a macOS privacy grant; run it on macOS.");
const options = {};
for (let i = 0; i < rest.length; i += 2) {
  assert.ok(["--cloud", "--preview", "--folder"].includes(rest[i]) && rest[i + 1] && !(rest[i] in options), usage);
  options[rest[i]] = rest[i + 1];
}
const pkg = resolve(pkgArg ?? "");
const { "--cloud": cloud, "--preview": preview, "--folder": main } = options;
assert.ok(existsSync(join(pkg, "zeros.cjs")) && cloud && preview && main && isAbsolute(main), usage);
const launcher = ["--no-global-search-paths", join(pkg, "zeros.cjs")];

function zeros(...argv) {
  const result = spawnSync(process.execPath, [...launcher, ...argv], { cwd: pkg, timeout: 120_000, encoding: "utf8" });
  return { status: result.status, output: (result.stdout ?? "") + (result.stderr ?? "") };
}

/** One mirror folder this check creates, connects, serves and removes again. */
function mirror(folder) {
  assert.ok(!lstatSync(folder, { throwIfNoEntry: false }), "Choose a mirror folder that does not exist yet: " + folder);
  assert.ok(lstatSync(dirname(folder), { throwIfNoEntry: false })?.isDirectory(), "The mirror folder's parent must exist: " + dirname(folder));
  const selector = ["--cloud", cloud, "--folder", folder];
  const service = (verb, ...more) => zeros("mirror", "service", verb, ...selector, ...more);
  const status = () => service("status");
  const state = { enabled: false, registered: false };
  async function until(what, check, ms) {
    const deadline = Date.now() + ms;
    for (;;) {
      const now = status();
      if (check(now)) return now;
      if (Date.now() > deadline) throw new Error("Timed out waiting for " + what + "\n" + now.output);
      await sleep(2000);
    }
  }
  /** The first run, in the foreground as a person would: it enrolls the new folder; closing its stdin stops it, keeping the registration. */
  function connectOnce() {
    state.registered = true;
    const child = spawn(process.execPath, [...launcher, "connect", "--cloud", cloud, "--preview", preview, "--folder", folder,
      "--service", "--stop-on-stdin-close", "--stored-unlock"], { cwd: pkg, stdio: ["pipe", "pipe", "pipe"] });
    let output = "";
    return new Promise((done, fail) => {
      const timer = setTimeout(() => { child.kill(); fail(new Error("The first connect did not finish\n" + output)); }, 10 * 60_000);
      for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => {
        output += chunk;
        if (/^Cloud mirror connected\.$/m.test(output)) child.stdin.end();
      });
      child.once("exit", code => {
        clearTimeout(timer);
        if (code === 0 && /^Cloud mirror stopped\. It stays connected for its next start\.$/m.test(output)) done(output);
        else fail(new Error(`The first connect exited ${code}\n${output}`));
      });
    });
  }
  function enable() {
    const enabled = service("enable", "--preview", preview);
    if (process.platform === "linux" && /systemd user session|user manager is (not reachable|still starting)/.test(enabled.output)) {
      throw new Error("This Linux session has no systemd user manager: " + enabled.output.trim());
    }
    assert.equal(enabled.status, 0, enabled.output);
    state.enabled = true;
    console.log(enabled.output.trim());
  }
  // Disconnect first: the last disable removes the stored key that disconnect uses.
  function cleanup() {
    if (state.registered) {
      const disconnect = zeros("disconnect", "--cloud", cloud, "--preview", preview, "--stored-unlock");
      if (disconnect.status !== 0) console.error("Disconnect the mirror by hand:", disconnect.output.trim());
    }
    if (state.enabled) {
      const disabled = service("disable");
      if (disabled.status !== 0) console.error("Remove the service by hand:", disabled.output.trim());
    }
    try { rmSync(folder, { recursive: true, force: true }); } catch { console.error("Remove", folder, "by hand."); }
  }
  return { folder, service, status, until, connectOnce, enable, cleanup, state };
}

const mirrors = [];
try {
  const m = mirror(main);
  mirrors.push(m);
  // A service never creates a mirror: a folder that was never connected is refused.
  const early = m.service("enable", "--preview", preview);
  assert.equal(early.status, 1, early.output);
  assert.match(early.output, /Connect it once first: zeros connect --cloud/);
  await m.connectOnce();
  m.enable();

  await m.until("the mirror to connect", now => now.status === 0, 5 * 60_000);
  assert.match(m.status().output, /Mirror service: enabled, running \(supervisor process \d+\), connected\./);
  // What `zeros update` checks after restarting it.
  const serving = m.service("status", "--serving");
  assert.equal(serving.status, 0, serving.output);
  assert.equal(serving.output.trim(), "connected");

  // Stopping keeps the registration, and the service manager does not start it again.
  const stopped = m.service("stop");
  assert.equal(stopped.status, 0, stopped.output);
  assert.match(stopped.output, /Mirror service stopped\./);
  await sleep(40_000);
  assert.match(m.status().output, /not running, not connected\./, "The service manager restarted a stopped mirror");

  // A start resumes the same folder.
  assert.equal(m.service("start").status, 0);
  await m.until("the mirror to resume", now => now.status === 0, 5 * 60_000);

  // A disconnect from another terminal ends the mirror at its next access check: exit 6, recorded, never restarted.
  const disconnect = zeros("disconnect", "--cloud", cloud, "--preview", preview, "--stored-unlock");
  assert.equal(disconnect.status, 0, disconnect.output);
  m.state.registered = false;
  await m.until("the stop record", now => /Stopped at .*This mirror was disconnected.*mirror service disable/.test(now.output) &&
    /not running/.test(now.output), 5 * 60_000);
  await sleep(40_000);
  assert.match(m.status().output, /not running, not connected\./, "The service manager restarted an ended mirror");

  if (documentsStep) {
    // A folder the LaunchAgent's node may not read: it must stop for the owner with a clear reason, never sync from an unreadable folder.
    const documents = mirror(join(homedir(), "Documents", "zeros-mirror-check-" + randomBytes(4).toString("hex")));
    mirrors.push(documents);
    await documents.connectOnce();
    documents.enable();
    const outcome = await documents.until("the Documents mirror to connect or stop",
      now => now.status === 0 || /Stopped at /.test(now.output), 5 * 60_000);
    if (outcome.status === 0) console.log("~/Documents: the service's node can read it here (it has a privacy grant); the mirror connected.");
    else {
      assert.match(outcome.output, /Stopped at .*The mirror is waiting for you/, outcome.output);
      console.log("~/Documents: the service stopped for the owner, as expected without a privacy grant:\n" + outcome.output.trim());
    }
  }

  const disabled = m.service("disable");
  assert.equal(disabled.status, 0, disabled.output);
  m.state.enabled = false;
  assert.match(disabled.output, /The mirror stays registered and its folder is kept\./);
  // Another service of this login keeps the key; the last disable removes it.
  assert.match(disabled.output, mirrors.length > 1 ? /Kept the stored CLI login key: another service uses it\./ : /Removed the stored CLI login key/);
  assert.equal(m.status().status, 3);
  assert.match(m.status().output, /No mirror service is enabled/);
  assert.ok(existsSync(m.folder), "Disabling removed the mirror folder");
  console.log(disabled.output.trim());
  console.log("Mirror service checks passed on", process.platform);
} finally {
  for (const m of mirrors.reverse()) m.cleanup();
}
