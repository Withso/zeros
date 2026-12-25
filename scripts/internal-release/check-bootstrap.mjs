// Builds with Node, then runs the consumer in a separate account home with no Node on PATH.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { chmodSync, createReadStream, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn as pty } from "node-pty";
import { signIndex } from "./standalone-index.mjs";

const windows = process.platform === "win32";
const script = fileURLToPath(new URL(windows ? "bootstrap.ps1" : "bootstrap.sh", import.meta.url));
const dir = mkdtempSync(join(realpathSync.native(windows ? tmpdir() : "/tmp"), "zb-"));
const home = join(dir, "O'Brien 測試");
const source = join(dir, "signed build");
const key = join(dir, "issuer.pub");
const base = join(home, ".local-zeros-dev"), install = join(base, "install");
const signer = generateKeyPairSync("ed25519").privateKey;
const input = signer.export({ type: "pkcs8", format: "pem" });
const shell = windows ? join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe") : "/bin/sh";
const env = { HOME: home, USERPROFILE: home, PATH: "/usr/bin:/bin", LANG: "C.UTF-8" };
if (windows) {
  Object.assign(env, { SystemRoot: process.env.SystemRoot, PROCESSOR_ARCHITECTURE: process.env.PROCESSOR_ARCHITECTURE, ProgramFiles: process.env.ProgramFiles, TEMP: dir, TMP: dir,
    PATH: [join(process.env.SystemRoot, "System32"), join(process.env.SystemRoot, "System32/OpenSSH"), join(process.env.ProgramFiles, "Git/cmd")].join(";") });
}
const options = { cwd: dir, env, timeout: 120000, encoding: "utf8" };
const launch = (location, overrides = {}) => new Promise((done, fail) => {
  const child = spawn(shell, [...(windows ? ["-NoProfile", "-File"] : []), script, location, key],
    { ...options, env: { ...env, ...overrides } });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { output += chunk; });
  child.on("error", fail);
  child.on("close", status => {
    try {
      assert.ok(status === 0 || status === 1);
      assert.equal(output.trim().split(/\r?\n/).length, 1, output);
      done({ status, output });
    } catch (error) { fail(error); }
  });
});
let tamper = "";
const feed = createServer((req, res) => {
  const name = req.url.slice(1);
  if (!readdirSync(source).includes(name)) return res.writeHead(404).end();
  if (tamper === name) return res.end("changed");
  createReadStream(join(source, name)).pipe(res);
});
try {
  mkdirSync(home, { mode: 0o700 });
  assert.equal(spawnSync("node", ["-v"], options).error?.code, "ENOENT");
  assert.equal(spawnSync(process.execPath, ["scripts/build-internal-release.mjs", "1", source, "--standalone"],
    { input, timeout: 120000 }).status, 0);
  writeFileSync(key, readFileSync(join(source, "issuer.pub")));
  await new Promise(done => feed.listen(0, "127.0.0.1", done));
  const origin = "http://127.0.0.1:" + feed.address().port;
  async function refuses(name, pattern, overrides) {
    tamper = name;
    const result = await launch(origin, overrides);
    assert.equal(result.status, 1);
    assert.match(result.output, pattern);
    assert.deepEqual(readdirSync(home), []);
    tamper = "";
  }
  const wrong = join(dir, "wrong");
  mkdirSync(wrong);
  signIndex(wrong, signer, "other");
  const mismatch = await launch(wrong);
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.output, /expected a release/i);
  assert.deepEqual(readdirSync(home), []);
  if (!windows) await refuses("", /missing/i, { PATH: dir });
  await refuses("index.sig", /signature/i);
  await refuses("host.cjs", /integrity/i);
  if (!windows) {
    chmodSync(home, 0o500);
    try { await refuses("", /writable|space/i); } finally { chmodSync(home, 0o700); }
  }
  mkdirSync(base);
  writeFileSync(join(base, "keep"), "untouched");
  assert.equal((await launch(source)).status, 1);
  assert.deepEqual(readdirSync(base), ["keep"]);
  renameSync(base, join(dir, "other"));
  const both = await Promise.all([launch(origin), launch(origin)]);
  assert.equal(both.filter(r => r.output.startsWith("Installed ")).length, 1, JSON.stringify(both));
  assert.ok(both.every(r => /Installed |Reused |in progress/.test(r.output)));
  assert.deepEqual(readdirSync(home), [".local-zeros-dev"]);
  assert.deepEqual(readdirSync(base), ["install"]);
  const command = join(install, windows ? "zeros.ps1" : "zeros");
  const cli = args => spawnSync(windows ? shell : command, [...(windows ? ["-NoProfile", "-File", command] : []), ...args], options);
  assert.match(cli(["build-version"]).stdout, /version 1/);
  assert.equal(JSON.parse(cli(["host", "doctor", "--json"]).stdout).git, true);
  const profile = join(base, "profile");
  const phrase = randomBytes(24).toString("hex");
  async function interact(verb) {
    const args = ["host", verb, "--profile", profile];
    const host = pty(windows ? shell : command, windows ? ["-NoProfile", "-File", command, ...args] : args, { cwd: home, env, cols: 180 });
    const prompts = verb === "init" ? ["New host unlock phrase", "Confirm host unlock phrase", "Store the unlock key"] : ["Host unlock phrase"];
    const answers = [phrase, phrase, "n"];
    let output = "", step = 0, id;
    await new Promise((done, fail) => {
      const limit = setTimeout(() => { host.kill(); fail(Error("Host timed out")); }, 90000);
      host.onExit(({ exitCode }) => {
        clearTimeout(limit);
        if (windows) {
          host._agent.inSocket.destroy();
          host._agent._conoutSocketWorker.dispose();
        }
        if (exitCode || output.includes(phrase) || step !== prompts.length) fail(Error("Unexpected host result"));
        else done();
      });
      host.onData(chunk => {
        output += chunk;
        if (step < prompts.length && output.includes(prompts[step])) host.write(answers[step++] + "\r");
        if (!id && output.includes("Zeros host is running")) {
          try {
            id = JSON.parse(cli(["host", "status", "--json", "--profile", profile]).stdout).hostId;
            assert.equal(cli(["host", "stop", "--profile", profile]).status, 0);
          } catch (error) { host.kill(); fail(error); }
        }
      });
    });
    return id;
  }
  await interact("init");
  const id = windows ? null : await interact("start");
  writeFileSync(join(profile, "keep"), "untouched");
  const again = await launch(source);
  assert.equal(again.status, 0, again.output);
  assert.match(again.output, /^Reused /);
  assert.equal(readFileSync(join(profile, "keep"), "utf8"), "untouched");
  if (!windows) {
    assert.ok(id);
    assert.equal(await interact("start"), id);
  }
  // Uninstall keeps the profile. Installing again must not ask anyone to look at, or delete, their own work.
  assert.match(cli(["uninstall"]).stdout, /Profiles retained/);
  const reinstalled = await launch(source);
  assert.equal(reinstalled.status, 0, reinstalled.output);
  assert.match(reinstalled.output, /^Installed /);
  assert.equal(readFileSync(join(profile, "keep"), "utf8"), "untouched");
  if (!windows) assert.equal(await interact("start"), id);
  writeFileSync(join(install, "zeros.cjs"), "changed");
  assert.equal((await launch(source)).status, 1);
  assert.equal(readFileSync(join(install, "zeros.cjs"), "utf8"), "changed");
  console.log("Verified standalone bootstrap, refusals, parallel installation and reuse on", process.platform);
} finally {
  feed.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}
