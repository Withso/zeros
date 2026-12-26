// A throwaway issuer and clean consumer. No provider login or checkout in the install path.
import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { inPowerShell } from "./internal-release/windows-program.mjs";

const standalone = process.argv[2] === "--standalone";
assert.equal(process.argv.length, standalone ? 3 : 2, "Expected only [--standalone]");
// How the records are written, for the first version and for the ones after it: ZEROS_RELEASE_FORMS=2, or 1,2 for the change.
const forms = (process.env.ZEROS_RELEASE_FORMS ?? "1").split(",");
const contents = file => { const { payload } = JSON.parse(readFileSync(file, "utf8")); return JSON.parse(payload); };
const windows = process.platform === "win32";
const node = windows ? "node.exe" : "node";
const command = windows ? "zeros.cmd" : "zeros";
const start = windows ? ["zeros-start.exe"] : [];

const dir = mkdtempSync(join(realpathSync.native(tmpdir()), "host kit "));
const root = join(dir, "install");
const profile = join(dir, "profile");
const key = () => generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" });
const approved = key();

function withDamagedFile(file, check) {
  const original = join(dir, "saved-original");
  renameSync(file, original);
  try {
    writeFileSync(file, "damaged fixture", { mode: 0o700, flag: "wx" });
    check();
  } finally {
    renameSync(original, file);
  }
}

const clean = { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, TMP: dir, TEMP: dir, USERPROFILE: dir,
  ...(windows && { SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec, PATHEXT: process.env.PATHEXT, ProgramFiles: process.env.ProgramFiles,
    ProgramW6432: process.env.ProgramW6432, "ProgramFiles(x86)": process.env["ProgramFiles(x86)"] }) };
const consumer = standalone ? { ...clean, PATH: clean.PATH.split(delimiter)
  .filter(part => part && !existsSync(join(part, node))).join(delimiter) } : clean;
const build = (n, name, signer = approved) => {
  const folder = join(dir, name);
  const args = ["scripts/build-internal-release.mjs", String(n), folder];
  if (standalone && n <= 2) args.push("--standalone");
  const child = spawnSync(process.execPath, args, {
    input: signer, encoding: "utf8", timeout: 120_000, env: { ...clean, ZEROS_RELEASE_FORM: forms[Math.min(n, forms.length) - 1] },
  });
  assert.equal(child.status, 0, "release build");
  return folder;
};
const commandLine = (script, args) => !standalone ? [process.execPath, ["--no-global-search-paths", script, ...args]]
  : windows ? inPowerShell(script, args) : [script, args];
