// A throwaway issuer and clean consumer. No provider login or checkout in the install path.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(realpathSync(tmpdir()), "host kit "));
const root = join(dir, "install");
const profile = join(dir, "profile");
const key = () => generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" });
const approved = key();
const clean = { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, TMP: dir, TEMP: dir, USERPROFILE: dir,
  ...(process.platform === "win32" && { SystemRoot: process.env.SystemRoot, ProgramFiles: process.env.ProgramFiles,
    ProgramW6432: process.env.ProgramW6432, "ProgramFiles(x86)": process.env["ProgramFiles(x86)"] }) };
const build = (n, name, signer = approved) => {
  const folder = join(dir, name);
  const child = spawnSync(process.execPath, ["scripts/build-internal-release.mjs", String(n), folder], {
    input: signer, encoding: "utf8", timeout: 120_000, env: clean,
  });
  assert.equal(child.status, 0, "release build");
  return folder;
};
const invoke = (script, args, expectSuccess) => {
  const child = spawnSync(process.execPath, ["--no-global-search-paths", script, ...args], {
    cwd: dir, env: clean, encoding: "utf8", timeout: 120_000,
  });
  assert.equal(child.status, expectSuccess ? 0 : 1, args[0]);
  return child.stdout + child.stderr;
};
try {
  const a = build(1, "a"), b = build(2, "b"), other = build(3, "other", key());
  const trusted = join(a, "manager.cjs"), installed = join(root, "zeros.cjs");
  const run = (...args) => invoke(installed, args, true);
  invoke(trusted, ["install", root, other], false);
  invoke(trusted, ["install", root, a], true);
  assert.match(run("--help"), /Zeros internal CLI/);
  assert.match(run("build-version"), /version 1/);
  const file = join(b, "host.cjs");
  const body = readFileSync(file);
  writeFileSync(file, "throw Error()");
  invoke(installed, ["update", b], false);
  assert.match(run("build-version"), /version 1/);
  writeFileSync(file, body);
  run("update", b);
  assert.match(run("build-version"), /version 2/);
  // Exercise a long temporary root like a macOS user's private temp folder.
  // The host fixture still needs a profile short enough for its Unix sockets.
  const smokeRoot = process.platform === "win32" ? dir : join(dir, "installed host with a deliberately long temporary folder");
  if (smokeRoot !== dir) mkdirSync(smokeRoot, { mode: 0o700 });
  const smoke = spawnSync(process.execPath, ["scripts/check-internal-host.mjs", root, "--managed"], {
    timeout: 300_000, env: { ...clean, TMPDIR: smokeRoot }, stdio: "pipe",
  });
  assert.equal(smoke.status, 0, "Installed host lifecycle");
  invoke(installed, ["update", a], false);
  invoke(installed, ["update", other], false);
  // A version an update rolled back: removed on request, then skipped unless retried.
  invoke(installed, ["update", "--roll-back"], false);
  writeFileSync(join(root, "rejected-build"), JSON.stringify({ version: 2, at: new Date().toISOString() }));
  run("update", "--roll-back");
  assert.match(run("build-version"), /version 1/);
  assert.match(invoke(installed, ["update", b], false), /Version 2 was rolled back .* Add --retry/);
  run("update", b, "--retry");
  assert.match(run("build-version"), /version 2/);
  assert.throws(() => readFileSync(join(root, "rejected-build")));
  // The update lock is released with each run.
  assert.equal(existsSync(join(root, "update.lock")), false);
  const live = join(root, "build-2", "sqlite.node"), saved = readFileSync(live);
  writeFileSync(live, "modified");
  invoke(installed, ["--help"], false);
  writeFileSync(live, saved);
  assert.match(run("--help"), /Zeros internal CLI/);
  const unrelated = join(root, "unrelated");
  writeFileSync(unrelated, "preserve me", { flag: "wx" });
  invoke(installed, ["uninstall"], false);
  assert.equal(readFileSync(unrelated, "utf8"), "preserve me");
  rmSync(unrelated);
  writeFileSync(profile, "untouched");
  run("uninstall");
  assert.equal(readFileSync(profile, "utf8"), "untouched");
  console.log("Verified install, signer, native integrity, update, downgrade refusal, roll-back and uninstall on", process.platform);
} finally {
  rmSync(dir, { force: true, recursive: true, maxRetries: 3 });
}
