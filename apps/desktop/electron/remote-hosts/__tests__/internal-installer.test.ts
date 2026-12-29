import { spawn, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import * as fs from "node:fs";
import { createServer } from "node:http";
import { createServer as createSecureServer } from "node:https";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import ts from "typescript";
import { expect, it, onTestFinished } from "vitest";
import { hostApprovalCode } from "../../../src/engine/host/approval-args";
import { mirrorServiceFolder, mirrorServiceLabel, mirrorServiceSpec } from "../../../src/engine/host/mirror-service";
import { hostProfileLayout } from "../../../src/engine/host/profile";
import { acquireHostProfileLock } from "../../../src/engine/host/profile-lock";
import { hostServiceSpec, systemdUnit } from "../../../src/engine/host/service-definition";
import { testCertificate } from "./fixtures/test-certificate";
import { UpdateRefused, type PublishedVersion } from "../internal-service-update";

// Run the installer's CLI entry with a private argv and no real services or processes.
const code = ts.transpileModule(fs.readFileSync(new URL("../internal-installer.ts", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
// Absent from the Node 22 that some test shards run.
const { DatabaseSync } = (process.getBuiltinModule("node:sqlite" as "node:fs") ?? {}) as unknown as { DatabaseSync: new (file: string, options?: object) => { exec(sql: string): void; close(): void; prepare(sql: string): { all(): unknown[]; run(...values: unknown[]): void } } };
const load = createRequire(new URL("../internal-installer.ts", import.meta.url));

function update(fault: "before" | "rename" | "sync" | "record" | "stat" | "run-lock" | "install-lock" | "none" |
    "full" | "partial" | "unexpected" | "indirect" | "unprotected" | "uninstall-partial") {
  const dir = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "zeros-publication-")));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "installation"), source = join(dir, "package"), target = join(root, "build-2");
  fs.mkdirSync(root);
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  function release(dir: string, version: number) {
    fs.mkdirSync(dir);
    const files = ["zeros.cjs", "host.cjs", "sqlite.node", "pty.node"].map(name => {
      const data = Buffer.from(name);
      fs.writeFileSync(join(dir, name), data);
      return { name, bytes: data.length, digest: createHash("sha256").update(data).digest("hex") };
    });
    const payload = JSON.stringify(["zeros.internal.release.v1", "linux", process.arch, version, files]);
    const signature = sign(null, Buffer.from(payload), privateKey).toString("base64url");
    fs.writeFileSync(join(dir, "release.json"), JSON.stringify({ payload, signature }));
  }
  release(join(root, "build-1"), 1);
  release(source, 2);
  const stage = join(root, ".stage-3406cac0-b22a-4372-853c-e49c569697f9");
  if (fault === "partial" || fault === "unexpected" || fault === "uninstall-partial" || fault === "unprotected") {
    fs.mkdirSync(stage, { mode: 0o700 });
    fs.writeFileSync(join(stage, fault === "unexpected" ? ".keep" : "host.cjs"), "partial");
  }
  if (fault === "indirect") fs.symlinkSync(source, stage, "junction");
  const rejected = join(root, "rejected-build");
  if (fault === "record") fs.writeFileSync(rejected, JSON.stringify({ version: 1, at: new Date().toISOString() }));
  const fail = () => { throw new Error("injected failure"); };
  const modules: Record<string, unknown> = {
    "../../src/engine/host/installation-exchange": {},
    "../../src/engine/host/release-feed": {},
    "node:fs": {
      ...fs,
      writeFileSync(fd: number, bytes: Buffer) {
        if (fault === "full" && bytes.toString() === "host.cjs") {
          fs.writeFileSync(fd, bytes.subarray(0, 2));
          throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
        }
        fs.writeFileSync(fd, bytes);
      },
      renameSync(from: string, to: string) {
        if (fault === "before") fail();
        fs.renameSync(from, to);
        if (fault === "rename") fail();
      },
      lstatSync(file: string, options?: { bigint: true }) {
        if (file === target && fault === "stat") fail();
        if (file === stage && !options?.bigint) {
          // The virtual CLI runs on Linux even when the test runs on NTFS.
          const info = fs.lstatSync(file);
          info.mode = (info.mode & ~0o777) | (fault === "unprotected" ? 0o755 : 0o700);
          return info;
        }
        return fs.lstatSync(file, options);
      },
      unlinkSync(file: string) {
        if (file === rejected && fault === "record") fail();
        fs.unlinkSync(file);
      },
    },
    "./controller-identity": { syncDirectory: (dir: string) => { if (dir === root && fault === "sync") fail(); } },
    "./host-install": { lockHostInstallation: () => ({ owned() {}, lock: { release() { if (fault === "install-lock") fail(); } } }) },
    "../../src/cli-place": { builtPlace: null },
    "../../src/engine/host/approval-args": { hostApprovalCode },
    "../../src/engine/host/private-file": {},
    "../../src/engine/host/move-folder": { renamePatiently: (from: string, to: string) => (modules["node:fs"] as typeof fs).renameSync(from, to) },
    "../../src/engine/host/update-record": { PENDING_UPDATE: "pending-update", UPDATE_ID: "pending-update-id" },
    "../../src/engine/host/update-files": { UPDATE_FILES: [] },
    "../../src/engine/host/profile": { hostProfileLayout: (root: string) => ({ root }) },
    "../../src/engine/host/service-definition": { WINDOWS_START: "zeros-start.exe" },
    "../../src/engine/host/service-install": { lingering: () => false, withoutSystemd: () => true },
    "../../src/engine/host/service-exit": { SERVICE_EXIT: { ended: 6 } },
    "../../src/engine/host/service-marker": { SERVICE_MARKER_FILE: "service-stopped", SERVICE_CONFIG_FILE: "service.json" },
    "../../src/cli-name": { commandHere: () => "zeros", nameCommands: () => {}, removeStartFile: () => {} },
    "../../src/engine/host/windows-profile": {},
    "../../src/engine/host/profile-lock": { acquireHostProfileLock: () => ({ release() { if (fault === "run-lock") fail(); } }) },
    "./internal-service-update": { UpdateRefused, clearPending() {}, serviceAwareUpdate: (_root: string, publish: () => PublishedVersion) => publish().version },
  };
  const launcher = join(root, "zeros.cjs");
  const argv = fault === "uninstall-partial" ? ["node", launcher, "uninstall"] : ["node", launcher, "update", source];
  const cli = { argv, versions: { node: "24" }, platform: "linux", arch: process.arch, exitCode: 0 };
  const output: string[] = [];
  runInNewContext(code, {
    __filename: launcher, __ZEROS_INTERNAL_ISSUER__: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    process: cli, exports: {}, Buffer, console: { log() {}, error: (line: string) => output.push(line) },
    require: (id: string) => modules[id] ?? load(id),
  });
  return { exit: cli.exitCode, published: fs.existsSync(target), output: output.join("\n"),
    entries: fs.readdirSync(root), oldBuild: fs.existsSync(join(root, "build-1", "release.json")),
    partial: fs.existsSync(join(stage, "host.cjs")) ? fs.readFileSync(join(stage, "host.cjs"), "utf8") : null };
}

it("keeps the previous install runnable after a short write fills the disk", () => {
  expect(update("full")).toMatchObject({ exit: 1, published: false, oldBuild: true, entries: ["build-1"], output: "There is no space left on this computer. Make some room, then try again." });
});

it("can retry an interrupted update without executing or deleting its unfinished files", () => {
  expect(update("partial")).toMatchObject({ exit: 0, published: true, partial: "partial", oldBuild: true });
});

it.each(["unexpected", "indirect", "unprotected", "uninstall-partial"] as const)("does not trust or remove unverified staging content (%s)", fault => {
  expect(update(fault)).toMatchObject({ exit: 1, oldBuild: true, published: false });
});

it.each(["rename", "sync", "record", "stat", "run-lock", "install-lock"] as const)("signals uncertain publication with exit 8 after failure at %s", fault => {
  expect(update(fault)).toMatchObject({ published: true, exit: 8, output: expect.stringMatching(/version 2/i) });
});

it("keeps ordinary failure before publication distinct from success", () => {
  expect(update("before")).toMatchObject({ published: false, exit: 1 });
  expect(update("none")).toMatchObject({ published: true, exit: 0 });
});

