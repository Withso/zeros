// Drives real Windows logon tasks for a host service and, when given a Cloud
// workspace, a Cloud mirror service: enable, status, stop, start, a run of
// the task as at sign-in, and disable. Run on Windows as the signed-in user, from
// a checkout installed with `pnpm install` (its install scripts need the Visual
// Studio Build Tools even where a prebuilt binary exists), after building the
// host package into a folder outside the temporary folder:
// node scripts/check-internal-windows-services.mjs <package-directory> --relay <origin>
//   [--preview <slot>/<lease>] [--cloud <workspace-id> --folder <new-absolute-folder>]
// With --preview (signed in with `zeros login --preview …`), the host first
// starts once in the foreground to reserve a Relay room, then serves as a
// service through each step. Without it the host has no room: the task, its
// detached supervisor and the stop record for the owner (exit 8) are checked.
// The mirror steps need --preview, --cloud and --folder, a running Cloud
// workspace and the CLI login key stored with `zeros login unlock-key store`;
// the mirror's disable removes that key when no other service uses it.
// `schtasks /Run` stands in for a sign-in. Cleanup always runs: it ends every
// process started from the check's folders, disconnects the mirror, disables
// the services, deletes any Zeros task the check created, removes the host's
// stored key, and deletes the folders only once nothing runs from them.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

assert.equal(process.platform, "win32", "Run this on Windows.");
const usage = "Usage: node scripts/check-internal-windows-services.mjs <package-directory> --relay <origin> " +
  "[--preview <slot>/<lease>] [--cloud <workspace-id> --folder <new-absolute-folder>]";
const [pkgArg, ...rest] = process.argv.slice(2);
const options = {};
for (let i = 0; i < rest.length; i += 2) {
  assert.ok(["--relay", "--preview", "--cloud", "--folder"].includes(rest[i]) && rest[i + 1] && !(rest[i] in options), usage);
  options[rest[i]] = rest[i + 1];
}
const pkg = resolve(pkgArg ?? "");
const { "--relay": relay, "--preview": preview, "--cloud": cloud, "--folder": folder } = options;
assert.ok(existsSync(join(pkg, "zeros.cjs")) && relay, usage);
const mirroring = cloud !== undefined || folder !== undefined;
assert.ok(!mirroring || (cloud && folder && preview && isAbsolute(folder)), "The mirror steps need --preview, --cloud and --folder. " + usage);
if (mirroring) {
  assert.ok(!lstatSync(folder, { throwIfNoEntry: false }), "Choose a mirror folder that does not exist yet: " + folder);
  assert.ok(lstatSync(dirname(folder), { throwIfNoEntry: false })?.isDirectory(), "The mirror folder's parent must exist.");
}

