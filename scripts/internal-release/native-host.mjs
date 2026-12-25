// Runs only in the disposable test account. The outer driver survives the session boundary.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { closeSync, createReadStream, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { spawn as pty } from "node-pty";
import { changed, copiesIn, databases, failingProgram } from "./failing-version.mjs";
import reasons from "./native-reasons.json" with { type: "json" };
import steps from "./native-steps.json" with { type: "json" };

const require = createRequire(import.meta.url);
const [phase, runId] = process.argv.slice(2);
const id = process.env.ZEROS_BATCH_ID ?? runId;
const windows = process.platform === "win32", mac = process.platform === "darwin";
const home = realpathSync.native(homedir());
const work = join(home, ".batch-" + id), state = join(work, "state.json");
const base = join(home, ".local-zeros-dev"), install = join(base, "install"), profile = join(base, "profile");
const directories = windows ? [] : [
  ".zeros-host/running", ".zeros-host",
  ...(mac ? ["Library/LaunchAgents"] : [".config/systemd/user/default.target.wants", ".config/systemd/user", ".config/systemd", ".config"]),
].map(name => join(home, name));
const launcher = join(install, windows ? "zeros.ps1" : "zeros");
const node = join(install, windows ? "node.exe" : "node");
const script = join(install, "zeros.cjs"), repo = join(work, "repo");
const ps = join(process.env.SystemRoot ?? "C:\\Windows", "System32/WindowsPowerShell/v1.0/powershell.exe");
const shell = windows ? ps : "/bin/sh";
const prefix = windows ? ["-NoProfile", "-File"] : [];
const PRESSED = "0.5.0";
export const summary = { ok: false, step: "arguments" };

export function mark(step) {
  if (!steps.includes(step)) throw Error("Unknown native step");
  summary.step = step;
  if (process.env.ZEROS_BATCH_ID) process.stderr.write("ZEROS_NATIVE_STEP=" + step + "\n");
}

class Refused extends Error {}

export function requireSuccess(outcome) {
  if (outcome.ok) return outcome;
  const reason = [outcome.reason, outcome.reading?.cause, outcome.reading?.state].find(value => reasons.includes(value)) ?? "refused";
  summary.reason = reason;
  if (process.env.ZEROS_BATCH_ID) process.stderr.write("ZEROS_NATIVE_REASON=" + reason + "\n");
  throw new Refused(reason);
}

function run(file, args, expected = 0, options = {}) {
  const child = spawnSync(file, args, { timeout: 420000, encoding: "utf8", windowsHide: true, ...options });
  if (child.error || child.status !== expected) throw Error("command failed");
  return child.stdout.trim();
}
const cli = (...args) => run(node, ["--no-global-search-paths", script, ...args]);
const host = (...args) => cli("host", ...args, "--profile", profile);
const json = file => JSON.parse(readFileSync(file, "utf8"));
const save = data => writeFileSync(state, JSON.stringify(data), { mode: 0o600 });
const inode = path => String(lstatSync(path, { bigint: true }).ino);

async function wait(check, ms = 90000, pause = 500) {
  const deadline = Date.now() + ms;
  do {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) { if (error instanceof Refused) throw error; }
    await sleep(pause);
  } while (Date.now() < deadline);
  throw Error("deadline");
}

function prompt(args, answers) {
  return new Promise((done, fail) => {
    const child = pty(windows ? ps : launcher, [...(windows ? [...prefix, launcher] : []), ...args, "--profile", profile],
      { cwd: home, env: process.env, cols: 180 });
    const timer = setTimeout(() => { child.kill(); fail(Error("prompt deadline")); }, 120000);
    let output = "";
    child.onData(chunk => {
      output += chunk;
      if (answers.length && output.includes(answers[0][0])) {
        child.write(answers.shift()[1] + "\r");
        if (args[1] === "init") mark(["stored unlock", "storage consent", "unlock confirmation"][answers.length]);
      }
    });
    child.onExit(({ exitCode }) => {
      clearTimeout(timer);
      if (windows) {
        child._agent.inSocket.destroy();
        child._agent._conoutSocketWorker.dispose();
      }
      if (exitCode || answers.length) fail(Error("prompt failed"));
      else done();
    });
  });
}

