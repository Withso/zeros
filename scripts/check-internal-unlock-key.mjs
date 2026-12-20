// Stores, reads and removes a host profile's unlock key with the platform's
// real storage: the login Keychain on macOS, DPAPI on Windows, systemd-creds
// or the user-only file on Linux. Run on the target after building the host:
// node scripts/check-internal-unlock-key.mjs <package-directory>
// It needs no terminal of its own: it drives the CLI through a pseudo-terminal.
// Every key it stores is removed again, also when a step fails.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";

const pty = createRequire(import.meta.url)("node-pty");
const pkg = resolve(process.argv[2]);
// The native form expands a short 8.3 TEMP, which the profile path check refuses.
const temp = realpathSync.native(mkdtempSync(join(tmpdir(), "uk-")));
const home = join(temp, "home");
mkdirSync(home);
// The login Keychain is found through the real home folder.
const env = { PATH: process.env.PATH, HOME: process.platform === "darwin" ? process.env.HOME : home, USERPROFILE: home,
  TMPDIR: temp, TEMP: temp, TMP: temp,
  ...(process.platform === "win32" && { SystemRoot: process.env.SystemRoot, ProgramFiles: process.env.ProgramFiles,
    ProgramW6432: process.env.ProgramW6432, "ProgramFiles(x86)": process.env["ProgramFiles(x86)"], APPDATA: join(home, "Roaming"), LOCALAPPDATA: join(home, "Local") }) };
const phrase = randomBytes(32).toString("hex");
const launcher = ["--no-global-search-paths", join(pkg, "zeros.cjs")];
const profile = join(temp, "h");
const entryFile = join(profile, "unlock-key");
const expected = { darwin: ["keychain"], win32: ["dpapi"], linux: ["systemd-creds-tpm2", "systemd-creds-host", "user-file"] }[process.platform];
assert.ok(expected, "Unsupported platform");

function run(...argv) {
  const result = spawnSync(process.execPath, [...launcher, "host", ...argv, "--profile", profile], { cwd: temp, env, timeout: 60_000, encoding: "utf8" });
  return { status: result.status, output: result.stdout + result.stderr };
}

/** Runs a host command in a terminal, answering each prompt in turn. */
function interact(argv, answers) {
  const child = pty.spawn(process.execPath, [...launcher, "host", ...argv, "--profile", profile], { cwd: temp, env, cols: 220, rows: 50 });
  let output = "";
  return new Promise((done, fail) => {
    const timer = setTimeout(() => {
      child.kill();
      fail(Error("Timed out: " + argv.join(" ")));
    }, 90_000);
    child.onData(chunk => {
      output += chunk;
      if (answers.length && output.includes(answers[0][0])) child.write(answers.shift()[1] + "\r");
    });
    child.onExit(({ exitCode }) => {
      clearTimeout(timer);
      if (process.platform === "win32") {
        child._agent.inSocket.destroy();
        child._agent._conoutSocketWorker.dispose();
      }
      assert.ok(!output.includes(phrase), "The phrase was echoed");
      done({ status: exitCode, output: output.replace(/\r?\n/g, " ") });
    });
  });
}

/** Whether the entry's Keychain item exists. Reads no secret. */
function keychainItem(account) {
  return spawnSync("/usr/bin/security", ["find-generic-password", "-a", account, "-s", "build.zeros.host-unlock"], { stdio: "ignore" }).status === 0;
}

const store = answer => interact(["unlock-key", "store"], [["Host unlock phrase", answer]]);
let account;
try {
  const init = await interact(["init"], [["New host unlock phrase", phrase], ["Confirm host unlock phrase", phrase], ["Store the unlock key", "y"]]);
  assert.equal(init.status, 0, init.output);
  const kind = /Stored the unlock key: ([a-z0-9-]+)\./.exec(init.output)?.[1];
  assert.ok(expected.includes(kind), "Unexpected storage: " + kind);
  const entry = readFileSync(entryFile, "utf8");
  assert.ok(!entry.includes(phrase));
  if (kind === "keychain") {
    account = JSON.parse(entry).account;
    assert.ok(keychainItem(account), "No Keychain item");
  }
  const status = run("unlock-key", "status");
  assert.equal(status.status, 0);
  assert.match(status.output, new RegExp(`Unlock key stored: ${kind}\\.`));

  const again = await store(phrase);
  assert.equal(again.status, 1);
  assert.match(again.output, /already stored/);

  const removed = run("unlock-key", "remove");
  assert.equal(removed.status, 0, removed.output);
  assert.match(removed.output, /Removed the stored unlock key/);
  assert.ok(!existsSync(entryFile));
  if (account) assert.ok(!keychainItem(account), "The Keychain item was kept");
  assert.match(run("unlock-key", "status").output, /No unlock key is stored/);

  const wrong = await store(randomBytes(32).toString("hex"));
  assert.equal(wrong.status, 1);
  assert.match(wrong.output, /not this profile's unlock phrase/);
  assert.ok(!existsSync(entryFile));

  const stored = await store(phrase);
  assert.equal(stored.status, 0, stored.output);
  assert.match(stored.output, new RegExp(`Stored the unlock key: ${kind}\\.`));
  if (kind === "keychain") {
    account = JSON.parse(readFileSync(entryFile, "utf8")).account;
    assert.ok(keychainItem(account));
  }
  assert.equal(run("unlock-key", "remove").status, 0);
  if (account) assert.ok(!keychainItem(account));
  console.log("Unlock key checks passed on", process.platform, "with", kind);
} finally {
  if (existsSync(entryFile)) run("unlock-key", "remove");
  if (account && keychainItem(account)) console.error("A Keychain item for build.zeros.host-unlock was left behind; remove it in Keychain Access.");
  rmSync(temp, { recursive: true, force: true });
}