const invoke = (script, args, expectSuccess) => {
  const child = spawnSync(...commandLine(script, args), {
    cwd: dir, env: consumer, encoding: "utf8", timeout: 120_000,
  });
  const action = args[0] === root ? "install" : args[0];
  assert.equal(child.status, expectSuccess ? 0 : 1, action + " exit status");
  return child.stdout + child.stderr;
};
try {
  const a = build(1, "a"), b = build(2, "b"), other = build(3, "other", key());
  const trusted = join(a, "manager.cjs"), installed = join(root, standalone ? command : "zeros.cjs");
  const run = (...args) => invoke(installed, args, true);
  if (standalone) {
    if (!windows && !consumer.PATH.split(delimiter).some(part => existsSync(join(part, "git")))) {
      const tools = join(dir, "tools");
      mkdirSync(tools);
      symlinkSync(clean.PATH.split(delimiter).map(part => join(part, "git")).find(existsSync), join(tools, "git"));
      consumer.PATH = [tools, consumer.PATH].filter(Boolean).join(delimiter);
    }
    assert.equal(spawnSync("node", ["--version"], { cwd: dir, env: consumer }).error?.code, "ENOENT");
    const install = join(a, windows ? "install.cmd" : "install");
    for (const name of [node, "manager.cjs", "NODE-LICENSE", command, ...start]) {
      withDamagedFile(join(a, name), () => {
        const output = invoke(install, [root], false);
        assert.match(output, name === node || name === "manager.cjs"
          ? /Cannot verify the Zeros launcher/ : /Internal host unavailable/, "Damaged " + name);
      });
      assert.equal(existsSync(root), false, "Rejected invalid " + name + " before installation");
    }
    const nextInstaller = join(b, windows ? "install.cmd" : "install");
    writeFileSync(nextInstaller, readFileSync(install));
    invoke(nextInstaller, [root], false);
    assert.equal(existsSync(root), false, "The trusted installer must pin this exact release");
    const receipt = join(a, "bootstrap.json"), record = readFileSync(receipt);
    const altered = JSON.parse(record);
    const signed = altered.signatures?.[0] ?? altered;
    signed.signature = (signed.signature.startsWith("a") ? "b" : "a") + signed.signature.slice(1);
    writeFileSync(receipt, JSON.stringify(altered));
    invoke(install, [root], false);
    assert.equal(existsSync(root), false);
    writeFileSync(receipt, record);
    assert.match(invoke(install, [root], true), /Installed internal host version 1/);
    withDamagedFile(join(root, node), () => {
      assert.match(invoke(installed, ["--help"], false), /Cannot verify the Zeros launcher/);
    });
    assert.deepEqual(readFileSync(join(root, "NODE-LICENSE")), readFileSync(join(a, "NODE-LICENSE")));
    for (const folder of [a, b]) for (const name of [node, "manager.cjs", command]) rmSync(join(folder, name));
    assert.equal(JSON.parse(run("host", "doctor", "--json")).git, true);
  } else {
    invoke(trusted, ["install", root, other], false);
    invoke(trusted, ["install", root, a], true);
  }
  assert.match(run("--help"), /Zeros internal CLI/);
  assert.match(run("build-version"), /version 1/);
  const file = join(b, "host.cjs");
  const body = readFileSync(file);
  writeFileSync(file, "throw Error()");
  invoke(installed, ["update", b], false);
  assert.match(run("build-version"), /version 1/);
  writeFileSync(file, body);
  const interrupted = join(root, ".stage-" + randomUUID());
  if (!windows) {
    mkdirSync(interrupted, { mode: 0o700 });
    writeFileSync(join(interrupted, "host.cjs"), "partial", { flag: "wx" });
    assert.match(run("build-version"), /version 1/);
    assert.match(run("--help"), /Zeros internal CLI/);
    invoke(installed, ["uninstall"], false);
  }
  run("update", b);
  assert.match(run("build-version"), /version 2/);
  if (!windows) {
    assert.equal(readFileSync(join(interrupted, "host.cjs"), "utf8"), "partial");
    rmSync(interrupted, { recursive: true });
  }
  // Exercise a long temporary root like a macOS user's private temp folder.
  // The host fixture still needs a profile short enough for its Unix sockets.
  const smokeRoot = process.platform === "win32" ? dir : join(dir, "installed host with a deliberately long temporary folder");
  if (smokeRoot !== dir) mkdirSync(smokeRoot, { mode: 0o700 });
  const smoke = spawnSync(standalone ? join(root, node) : process.execPath, ["scripts/check-internal-host.mjs", root, "--managed"], {
    timeout: 300_000, env: { ...consumer, TMPDIR: smokeRoot }, stdio: "pipe",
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
  // On Windows it goes on alone, without a window, and whoever started it hears nothing more.
  const automatic = ["update", "--automatic", ...(windows ? ["--detached"] : [])];
  assert.match(run(...automatic), /disabled/);
  const next = build(3, "automatic");
  const [tag, said, , , listed] = contents(join(next, "release.json")), newer = tag.endsWith(".v2");
  const assets = new Set(["release.json", ...(newer ? [] : ["update.json"]), ...(newer ? said.files : listed).map(file => file.name)]);
  const feed = createServer((request, response) => {
    const name = request.url.slice(1);
    if (!assets.has(name)) return response.writeHead(404).end();
    response.end(readFileSync(join(next, name)));
  });
  await new Promise(resolve => feed.listen(0, "127.0.0.1", resolve));
  const policy = join(root, "update-policy.json");
  try {
    writeFileSync(policy, JSON.stringify({ enabled: true, port: feed.address().port }), { flag: "wx", mode: 0o600 });
    const status = await new Promise((resolve, reject) => {
      const child = spawn(...commandLine(installed, automatic), { cwd: dir, env: consumer, stdio: "ignore", timeout: 180000 });
      child.once("error", reject);
      child.once("close", resolve);
    });
    assert.equal(status, 0, "automatic update");
    assert.match(run("build-version"), /version 3/);
    assert.match(run("--help"), /Zeros internal CLI/);
    assert.equal(existsSync(live), true);
  } finally {
    feed.close();
    rmSync(policy, { force: true });
  }
  const unrelated = join(root, "unrelated");
  writeFileSync(unrelated, "preserve me", { flag: "wx" });
  invoke(installed, ["uninstall"], false);
  assert.equal(readFileSync(unrelated, "utf8"), "preserve me");
  rmSync(unrelated);
  writeFileSync(profile, "untouched");
  if (standalone) {
    const license = join(root, "NODE-LICENSE"), original = readFileSync(license);
    writeFileSync(license, "changed");
    invoke(installed, ["uninstall"], false);
    assert.equal(existsSync(live), true);
    writeFileSync(license, original);
  }
  run("uninstall");
  if (standalone) for (const name of [node, command, "NODE-LICENSE", "zeros.cjs", "bootstrap.json", ...start])
    assert.equal(existsSync(join(root, name)), false, name);
  assert.equal(readFileSync(profile, "utf8"), "untouched");
  console.log("Verified", standalone ? "standalone" : "managed", "install, signer, native integrity, manual and automatic update, downgrade refusal, roll-back and uninstall on", process.platform);
} catch (error) {
  console.error("Release check failed", error.code, error instanceof assert.AssertionError ? error.message : "");
  throw error;
} finally {
  rmSync(dir, { force: true, recursive: true, maxRetries: 3 });
}