function build() {
  const key = generateKeyPairSync("ed25519").privateKey;
  const first = join(work, "first"), second = join(work, "second"), third = join(work, "third");
  const release = (version, dest, extra, name = "") => run(process.execPath, ["scripts/build-internal-release.mjs", version, dest, ...extra], 0,
    { input: key.export({ type: "pkcs8", format: "pem" }), env: { ...process.env, ZEROS_BUILD_NAME: name } });
  release("1", first, ["--standalone"]);
  release("2", second, []);
  release("5", join(work, "fifth"), [], PRESSED);
  // Validly signed candidates that migrate the databases and never serve exercise the real way back.
  const failing = (folder, version, when) => {
    mkdirSync(folder);
    const payload = JSON.parse(json(join(second, "release.json")).payload);
    payload[3] = version;
    for (const file of payload[4]) {
      const original = readFileSync(join(second, file.name));
      // With a Relay the real host is a child that starts host.cjs itself, so the fault is in there. The launcher would refuse that file.
      const bytes = file.name === "zeros.cjs" ? Buffer.from('#!/usr/bin/env node\nrequire("./host.cjs");\n')
        : file.name === "host.cjs" ? Buffer.concat([Buffer.from(failingProgram(when)), original]) : original;
      writeFileSync(join(folder, file.name), bytes);
      file.bytes = bytes.length;
      file.digest = createHash("sha256").update(bytes).digest("hex");
    }
    const text = JSON.stringify(payload);
    writeFileSync(join(folder, "release.json"), JSON.stringify({ payload: text, signature: sign(null, Buffer.from(text), key).toString("base64url") }));
  };
  failing(third, 3, "service");
  failing(join(work, "fourth"), 4, "host");
  assert.equal(JSON.parse(run(process.execPath, [join(third, "zeros.cjs"), "host", "doctor", "--json"])).git, true);
  for (const [verb, ...flags] of [["start"], ["run"], ["run", "--detached"]])
    run(process.execPath, ["--no-global-search-paths", join(third, "zeros.cjs"), "host", "service", verb, "--profile", profile, ...flags], 73);
  return first;
}

/** The host's own words for the report, without the account's name, folders or ids. */
export function detail(text) {
  const said = text.replaceAll(repo, "[repository]").replaceAll(home, "[home]").replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gi, "[id]")
    .replace(/[A-Za-z0-9_-]{32,}/g, "[private]").replace(/[^\x20-\x7e]+/g, " ").slice(-600);
  process.stderr.write("ZEROS_NATIVE_DETAIL=" + said + "\n");
}

function explainService() {
  let log = "no service log";
  try { log = readFileSync(join(profile, "logs", "service.log"), "utf8").trim().split("\n").slice(-5).join(" | "); } catch { /* it never started */ }
  try { log = host("service", "status").split("\n").slice(0, 2).join(" ") + " | " + log; } catch { log = "no service status | " + log; }
  detail(log);
}

const status = () => JSON.parse(host("status", "--json").split("\n").at(-1));
async function serving(before) {
  const result = await wait(() => {
    const current = status();
    return current.bootId && current.bootId !== before?.bootId && current;
  }).catch(error => { explainService(); throw error; });
  assert.match(host("service", "status"), /running \(supervisor process \d+\)/);
  if (before) {
    assert.equal(result.hostId, before.hostId);
    assert.equal(result.profileId, before.profileId);
  }
  return { hostId: result.hostId, profileId: result.profileId, bootId: result.bootId, pid: result.pid };
}

function initialCheckout() {
  mkdirSync(repo);
  const git = (...args) => run("git", ["-C", repo, ...args]);
  git("init", "-b", "main");
  writeFileSync(join(repo, "proof.txt"), randomUUID());
  git("add", "proof.txt");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "fixture");
}

