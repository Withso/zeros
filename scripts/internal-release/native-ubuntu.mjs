// The controller stays outside the disposable VM. Its SSH account must differ from the test user.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { checked, failed } from "./native-report.mjs";

const [confirm, alias, user, checkout, node, machine] = process.argv.slice(2);
const id = randomUUID();
const report = { platform: "ubuntu", ok: false, step: "arguments" };
const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";
let cleanup = false, linger = false;
function remote(command, timeout = 30000, json = false) {
  const call = spawnSync("ssh", ["-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes", "-oForwardAgent=no",
    "-oConnectTimeout=8", alias, command], { encoding: "utf8", timeout });
  return checked(call, json);
}
const guard = () => 'test "$(cat /etc/machine-id)" = ' + machine + ' && ';
const admin = command => remote(guard() + "sudo -n " + command);
async function until(check, seconds = 120) {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    try { if (check()) return; } catch { /* Expected while the guest is restarting. */ }
    await sleep(2000);
  }
  throw Error("deadline");
}

let phase;
try {
  assert.equal(confirm, "--reboot-disposable-ubuntu");
  assert.match(alias, /^[A-Za-z0-9][A-Za-z0-9_.-]*$/);
  assert.match(user, /^[a-z_][a-z0-9_-]*$/);
  assert.match(checkout, /^\//);
  assert.match(node, /^\//);
  assert.match(machine, /^[a-f0-9]{32}$/);
  report.step = "guest identity";
  const before = remote(guard() + 'test "$(id -un)" != ' + user +
    ' && grep -qx ID=ubuntu /etc/os-release && systemd-detect-virt --vm --quiet && cat /proc/sys/kernel/random/boot_id');
  assert.match(before, /^[a-f0-9-]{36}$/);
  const uid = Number(remote("id -u " + user));
  assert.ok(Number.isSafeInteger(uid) && uid >= 1000);
  const runtime = "/run/user/" + uid;
  phase = verb => {
    const command = guard() + "cd " + quote(checkout) + " && sudo -n -H -u " + user +
      " env XDG_RUNTIME_DIR=" + runtime + " DBUS_SESSION_BUS_ADDRESS=unix:path=" + runtime + "/bus PATH=" +
      quote(node.slice(0, node.lastIndexOf("/")) + ":/usr/bin:/bin") + " " + quote(node) +
      " --import tsx scripts/internal-release/native-host.mjs " + verb + " " + id;
    return remote(command, 900000, true);
  };
  report.step = "lingering";
  const initial = admin("sh -c " + quote("if test -e /var/lib/systemd/linger/" + user + "; then echo yes; else echo no; fi"));
  assert.ok(["yes", "no"].includes(initial));
  if (initial === "no") {
    admin("loginctl enable-linger " + user);
    linger = true;
  }
  const sessions = () => admin("loginctl show-user " + user + " -p Sessions --value");
  await until(() => admin("test -S " + runtime + "/bus") === "" && sessions() === "");
  report.step = "prepare";
  cleanup = true;
  const prepared = phase("prepare");
  assert.match(prepared.label, /^build\.zeros\.host\.[0-9a-f-]{36}$/);
  assert.equal(prepared.bootstrap, true);
  assert.ok(["user-file", "systemd-creds-host", "systemd-creds-tpm2"].includes(prepared.storage));
  report.bootstrap = prepared.bootstrap;
  report.storage = prepared.storage;
  report.step = "reboot";
  try { admin("systemctl reboot"); } catch { /* SSH can close before the reply. */ }
  await until(() => {
    const after = remote(guard() + "cat /proc/sys/kernel/random/boot_id");
    return /^[a-f0-9-]{36}$/.test(after) && after !== before;
  }, 300);
  report.reboot = true;
  report.step = "before login";
  await until(() => sessions() === "" &&
    admin("systemctl --user --machine=" + user + "@.host is-active " + prepared.label + ".service") === "active");
  report.beforeLogin = true;
  report.step = "terminal and update";
  const verified = phase("verify");
  assert.ok(verified.terminal === true && verified.updated === true && verified.rolledBack === true && verified.resumed === true && verified.pressed === true);
  report.terminal = verified.terminal;
  report.updated = verified.updated;
  report.rolledBack = verified.rolledBack;
  report.resumed = verified.resumed;
  report.pressed = verified.pressed;
  report.step = "complete";
  report.ok = true;
} catch (error) { failed(report, error); }
finally {
  if (cleanup || linger) {
    try { if (cleanup) phase("cleanup"); report.cleaned = true; } catch (error) { report.cleaned = false; failed(report, error); }
    try { if (linger) admin("loginctl disable-linger " + user); } catch (error) { report.cleaned = false; failed(report, error); }
  }
  console.log(JSON.stringify(report));
  if (!report.ok) process.exitCode = 1;
}
