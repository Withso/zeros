import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import {
  chmodSync, closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, realpathSync,
  rmSync, statfsSync, writeFileSync, writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

assert.equal(process.platform, "linux");
assert.equal(process.argv.length, 3, "Supply an empty private tmpfs mount.");
assert.notEqual(process.getuid(), 0);
const mount = realpathSync.native(process.argv[2]);
const stat = lstatSync(mount);
const fs = statfsSync(mount);
assert.equal(fs.type, 0x01021994, "Expected tmpfs.");
assert.ok(fs.blocks * fs.bsize <= 256 * 1024 * 1024);
assert.notEqual(stat.dev, lstatSync(dirname(mount)).dev);
assert.equal(stat.uid, process.getuid());
assert.equal(stat.mode & 0o777, 0o700);
assert.deepEqual(readdirSync(mount), []);

const work = mkdtempSync(join(mount, "limited-"));
const scratch = mkdtempSync(join(realpathSync.native(tmpdir()), "zeros-distribution-"));
const env = { HOME: scratch, TMPDIR: scratch, PATH: process.env.PATH };
const signer = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" });
const first = join(scratch, "first"), next = join(scratch, "next");
const install = join(first, "install"), root = join(work, "installed"), zeros = join(root, "zeros");
function run(program, args, expected = 0, input) {
  const result = spawnSync(program, args, { env, input, timeout: 120000, encoding: "utf8" });
  assert.ifError(result.error);
  assert.equal(result.status, expected, `${args[0]} exit status`);
  return result.stdout + result.stderr;
}
function limited(space, dir, check) {
  const filler = join(work, "filler"), probe = join(dir, "probe");
  const block = Buffer.alloc(1024 * 1024);
  try {
    if (space) {
      const fd = openSync(filler, "wx", 0o600);
      try {
        let left = statfsSync(mount).bavail * fs.bsize - 128 * 1024;
        while (left > 0) left -= writeSync(fd, block, 0, Math.min(left, block.length));
      } finally { closeSync(fd); }
    } else chmodSync(dir, 0o500);
    assert.throws(() => writeFileSync(probe, block, { flag: "wx" }), { code: space ? "ENOSPC" : "EACCES" });
    if (space) rmSync(probe);
    check();
  } finally {
    if (space) rmSync(filler, { force: true });
    else chmodSync(dir, 0o700);
  }
}

try {
  run(process.execPath, ["scripts/build-internal-release.mjs", "1", first, "--standalone"], 0, signer);
  run(process.execPath, ["scripts/build-internal-release.mjs", "2", next], 0, signer);
  for (const space of [false, true]) {
    const parent = join(work, space ? "full" : "readonly");
    mkdirSync(parent, { mode: 0o700 });
    const dest = join(parent, "installation");
    limited(space, parent, () => run(install, [dest], 1));
    assert.equal(existsSync(join(dest, "zeros")), false);
    assert.equal(existsSync(join(dest, "build-1")), false);
  }
  const home = join(work, "bootstrap");
  mkdirSync(home, { mode: 0o700 });
  for (const space of [false, true]) {
    limited(space, home, () => {
      const result = spawnSync("/bin/sh", ["scripts/internal-release/bootstrap.sh", first, join(first, "issuer.pub")], {
        env: { HOME: home, PATH: "/usr/bin:/bin" }, timeout: 60000, encoding: "utf8",
      });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /^Zeros install failed\.[^\n]*space[^\n]*\n$/);
      assert.deepEqual(readdirSync(home), []);
    });
  }
  run(install, [root]);
  for (const space of [false, true]) {
    limited(space, root, () => {
      run(zeros, ["update", next], 1);
      assert.equal(existsSync(join(root, "build-2")), false);
      if (space) assert.match(run(zeros, ["--help"]), /Zeros internal CLI/);
    });
    assert.match(run(zeros, ["build-version"]), /version 1/);
    assert.equal(JSON.parse(run(zeros, ["host", "doctor", "--json"])).git, true);
  }
  run(zeros, ["update", next]);
  assert.match(run(zeros, ["build-version"]), /version 2/);
  run(zeros, ["uninstall"]);
  console.log("Verified Linux EACCES and ENOSPC on bootstrap, standalone install and update, version 1 reuse and version 2 retry.");
} finally {
  rmSync(work, { recursive: true, force: true });
  rmSync(scratch, { recursive: true, force: true });
}
