import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";
import { result } from "../../apps/desktop/electron/remote-hosts/__tests__/shared-host-cases";
import { processRows } from "./shared-release.mjs";

const windows = process.platform === "win32";
const wait = { timeout: 35_000, interval: windows ? 700 : 150 };

export function configure(host) {
  const launch = windows ? "call check-script.cmd" : "sh check-script.sh";
  writeFileSync(join(host.profile, "state", "settings.toml"),
    '[scripts]\nsetup="' + launch + ' setup"\nrun="' + launch + ' run"\n', { flag: "wx", mode: 0o600 });
}

function tree(rows, root) {
  const found = new Set([root]);
  for (;;) {
    const before = found.size;
    for (const row of rows) if (found.has(row.parent)) found.add(row.pid);
    if (before === found.size) return rows.filter(row => found.has(row.pid));
  }
}

async function ended(watched) {
  await expect.poll(() => {
    const rows = processRows();
    return watched.some(old => rows.some(row => row.pid === old.pid && row.name === old.name));
  }, wait).toBe(false);
}

export async function terminalCase({ host, change, read, other, dest, running, mark, step, cleanup }) {
  const proof = randomUUID();
  const file = name => join(host.folder, name);
  writeFileSync(file("terminal-proof"), proof + "\n", { flag: "wx", mode: 0o600 });
  writeFileSync(file("terminal-job.cjs"), `
const fs = require("node:fs");
setInterval(() => { if (!fs.existsSync(__filename)) process.exit(0); }, 200);
setTimeout(() => process.exit(1), 180000);
fs.writeFileSync(__filename + ".pid", String(process.pid), { flag: "wx" });
`, { flag: "wx", mode: 0o600 });
  cleanup.push(() => unlinkSync(file("terminal-job.cjs")));
  const { terminalId } = await change("PTY_CREATE", { cols: 100, rows: 24 });
  let watched;
  try {
    step("terminal-job");
    const job = windows
      ? 'start "" /b "%USERPROFILE%\\.local-zeros-dev\\install\\node.exe" "%USERPROFILE%\\terminal-job.cjs"\r'
      : '"$HOME/.local-zeros-dev/install/node" "$HOME/terminal-job.cjs" &\r';
    await change("PTY_WRITE", { terminalId, data: job });
    const pid = file("terminal-job.cjs.pid");
    await expect.poll(() => existsSync(pid) && Number(readFileSync(pid, "utf8")), wait).toBeGreaterThan(0);
    const data = windows ? 'type "%USERPROFILE%\\terminal-proof"\r' : 'cat "$HOME/terminal-proof"\r';
    await change("PTY_WRITE", { terminalId, data });
    await expect.poll(async () => (await read("PTY_LIST", { terminalId })).output.includes(proof),
      { timeout: 12_000, interval: 200 }).toBe(true);
    expect((await other.read("PTY_LIST", dest, { terminalId })).ok).toBe(false);
    const owned = tree(processRows(), running.pid);
    const jobPid = Number(readFileSync(pid, "utf8"));
    const child = owned.find(row => row.pid === jobPid);
    expect(child).toBeDefined();
    expect(child.parent).not.toBe(running.pid);
    watched = tree(owned, child.parent);
  } finally {
    await change("PTY_KILL", { terminalId });
  }
  step("terminal-close");
  await ended(watched);
  mark("terminal");
}

export async function scriptCases({ host, cwd, read, change, dest, first, other, relay, running, mark, cleanup, attempt, step }) {
  const write = (name, value) => writeFileSync(join(cwd, name), value, { flag: "wx" });
  write(windows ? "check-script.cmd" : "check-script.sh", windows
    ? '@echo off\r\n"' + host.node.replaceAll("%", "%%") + '" child.cjs %1\r\n'
    : "exec '" + host.node.replaceAll("'", "'\\''") + "' child.cjs \"$1\"\n");
  // If teardown itself fails, both fixture processes can exit without a signal to a recorded PID.
  write("child.cjs", `
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const action = process.argv[2];
if (action !== "leaf") {
  const child = spawn(process.execPath, [__filename, "leaf"], { stdio: "inherit", windowsHide: true });
  child.once("spawn", () => {
    fs.writeFileSync(action + ".json", JSON.stringify([process.pid, child.pid]));
    console.log("running " + action);
  });
}
setInterval(() => { if (fs.existsSync("finish-fixture")) process.exit(0); }, 200);
setTimeout(() => process.exit(1), 180000);
`);
  cleanup.push(() => write("finish-fixture", ""));
  const start = async (device, action) => {
    const setup = action === "setup";
    const response = await device.operate(setup ? "workspace.rerunSetup" : "workspace.startRun", dest, setup ? {} : { actionId: "run" });
    const { operationId, alreadyRunning } = result(response);
    expect(alreadyRunning).toBe(false);
    expect(operationId).toBe(response.operationId);
    const log = setup ? async () => (await read("workspace.setupInfo", { operationId })).output
      : () => read("workspace.runLog", { actionId: "run", operationId });
    await expect.poll(async () => (await log())?.log.replaceAll("\r\n", "\n"), wait).toBe("running " + action + "\n");
    const [parent, leaf] = JSON.parse(readFileSync(join(cwd, action + ".json"), "utf8"));
    const rows = processRows();
    const owned = tree(rows, running.pid);
    expect(owned.find(row => row.pid === leaf)?.parent).toBe(parent);
    return { operationId, watched: tree(owned, parent) };
  };
  for (const action of ["setup", "run"]) await attempt(action, async () => {
    const { operationId, watched } = await start(first, action);
    const params = action === "setup" ? { operationId } : { operationId, actionId: "run" };
    expect(await change(action === "setup" ? "workspace.stopSetup" : "workspace.stopRun", params)).toEqual({ operationId, stopped: true });
    await ended(watched);
    mark(action);
  });
  const status = async () => (await read("workspace.runInfo")).actions.find(a => a.actionId === "run")?.latest;
  await attempt("accessLost", async () => {
    await other.read("workspace.list");
    const removed = await start(other, "run");
    expect(await running.admin("revoke", { controllerId: other.controllerId })).toMatchObject({ revoked: true });
    await ended(removed.watched);
    await expect.poll(status, wait).toEqual({ operationId: removed.operationId, state: "stopped", mayStop: false });
    expect((await other.read("workspace.runInfo", dest)).ok).toBe(false);
    other.close();
    mark("accessLost");
  });

  step("hostKilled");
  const last = await start(first, "run");
  const owned = tree(processRows(), running.pid);
  expect(owned.some(row => row.pid === running.pid)).toBe(true);
  for (const row of last.watched) expect(owned).toContainEqual(row);
  await relay.stop(true);
  mark("hostKilled");
  await ended(owned);
  mark("noSurvivors");
  first.close();
  const restarted = await relay.start("resume");
  expect(restarted.identity).toEqual(running.identity);
  await first.connect();
  expect(await status()).toEqual({ operationId: last.operationId, state: "stopped", mayStop: false });
  mark("restart");
  return restarted;
}
