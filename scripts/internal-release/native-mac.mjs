import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { checked, failed } from "./native-report.mjs";

const [confirmation, driver] = process.argv.slice(2);
const id = randomUUID();
const report = { platform: "mac", ok: false, step: "arguments" };
let cleanup = false;
function run(verb) {
  const result = driver
    ? spawnSync(driver, [verb, id], { timeout: 900000, encoding: "utf8" })
    : spawnSync(process.execPath, ["--import", "tsx", "scripts/internal-release/native-host.mjs", verb, id],
      { timeout: 900000, encoding: "utf8" });
  return checked(result);
}
try {
  assert.equal(confirmation, "--disposable-mac");
  if (driver) assert.ok(isAbsolute(driver));
  else assert.ok(process.platform === "darwin" && process.getuid() !== 0);
  report.step = "prepare";
  cleanup = true;
  const prepared = run("prepare");
  assert.equal(prepared.storage, "keychain");
  assert.ok(prepared.bootstrap === true && prepared.service === true);
  report.bootstrap = prepared.bootstrap;
  report.launchAgent = prepared.service;
  report.signIn = "unverified";
  if (driver) {
    report.step = "login cycle";
    const cycle = run("cycle");
    assert.ok(cycle.beforeSession && cycle.afterSession && cycle.beforeSession !== cycle.afterSession);
    report.signIn = "changed";
  }
  report.step = "power and update";
  const verified = run(driver ? "verify" : "same-session");
  assert.ok(verified.power === true && verified.updated === true && verified.rolledBack === true && verified.resumed === true && verified.pressed === true);
  report.power = verified.power;
  report.updated = verified.updated;
  report.rolledBack = verified.rolledBack;
  report.resumed = verified.resumed;
  report.pressed = verified.pressed;
  report.ok = true;
  report.step = "complete";
} catch (error) { failed(report, error); }
finally {
  if (cleanup) {
    try { run("cleanup"); report.cleaned = true; } catch (error) { report.cleaned = false; failed(report, error); }
  }
  console.log(JSON.stringify(report));
  if (!report.ok) process.exitCode = 1;
}