const signedLauncher = generateKeyPairSync("ed25519");
let bundle: Uint8Array;

async function interrupted() {
  const home = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "zeros-recovery-")));
  onTestFinished(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = join(home, "installation"), launcher = join(root, "zeros.cjs"), source = join(home, "candidate");
  const preload = join(home, "interrupt.cjs");
  fs.mkdirSync(root, { mode: 0o700 });
  bundle ??= (await build({
    entryPoints: [fileURLToPath(new URL("../internal-installer.ts", import.meta.url))], bundle: true, write: false,
    platform: "node", format: "cjs", target: "node24",
    define: { __ZEROS_INTERNAL_ISSUER__: JSON.stringify(signedLauncher.publicKey.export({ type: "spki", format: "der" }).toString("base64")),
      "import.meta.url": "entryUrl" },
    banner: { js: 'const entryUrl = require("node:url").pathToFileURL(__filename).href;' },
  })).outputFiles[0]!.contents;
  fs.writeFileSync(launcher, bundle);
  function release(path: string, version: number) {
    fs.mkdirSync(path, { mode: 0o700 });
    const files = ["zeros.cjs", "host.cjs", "sqlite.node", "pty.node"].map(name => {
      const data = Buffer.from(name === "zeros.cjs" ? "require(process.env.FIXTURE)(process.argv.slice(2));" : name);
      fs.writeFileSync(join(path, name), data);
      return { name, bytes: data.length, digest: createHash("sha256").update(data).digest("hex") };
    });
    const payload = JSON.stringify(["zeros.internal.release.v1", process.platform, process.arch, version, files]);
    const signature = sign(null, Buffer.from(payload), signedLauncher.privateKey).toString("base64url");
    fs.writeFileSync(join(path, "release.json"), JSON.stringify({ payload, signature }));
  }
  release(join(root, "build-1"), 1);
  release(source, 2);
  const manager = join(home, ".config/systemd/user");
  fs.mkdirSync(manager, { recursive: true });
  for (const profile of ["a", "b", "off"]) {
    const dir = join(home, profile);
    const config = { profileId: randomUUID(), launcher, node: process.execPath };
    fs.mkdirSync(join(dir, "data"), { recursive: true });
    for (const db of ["host.db", "zeros.db"]) fs.writeFileSync(join(dir, "data", db), "");
    fs.writeFileSync(join(dir, "service.json"), JSON.stringify(config), { mode: 0o600 });
    const spec = hostServiceSpec(dir, config);
    fs.writeFileSync(join(manager, spec.label + ".service"), systemdUnit(spec));
    if (profile !== "off") fs.writeFileSync(join(dir, "running"), "");
  }
  // Run the installed updater and its real locks, interrupting it at the OS service and publication boundaries.
  fs.writeFileSync(preload, `
    const fs = require("node:fs"), cp = require("node:child_process"), path = require("node:path");
    const stage = process.env.INTERRUPT;
    const cut = where => {
      if (stage === where) process.kill(process.pid, "SIGKILL");
      if (stage !== "hold-" + where || fs.existsSync("resume")) return;
      fs.writeFileSync("held", where);
      const deadline = Date.now() + 15000;
      while (!fs.existsSync("resume")) {
        if (Date.now() > deadline) throw Error("Updater not released");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    };
    const published = () => fs.existsSync("installation/build-2");
    if (stage?.startsWith("restore-")) published.gone = !published() && fs.existsSync("installation/pending-update");
    if (stage === "remounted") for (const method of ["lstatSync", "statSync", "fstatSync"]) {
      const stat = fs[method];
      fs[method] = (file, opts) => {
        const info = stat(file, opts);
        if (info && opts?.bigint) info.dev += 1n;
        return info;
      };
    }
    if (stage === "no-space") {
      const write = fs.writeFileSync;
      fs.writeFileSync = (file, ...rest) => {
        // An open file whose content finds no room: the name is made, the content is not.
        if (typeof file === "number") throw Object.assign(new Error("No space left"), { code: "ENOSPC" });
        return write(file, ...rest);
      };
    }
    if (stage?.startsWith("full-")) {
      const open = fs.openSync;
      const failAt = Number(stage.split("-")[1]);
      let saves = 0;
      fs.openSync = (file, flags, mode) => {
        if (typeof file === "string" && path.basename(file).startsWith(".pending-update.") && ++saves === failAt)
          throw Object.assign(new Error("No space left"), { code: "ENOSPC" });
        return open(file, flags, mode);
      };
    }
    const move = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (path.basename(to) === "build-2") cut("publishing");
      move(from, to);
      if (path.basename(to) === "build-2") cut("published");
      if (path.basename(from) === "build-2") { published.gone = true; cut("removed"); }
    };
    function service(args) {
      const label = args.includes("--label") && args[args.indexOf("--label") + 1];
      const whole = args.at(-1) === "--json", dir = label ? path.join(".zeros-cli-dev/services", label) : args.at(whole ? -2 : -1);
      const flag = path.join(dir, "running");
      const verb = args[1] === "service" && !args.includes("--serving") ? args[2] : "health";
      const active = fs.existsSync(flag);
      if (verb === "status") console.log("Host service: enabled, " + (active ? "running (supervisor process 9)." : "not running."));
      if (verb === "status" && process.env.GONE === path.basename(dir)) process.exitCode = 1;
      if (verb === "stop" && (stage === "busy" ? args.includes("--if-idle") : stage === "adding" && args.includes("--by-itself"))) process.exitCode = 1;
      else if (verb === "stop" || verb === "disable") fs.rmSync(flag, {force:true});
      if (verb === "disable") {
        const config = JSON.parse(fs.readFileSync(path.join(dir, "service.json")));
        fs.unlinkSync(path.join(".config/systemd/user/build.zeros.host." + config.profileId + ".service"));
        fs.unlinkSync(path.join(dir, "service.json"));
      }
      if (verb === "start") {
        // Every host of a new version marks its profile before it opens it. An older one ("open") doesn't.
        if (published() && process.env.MIGRATE && process.env.MIGRATE !== "open")
          fs.writeFileSync(path.join(dir, "update-wait"), fs.readFileSync("installation/pending-update-id"), { mode: 0o600 });
        if (stage === "full-3-down" || (published() && process.env.REJECT)) process.exitCode = 1;
        else fs.writeFileSync(flag, "");
        if (process.env.MIGRATE && published() && path.basename(dir) === "a") migrate(path.join(dir, "data"));
      }
      if (verb === "health" && !active) process.exitCode = 3;
      if (whole && active) {
        if (process.env.NEVER_SERVES === path.basename(dir)) process.exitCode = 3;
        else { fs.rmSync(path.join(dir, "update-wait"), { force: true }); console.log(JSON.stringify({ running: true })); }
      }
      fs.appendFileSync("events", path.basename(dir) + " " + verb + "\\n");
    }
    // As a new version's first start does: a copy, then its own changes, killed before SQLite folds its log back in.
    function migrate(data) {
      const { DatabaseSync } = require("node:sqlite");
      for (const name of process.env.MIGRATE === "one" ? ["host.db"] : ["host.db", "zeros.db"]) {
        const file = path.join(data, name), db = new DatabaseSync(file);
        db.exec("VACUUM INTO '" + file + ".pre-migration-v5-20261221T000000Z.bak'");
        db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; ALTER TABLE notes ADD COLUMN later TEXT; UPDATE notes SET text = 'migrated'; CREATE TABLE later(id)");
      }
      if (process.env.MIGRATE !== "late") process.kill(process.pid, "SIGKILL");
    }
    if (process.env.NEVER_SERVES) {
      const wait = Atomics.wait, now = Date.now;
      let waited = 0;
      Atomics.wait = (array, index, value, ms) => ms === 2000 ? (waited += 60000, "timed-out") : wait(array, index, value, ms);
      Date.now = () => now() + waited;
    }
    const step = Number(stage?.startsWith("restore-") && stage.slice(8));
    let steps = 0;
    if (step || stage === "full") for (const method of ["openSync", "renameSync", "unlinkSync"]) {
      const real = fs[method];
      fs[method] = (file, ...rest) => {
        const name = path.basename(file), record = /^\\.?pending-update/.test(name);
        if (step && published.gone && (record || path.basename(path.dirname(file)) === "data") && ++steps === step) process.kill(process.pid, "SIGKILL");
        // Nothing has room until the updater gives up what it held.
        if (stage === "full" && method === "openSync" && rest.length > 1 && published.once &&
            fs.readdirSync("installation").some(name => name.startsWith(".pending-update.") && fs.lstatSync("installation/" + name).size > 60000))
          throw Object.assign(new Error("No space left"), { code: "ENOSPC" });
        const result = real(file, ...rest);
        if (method === "renameSync" && path.basename(rest[0]) === "build-2") published.once = true;
        return result;
      };
    }
    module.exports = stage === "hold-dispatch" ? args => setImmediate(() => {
      cut("dispatch");
      service(args);
    }) : service;
    const spawn = cp.spawnSync;
    let firstHealthy;
    cp.spawnSync = (file, args, options) => {
      const verb = args[3] === "service" ? args[4] : "health";
      if (verb === "status") cut("inventory");
      if (verb === "stop") cut(published() ? "rollback" : "before");
      const result = spawn(file, args, options);
      if (verb === "stop") cut("between");
      if (verb === "health") cut(args.at(-1) === "--json" ? "starting" : "health");
      if (verb === "health" && stage === "drop" && published()) {
        if (firstHealthy) fs.unlinkSync(firstHealthy);
        else firstHealthy = path.join(args.at(-1), "running");
      }
      return result;
    };
  `);
  function run(stage = "", args = ["update", source], env = {}) {
    const child = spawnSync(process.execPath, ["--require", preload, launcher, ...args], {
      cwd: home, encoding: "utf8", timeout: 20000, env: { HOME: home, PATH: process.env.PATH, FIXTURE: preload,
        INTERRUPT: stage, REJECT: ["fail", "rollback", "removed"].includes(stage) ? "1" : "", ...env },
    });
    return { status: child.status, signal: child.signal, output: child.stdout + child.stderr };
  }
  const active = () => ["a", "b", "off"].filter(name => fs.existsSync(join(home, name, "running")));
  return { root, home, run, active, manager, launcher, release, source, preload, pending: join(root, "pending-update"), events: () => fs.readFileSync(join(home, "events"), "utf8") };
}

