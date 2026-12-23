import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

for (const name of ["ubuntu", "mac"]) {
  const result = spawnSync(process.execPath, ["scripts/internal-release/native-" + name + ".mjs"], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.equal(result.stderr, "");
  assert.deepEqual(JSON.parse(result.stdout), { platform: name, ok: false, step: "arguments" });
}
console.log("Native entry points refuse an unconfirmed machine.");

const progress = spawnSync(process.execPath, ["--input-type=module", "-e", `
  import { mark, requireSuccess } from "./scripts/internal-release/native-host.mjs";
  mark("relay pairing");
  try { requireSuccess({ ok: false, reason: "approval-unknown", pending: "private" }); } catch {}
  mark("terminal readback");
  try { mark("private /home/someone/identifier"); } catch { process.exitCode = 1; }
`], { encoding: "utf8", env: { ZEROS_BATCH_ID: "fixture" } });
assert.equal(progress.status, 1);
assert.deepEqual(progress.stderr.trim().split(/\r?\n/), [
  "ZEROS_NATIVE_STEP=relay pairing", "ZEROS_NATIVE_REASON=approval-unknown", "ZEROS_NATIVE_STEP=terminal readback",
]);

if (process.argv[2] === "--foreground") {
  const { mkdtempSync, readdirSync, realpathSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { randomUUID } = await import("node:crypto");
  assert.equal(process.platform, "linux");
  const home = mkdtempSync(join(realpathSync("/tmp"), "nb-"));
  try {
    const child = spawnSync(process.execPath, ["--import", "tsx", "scripts/internal-release/native-host.mjs", "foreground", randomUUID()],
      { env: { PATH: process.env.PATH, HOME: home }, encoding: "utf8", timeout: 300000 });
    assert.equal(child.status, 0, child.stdout || "check did not finish");
    assert.equal(JSON.parse(child.stdout).terminal, true);
    assert.deepEqual(readdirSync(home), []);
    console.log("Signed foreground host served its approved checkout terminal.");
  } finally { rmSync(home, { recursive: true, force: true }); }
}

if (process.platform !== "win32") {
  const { default: config } = await import("./native.config.mjs");
  const { mkdtempSync, writeFileSync, rmSync, readFileSync } = await import("node:fs");
  const { dirname, join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  assert.equal(dirname(config.cacheDir), tmpdir());
  const folder = mkdtempSync(join(tmpdir(), "batch-control-"));
  try {
    const driver = join(folder, "session");
    writeFileSync(driver, `#!/bin/sh
echo "$1" >> "$LOG"
case "$1" in
  prepare) echo '{"ok":true,"storage":"keychain","bootstrap":true,"service":true}' ;;
  cycle) echo '{"ok":true,"beforeSession":1,"afterSession":'"$AFTER"'}' ;;
  verify) echo '{"ok":true,"updated":true,"rolledBack":true,"resumed":true,"pressed":true,"power":true}' ;;
  cleanup) echo '{"ok":true}' ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
    for (const after of [1, 2]) {
      const log = join(folder, "log-" + after);
      const result = spawnSync(process.execPath, ["scripts/internal-release/native-mac.mjs", "--disposable-mac", driver],
        { encoding: "utf8", env: { LOG: log, AFTER: String(after) } });
      const summary = JSON.parse(result.stdout);
      assert.equal(summary.ok, after === 2);
      assert.equal(summary.cleaned, true);
      assert.equal(readFileSync(log, "utf8"), "prepare\ncycle\n" + (after === 2 ? "verify\n" : "") + "cleanup\n");
    }
    const ssh = join(folder, "ssh");
    writeFileSync(ssh, `#!/bin/sh
case "$*" in
  *systemd-detect-virt*) echo 00000000-0000-0000-0000-000000000000 ;;
  *"id -u "*) echo 1001 ;;
  *"systemd/linger"*) echo yes ;;
  *"test -S "*|*"show-user "*) exit 0 ;;
  *"cleanup"*) echo '{"ok":true}' ;;
  *"prepare"*)
    echo 'private /home/someone/identifier' >&2
    echo '{"ok":false,"step":"'"$FAIL"'","reason":"'"$REASON"'","label":"private"}'
    exit 17 ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 });
    for (const [platform, args] of [
      ["mac", ["--disposable-mac", ssh]],
      ["ubuntu", ["--reboot-disposable-ubuntu", "test", "guest", "/repo", "/node", "0".repeat(32)]],
    ]) {
      for (const step of ["terminal readback", "private /home/someone/identifier"]) {
        const result = spawnSync(process.execPath, ["scripts/internal-release/native-" + platform + ".mjs", ...args],
          { encoding: "utf8", env: { PATH: folder, FAIL: step, REASON: step === "terminal readback" ? "expired" : step }, timeout: 5000 });
        assert.equal(result.status, 1);
        assert.equal(result.stderr, "");
        assert.deepEqual(JSON.parse(result.stdout), { platform, ok: false, step: "prepare", cleaned: true,
          exitCode: 17, ...(step === "terminal readback" ? { lastStep: step, reason: "expired" } : { lastStep: "prepare" }) });
      }
    }
    console.log("Session driver fixture checked transition evidence, redacted failures and cleanup.");
  } finally { rmSync(folder, { recursive: true, force: true }); }
}