export async function connect(controller, hostId, announce) {
  let last;
  try {
    return await wait(async () => {
      last = await controller.connect(hostId, announce && { announce });
      if (!last.ok && last.reading.state !== "unreachable") requireSuccess(last);
      return last.ok && last.session;
    });
  } catch (error) {
    if (!(error instanceof Refused) && last && !last.ok) requireSuccess(last);
    throw error;
  }
}

export async function terminal(controller, hostId, checkout) {
  try {
    mark("connect");
    const session = await connect(controller, hostId);
    mark("workspace");
    const created = await session.operate("workspace.create", { kind: "repository", hostId, repositoryId: "web" }, {});
    requireSuccess(created);
    const dest = { kind: "workspace", hostId, workspaceId: created.result.workspaceId };
    mark("terminal open");
    const opened = await session.operate("PTY_CREATE", dest, { cols: 80, rows: 24 });
    requireSuccess(opened);
    const { terminalId } = opened.result;
    const data = windows ? "type proof.txt\r" : "cat proof.txt\r";
    mark("terminal write");
    requireSuccess(await session.operate("PTY_WRITE", dest, { terminalId, data }));
    mark("terminal readback");
    const expected = readFileSync(join(checkout, "proof.txt"), "utf8");
    await wait(async () => requireSuccess(await session.read("PTY_LIST", dest, { terminalId })).result?.output?.includes(expected), 30000);
    mark("terminal close");
    requireSuccess(await session.operate("PTY_KILL", dest, { terminalId }));
    await wait(async () => requireSuccess(await session.read("PTY_LIST", dest)).result?.terminals?.length === 0);
    return { workspaceId: dest.workspaceId, bootId: session.bootId };
  } finally { controller.shutdown(); }
}

/** A controller paired with this host over its local socket. */
async function pairLocally(current) {
  const { directController } = require("../../apps/desktop/electron/remote-hosts/direct-controller.ts");
  const { fixtureSealing } = require("../../apps/desktop/electron/remote-hosts/__tests__/controller-fixtures.ts");
  const { callHostAdmin } = require("../../apps/desktop/src/engine/host/admin-channel.ts");
  const controller = directController(join(work, "peer"), "peer", fixtureSealing());
  try {
    if (!existsSync(repo)) initialCheckout();
    host("repositories", "approve", "web", repo);
    let code;
    const paired = controller.pair({ carrier: "local", profileId: current.profileId, controllerName: "Test",
      confirmCode: async view => { code = view.code; return true; } });
    await wait(async () => code && (await callHostAdmin(profile, { op: "pairing.pending" })).pairings?.some(p => p.state === "confirmed"));
    await prompt(["connect", code], [["Capabilities for web", "read edit create-workspace terminal run-agent"], ["Type yes to approve", "yes"]]);
    const result = await paired;
    assert.equal(requireSuccess(result).host.hostId, current.hostId);
    return controller;
  } catch (error) { controller.shutdown(); throw error; }
}

async function localTerminal(current) {
  const controller = await pairLocally(current);
  try { await terminal(controller, current.hostId, repo); } finally { controller.shutdown(); }
  return controller;
}

/** Somebody presses Update on a paired device. The system's own updater does the rest. */
async function press(controller, before) {
  const dest = { kind: "host", hostId: before.hostId };
  const session = () => connect(controller, before.hostId, ["agent-sessions"]);
  // The host goes away and comes back meanwhile, so no answer is no failure.
  const show = async () => {
    const connected = await controller.connect(before.hostId, { announce: ["agent-sessions"] });
    const answer = connected.ok && await connected.session.read("hostUpdate.show", dest, {});
    return answer && answer.ok && answer.result;
  };
  const feed = createServer((request, response) => {
    const file = join(work, "fifth", basename(request.url));
    if (!existsSync(file)) return response.writeHead(404).end();
    createReadStream(file).pipe(response);
  });
  await new Promise(done => feed.listen(0, "127.0.0.1", done));
  try {
    mark("update feed");
    writeFileSync(join(install, "update-policy.json"), JSON.stringify({ enabled: true, port: feed.address().port }), { mode: 0o600 });
    const offered = await wait(async () => {
      const shown = await show();
      return shown && shown.available && shown;
    });
    assert.deepEqual(offered, { version: "Build 2", available: PRESSED, state: "idle" });
    mark("pressed update");
    assert.equal(requireSuccess(await (await session()).operate("hostUpdate.start", dest, {})).result.version, PRESSED);
    const done = await wait(async () => {
      const shown = await show();
      return shown && shown.lastUpdate && shown.state === "idle" && shown;
    }, 420000).catch(error => { explainService(); throw error; });
    assert.equal(done.version, PRESSED);
    assert.equal(done.available, undefined);
    assert.equal(done.lastUpdate.outcome, "updated");
  } finally {
    controller.shutdown();
    feed.closeAllConnections();
    feed.close();
  }
  mark("pressed version");
  assert.match(cli("build-version"), /version 5$/);
  return serving(before);
}