const pty = createRequire(import.meta.url)("node-pty");
const system = process.env.SystemRoot ?? "C:\\Windows";
const schtasks = join(system, "System32", "schtasks.exe"), taskkill = join(system, "System32", "taskkill.exe");
const powershell = join(system, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const kept = realpathSync.native(mkdtempSync(join(homedir(), "windows-service-check-")));
const profile = join(kept, "host");
const phrase = randomBytes(32).toString("hex");
const launcher = ["--no-global-search-paths", join(pkg, "zeros.cjs")];
/** Commands still running, by process ID; a timeout ends the whole tree. */
const running = new Set();

function zeros(args, ms = 150_000) {
  const child = spawn(process.execPath, [...launcher, ...args], { cwd: kept, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  running.add(child.pid);
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { output += chunk; });
  return new Promise(done => {
    const timer = setTimeout(() => {
      output += `\n[timed out after ${ms / 1000} s; ended its process tree]`;
      spawnSync(taskkill, ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    }, ms);
    child.once("close", status => {
      clearTimeout(timer);
      running.delete(child.pid);
      assert.ok(!output.includes(phrase), "The phrase was printed");
      done({ status, output });
    });
  });
}
const host = (...args) => zeros(["host", ...args, "--profile", profile]);
const tool = (file, ...args) => {
  const run = spawnSync(file, args, { encoding: "utf8", timeout: 60_000, windowsHide: true });
  return { status: run.status, text: `${run.stdout ?? ""}${run.stderr ?? ""}` };
};
const ps = script => tool(powershell, "-NoProfile", "-NonInteractive", "-Command", script);
const quoted = text => "'" + text.replaceAll("'", "''") + "'";
/** Every Zeros task in the root folder, by name. */
const zerosTasks = () => ps("Get-ScheduledTask -TaskPath '\\' -ErrorAction SilentlyContinue | Where-Object { $_.TaskName -like 'build.zeros.*' } | " +
  "ForEach-Object { $_.TaskName }").text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
const before = new Set(zerosTasks());
const created = () => zerosTasks().filter(name => !before.has(name));
/** Process IDs, other than this one, whose command line names any of `needles`. */
function processesNaming(needles) {
  const filter = needles.map(needle => `$_.CommandLine.Contains(${quoted(needle)})`).join(" -or ");
  return ps(`Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and (${filter}) } | ForEach-Object { $_.ProcessId }`)
    .text.split(/\r?\n/).map(Number).filter(pid => pid > 0 && pid !== process.pid);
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
    child.onExit(({ exitCode }) => {
      clearTimeout(timer);
      child._agent.inSocket.destroy();
      child._agent._conoutSocketWorker.dispose();
      assert.ok(!output.includes(phrase), "The phrase was printed");
      done({ status: exitCode, output: output.replace(/\r?\n/g, " ") });
    });
  });
}

async function until(what, check, status, ms = 120_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const now = await status();
    if (await check(now)) return now;
    if (Date.now() > deadline) throw new Error("Timed out waiting for " + what + "\n" + now.output);
    await sleep(2000);
  }
}
/** The task as Task Scheduler holds it: limited rights, a logon trigger for this user, no saved password. */
function assertTask(label) {
  const xml = tool(schtasks, "/Query", "/TN", label, "/XML").text;
  assert.match(xml, /<LogonTrigger>/, xml);
  // LeastPrivilege is the schema default, and Task Scheduler can export it as no RunLevel at all. The effective
  // level comes from the task's principal; the export may only say LeastPrivilege or nothing.
  const level = ps(`(Get-ScheduledTask -TaskPath '\\' -TaskName ${quoted(label)}).Principal.RunLevel`);
  assert.equal(level.status, 0, level.text);
  assert.equal(level.text.trim(), "Limited", `Task ${label} runs with ${level.text.trim() || "no"} run level`);
  assert.doesNotMatch(xml, /<RunLevel>(?!LeastPrivilege<\/RunLevel>)/, xml);
  assert.match(xml, /<LogonType>InteractiveToken<\/LogonType>/, xml);
  assert.doesNotMatch(xml, /<LogonType>Password<\/LogonType>/, xml);
}
const taskFor = needle => created().find(name => ps(`(Get-ScheduledTask -TaskName ${quoted(name)}).Actions.Arguments`).text.includes(needle));

/**
 * One service through every step. `serving(status)` says it is up; a host
 * without a room never is, so `stops` names its stop record instead.
 */
async function cycle(name, verb, serving, label) {
  const status = () => verb("status");
  assertTask(label);
  console.log(`${name}: task ${label} has a logon trigger, limited rights and no saved password.`);
  await until(`the ${name} to serve`, serving, status);
  assert.match((await status()).output, /running \(supervisor process \d+\)/);
  const stopped = await verb("stop");
  assert.equal(stopped.status, 0, stopped.output);
  await sleep(40_000);
  assert.match((await status()).output, /not running/, `Task Scheduler restarted the stopped ${name}`);
  assert.equal((await verb("start")).status, 0);
  await until(`the ${name} to serve after start`, serving, status);
  // As at the next sign-in: the task runs again while a supervisor already runs, and the second one leaves.
  assert.equal(tool(schtasks, "/Run", "/TN", label).status, 0);
  await sleep(15_000);
  assert.ok(await serving(await status()), `The ${name} stopped serving after a second task run`);
  assert.equal((await verb("stop")).status, 0);
  assert.equal(tool(schtasks, "/Run", "/TN", label).status, 0);
  await until(`the ${name} to serve after the task ran`, serving, status);
  console.log(`${name}: served after enable, start and a task run; stayed stopped after stop.`);
}