// The installed launcher runs only on Node 24. CI's build job has it; the Node 22 test shards skip these.
const installed = it.runIf(process.platform === "linux" && process.versions.node.startsWith("24."));

installed.each(["before", "between", "publishing", "published", "health", "starting", "rollback", "removed"])(
  "resumes a signed update interrupted at %s", async stage => {
    const fixture = await interrupted();
    expect(fixture.run(stage)).toMatchObject({ signal: "SIGKILL" });
    if (stage === "between") expect(fixture.active()).toHaveLength(1);
    if (stage === "published" || stage === "publishing") expect(fixture.active()).toEqual([]);
    const rollback = ["removed", "rollback"].includes(stage);
    const retry = fixture.run();
    expect(retry.status, retry.output).toBe(rollback ? 1 : 0);
    expect(fixture.active()).toEqual(["a", "b"]);
    expect(fs.existsSync(join(fixture.root, "build-2"))).toBe(!rollback);
    expect(fs.existsSync(fixture.pending)).toBe(false);
    // Once on the version before, then its databases and its whole start on the new one.
    if (stage === "publishing") expect(fixture.events().split("a health")).toHaveLength(4);
    expect(fixture.events()).toMatch(/a health/);
    expect(fixture.events()).toMatch(/b health/);
    expect(fixture.events()).not.toContain("off start");
  }, 30000);

function launch(f: Awaited<ReturnType<typeof interrupted>>, stage: string, args: string[]) {
  const child = spawn(process.execPath, ["--require", f.preload, f.launcher, ...args], {
    cwd: f.home, timeout: 25000, env: { HOME: f.home, PATH: process.env.PATH, FIXTURE: f.preload,
      INTERRUPT: stage, REJECT: stage === "hold-rollback" ? "1" : "" },
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { output += chunk; });
  const exit = new Promise<number | null>(done => child.on("close", done));
  return { child, exit, output: () => output };
}

installed.each(
  ["inventory", "before", "publishing", "health", "rollback"].flatMap(stage =>
    ["stop", "disable"].map(verb => ({ stage, verb }))),
)("honors an owner $verb during update at $stage", async ({ stage, verb }) => {
  const f = await interrupted();
  const update = launch(f, "hold-" + stage, ["update", f.source]);
  const resume = join(f.home, "resume");
  let ownerExit: Promise<number | null> | undefined;
  try {
    await expect.poll(() => fs.existsSync(join(f.home, "held")), { timeout: 5000 }).toBe(true);
    const name = stage === "health" ? f.events().match(/([ab]) health/)![1]! : "a";
    const owner = launch(f, "", ["host", "service", verb, "--profile", join(f.home, name)]);
    ownerExit = owner.exit;
    await expect.poll(() => owner.child.exitCode !== null || /waiting.*update/i.test(owner.output()), { timeout: 5000 }).toBe(true);
    fs.writeFileSync(resume, "");
    const [updated, stopped] = await Promise.all([update.exit, owner.exit]);
    const rollback = stage === "rollback";
    expect(stopped, owner.output()).toBe(0);
    expect(updated, update.output()).toBe(rollback ? 1 : 0);
    expect(fs.existsSync(join(f.root, "rejected-build"))).toBe(rollback);
    expect(fs.existsSync(join(f.root, "build-2"))).toBe(!rollback);
    expect(f.active()).toEqual([name === "a" ? "b" : "a"]);
    expect(f.events().trim().split("\n").at(-1)).toBe(name + " " + verb);
    expect(fs.existsSync(join(f.home, name, "service.json"))).toBe(verb !== "disable");
    expect(owner.output().match(/waiting.*update/gi)).toHaveLength(1);
  } finally {
    fs.writeFileSync(resume, "", { flag: "a" });
    await Promise.all([update.exit, ownerExit]);
  }
}, 30000);

installed("leaves the update and registration alone on Ctrl-C while waiting to disable", async () => {
  const f = await interrupted();
  const update = launch(f, "hold-health", ["update", f.source]);
  try {
    await expect.poll(() => fs.existsSync(join(f.home, "held")), { timeout: 5000 }).toBe(true);
    const events = f.events(), pending = fs.readFileSync(f.pending, "utf8");
    const owner = launch(f, "", ["host", "service", "disable", "--profile", join(f.home, "a")]);
    await expect.poll(() => owner.child.exitCode ?? /waiting.*update/i.test(owner.output()), { timeout: 5000 }).toBe(true);
    owner.child.kill("SIGINT");
    await owner.exit;
    expect(owner.child.signalCode).toBe("SIGINT");
    expect(f.events()).toBe(events);
    expect(fs.readFileSync(f.pending, "utf8")).toBe(pending);
    expect(fs.existsSync(join(f.home, "a", "service.json"))).toBe(true);
  } finally {
    fs.writeFileSync(join(f.home, "resume"), "");
    await update.exit;
  }
  expect(update.child.exitCode).toBe(0);
  expect(f.active()).toEqual(["a", "b"]);
}, 30000);

installed("keeps another update out until an asynchronous service stop finishes", async () => {
  const f = await interrupted();
  const owner = launch(f, "hold-dispatch", ["host", "service", "stop", "--profile", join(f.home, "a")]);
  try {
    await expect.poll(() => fs.existsSync(join(f.home, "held")), { timeout: 5000 }).toBe(true);
    expect(f.run()).toMatchObject({ status: 1, output: expect.stringMatching(/another update/i) });
    expect(fs.existsSync(join(f.home, "events"))).toBe(false);
  } finally {
    fs.writeFileSync(join(f.home, "resume"), "");
    await owner.exit;
  }
  expect(owner.child.exitCode).toBe(0);
  expect(f.run().status).toBe(0);
  expect(f.active()).toEqual(["b"]);
}, 30000);

installed("keeps a deliberate stop after interruption while restoring the other service", async () => {
  const fixture = await interrupted();
  expect(fixture.run("published").signal).toBe("SIGKILL");
  expect(fixture.run("", ["host", "service", "stop", "--profile", join(fixture.home, "a")]).status).toBe(0);
  expect(fixture.run().status).toBe(0);
  expect(fixture.active()).toEqual(["b"]);
  expect(fixture.events()).not.toContain("a start");
}, 30000);

installed.each(["damage", "foreign", "profile", "newer"])(
  "refuses recovery before starting anything after %s", async change => {
    const fixture = await interrupted();
    expect(fixture.run("published").signal).toBe("SIGKILL");
    const pending = fs.openSync(fixture.pending, "r+");
    expect(fs.fstatSync(pending).mode & 0o777).toBe(0o600);
    if (change === "damage") { fs.ftruncateSync(pending); fs.writeSync(pending, "{"); }
    fs.closeSync(pending);
    if (change === "foreign") {
      const other = await interrupted();
      expect(other.run("published").signal).toBe("SIGKILL");
      fs.copyFileSync(other.pending, fixture.pending);
    }
    if (change === "profile") {
      const db = join(fixture.home, "b/data/host.db");
      fs.renameSync(db, db + ".old");
      fs.writeFileSync(db, "");
    }
    if (change === "newer") fixture.release(join(fixture.root, "build-3"), 3);
    expect(fixture.run()).toMatchObject({ status: 8, output: expect.stringMatching(/recover|interrupted/i) });
    expect(fixture.active()).toEqual([]);
    expect(fixture.events()).not.toContain(" start");
  }, 30000);

installed("refuses a completed update's stale record on the same installation", async () => {
  const fixture = await interrupted();
  expect(fixture.run("published").signal).toBe("SIGKILL");
  const saved = fs.readFileSync(fixture.pending);
  expect(fixture.run().status).toBe(0);
  expect(fixture.run("", ["host", "service", "stop", "--profile", join(fixture.home, "a")]).status).toBe(0);
  fs.writeFileSync(fixture.pending, saved, { mode: 0o600 });
  expect(fixture.run().status).toBe(8);
  expect(fixture.active()).toEqual(["b"]);
}, 30000);

installed("finishes a healthy migrated build without rolling its running services back", async () => {
  const fixture = await interrupted();
  expect(fixture.run("health").signal).toBe("SIGKILL");
  fs.writeFileSync(join(fixture.home, "a/data/zeros.db.pre-migration-v55-123.bak"), "");
  const finished = fixture.run();
  expect(finished.status, finished.output).toBe(0);
  expect(fixture.active()).toEqual(["a", "b"]);
  expect(fs.existsSync(join(fixture.root, "build-2"))).toBe(true);
}, 30000);

const attempt = <T>(read: () => T) => { try { return read(); } catch { return undefined; } };
/** What someone's databases hold, read without changing them, and the files beside them. */
function contents(data: string) {
  return Object.fromEntries(["host.db", "zeros.db"].map(name => {
    const db = new DatabaseSync(join(data, name), { readOnly: true });
    try {
      const tables = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string; sql: string }[];
      return [name, tables.map(table => ({ ...table, rows: db.prepare(`SELECT * FROM "${table.name}"`).all() }))];
    } finally { db.close(); }
  }));
}