/**
 * On Windows a task's program gets a console window, and closing it ends a start or an update. Zeros' tasks start
 * through a program that has none, so none may ever show. Null elsewhere.
 */
function watchWindows() {
  if (!windows) return null;
  const name = "build.zeros.windows." + id, schtasks = join(process.env.SystemRoot, "System32/schtasks.exe");
  const report = join(work, "windows.json"), stop = join(work, "windows.stop"), command = join(work, "watch.cmd");
  writeFileSync(command, `@"${ps}" -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "${resolve("scripts/internal-release/native-windows-watch.ps1")}" -Install "${install}" -Report "${report}" -Stop "${stop}"\r\n`);
  // Interactive: it runs where the person's windows are, not where this test does.
  run(schtasks, ["/Create", "/TN", name, "/TR", `"${command}"`, "/SC", "ONCE", "/ST", "23:59", "/IT", "/F"]);
  const remove = () => spawnSync(schtasks, ["/Delete", "/TN", name, "/F"], { windowsHide: true });
  try { run(schtasks, ["/Run", "/TN", name]); } catch (error) { remove(); throw error; }
  return async () => {
    try {
      writeFileSync(stop, "");
      await wait(() => existsSync(report));
      const { found, windows: seen } = json(report);
      summary.windows = { found, seen: seen.length, longest: Math.max(0, ...seen.map(({ seconds }) => seconds)), open: seen.filter(({ open }) => open).length };
      if (process.env.ZEROS_BATCH_ID) process.stderr.write("ZEROS_NATIVE_WINDOWS=" + JSON.stringify(summary.windows) + "\n");
      if (!found || seen.length) {
        detail(found ? "windows: " + seen.map(({ seconds, command }) => seconds + " s " + command).join(" | ") : "the watch could not see its own window");
        throw Error("console windows");
      }
    } finally { remove(); }
  };
}

function checkOwner(record) {
  assert.equal(record.id, id);
  if (!record.base) return;
  assert.equal(inode(base), record.base);
  assert.equal(realpathSync.native(base), base);
  assert.equal(readFileSync(join(base, "batch-owner"), "utf8"), id);
}