async function diagnostics(state) {
  const section = (title, text) => console.error(`--- ${title}\n${String(text ?? "").trim().split("\n").slice(-60).join("\n")}`);
  const logs = [join(profile, "logs")];
  if (state.mirrorLabel) logs.push(join(homedir(), ".zeros-cli-dev", "services", state.mirrorLabel, "logs"));
  for (const dir of logs) {
    let names = [];
    try { names = readdirSync(dir); } catch { /* none yet */ }
    for (const name of names.sort()) { try { section(join(dir, name), readFileSync(join(dir, name), "utf8")); } catch { /* unreadable */ } }
  }
  section("host service status", (await host("service", "status")).output);
  if (mirroring) section("mirror service status", (await zeros(["mirror", "service", "status", "--cloud", cloud, "--folder", folder])).output);
  for (const label of created()) {
    section("schtasks /Query " + label, tool(schtasks, "/Query", "/TN", label, "/V", "/FO", "LIST").text);
    section("last result " + label, ps(`Get-ScheduledTaskInfo -TaskName ${quoted(label)} | Format-List LastRunTime, LastTaskResult`).text);
  }
}

async function cleanup(state) {
  for (const pid of running) spawnSync(taskkill, ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
  if (state.registered) {
    const disconnect = await zeros(["disconnect", "--cloud", cloud, "--preview", preview, "--stored-unlock"]);
    if (disconnect.status !== 0) console.error("Disconnect the mirror by hand:", disconnect.output.trim());
  }
  if (state.mirror) await zeros(["mirror", "service", "disable", "--cloud", cloud, "--folder", folder]);
  if (state.host) await host("service", "disable");
  // Whatever disable could not do: delete each task this check created.
  const left = created();
  for (const label of left) tool(schtasks, "/Delete", "/TN", label, "/F");
  if (existsSync(join(profile, "unlock-key"))) await host("unlock-key", "remove");
  // Never delete the folders under a process that still runs from them.
  const named = [kept, ...(mirroring ? [folder] : []), ...left];
  for (let tries = 0; processesNaming(named).length && tries < 20; tries++) {
    for (const pid of processesNaming(named)) spawnSync(taskkill, ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
    await sleep(500);
  }
  const still = processesNaming(named);
  if (still.length) {
    console.error(`Processes ${still.join(", ")} still run from the check's folders; they were kept. End them, then remove ${kept}` +
      (state.createdFolder ? ` and ${folder}` : "") + " by hand.");
    return;
  }
  rmSync(kept, { recursive: true, force: true });
  if (state.createdFolder) rmSync(folder, { recursive: true, force: true });
}

const state = { host: false, mirror: false, registered: false, createdFolder: false, mirrorLabel: undefined };
try {
  const made = await init();
  assert.equal(made.status, 0, made.output);
  assert.match(made.output, /Stored the unlock key: /);
  const hostRunning = async () => (await host("status")).status === 0;
  if (preview) {
    // Once in the foreground, as a person does, to reserve the room the service then uses.
    const first = spawn(process.execPath, [...launcher, "host", "start", "--relay", relay, "--preview", preview, "--stored-unlock", "--profile", profile],
      { cwd: kept, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    running.add(first.pid);
    let said = "";
    for (const stream of [first.stdout, first.stderr]) stream.on("data", chunk => { said += chunk; });
    const exited = new Promise(done => first.once("close", done));
    await until("the foreground host to reserve its room and serve", async () => /Relay room/.test(said) && await hostRunning(),
      async () => ({ output: said }), 180_000);
    assert.equal((await host("stop")).status, 0);
    await exited;
    running.delete(first.pid);
  }
  const enabled = await host("service", "enable", "--relay", relay);
  assert.equal(enabled.status, 0, enabled.output);
  state.host = true;
  console.log(enabled.output.trim());
  const hostLabel = taskFor(profile);
  assert.ok(hostLabel, "No logon task names the profile");
  const hostVerb = verb => host("service", verb);
  if (preview) await cycle("host service", hostVerb, async () => hostRunning(), hostLabel);
  else {
    assertTask(hostLabel);
    // No room: the detached supervisor's host stops for the owner, once per run of the task.
    const record = now => /Stopped at .*waiting for you/.test(now.output) && !/running \(supervisor/.test(now.output);
    await until("the stop record", record, () => hostVerb("status"));
    assert.equal((await hostVerb("start")).status, 0);
    await until("the stop record after start", record, () => hostVerb("status"));
    assert.equal(tool(schtasks, "/Run", "/TN", hostLabel).status, 0);
    await sleep(15_000);
    assert.ok(record(await hostVerb("status")));
    console.log("host service: without a room it stops for the owner after enable, start and a task run.");
  }
  const hostOff = await hostVerb("disable");
  assert.equal(hostOff.status, 0, hostOff.output);
  state.host = false;
  assert.notEqual(tool(schtasks, "/Query", "/TN", hostLabel).status, 0, "The host task is still registered");
  assert.ok(!existsSync(join(profile, "unlock-key")), "The host's stored key was kept");

  if (mirroring) {
    const selector = ["--cloud", cloud, "--folder", folder];
    const mirrorVerb = (verb, ...more) => zeros(["mirror", "service", verb, ...selector, ...more]);
    // The first connect enrolls the folder in the foreground; ending its stdin stops it and keeps the registration.
    state.registered = state.createdFolder = true;
    const child = spawn(process.execPath, [...launcher, "connect", ...selector.slice(0, 2), "--preview", preview, "--folder", folder,
      "--service", "--stop-on-stdin-close", "--stored-unlock"], { cwd: kept, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    running.add(child.pid);
    let said = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => {
      said += chunk;
      if (/^Cloud mirror connected\.\r?$/m.test(said)) child.stdin.end();
    });
    const code = await new Promise(done => child.once("close", done));
    running.delete(child.pid);
    assert.equal(code, 0, said);
    assert.match(said, /Cloud mirror stopped\. It stays connected for its next start\./);
    const enabledMirror = await mirrorVerb("enable", "--preview", preview);
    assert.equal(enabledMirror.status, 0, enabledMirror.output);
    state.mirror = true;
    console.log(enabledMirror.output.trim());
    const mirrorLabel = created().find(name => name.startsWith("build.zeros.mirror."));
    assert.ok(mirrorLabel, "No logon task for the mirror");
    state.mirrorLabel = mirrorLabel;
    await cycle("mirror service", verb => mirrorVerb(verb), now => now.status === 0, mirrorLabel);
    const serving = await mirrorVerb("status", "--serving");
    assert.equal(serving.status, 0, serving.output);
    assert.equal(serving.output.trim(), "connected");
    const disconnect = await zeros(["disconnect", "--cloud", cloud, "--preview", preview, "--stored-unlock"]);
    assert.equal(disconnect.status, 0, disconnect.output);
    state.registered = false;
    await until("the mirror's stop record", now => /Stopped at .*This mirror was disconnected/.test(now.output) && /not running/.test(now.output),
      () => mirrorVerb("status"), 300_000);
    const mirrorOff = await mirrorVerb("disable");
    assert.equal(mirrorOff.status, 0, mirrorOff.output);
    state.mirror = false;
    console.log(mirrorOff.output.trim());
    assert.notEqual(tool(schtasks, "/Query", "/TN", mirrorLabel).status, 0, "The mirror task is still registered");
    assert.ok(existsSync(folder), "Disabling removed the mirror folder");
  }
  console.log("Windows service checks passed" + (preview ? "" : " (host without a Relay room)") + (mirroring ? ", with a Cloud mirror." : "."));
} catch (error) {
  try { await diagnostics(state); } catch (failure) { console.error("Could not collect diagnostics:", failure); }
  process.exitCode = 1;
  console.error(error);
} finally {
  await cleanup(state);
}