async function migrating() {
  const fixture = await interrupted(), data = join(fixture.home, "a/data");
  for (const name of ["host.db", "zeros.db"]) {
    const db = new DatabaseSync(join(data, name));
    db.exec("PRAGMA journal_mode = WAL; CREATE TABLE notes(id INTEGER PRIMARY KEY, text TEXT); CREATE TABLE devices(id TEXT PRIMARY KEY)");
    for (let row = 0; row < 12; row++) db.prepare("INSERT INTO notes(text) VALUES (?)").run(`${name} ${row} ${randomUUID()}`);
    db.prepare("INSERT INTO devices VALUES (?)").run(randomUUID());
    db.close();
  }
  // The new version removes older copies when it makes its own.
  fs.writeFileSync(join(data, "zeros.db.pre-migration-v3-20260101T000000Z.bak"), "");
  const update = (stage = "", migrates = "both") => fixture.run(stage, ["update", fixture.source, "--retry"], { MIGRATE: migrates });
  return { ...fixture, data, before: contents(data), update };
}

installed.each([["both databases", "", "both"], ["one of two databases", "", "one"], ["both on a full disk", "full", "both"]])(
  "puts back what a failed version migrated, and starts the version before: %s", async (_, stage, migrates) => {
  const f = await migrating();
  const result = f.update(stage, migrates);
  expect(result.status, result.output).toBe(1);
  expect(result.output).toMatch(/previous version again/);
  expect(contents(f.data)).toEqual(f.before);
  expect(f.active()).toEqual(["a", "b"]);
  expect(fs.readdirSync(f.data).filter(name => name.endsWith(".bak") && !name.includes("-v3-"))).toEqual([]);
  expect(fs.readdirSync(f.root).filter(name => name.includes("pending-update") || name === "build-2")).toEqual([]);
}, 30000);

installed("undoes a version that opens its databases and never finishes its start", async () => {
  const f = await migrating();
  fs.rmSync(join(f.home, "b/running"));
  const result = f.run("", ["update", f.source, "--retry"], { MIGRATE: "late", NEVER_SERVES: "a" });
  expect(result, result.output).toMatchObject({ status: 1, output: expect.stringMatching(/did not serve.*previous version again/s) });
  expect(contents(f.data)).toEqual(f.before);
  expect([f.active(), fs.existsSync(join(f.root, "build-2")), fs.existsSync(f.pending)]).toEqual([["a"], false, false]);
}, 30000);

installed("keeps a version that already works for somebody, and names the host that did not start", async () => {
  const f = await migrating(), result = f.run("", ["update", f.source, "--retry"], { MIGRATE: "late", NEVER_SERVES: "a" });
  expect(result, result.output).toMatchObject({ status: 8, output: expect.stringMatching(/Version 2 stays.*a did not start on it.*host service start/s) });
  expect([fs.existsSync(join(f.root, "build-2")), fs.existsSync(f.pending)]).toEqual([true, false]);
}, 30000);

installed("keeps the data of a version that did not wait to be accepted, and names the copies", async () => {
  const f = await migrating(), result = f.update("", "open");
  expect(result).toMatchObject({ status: 8, output: expect.stringMatching(/may have let devices in.*host\.db\.pre-migration-v5.*zeros\.db\.pre-migration-v5/s) });
  expect(f.active()).toEqual(["b"]);
  expect(contents(f.data)).not.toEqual(f.before);
}, 30000);

installed("puts everything back when it is killed at any step of that", async () => {
  const f = await migrating();
  let kills = 0;
  for (; ; kills++) {
    const cut = f.update("restore-" + (kills + 1));
    if (cut.signal !== "SIGKILL") break;
    // The service manager starts the version before when the computer starts again.
    const pending = fs.existsSync(f.pending) && JSON.parse(fs.readFileSync(f.pending, "utf8")).record;
    const copies = () => fs.readdirSync(f.data).filter(name => name.endsWith(".bak"));
    if (!isDeepStrictEqual(attempt(() => contents(f.data)), f.before)) expect(pending.phase === "restoring" || copies().length > pending.services[0].copies.length).toBe(true);
    const resumed = f.run();
    expect(resumed.status, resumed.output).toBe(1);
    expect(resumed.output).toMatch(pending ? /interrupted rollback/ : /was rolled back/);
    expect(contents(f.data), `after step ${kills + 1}`).toEqual(f.before);
    expect([f.active(), copies().filter(name => !name.includes("-v3-")), pending ? fs.readdirSync(f.root).filter(name => name.includes("pending-update")) : []]).toEqual([["a", "b"], [], []]);
  }
  expect(kills).toBeGreaterThan(15);
}, 180000);

installed("honors a mirror stopped by workspace and folder and verifies the other by label", async () => {
  const fixture = await interrupted();
  const workspaceId = randomUUID();
  const mirrors = ["one", "two"].map(name => {
    const folder = join(fixture.home, name);
    fs.mkdirSync(folder);
    const label = mirrorServiceLabel(workspaceId, folder);
    const dir = mirrorServiceFolder(fixture.home, label);
    const config = { version: 1 as const, workspaceId, folder, id: randomUUID(), lease: "zd-1/0123456789ab",
      node: process.execPath, launcher: fixture.launcher };
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(join(dir, "service.json"), JSON.stringify(config), { mode: 0o600 });
    fs.writeFileSync(join(dir, "running"), "");
    fs.writeFileSync(join(fixture.manager, label + ".service"), systemdUnit(mirrorServiceSpec(dir, label, config)));
    return { label, folder };
  });
  expect(fixture.run("published").signal).toBe("SIGKILL");
  expect(fixture.run("", ["mirror", "service", "stop", "--folder", mirrors[0]!.folder, "--cloud", workspaceId]).status).toBe(0);
  expect(fixture.run().status).toBe(0);
  expect(fixture.events()).not.toContain(mirrors[0]!.label + " start");
  expect(fixture.events()).toContain(mirrors[1]!.label + " health");
}, 30000);