export async function prepare(enableRelay) {
  assert.match(id, /^[a-f0-9-]{36}$/);
  assert.ok(!lstatSync(base, { throwIfNoEntry: false }));
  mkdirSync(work, { mode: 0o700 });
  const record = { id, absent: directories.filter(dir => !lstatSync(dir, { throwIfNoEntry: false })) };
  save(record);
  mark("build");
  const first = build();
  mark("bootstrap");
  const boot = resolve("scripts/internal-release/bootstrap." + (windows ? "ps1" : "sh"));
  assert.match(run(shell, [...prefix, boot, first, join(first, "issuer.pub")]), /^Installed /);
  writeFileSync(join(base, "batch-owner"), id, { flag: "wx", mode: 0o600 });
  record.base = inode(base);
  save(record);
  summary.bootstrap = true;
  mark("unlock prompt");
  const secret = randomBytes(32).toString("hex");
  await prompt(["host", "init"], [["New host unlock", secret], ["Confirm host unlock", secret], ["Store the unlock key", "y"]]);
  summary.storage = json(join(profile, "unlock-key")).kind;
  if (mac) assert.equal(summary.storage, "keychain");
  if (windows) assert.equal(summary.storage, "dpapi");
  if (!mac) { mark("checkout"); initialCheckout(); }
  if (phase === "foreground") {
    mark("foreground");
    const child = spawn(node, ["--no-global-search-paths", script, "host", "start", "--profile", profile, "--terminal", "--stored-unlock"],
      { cwd: work, stdio: ["ignore", "pipe", "pipe"] });
    let ready = false;
    child.stdout.on("data", value => { ready ||= value.toString().includes("Zeros host is running"); });
    child.stderr.resume();
    const exit = new Promise(done => child.once("close", done));
    try {
      await wait(() => ready || child.exitCode !== null, 30000);
      assert.ok(ready);
      const current = status();
      assert.equal(current.pid, child.pid);
      mark("terminal");
      await localTerminal(current);
      summary.terminal = true;
    } finally {
      try { host("stop"); } catch { child.kill(); }
      const timer = setTimeout(() => child.kill(), 15000);
      await exit;
      clearTimeout(timer);
    }
    return;
  }
  const enable = origin => host("service", "enable", ...(windows ? ["--relay", origin] : []), ...(mac ? [] : ["--terminal"]));
  mark("enable");
  let reconnect;
  if (windows) {
    reconnect = await enableRelay({ work, repo, profile, script, secret, enable, serving, terminal });
    summary.terminal = true;
  } else enable();
  mark("service ready");
  record.before = await serving();
  save(record);
  summary.service = true;
  summary.label = "build.zeros.host." + record.before.profileId;
  return reconnect;
}

