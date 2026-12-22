import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

for (const name of ["ubuntu", "mac"]) {
  const result = spawnSync(process.execPath, ["scripts/internal-release/native-" + name + ".mjs"], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.equal(result.stderr, "");
  assert.deepEqual(JSON.parse(result.stdout), { platform: name, ok: false, step: "arguments" });
}
console.log("Native entry points refuse an unconfirmed machine.");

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
  const { mkdtempSync, writeFileSync, rmSync, readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const folder = mkdtempSync(join(tmpdir(), "batch-control-"));
  try {
    const driver = join(folder, "session");
    writeFileSync(driver, `#!/bin/sh
echo "$1" >> "$LOG"
case "$1" in
  prepare) echo '{"ok":true,"storage":"keychain","bootstrap":true,"service":true}' ;;
  cycle) echo '{"ok":true,"beforeSession":1,"afterSession":'"$AFTER"'}' ;;
  verify) echo '{"ok":true,"updated":true,"rolledBack":true,"power":true}' ;;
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
    console.log("Session driver fixture checked transition evidence and cleanup.");
  } finally { rmSync(folder, { recursive: true, force: true }); }
}