installed("rolls back a candidate that fails to start after publication was interrupted", async () => {
  const fixture = await interrupted();
  expect(fixture.run("published").signal).toBe("SIGKILL");
  expect(fixture.run("fail")).toMatchObject({ status: 1, output: expect.stringMatching(/previous version again/) });
  expect(fixture.active()).toEqual(["a", "b"]);
  expect(fs.existsSync(join(fixture.root, "build-2"))).toBe(false);
  expect(fixture.run().output).toMatch(/rolled back.*--retry/);
}, 30000);

installed("retires an old rejection when recovery accepts an explicit retry", async () => {
  const fixture = await interrupted();
  const rejected = join(fixture.root, "rejected-build");
  fs.writeFileSync(rejected, JSON.stringify({ version: 2, at: new Date().toISOString() }));
  expect(fixture.run("published", ["update", fixture.source, "--retry"]).signal).toBe("SIGKILL");
  expect(fixture.run().status).toBe(0);
  expect(fs.existsSync(rejected)).toBe(false);
}, 30000);

installed("detects a recovered service exiting while its peer is checked", async () => {
  const fixture = await interrupted();
  expect(fixture.run("published").signal).toBe("SIGKILL");
  expect(fixture.run("drop").status).toBe(1);
  expect(fixture.active()).toEqual(["a", "b"]);
  expect(fs.existsSync(join(fixture.root, "build-2"))).toBe(false);
}, 30000);

installed.each(["healthy", "fails"])(
  "restarts a stopped migrated profile only on its published build (%s)", async outcome => {
    const fixture = await interrupted();
    expect(fixture.run("health").signal).toBe("SIGKILL");
    fs.writeFileSync(join(fixture.home, "a/data/zeros.db.pre-migration-v55-123.bak"), "");
    fs.unlinkSync(join(fixture.home, "a/running"));
    const before = fixture.events().length;
    const retry = fixture.run(outcome === "fails" ? "fail" : "");
    expect(fixture.events().slice(before).match(/a start/g)).toHaveLength(1);
    if (outcome === "fails") {
      expect(retry).toMatchObject({ status: 8, output: expect.stringContaining("zeros.db.pre-migration-v55-123.bak") });
      expect(fixture.active()).toEqual(["b"]);
    } else {
      expect(retry.status).toBe(0);
      expect(fixture.events().slice(before)).toContain("a health");
      expect(fixture.active()).toEqual(["a", "b"]);
    }
    expect(fs.existsSync(join(fixture.root, "build-2"))).toBe(outcome === "healthy");
  }, 30000);