export async function verify(record = json(state), reconnect) {
  checkOwner(record);
  mark("restored host");
  const before = phase === "same-session" ? record.before : await serving(record.before);
  const windowsClosed = watchWindows();
  let controller = reconnect?.controller;
  if (windows) {
    mark("relay reentry");
    await reconnect(before);
    summary.relay = true;
  } else if (mac) {
    mark("external power assertion");
    assert.match(run("/usr/bin/pmset", ["-g", "batt"]), /AC Power/);
    const child = await wait(() => run("/usr/bin/pgrep", ["-P", String(before.pid), "-x", "caffeinate"]).split("\n")[0]);
    assert.ok(run("/bin/ps", ["-p", child, "-o", "command="]).endsWith("-s -w " + before.pid));
    assert.ok(run("/usr/bin/pmset", ["-g", "assertions"]).split("\n").some(line => line.includes("pid " + child + "(caffeinate)") && line.includes("PreventSystemSleep")));
    summary.power = true;
  } else {
    mark("host terminal");
    controller = await localTerminal(before);
    summary.terminal = true;
  }
  const program = windows ? ps : launcher, updating = folder => [...(windows ? [...prefix, launcher] : []), "update", join(work, folder)];
  const update = (folder, expected) => run(program, updating(folder), expected);
  mark("service update");
  const atFirst = databases(profile);
  update("second", 0);
  mark("updated host");
  const second = await serving(before);
  assert.match(cli("build-version"), /version 2$/);
  assert.match(readFileSync(join(profile, "logs", "service.log"), "utf8"), /Zeros is being updated\. No device can use this computer/);
  if (windows) { mark("updated relay"); await reconnect(second); }
  summary.updated = true;
  // A start writes to some tables by itself, and a running host to `host_running` every five minutes. Every other one must be
  // exactly as it was.
  const kept = databases(profile), own = new Set(["host.db host_running", ...changed(atFirst, kept)]);
  const unchanged = () => {
    const now = databases(profile);
    assert.deepEqual(changed(kept, now).filter(table => !own.has(table)), []);
    for (const table of own) assert.ok(kept[table]?.sql === now[table]?.sql && !!kept[table]?.rows === !!now[table]?.rows, table);
    assert.deepEqual(copiesIn(profile), copies);
  };
  const copies = copiesIn(profile);
  mark("rollback");
  assert.match(update("third", 1), /did not start \(exit 73\)/);
  assert.equal(json(join(install, "rejected-build")).version, 3);
  assert.match(cli("build-version"), /version 2$/);
  mark("restored version");
  let restored = await serving(second);
  unchanged();
  if (windows) {
    assert.equal(new Set([record.before, before, second, restored].map(host => host.bootId)).size, 4);
    mark("rollback relay");
    await reconnect(restored);
  }
  summary.rolledBack = true;
  mark("killed rollback");
  const said = join(work, "updater.txt"), output = openSync(said, "w", 0o600);
  const updater = spawn(program, updating("fourth"), { cwd: work, stdio: ["ignore", output, output], detached: !windows, windowsHide: true });
  closeSync(output);
  let exit;
  const ended = new Promise(done => updater.once("close", (code, signal) => { exit = code ?? signal; done(); }));
  // Its version gets two minutes for its whole start. An updater that ends before it goes back leaves nothing to kill.
  await wait(() => exit !== undefined || ["rollback", "restoring"].includes(json(join(install, "pending-update")).record.phase), 420000, 25)
    .then(() => assert.equal(exit, undefined))
    .catch(error => { detail(`updater ${exit === undefined ? "still runs" : "ended with " + exit}: ${readFileSync(said, "utf8")}`); throw error; });
  if (windows) spawnSync(join(process.env.SystemRoot, "System32/taskkill.exe"), ["/PID", String(updater.pid), "/T", "/F"], { windowsHide: true });
  else process.kill(-updater.pid, "SIGKILL");
  await ended;
  assert.ok(existsSync(join(install, "pending-update")));
  mark("resumed rollback");
  update("fourth", 1);
  assert.ok(!existsSync(join(install, "pending-update")));
  assert.match(cli("build-version"), /version 2$/);
  restored = await serving(restored);
  unchanged();
  if (windows) { mark("resumed relay"); await reconnect(restored); }
  summary.resumed = true;
  restored = await press(controller ?? await pairLocally(restored), restored);
  if (windows) { mark("pressed relay"); await reconnect(restored); }
  summary.pressed = true;
  if (windowsClosed) { mark("console windows"); await windowsClosed(); }
}

export function cleanup() {
  if (!existsSync(state)) return;
  const record = json(state);
  checkOwner(record);
  if (record.base) {
    if (existsSync(join(profile, "service.json"))) host("service", "disable");
    if (existsSync(join(profile, "unlock-key"))) host("unlock-key", "remove");
    assert.ok(!existsSync(join(profile, "unlock-key")));
    assert.ok(!existsSync(join(profile, "service.lock")));
    run(windows ? ps : launcher, [...(windows ? [...prefix, launcher] : []), "uninstall"]);
    checkOwner(record);
    rmSync(base, { recursive: true, maxRetries: 3 });
  }
  for (const dir of directories) {
    if (!record.absent.includes(dir) || !existsSync(dir) || realpathSync.native(dir) !== dir) continue;
    try { rmdirSync(dir); } catch (error) {
      if (error.code !== "ENOTEMPTY" && error.code !== "ENOENT") throw error;
    }
  }
  rmSync(work, { recursive: true, maxRetries: 3 });
}

async function main() {
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f-]{27}$/);
  assert.ok(windows || process.getuid() !== 0);
  if (phase === "foreground" && process.platform === "linux" && /^\/tmp\/nb-[a-zA-Z0-9]{6}$/.test(home)) {
    try { await prepare(); } finally { cleanup(); }
  }
  else if (phase === "prepare" && !windows) await prepare();
  else if (phase === "cleanup") cleanup();
  else if (["verify", "same-session"].includes(phase)) await verify(json(state));
  else throw Error("invalid phase");
  summary.ok = true;
  summary.step = phase;
}

if (process.argv[1] === import.meta.filename) {
  main().catch(() => { process.exitCode = 1; }).finally(() => console.log(JSON.stringify(summary)));
}