async function automatic() {
  const fixture = await interrupted();
  const { root, home, launcher, source, preload } = fixture;
  const policy = join(root, "update-policy.json");
  const requested: string[] = [];
  const metadata = (dir: string, changes = {}) => {
    const release = createHash("sha256").update(fs.readFileSync(join(dir, "release.json"))).digest("hex");
    const payload = JSON.stringify(["zeros.internal.update.v1", release, {
      node: 24, protocol: 22, remote: [2, 3], schema: 56, hostSchema: 18, ...changes,
    }]);
    const signature = sign(null, Buffer.from(payload), signedLauncher.privateKey).toString("base64url");
    fs.writeFileSync(join(dir, "update.json"), JSON.stringify({ payload, signature }));
  };
  metadata(join(root, "build-1"));
  metadata(source);
  let changePolicy = false;
  const server = createServer((req, res) => {
    const name = req.url!.slice(1);
    requested.push(name);
    if (changePolicy && name === "host.cjs") configure({ enabled: false });
    if (!fs.readdirSync(source).includes(name)) return res.writeHead(404).end();
    res.end(fs.readFileSync(join(source, name)));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  onTestFinished(() => { server.close(); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing port");
  const configure = (changes = {}) => fs.writeFileSync(policy,
    JSON.stringify({ enabled: true, port: address.port, ...changes }), { mode: 0o600 });
  const tick = (stage = "", env = {}) => new Promise<{ status: number | null; output: string }>((done, fail) => {
    const child = spawn(process.execPath, ["--require", preload, launcher, "update", "--automatic"], {
      cwd: home, timeout: 20000, env: { HOME: home, PATH: process.env.PATH, FIXTURE: preload,
        INTERRUPT: stage, REJECT: stage === "fail" ? "1" : "", ...env },
    });
    let output = "";
    child.on("error", fail);
    for (const stream of [child.stdout, child.stderr]) stream.on("data", bytes => { output += bytes; });
    child.on("close", status => done({ status, output }));
  });
  return { ...fixture, configure, tick, requested, metadata, disableDuringTransfer() { changePolicy = true; } };
}

installed("checks local policy before download, stages while busy and activates at idle", async () => {
  const f = await automatic();
  expect(await f.tick()).toMatchObject({ status: 0, output: /disabled/i });
  f.configure({ deferUntil: new Date(Date.now() + 3600000).toISOString() });
  expect(await f.tick()).toMatchObject({ status: 0, output: /deferred/i });
  f.configure({ hourUTC: (new Date().getUTCHours() + 10) % 24 });
  expect(await f.tick()).toMatchObject({ status: 0, output: /deferred/i });
  expect(f.requested).toEqual([]);
  f.configure();
  expect(await f.tick("busy")).toMatchObject({ output: /did not stop|busy/i });
  expect(f.requested).toContain("host.cjs");
  expect(f.active()).toEqual(["a", "b"]);
  expect(fs.existsSync(join(f.root, "build-2"))).toBe(false);
  f.requested.length = 0;
  expect(await f.tick()).toMatchObject({ status: 0, output: /version 2/ });
  expect(f.requested).not.toContain("host.cjs");
  expect(f.active()).toEqual(["a", "b"]);
  for (const version of [1, 2]) expect(fs.existsSync(join(f.root, "build-" + version))).toBe(true);
  expect(f.events()).toContain("a health");
  expect(f.events()).not.toContain("off start");
}, 30000);

installed.each(["schema", "hostSchema", "remote", "tampered", "disabled"])(
  "keeps the installed service running when the automatic release is %s", async cause => {
    const f = await automatic();
    f.configure();
    if (cause === "tampered") fs.writeFileSync(join(f.source, "host.cjs"), "tampered");
    else if (cause === "disabled") f.disableDuringTransfer();
    else f.metadata(f.source, { [cause]: cause === "remote" ? [3] : 1 });
    const result = await f.tick();
    expect(f.requested).toContain("update.json");
    expect(result.status).toBe(cause === "disabled" ? 0 : 1);
    expect(fs.existsSync(join(f.home, "events"))).toBe(false);
    expect(f.active()).toEqual(["a", "b"]);
    expect(fs.existsSync(join(f.root, "build-2"))).toBe(false);
  }, 30000);

installed("installs an automatic release that changes both databases", async () => {
  const f = await automatic();
  f.configure();
  // The app's own protocol, which no computer speaks, doesn't hold it back.
  f.metadata(f.source, { schema: 57, hostSchema: 19, protocol: 99 });
  expect(await f.tick()).toMatchObject({ status: 0 });
  expect([f.active(), fs.existsSync(join(f.root, "build-2"))]).toEqual([["a", "b"], true]);
}, 30000);

installed("rolls back a failed automatic activation and respects its rejection", async () => {
  const f = await automatic();
  f.configure();
  expect(await f.tick("fail")).toMatchObject({ status: 1, output: /previous version again/ });
  expect(f.active()).toEqual(["a", "b"]);
  const events = f.events();
  expect((await f.tick()).output).toMatch(/No update is due/);
  // A day later.
  fs.unlinkSync(join(f.root, "update-ended"));
  expect((await f.tick()).output).toMatch(/rolled back|rejected/i);
  expect(f.events()).toBe(events);
}, 30000);

const left = (root: string, name: string) => { try { return JSON.parse(fs.readFileSync(join(root, name), "utf8")) as Record<string, unknown>; } catch { return null; } };
const press = (root: string) => fs.writeFileSync(join(root, "update-request"), JSON.stringify({ at: 1 }), { mode: 0o600 });

installed("looks once a day by itself, and at once when somebody pressed Update", async () => {
  const f = await automatic();
  fs.rmSync(f.source, { recursive: true });
  f.release(f.source, 1);
  fs.copyFileSync(join(f.root, "build-1/release.json"), join(f.source, "release.json"));
  f.configure();
  expect((await f.tick()).output).toMatch(/No newer/);
  fs.rmSync(f.source, { recursive: true });
  f.release(f.source, 2);
  f.metadata(f.source);
  const asked = f.requested.length;
  expect((await f.tick()).output).toMatch(/No update is due/);
  expect(f.requested).toHaveLength(asked);
  // Neither the day nor a date set for updates by themselves holds a press back.
  f.configure({ deferUntil: "2099-01-01T00:00:00Z" });
  press(f.root);
  expect(await f.tick()).toMatchObject({ status: 0, output: expect.stringMatching(/version 2/) });
  expect([left(f.root, "update-request"), left(f.root, "update-result")]).toEqual([null, { outcome: "updated", version: 2, at: expect.any(Number) }]);
}, 30000);

installed("leaves a host alone while a device is being added, unless somebody pressed Update", async () => {
  const f = await automatic();
  f.configure();
  expect((await f.tick("adding")).status).toBe(1);
  expect([f.active(), left(f.root, "update-ended"), left(f.root, "update-result")]).toEqual([["a", "b"], null, null]);
  press(f.root);
  expect(await f.tick("adding")).toMatchObject({ status: 0, output: expect.stringMatching(/version 2/) });
}, 30000);

installed("installs nothing by itself where a host's organization turned that off, and still does when somebody presses", async () => {
  const f = await automatic();
  f.configure();
  fs.writeFileSync(join(f.home, "b/updates-off"), "off", { mode: 0o600 });
  expect(await f.tick()).toMatchObject({ status: 0, output: expect.stringMatching(/off for this computer/) });
  expect([f.requested, fs.existsSync(join(f.root, "build-2"))]).toEqual([[], false]);
  press(f.root);
  expect((await f.tick()).status).toBe(0);
  expect(fs.existsSync(join(f.root, "build-2"))).toBe(true);
}, 30000);

installed("keeps a press while the host works, and drops it when it was taken back", async () => {
  const f = await automatic();
  f.configure();
  press(f.root);
  expect((await f.tick("busy")).status).toBe(1);
  expect([left(f.root, "update-request"), left(f.root, "update-result"), f.active()]).toEqual([{ at: 1 }, null, ["a", "b"]]);
  fs.unlinkSync(join(f.root, "update-request"));
  f.configure({ deferUntil: "2099-01-01T00:00:00Z" });
  expect((await f.tick()).output).toMatch(/deferred/);
  expect(fs.existsSync(join(f.root, "build-2"))).toBe(false);
}, 30000);

installed("tries a version again that failed before when somebody presses, and says how it ended", async () => {
  const f = await automatic();
  f.configure();
  expect((await f.tick("fail")).status).toBe(1);
  expect(left(f.root, "update-result")).toBeNull();
  press(f.root);
  expect((await f.tick("fail")).status).toBe(1);
  expect([left(f.root, "update-request"), left(f.root, "update-result")]).toEqual([null, { outcome: "not-started", version: 2, at: expect.any(Number) }]);
  press(f.root);
  expect((await f.tick()).status).toBe(0);
  expect(left(f.root, "update-result")).toMatchObject({ outcome: "updated" });
}, 30000);

installed("keeps a press on a version that failed before while the host works", async () => {
  const f = await automatic();
  f.configure();
  expect((await f.tick("fail")).status).toBe(1);
  press(f.root);
  expect((await f.tick("busy")).status).toBe(1);
  expect([left(f.root, "update-request"), left(f.root, "update-result")]).toEqual([{ at: 1 }, null]);
}, 30000);

installed.each([["whose profile is gone", { GONE: "off" }], ["and updates were disabled since", {}]] as const)(
  "says that a pressed update failed where nothing would ever let it go on (a service %s)", async (_, env) => {
    const f = await automatic();
    f.configure({ enabled: !!Object.keys(env).length });
    press(f.root);
    await f.tick("", env);
    expect([left(f.root, "update-request"), left(f.root, "update-result")]).toEqual([null, { outcome: "failed", version: Object.keys(env).length ? 2 : 1, at: expect.any(Number) }]);
    expect(f.active()).toEqual(["a", "b"]);
  }, 30000);

installed.each(["update-request", "update-result", "update-feed", "update-ended"])("keeps every command working beside an unfinished %s, and takes it along at the end", async name => {
  const f = await automatic();
  f.configure();
  fs.writeFileSync(join(f.root, `.${name}.${randomUUID()}.tmp`), "{");
  const version = f.run("", ["build-version"]);
  expect([version.status, f.run("", ["--version"])]).toEqual([0, version]);
  expect(f.run("", ["host", "service", "start", "--profile", join(f.home, "a")]).status).toBe(0);
  press(f.root);
  expect((await f.tick()).status).toBe(0);
  for (const profile of ["a", "b", "off"]) f.run("", ["host", "service", "disable", "--profile", join(f.home, profile)]);
  expect(f.run("", ["uninstall"]).status).toBe(0);
  // Anything else here would keep a later installation out.
  expect(fs.readdirSync(f.root)).toEqual(["update-policy.json"]);
}, 30000);

installed("keeps the first version, the one before and the newest", async () => {
  const f = await automatic();
  f.configure();
  for (const version of [2, 3, 4, 5]) {
    fs.rmSync(f.source, { recursive: true });
    f.release(f.source, version);
    f.metadata(f.source);
    press(f.root);
    expect((await f.tick()).status).toBe(0);
  }
  expect(fs.readdirSync(f.root).filter(name => /^build-|^\.stage-/.test(name))).toEqual(["build-1", "build-4", "build-5"]);
  expect(f.active()).toEqual(["a", "b"]);
}, 40000);

installed("hands over on Windows to a copy without a window, which nobody can close half way", async () => {
  const f = await automatic(), preload = join(f.home, "windows.cjs");
  fs.writeFileSync(preload, `Object.defineProperty(process, "platform", { value: "win32" });
    require("node:child_process").spawn = (...call) => { console.log(JSON.stringify(call)); return { unref() {} }; };`);
  const run = spawnSync(process.execPath, ["--no-global-search-paths", "--require", preload, f.launcher, "update", "--automatic"], { cwd: f.home, encoding: "utf8", env: { HOME: f.home } });
  expect(JSON.parse(run.stdout)).toEqual([process.execPath, ["--no-global-search-paths", "--require", preload, f.launcher, "update", "--automatic", "--detached"], { detached: true, stdio: "ignore", windowsHide: true }]);
}, 30000);

installed("says that a pressed update couldn't be downloaded", async () => {
  const f = await automatic();
  f.configure();
  fs.unlinkSync(join(f.source, "host.cjs"));
  press(f.root);
  expect((await f.tick()).status).toBe(1);
  expect([left(f.root, "update-request"), left(f.root, "update-result")]).toEqual([null, { outcome: "download-failed", version: 2, at: expect.any(Number) }]);
  expect(f.active()).toEqual(["a", "b"]);
}, 30000);

installed("finishes an interrupted update at the system's next start, also with updates switched off", async () => {
  const f = await automatic();
  expect(f.run("published").signal).toBe("SIGKILL");
  expect(f.active()).toEqual([]);
  expect(await f.tick()).toMatchObject({ status: 0, output: expect.stringMatching(/Recovered/) });
  expect([f.active(), fs.existsSync(f.pending)]).toEqual([["a", "b"], false]);
}, 30000);

installed("only says what is new when it is asked", async () => {
  const f = await automatic();
  f.configure();
  // The feed is served by this process, so the check may not block it.
  const child = spawn(process.execPath, ["--require", f.preload, f.launcher, "update", "--check"], { cwd: f.home, env: { HOME: f.home, PATH: process.env.PATH, FIXTURE: f.preload } });
  expect(await new Promise(done => child.on("close", done))).toBe(0);
  expect(left(f.root, "update-feed")).toEqual({ version: 2, at: expect.any(Number) });
  expect([f.requested, fs.existsSync(join(f.root, ".update-ready")), f.active()]).toEqual([["release.json", "update.json", "version.json"], false, ["a", "b"]]);
}, 30000);

installed("installs what the feed has by then, and names it as its maker does", async () => {
  const f = await automatic();
  const named = (file: string, name: string, of = join(f.source, "release.json"), key = signedLauncher.privateKey) => {
    const payload = JSON.stringify(["zeros.internal.version.v1", createHash("sha256").update(fs.readFileSync(of)).digest("hex"), name]);
    fs.writeFileSync(join(f.source, file), JSON.stringify({ payload, signature: sign(null, Buffer.from(payload), key).toString("base64url") }));
  };
  f.configure();
  // A name for another release, or by another maker, is no name.
  named("version.json", "0.4.1", join(f.root, "build-1/release.json"));
  await f.tick("busy");
  expect(left(f.root, "update-feed")).toEqual({ version: 2, at: expect.any(Number) });
  named("version.json", "0.4.2", undefined, generateKeyPairSync("ed25519").privateKey);
  await f.tick("busy");
  expect(left(f.root, "update-feed")).not.toHaveProperty("name");
  press(f.root);
  fs.rmSync(f.source, { recursive: true });
  f.release(f.source, 3);
  f.metadata(f.source);
  named("version.json", "0.4.3");
  expect((await f.tick()).status).toBe(0);
  expect(left(f.root, "update-result")).toEqual({ outcome: "updated", version: 3, name: "0.4.3", at: expect.any(Number) });
  // Kept beside it, so that the installation can say its name. The launcher that put it there is the only one that reads it.
  expect(fs.readdirSync(join(f.root, "build-3"))).toContain("version.json");
}, 30000);

installed("takes a release over HTTPS, and follows no redirect to another port", async () => {
  const f = await automatic(), tls = testCertificate(), cert = join(f.home, "tls.crt");
  fs.writeFileSync(cert, tls.cert);
  let moved = true;
  const server = createSecureServer(tls, (req, res) => {
    if (moved) return res.writeHead(302, { location: "/stable/" + req.url!.split("/").at(-1) }).end();
    if (!req.url!.startsWith("/stable/")) return res.writeHead(404).end();
    const file = join(f.source, req.url!.slice(8));
    if (!fs.existsSync(file)) return res.writeHead(404).end();
    res.end(fs.readFileSync(file));
  });
  await new Promise<void>(done => server.listen(0, "localhost", done));
  onTestFinished(() => { server.close(); });
  f.configure({ port: undefined, feed: `https://localhost:${(server.address() as { port: number }).port}/stable` });
  expect((await f.tick("", { NODE_EXTRA_CA_CERTS: cert })).status).toBe(1);
  moved = false;
  // A certificate nobody trusts here.
  expect((await f.tick()).status).toBe(1);
  expect(await f.tick("", { NODE_EXTRA_CA_CERTS: cert })).toMatchObject({ status: 0, output: expect.stringMatching(/version 2/) });
}, 30000);

/** GitHub's release and its file server, for a released build: `answer` says what each address gives. */
async function released(answer: (host: string, name: string) => { to?: string; status?: number; file?: string | Buffer }, packages = "https://github.com/o/r/releases/download/zeros-alpha/") {
  const f = await automatic(), tls = testCertificate(), preload = join(f.home, "github.cjs"), asked: string[] = [];
  const server = createSecureServer(tls, (req, res) => {
    const [host] = req.headers.host!.split(":"), name = req.url!.split("/").at(-1)!.split("?")[0]!;
    asked.push(host + req.url);
    const { to, status = 302, file } = answer(host!, name);
    if (to) return res.writeHead(status, { location: to }).end();
    if (file === undefined) return res.writeHead(404).end();
    res.end(file);
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  onTestFinished(() => { server.close(); });
  fs.writeFileSync(preload, `globalThis.__ZEROS_CLI_PLACE__ = { place: "alpha", packages: ${JSON.stringify(packages)} };
    const https = require("node:https"), { get } = https;
    https.get = (url, options, done) => get({ host: "127.0.0.1", port: ${(server.address() as { port: number }).port}, path: url.pathname + url.search, headers: { host: url.host }, rejectUnauthorized: false, ...options }, done);`);
  return { ...f, asked, tick: () => f.tick("", { NODE_OPTIONS: `--require ${preload}` }) };
}
const CDN = "https://release-assets.githubusercontent.com/files/";

installed("updates a released build from its own release, by checksum and with GitHub's one forwarding, without any file here", async () => {
  let list = "", files = new Map<string, Buffer>(), source = "";
  const f = await released((host, name) => host === "github.com" ? { to: `${CDN}${name}?signed=1` } : { file: name === `zeros-linux-${process.arch}` ? list : files.get(name) });
  source = f.source;
  const pack = () => {
    files = new Map(fs.readdirSync(source).map(name => { const data = fs.readFileSync(join(source, name)); return [createHash("sha256").update(data).digest("hex"), data]; }));
    const lines = fs.readdirSync(source).map(name => { const data = fs.readFileSync(join(source, name)); return `${createHash("sha256").update(data).digest("hex")} ${data.length} ${name}`; });
    list = [`zeros-host-v1 linux ${process.arch}`, ...lines, "-----BEGIN SSH SIGNATURE-----", "x", ""].join("\n");
  };
  pack();
  const swap = (from: string, to: string) => { const kept = files.get(from)!; files.set(from, Buffer.from(to)); return () => files.set(from, kept); };
  const host = list.split("\n").find(line => line.endsWith(" host.cjs"))!.split(" ")[0]!, undo = swap(host, "x".repeat(files.get(host)!.length));
  expect((await f.tick()).status).toBe(1);
  expect([fs.existsSync(join(f.root, "build-2")), f.active()]).toEqual([false, ["a", "b"]]);
  undo();
  expect(await f.tick()).toMatchObject({ status: 0, output: expect.stringMatching(/version 2/) });
  // A file here can only switch it off or choose the hour. Another place in it is passed over: only the built-in one is ever asked.
  for (const change of [{ port: 1 }, { feed: "https://elsewhere.example/" }]) {
    fs.rmSync(join(f.root, "update-ended"), { force: true });
    fs.writeFileSync(join(f.root, "update-policy.json"), JSON.stringify({ enabled: true, ...change }), { mode: 0o600 });
    const before = f.asked.length;
    expect((await f.tick()).status).toBe(0);
    expect(f.asked.length).toBeGreaterThan(before);
  }
  expect(f.asked.every(url => /^(github\.com\/o\/r\/releases\/download\/zeros-alpha|release-assets\.githubusercontent\.com\/files)\/(zeros-linux-\w+|[a-f0-9]{64})(\?signed=1)?$/.test(url))).toBe(true);
  const before = f.asked.length;
  fs.writeFileSync(join(f.root, "update-policy.json"), JSON.stringify({ enabled: false }), { mode: 0o600 });
  expect((await f.tick()).output).toMatch(/disabled/i);
  expect(f.asked).toHaveLength(before);
}, 60000);

installed("keeps loading from the address it was built with after what lies behind it has moved", async () => {
  let files = new Map<string, Buffer>();
  const chain: Record<string, { to: string; status: number }> = {
    "zeros.example": { status: 302, to: "https://github.com/o/r/releases/download/zeros/" },
    // What GitHub answers once a repository has another name or owner.
    "github.com": { status: 301, to: "https://www.github.example/new/r/releases/download/zeros/" },
    "www.github.example": { status: 308, to: CDN },
  };
  const f = await released((host, name) => chain[host] ? { ...chain[host], to: chain[host].to + name } : { file: files.get(name) }, "https://zeros.example/packages/");
  const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex"), read = (name: string) => fs.readFileSync(join(f.source, name));
  const names = fs.readdirSync(f.source);
  files = new Map(names.map(name => [hash(read(name)), read(name)]));
  files.set(`zeros-linux-${process.arch}`, Buffer.from([`zeros-host-v1 linux ${process.arch}`, ...names.map(name => `${hash(read(name))} ${read(name).length} ${name}`), ""].join("\n")));
  expect(await f.tick()).toMatchObject({ status: 0, output: expect.stringMatching(/version 2/) });
  expect(f.asked.slice(0, 4).map(url => url.split("/")[0])).toEqual(["zeros.example", "github.com", "www.github.example", "release-assets.githubusercontent.com"]);
}, 60000);

installed.each([["without HTTPS", "http://release-assets.githubusercontent.com/x", 1], ["to another port", "https://release-assets.githubusercontent.com:8443/x", 1],
  ["with a name and password", "https://a:b@release-assets.githubusercontent.com/x", 1], ["in a ring for ever", "https://github.com/o/r/x", 6]])("follows no forwarding %s", async (_, to, asked) => {
  const f = await released(host => host === "github.com" ? { to } : { file: "" });
  expect((await f.tick()).status).toBe(1);
  expect(f.asked).toHaveLength(asked);
}, 30000);

installed("reads past what a later version adds to the small files beside it", async () => {
  const f = await released(() => ({}));
  const beside = (name: string, value: object) => fs.writeFileSync(join(f.root, name), JSON.stringify(value), { mode: 0o600 });
  beside("update-policy.json", { enabled: false, quiet: { from: 22, to: 6 } });
  beside("update-request", { at: 1, by: "a later version" });
  expect(await f.tick()).toMatchObject({ status: 0, output: expect.stringMatching(/disabled/i) });
  // It was read as a press: without updates it ends as one that failed.
  expect(left(f.root, "update-result")).toMatchObject({ outcome: "failed" });
  expect(f.asked).toHaveLength(0);
}, 30000);

installed("can uninstall after disabling a staged automatic update", async () => {
  const f = await automatic();
  f.configure();
  await f.tick("busy");
  f.configure({ enabled: false });
  expect(f.run("", ["uninstall"]).status).toBe(0);
  expect(fs.existsSync(join(f.root, "update-policy.json"))).toBe(true);
  expect(fs.existsSync(join(f.root, ".update-ready"))).toBe(false);
}, 30000);

installed("refuses a staged directory that lost its private permissions before retry", async () => {
  const f = await automatic();
  f.configure();
  await f.tick("busy");
  const events = f.events();
  fs.chmodSync(join(f.root, ".update-ready"), 0o777);
  expect((await f.tick()).status).toBe(1);
  expect(f.events()).toBe(events);
  expect(fs.existsSync(join(f.root, "build-2"))).toBe(false);
}, 30000);

installed("recovers both the installation and profiles on new device numbers", async () => {
  const f = await interrupted();
  expect(f.run("between").signal).toBe("SIGKILL");
  expect(f.active()).toHaveLength(1);
  const retry = f.run("remounted");
  expect(retry.status, retry.output).toBe(0);
  expect(f.active()).toEqual(["a", "b"]);
  expect(fs.existsSync(f.pending)).toBe(false);
}, 30000);

installed.each(["damaged", "older"])(
  "allows an owner stop when the recovery record is %s but refuses automatic recovery", async kind => {
    const f = await interrupted();
    expect(f.run("health").signal).toBe("SIGKILL");
    const saved = JSON.parse(fs.readFileSync(f.pending, "utf8"));
    saved.record.format = 1;
    saved.checksum = createHash("sha256").update(JSON.stringify(saved.record)).digest("hex");
    const record = kind === "damaged" ? "{" : JSON.stringify(saved);
    fs.writeFileSync(f.pending, record);
    expect(f.run("", ["host", "service", "stop", "--profile", join(f.home, "a")]).status).toBe(0);
    expect(f.active()).toEqual(["b"]);
    const retry = f.run();
    expect(retry.status).toBe(8);
    expect(retry.output).toMatch(kind === "older" ? /older.*build-version/i : /build-version.*pending-update/i);
    expect(fs.readFileSync(f.pending, "utf8")).toBe(record);
    expect(f.active()).toEqual(["b"]);
  }, 30000);

installed.each(["retry", "uninstall"])(
  "honors a service disabled during interruption before %s", async action => {
    const f = await interrupted();
    expect(f.run("between").signal).toBe("SIGKILL");
    const stopped = f.active().includes("a") ? "b" : "a";
    expect(f.run("", ["host", "service", "disable", "--profile", join(f.home, stopped)]).status).toBe(0);
    if (action === "retry") {
      const retry = f.run();
      expect(retry.status, retry.output).toBe(0);
      expect(f.events()).not.toContain(stopped + " start");
    }
    for (const name of f.active())
      expect(f.run("", ["host", "service", "disable", "--profile", join(f.home, name)]).status).toBe(0);
    const removed = f.run("", ["uninstall"]);
    expect(removed.status, removed.output).toBe(0);
    expect(fs.existsSync(f.pending)).toBe(false);
  }, 30000);

installed.each([1, 2, 3])(
  "restores previously stopped services if recovery write %i runs out of space", async number => {
    const f = await interrupted();
    const result = f.run("full-" + number);
    expect(result.status).not.toBe(0);
    expect(f.active()).toEqual(["a", "b"]);
    expect(result.output).toMatch(/space.*nothing was updated/i);
    expect(fs.existsSync(join(f.root, "build-2"))).toBe(false);
    expect(fs.existsSync(f.pending)).toBe(false);
    expect(fs.existsSync(join(f.root, "pending-update-id"))).toBe(false);
    expect(f.events().match(/ start/g) ?? []).toHaveLength(number - 1);
    expect(f.events()).not.toContain("off start");
  }, 30000);

installed("stops a service on a full disk, and leaves an installation every command still accepts", async () => {
  const f = await interrupted();
  const stop = ["host", "service", "stop", "--profile", join(f.home, "a")];
  expect(f.run("no-space", stop)).toMatchObject({ status: 0 });
  expect(f.active()).toEqual(["b"]);
  expect(f.run("no-space", ["host", "service", "start", "--profile", join(f.home, "a")]).status).not.toBe(0);
  expect(fs.readdirSync(f.root).filter(name => name.endsWith(".tmp"))).toEqual([]);
  // An earlier release left these two behind.
  fs.writeFileSync(join(f.root, `install-${randomUUID()}.tmp`), "");
  fs.writeFileSync(join(f.root, `recovery-${"a".repeat(64)}.lock`), "");
  // Finder adds this to a folder someone opens.
  for (const dir of [f.root, join(f.root, "build-1")]) fs.writeFileSync(join(dir, ".DS_Store"), "finder");
  expect(f.run("", ["build-version"])).toMatchObject({ status: 0, output: expect.stringContaining("version 1") });
  expect(f.run("", ["host", "service", "start", "--profile", join(f.home, "a")])).toMatchObject({ status: 0 });
  expect(f.active()).toEqual(["a", "b"]);
});

installed("waits for another command on the same installation, and never fails beside one", async () => {
  const f = await interrupted();
  const held = acquireHostProfileLock({ ...hostProfileLayout(f.root), lockFile: join(f.root, "install.lock") });
  const waiting = launch(f, "", ["host", "service", "stop", "--profile", join(f.home, "a")]);
  try {
    await new Promise(resolve => setTimeout(resolve, 1500));
    expect(waiting.child.exitCode, waiting.output()).toBeNull();
    expect(f.active()).toEqual(["a", "b"]);
  } finally { held.release(); }
  await waiting.exit;
  expect(waiting.child.exitCode, waiting.output()).toBe(0);
  expect(f.active()).toEqual(["b"]);
  // As when someone asks for the status while the service starts at sign-in.
  const together = Array.from({ length: 24 }, () => launch(f, "", ["host", "service", "status", "--profile", join(f.home, "b")]));
  await Promise.all(together.map(one => one.exit));
  expect(together.filter(one => one.child.exitCode !== 0).map(one => one.output())).toEqual([]);
}, 30000);

installed("retains recovery and lists each restart command if the disk stays full", async () => {
  const f = await interrupted();
  const result = f.run("full-3-down");
  expect(result.status).toBe(8);
  expect(result.output).toMatch(/space.*nothing was updated/i);
  for (const name of ["a", "b"]) expect(result.output).toContain("zeros host service start --profile " + join(f.home, name));
  expect(f.active()).toEqual([]);
  expect(fs.existsSync(join(f.root, "build-2"))).toBe(false);
  expect(fs.existsSync(f.pending)).toBe(true);
  expect(f.run().status).toBe(0);
  expect(f.active()).toEqual(["a", "b"]);
}, 30000);
