import { spawnSync } from "node:child_process";
import { createHash, createPublicKey, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import { addExchangeList, exchangeList, waitingFile } from "../../../../../../scripts/internal-release/exchange-files.mjs";
import { startFile, transitionFile } from "../../../../../../scripts/internal-release/standalone.mjs";
import { exchangeInstallation, tryInstallation } from "../installation-exchange";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { issuerList, signRelease, signStandalone } from "../../../../../../scripts/internal-release/sign.mjs";
import { acquireHostProfileLock } from "../profile-lock";
import { hostProfileLayout } from "../profile";
import { SERVICE_EXIT } from "../service-exit";

const { privateKey } = generateKeyPairSync("ed25519"), { privateKey: spare } = generateKeyPairSync("ed25519"), unix = it.runIf(process.platform !== "win32" && process.versions.node.startsWith("24."));
let manager: Uint8Array;
beforeAll(async () => {
  const issuer = issuerList([privateKey, spare].map(key => createPublicKey(key)));
  manager = (await build({ entryPoints: ["apps/desktop/electron/remote-hosts/internal-installer.ts"], bundle: true, write: false, platform: "node", target: "node24", format: "cjs",
    define: { __ZEROS_INTERNAL_ISSUER__: JSON.stringify(issuer), __ZEROS_INTERNAL_STANDALONE__: "true", __ZEROS_CLI_PLACE__: '{"place":"alpha","title":"Zeros Alpha","packages":"https://github.com/o/r/releases/download/zeros-alpha/"}', "import.meta.url": "entryUrl" },
    banner: { js: 'const entryUrl = require("node:url").pathToFileURL(__filename).href;' } })).outputFiles[0]!.contents;
});

interface Package { automatic?: boolean; prepare?: (folder: string) => void; form?: 1 | 2; /** Files that this program has never heard of, which can be started. */ more?: string[]; without?: string[]; protocol?: number; keys?: KeyObject[]; change?: (folder: string, keys: KeyObject[]) => void }
/** What install.sh leaves for `install-user`: a whole, signed package. Its Node is the one that runs this test. */
function computer() {
  const home = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "install-again-"))), root = join(home, ".local-zeros-alpha", "install");
  onTestFinished(() => fs.rmSync(home, { recursive: true, force: true }));
  const run = (...command: [string, ...string[]]) => { const done = spawnSync(process.execPath, command, { cwd: home, encoding: "utf8", timeout: 30_000, env: { HOME: home, PATH: "/usr/bin:/bin" } }); return { status: done.status, said: (done.stdout + done.stderr).trim() }; };
  const install = (version: number, { automatic, prepare, form = 1, more = [], without = [], protocol = 22, keys = [privateKey], change = () => {} }: Package = {}) => {
    const from = join(home, `.install-zeros.${version}`), files = ["host.cjs", "pty.node", "sqlite.node", "zeros.cjs", ...more].filter(name => !without.includes(name)).sort(), kept = ["node", "NODE-LICENSE", "zeros"];
    fs.rmSync(from, { recursive: true, force: true });
    fs.mkdirSync(from, { mode: 0o700 });
    for (const name of files) fs.writeFileSync(join(from, name), `// ${name} of ${version}`);
    // Of the program itself, only what an uninstall asks it. Its service ends unless a file says otherwise.
    fs.appendFileSync(join(from, "zeros.cjs"), `\nif (process.argv[3] === "service" && process.argv[4] === "disable") { const fs = require("node:fs"), at = process.argv[7]; if (fs.existsSync(at + "/stuck")) { console.error("It is busy."); process.exitCode = 1; } else { fs.writeFileSync(at + "/ended", process.argv.slice(2, 7).join(" ")); fs.rmSync(at + "/service.json"); } }`);
    fs.appendFileSync(join(from, "zeros.cjs"), `\nif (process.argv[3] === "enrollment") console.log(JSON.stringify({ enrollment: require("node:fs").existsSync(process.argv[5] + "/added") ? { machineId: "m" } : null }));`);
    for (const name of kept) fs.writeFileSync(join(from, name), name === "node" ? `#!/bin/sh\nexec "${process.execPath}" "$@"\n` : name, { mode: 0o700 });
    fs.writeFileSync(join(from, "manager.cjs"), manager, { mode: 0o700 });
    prepare?.(from);
    const { platform, arch } = process, release = signRelease(from, { platform, arch, version, files, start: more, form, name: `0.4.1-alpha.${version}`, compatibility: { node: 24, protocol, remote: [3], schema: 56, hostSchema: 18 } }, ...keys);
    signStandalone(from, { platform, arch, release, files: kept, form }, ...keys);
    change(from, keys);
    if (automatic) {
      const feed = join(home, "feed.cjs");
      fs.writeFileSync(feed, `
        const fs = require("node:fs"), path = require("node:path"), dir = ${JSON.stringify(from)};
        const index = fs.readFileSync(path.join(dir, "index"), "utf8");
        require("node:https").get = (url, _, done) => {
          const key = path.basename(url.pathname);
          const name = key.startsWith("zeros-") ? "index" : index.split("\\n").find(line => line.startsWith(key + " ")).split(" ")[2];
          const reply = require("node:stream").Readable.from([fs.readFileSync(path.join(dir, name))]);
          done(Object.assign(reply, {statusCode: 200, headers: {}}));
          return reply;
        };
      `);
      fs.rmSync(join(root, "update-ended"), { force: true });
      return run("--require", feed, join(root, "zeros.cjs"), "update", "--automatic");
    }
    return run(join(from, "manager.cjs"), "install-user");
  };
  return { root, install, run, version: () => run(join(root, "zeros.cjs"), "build-version").said, uninstall: () => run(join(root, "zeros.cjs"), "uninstall") };
}

unix("brings the newer version when somebody runs the install command again, and never an older one", () => {
  const { root, install, version } = computer();
  expect(install(7)).toEqual({ status: 0, said: expect.stringMatching(/^Installed Zeros Alpha 0\.4\.1-alpha\.7\. Next run: ~\/\.local-zeros-alpha\/install\/zeros setup$/) });
  expect(install(7)).toEqual({ status: 0, said: expect.stringMatching(/^Reused Zeros Alpha /) });
  expect(install(9)).toEqual({ status: 0, said: expect.stringMatching(/^Installed Zeros Alpha 0\.4\.1-alpha\.9\nUpdated Zeros Alpha 0\.4\.1-alpha\.9\. Next run: ~\/\.local-zeros-alpha\/install\/zeros setup$/) });
  expect(version()).toBe("Zeros Alpha 0.4.1-alpha.9");
  expect(install(8)).toEqual({ status: 0, said: expect.stringMatching(/^Reused Zeros Alpha /) });
  expect(version()).toBe("Zeros Alpha 0.4.1-alpha.9");
  expect(fs.readdirSync(root).filter(name => name.startsWith("build-")).sort()).toEqual(["build-7", "build-9"]);
}, 90_000);

unix("changes nothing while a host runs from it, and doesn't say that it did", () => {
  const { root, install, version } = computer();
  install(7);
  const held = acquireHostProfileLock({ ...hostProfileLayout(root), lockFile: join(root, "run.lock") });
  try { expect(install(8)).toEqual({ status: 1, said: expect.stringMatching(/^A host or a connection is running from this installation\. Stop it first/) }); } finally { held.release(); }
  expect(version()).toBe("Zeros Alpha 0.4.1-alpha.7");
  expect(install(8).said).toMatch(/Updated Zeros Alpha /);
}, 90_000);

unix("says at an uninstall that the computer is still in somebody's account, unless it was removed there", () => {
  const { root, install, uninstall } = computer(), sentence = /Remove it there, under Settings › Machines\.$/;
  const profile = (name: string, ...files: string[]) => {
    fs.mkdirSync(join(root, "..", name), { mode: 0o700, recursive: true });
    for (const file of files) fs.writeFileSync(join(root, "..", name, file), file === "service-stopped" ? JSON.stringify({ version: 1, code: SERVICE_EXIT.ended }) : "", { mode: 0o600 });
  };
  install(7);
  profile("profile");
  expect(uninstall()).toEqual({ status: 0, said: "Uninstalled Zeros Alpha. Your repositories, workspaces and chats stay on this computer." });
  install(7);
  profile("profile", "added", "service-stopped");
  expect(uninstall()).toEqual({ status: 0, said: "Uninstalled Zeros Alpha. Your repositories, workspaces and chats stay on this computer." });
  install(7);
  // The service that setup made ends first. If it can't, nothing is removed.
  profile("profile-2", "added", "service.json", "stuck");
  expect(uninstall()).toEqual({ status: 1, said: "It is busy.\nNothing was removed." });
  expect(fs.existsSync(join(root, "zeros.cjs"))).toBe(true);
  fs.rmSync(join(root, "..", "profile-2", "stuck"));
  expect(uninstall()).toEqual({ status: 0, said: expect.stringMatching(sentence) });
  expect(fs.readFileSync(join(root, "..", "profile-2", "ended"), "utf8")).toBe("host service disable --keep-key --profile");
}, 90_000);

unix("takes its own empty folders along, and can be installed again beside whatever stays", () => {
  const { root, install, uninstall } = computer(), base = join(root, "..");
  install(7);
  expect(uninstall().status).toBe(0);
  expect(fs.existsSync(base)).toBe(false);
  install(7);
  fs.writeFileSync(join(base, "notes"), "mine");
  expect(uninstall().status).toBe(0);
  expect(fs.readdirSync(base).sort()).toEqual(["install", "notes"]);
  expect(install(7)).toEqual({ status: 0, said: expect.stringMatching(/^Installed /) });
  fs.rmSync(join(base, "notes"));
  expect(uninstall().status).toBe(0);
  for (const kept of ["profile", "profile-2"]) {
    install(7);
    fs.mkdirSync(join(base, kept), { mode: 0o700 });
    expect(uninstall().status).toBe(0);
    expect(fs.readdirSync(base)).toEqual([kept]);
    expect(install(7)).toEqual({ status: 0, said: expect.stringMatching(/^Installed /) });
    fs.writeFileSync(join(root, "mine"), "");
    expect(uninstall().status).toBe(1);
    fs.rmSync(join(root, "mine"));
    expect(uninstall().status).toBe(0);
    fs.rmSync(join(base, kept), { recursive: true });
    fs.rmdirSync(base);
  }
}, 90_000);

const builds = (root: string) => fs.readdirSync(root).filter(name => name.startsWith("build-")).sort();
const permissions = (file: string) => (fs.statSync(file).mode & 0o777).toString(8);
/** The same record with something that a later version of Zeros could add, signed anew. */
const later = (name: string, more: object, fields: object = {}) => (folder: string, keys: KeyObject[]) => {
  const file = join(folder, name), [tag, contents] = JSON.parse((JSON.parse(fs.readFileSync(file, "utf8")) as { payload: string }).payload) as [string, object];
  const payload = JSON.stringify([tag, { ...contents, ...more }]);
  fs.writeFileSync(file, JSON.stringify({ payload, signatures: [{ key: "of a later kind", signature: "x".repeat(300), algorithm: "new" }, ...keys.map(key => ({ key: createHash("sha256").update(createPublicKey(key).export({ type: "spki", format: "der" })).digest("hex").slice(0, 16), signature: sign(null, Buffer.from(payload), key).toString("base64url") }))], ...fields }));
};

unix("takes the newer form with files, fields and signatures that it has never heard of", () => {
  const { root, install, version, uninstall } = computer();
  const unknown = (folder: string, keys: KeyObject[]) => { later("release.json", { channel: { from: "later" } }, { also: 1 })(folder, keys); later("bootstrap.json", { exchanged: true })(folder, keys); };
  expect(install(7, { form: 2, more: ["speech-2.node", "zeros-helper"], change: unknown })).toEqual({ status: 0, said: expect.stringMatching(/^Installed Zeros Alpha 0\.4\.1-alpha\.7\. /) });
  expect(version()).toBe("Zeros Alpha 0.4.1-alpha.7");
  expect(["speech-2.node", "zeros-helper", "host.cjs"].map(name => permissions(join(root, "build-7", name)))).toEqual(["700", "700", "600"]);
  expect(fs.readdirSync(join(root, "build-7")).filter(name => name.endsWith(".json"))).toEqual(["release.json"]);
  expect(install(8, { form: 2, change: unknown }).said).toMatch(/Updated Zeros Alpha 0\.4\.1-alpha\.8\. /);
  expect(uninstall().status).toBe(0);
  expect(fs.existsSync(join(root, ".."))).toBe(false);
}, 90_000);

unix("takes a version without a file that all have today, and one made after the app's own protocol changed", () => {
  const { install, version } = computer();
  install(7, { form: 2 });
  expect(install(8, { form: 2, without: ["sqlite.node", "pty.node", "host.cjs"] }).said).toMatch(/Updated /);
  expect(install(9, { protocol: 23 }).said).toMatch(/Updated /);
  expect(install(10, { form: 2, protocol: 24 }).said).toMatch(/Updated /);
  expect(install(11, { form: 2, without: ["zeros.cjs"] }).status).toBe(1);
  expect(version()).toBe("Zeros Alpha 0.4.1-alpha.10");
}, 90_000);

unix("goes from the older form to the newer one and lets nothing between them pass", () => {
  const { root, install, version } = computer();
  install(7);
  expect(install(8, { form: 2 }).said).toMatch(/Updated Zeros Alpha 0\.4\.1-alpha\.8\. /);
  expect([version(), builds(root)]).toEqual(["Zeros Alpha 0.4.1-alpha.8", ["build-7", "build-8"]]);
  // What says everything has nothing beside it.
  fs.writeFileSync(join(root, "build-8", "update.json"), "{}", { mode: 0o600 });
  expect(version()).not.toMatch(/^Zeros Alpha/);
  fs.rmSync(join(root, "build-8", "update.json"));
  expect(version()).toBe("Zeros Alpha 0.4.1-alpha.8");
  const newer = join(root, "build-8", "release.json"), swap = (file: string, how: (record: Record<string, unknown>) => object) => {
    const kept = fs.readFileSync(file, "utf8");
    fs.writeFileSync(file, JSON.stringify(how(JSON.parse(kept) as Record<string, unknown>)));
    const said = version();
    fs.writeFileSync(file, kept);
    return said;
  };
  const refused = expect.not.stringMatching(/^Zeros Alpha/);
  expect(swap(newer, ({ payload, signatures }) => ({ payload, signature: (signatures as { signature: string }[])[0]!.signature }))).toEqual(refused);
  expect(swap(newer, ({ payload, signatures }) => ({ payload: (payload as string).replace("0.4.1", "0.4.9"), signatures }))).toEqual(refused);
  expect(swap(newer, ({ payload }) => ({ payload, signatures: [] }))).toEqual(refused);
  // A record of one form in the envelope of the other, though its signature is right.
  expect(install(9, { change: (folder, [key]) => {
    const file = join(folder, "release.json"), { payload, signature } = JSON.parse(fs.readFileSync(file, "utf8")) as { payload: string; signature: string };
    fs.writeFileSync(file, JSON.stringify({ payload, signatures: [{ key: createHash("sha256").update(createPublicKey(key!).export({ type: "spki", format: "der" })).digest("hex").slice(0, 16), signature }] }));
  } }).status).toBe(1);
  expect(version()).toBe("Zeros Alpha 0.4.1-alpha.8");
}, 90_000);

unix("takes what either of its keys has signed, and nothing else", () => {
  const { install, version } = computer(), { privateKey: unknown } = generateKeyPairSync("ed25519");
  expect(install(7, { form: 2 }).status).toBe(0);
  expect(install(8, { form: 2, keys: [spare] }).said).toMatch(/^Installed .*\nUpdated /);
  expect(install(9, { form: 2, keys: [unknown, privateKey] }).said).toMatch(/Updated /);
  expect(install(10, { form: 1, keys: [spare] }).said).toMatch(/Updated /);
  expect(install(11, { form: 2, keys: [unknown] }).status).toBe(1);
  // The name of a key that it knows doesn't help.
  expect(install(12, { form: 2, keys: [unknown], change: folder => { for (const name of ["release.json", "bootstrap.json"]) {
    const record = JSON.parse(fs.readFileSync(join(folder, name), "utf8")) as { signatures: { key: string }[] };
    record.signatures[0]!.key = createHash("sha256").update(createPublicKey(spare).export({ type: "spki", format: "der" })).digest("hex").slice(0, 16);
    fs.writeFileSync(join(folder, name), JSON.stringify(record));
  } } }).status).toBe(1);
  expect(version()).toBe("Zeros Alpha 0.4.1-alpha.10");
}, 90_000);

unix("lets what a later version puts beside it be, and takes it along at the end", () => {
  const { root, install, version, uninstall } = computer();
  install(7, { form: 2 });
  fs.mkdirSync(join(root, ".zeros-exchange", "deep"), { recursive: true });
  fs.writeFileSync(join(root, ".zeros-exchange", "deep", "node"), "x");
  fs.writeFileSync(join(root, ".zeros-next"), "x");
  expect(version()).toBe("Zeros Alpha 0.4.1-alpha.7");
  expect(install(8, { form: 2 }).said).toMatch(/Updated /);
  fs.writeFileSync(join(root, "zeros-next"), "x");
  expect(version()).not.toMatch(/^Zeros Alpha/);
  fs.rmSync(join(root, "zeros-next"));
  expect(fs.existsSync(join(root, ".zeros-exchange", "deep", "node"))).toBe(true);
  expect(uninstall().status).toBe(0);
  expect(fs.existsSync(join(root, ".."))).toBe(false);
}, 90_000);

unix("takes no file name that leads elsewhere, that a system keeps for itself, or that is there twice", () => {
  const { install } = computer(), named = (name: string) => (folder: string, keys: KeyObject[]) => {
    const { files } = (JSON.parse((JSON.parse(fs.readFileSync(join(folder, "release.json"), "utf8")) as { payload: string }).payload) as [string, { files: { name: string }[] }])[1];
    later("release.json", { files: [...files, { ...files[0], name }] })(folder, keys);
  };
  for (const name of ["../x", "a/b", ".hidden", "con", "LPT1.txt", "HOST.cjs", "release.json", "Update.json", "ends.", "x".repeat(65), ""])
    expect([name, install(7, { form: 2, change: named(name) }).status]).toEqual([name, 1]);
}, 90_000);

/** The same native libraries used by the standalone build. */
function nativeParts(folder: string) {
  const load = createRequire(import.meta.url);
  new (load("better-sqlite3"))(":memory:").close();
  load("node-pty");
  fs.appendFileSync(join(folder, "zeros.cjs"), `
    if (process.argv.slice(2).join(" ") === "agents --help") {
      const fs = require("node:fs"), home = require("node:os").homedir();
      if (fs.readdirSync(home).length || process.cwd() !== home) process.exit(1);
      fs.writeFileSync(home + "/scratch", "test");
      console.log("Usage: zeros agents list [--json]");
    }`);
  for (const [library, target] of [["better-sqlite3", "sqlite.node"], ["node-pty", "pty.node"]] as const) {
    const path = Object.keys(load.cache).find(file => file.includes(library) && file.endsWith(".node"))!;
    fs.copyFileSync(path, join(folder, target));
  }
}

unix.each([1, 2] as const)("tries both installed versions and their native files before changing the first installation (form %i)", form => {
  const { root, install, uninstall, version, run: cli } = computer();
  expect(install(7, { form, prepare: nativeParts }).status).toBe(0);
  let source = "";
  expect(install(8, { form, prepare(folder) {
    source = folder;
    nativeParts(folder);
    fs.appendFileSync(join(folder, "manager.cjs"), "\n// next program");
    fs.appendFileSync(join(folder, "node"), "# next runtime\n");
    addExchangeList(folder, process.platform, true);
  } }).status).toBe(0);
  const files = exchangeList(fs.readFileSync(join(root, "build-8", "zeros.cjs")), process.platform)!;
  const waiting = (name: string) => join(root, waitingFile(name));
  for (const name of [...files.map(file => file.name), "bootstrap.json"]) fs.copyFileSync(join(source, name), waiting(name));
  const run = () => tryInstallation(root, files, [7, 8]);
  expect(run()).toBeUndefined();
  for (const path of [waiting("bootstrap.json"), waiting("node"), waiting("manager.cjs"), join(root, "build-7", "release.json")]) {
    const original = fs.readFileSync(path);
    fs.writeFileSync(path, "broken");
    expect(run).toThrow();
    fs.writeFileSync(path, original);
  }
  // Signed, and with the same files, but for another program.
  const list = fs.readFileSync(waiting("bootstrap.json"), "utf8"), said = JSON.parse(list) as { payload: string; signatures?: object[] };
  const payload = said.payload.replace(files.find(file => file.name === "manager.cjs")!.digest, "0".repeat(64)), signature = sign(null, Buffer.from(payload), privateKey).toString("base64url");
  expect(payload).not.toBe(said.payload);
  fs.writeFileSync(waiting("bootstrap.json"), JSON.stringify(said.signatures ? { payload, signatures: [{ ...said.signatures[0], signature }] } : { payload, signature }));
  expect(run).toThrow();
  fs.writeFileSync(waiting("bootstrap.json"), list);
  expect(run()).toBeUndefined();
  expect(() => tryInstallation(root, files, [6, 8])).toThrow();
  fs.writeFileSync(waiting("attempt"), String(Date.now()), { mode: 0o600 });
  const exchange = () => cli(waiting("manager.cjs"), "--exchange-installation");
  const lock = acquireHostProfileLock({ ...hostProfileLayout(root), lockFile: join(root, "update.lock") });
  try {
    expect(exchange().status).not.toBe(0);
    expect(cli(join(root, "zeros.cjs"), "update", "--automatic").status).not.toBe(0);
    expect(uninstall().status).not.toBe(0);
    expect(fs.existsSync(waiting("manager.cjs"))).toBe(true);
  } finally { lock.release(); }
  expect(exchange()).toMatchObject({ status: 0 });
  expect(fs.readdirSync(root).filter(f => f.endsWith(".tmp"))).toEqual([]);
  expect(version()).toBe("Zeros Alpha 0.4.1-alpha.8");
  expect(install(8, { form }).said).toMatch(/^Reused/);
  for (const n of [9, 10]) expect(install(n, { form, automatic: true })).toMatchObject({ status: 0, said: expect.stringContaining("Installed") });
  expect(builds(root).sort()).toEqual(["build-10", "build-9"]);
  expect(uninstall().status).toBe(0);
}, 60_000);

unix("refuses a signed version whose native library cannot load", () => {
  const { root, install } = computer();
  let source = "";
  expect(install(7, { prepare(folder) {
    source = folder;
    addExchangeList(folder, process.platform, true);
  } }).status).toBe(0);
  const files = exchangeList(fs.readFileSync(join(root, "build-7", "zeros.cjs")), process.platform)!;
  for (const name of [...files.map(file => file.name), "bootstrap.json"]) fs.copyFileSync(join(source, name), join(root, waitingFile(name)));
  expect(() => tryInstallation(root, files, [7])).toThrow(/trial/);
}, 30_000);

unix.each([1, 2] as const)("replaces the start file first and last, resuming after each rename (form %i)", async form => {
  const { root, install, version, uninstall } = computer();
  const hash = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  const prepare = (folder: string) => {
    nativeParts(folder);
    fs.appendFileSync(join(folder, "zeros.cjs"), '\nif (process.argv.slice(2).join(" ") === "host relay") console.log("serving");');
    fs.writeFileSync(join(folder, "zeros"), startFile(process.platform, hash(join(folder, "node")), hash(join(folder, "manager.cjs"))));
  };
  expect(install(7, { form, prepare }).status).toBe(0);
  let source = "";
  const replacement = (folder: string) => {
    source = folder;
    fs.appendFileSync(join(folder, "manager.cjs"), "\n// next program");
    fs.appendFileSync(join(folder, "node"), "# next runtime\n");
    fs.writeFileSync(join(folder, "NODE-LICENSE"), "next license");
    prepare(folder);
    addExchangeList(folder, process.platform, true);
  };
  expect(install(8, { form, prepare: replacement }).status).toBe(0);
  const files = exchangeList(fs.readFileSync(join(root, "build-8", "zeros.cjs")), process.platform)!;
  for (const name of [...files.map(file => file.name), "bootstrap.json"]) fs.copyFileSync(join(source, name), join(root, waitingFile(name)));
  const steps = ["zeros", "node", "zeros.cjs", "NODE-LICENSE", "bootstrap.json", "zeros"];
  const before = { node: hash(join(root, "node")), program: hash(join(root, "zeros.cjs")) };
  const child = await build({
    bundle: true, write: false, platform: "node", target: "node24", format: "cjs",
    stdin: { resolveDir: process.cwd(), contents: `
      import { exchangeInstallation } from "./apps/desktop/src/engine/host/installation-exchange";
      import { renameSync } from "node:fs";
      const { root, files, before, next } = JSON.parse(process.argv[1]);
      exchangeInstallation({ root, files, before, versions: [7, 8], owned() {}, replace(from, to) {
        if (to !== next) throw Error("Wrong order");
        renameSync(from, to);
        process.kill(process.pid, "SIGKILL");
      } });
    ` },
  });
  for (const [i, next] of steps.entries()) {
    const killed = spawnSync(process.execPath, ["-e", child.outputFiles[0]!.text,
      JSON.stringify({ root, files, before, next: join(root, next) })], { timeout: 10_000 });
    expect(killed.signal, killed.stderr?.toString()).toBe("SIGKILL");
    expect(version()).toBe("Zeros Alpha 0.4.1-alpha.8");
    const snapshot = join(root, "..", "..", "interrupted");
    fs.cpSync(root, snapshot, { recursive: true });
    const restore = () => {
      fs.rmSync(root, { recursive: true, force: true });
      fs.mkdirSync(join(root, ".."), { recursive: true, mode: 0o700 });
      fs.cpSync(snapshot, root, { recursive: true });
    };
    const command = (...args: string[]) => spawnSync(join(root, "zeros"), args, { encoding: "utf8" });
    const served = spawnSync(join(root, "node"), ["--no-global-search-paths", join(root, "zeros.cjs"), "host", "relay"], { encoding: "utf8" });
    expect([i, served.status, served.stdout.trim()]).toEqual([i, 0, "serving"]);
    restore();
    if (i === 0 || i === 1) {
      const staged = join(root, waitingFile("manager.cjs"));
      if (i) fs.unlinkSync(staged);
      else fs.writeFileSync(staged, "damaged");
      expect(command("build-version").stderr.trim()).toBe("Cannot verify the Zeros launcher.");
      expect(install(8, { form, prepare: replacement }).said).toMatch(/^Reused/);
      expect(command("build-version").stdout.trim()).toBe("Zeros Alpha 0.4.1-alpha.8");
      restore();
    }
    if (i === 1) {
      // Another updater has already put a newer signed build beside the interrupted pair.
      expect(install(9, { form, prepare(folder) {
        nativeParts(folder);
        fs.appendFileSync(join(folder, "manager.cjs"), "\n// third program");
        addExchangeList(folder, process.platform, true);
      } }).status).toBe(0);
      const newer = join(root, "..", "..", "newer");
      fs.renameSync(join(root, "build-9"), newer);
      restore();
      fs.renameSync(newer, join(root, "build-9"));
      expect(command("build-version").stdout.trim()).toBe("Zeros Alpha 0.4.1-alpha.9");
      expect(fs.readdirSync(root).filter(f => f.endsWith(".tmp"))).toEqual([]);
      restore();
    }
    expect(command("build-version").stdout.trim()).toBe("Zeros Alpha 0.4.1-alpha.8");
    expect(hash(join(root, "zeros"))).toBe(files.find(file => file.name === "zeros")!.digest);
    restore();
    expect(install(8, { form }).said).toMatch(/^Reused/);
    expect(fs.readdirSync(root).filter(f => f.endsWith(".tmp"))).toEqual([]);
    restore();
    expect(command("uninstall").status).toBe(0);
    expect(fs.existsSync(join(root, "zeros.cjs"))).toBe(false);
    restore();
    fs.rmSync(snapshot, { recursive: true });
  }
  exchangeInstallation({ root, files, versions: [7, 8], before, owned() {} });
  expect(fs.readdirSync(root).filter(f => f.endsWith(".tmp"))).toEqual([]);
  expect(uninstall().status).toBe(0);
}, 120_000);

/** Version 8 began to put its files in place of those of 7, and the process was killed after each rename. */
async function interrupted(form: 1 | 2) {
  const at = computer(), { root, install } = at, hash = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  const prepare = (version: number) => (folder: string) => {
    nativeParts(folder);
    fs.appendFileSync(join(folder, "zeros.cjs"), '\nif (process.argv.slice(2).join(" ") === "host relay") console.log("serving");');
    if (version > 7) for (const name of ["manager.cjs", "node", "NODE-LICENSE"]) fs.appendFileSync(join(folder, name), `\n${name === "manager.cjs" ? "//" : "#"} of ${version}\n`);
    fs.writeFileSync(join(folder, "zeros"), startFile(process.platform, hash(join(folder, "node")), hash(join(folder, "manager.cjs"))));
    addExchangeList(folder, process.platform, version > 7);
  };
  for (const version of [7, 8]) expect(install(version, { form, prepare: prepare(version) }).status).toBe(0);
  const home = join(root, "..", ".."), source = join(home, ".install-zeros.8"), slot = (name: string) => join(root, waitingFile(name));
  const files = exchangeList(fs.readFileSync(join(root, "build-8", "zeros.cjs")), process.platform)!;
  for (const name of [...files.map(file => file.name), "bootstrap.json"]) fs.copyFileSync(join(source, name), slot(name));
  const names = ["node", "zeros.cjs", "NODE-LICENSE", "bootstrap.json", "zeros"], packaged = (version: number) => names.map(name => hash(join(home, `.install-zeros.${version}`, name === "zeros.cjs" ? "manager.cjs" : name)));
  /** Ends the process that renames after the given number of files of the installation. */
  const deadly = join(home, "deadly.cjs");
  fs.writeFileSync(deadly, `const fs = require("node:fs"), path = require("node:path"), rename = fs.renameSync; let count = 0;
    fs.renameSync = (from, to) => { rename(from, to); if (path.dirname(to) === ${JSON.stringify(root)} && ${JSON.stringify(names)}.includes(path.basename(to)) && ++count === Number(process.env.DIE)) process.kill(process.pid, "SIGKILL"); };`);
  const cut = (step: number, ...command: string[]) => {
    const { signal, stderr } = spawnSync(process.execPath, ["--require", deadly, ...command], { cwd: home, encoding: "utf8", env: { HOME: home, PATH: "/usr/bin:/bin", DIE: String(step) } });
    expect(signal, stderr).toBe("SIGKILL");
  };
  const keep = (name: string) => { fs.rmSync(join(home, name), { recursive: true, force: true }); fs.cpSync(root, join(home, name), { recursive: true }); };
  const restore = (name: string) => { fs.rmSync(root, { recursive: true, force: true }); fs.mkdirSync(join(root, ".."), { recursive: true, mode: 0o700 }); fs.cpSync(join(home, name), root, { recursive: true }); };
  keep("ready");
  for (let step = 1; step <= 6; step++) {
    restore("ready");
    cut(step, slot("manager.cjs"), "--exchange-installation");
    keep("step-" + step);
  }
  return { ...at, home, slot, prepare, cut, keep, restore, packaged, waiting: () => [...names.slice(0, 1), "manager.cjs", ...names.slice(2)].filter(name => fs.existsSync(slot(name))),
    now: () => names.map(name => hash(join(root, name))), typed: (...args: string[]) => { const { status, stdout, stderr } = spawnSync(join(root, "zeros"), args, { encoding: "utf8" }); return { status, said: (stdout + stderr).trim() }; },
    served: () => spawnSync(join(root, "node"), ["--no-global-search-paths", join(root, "zeros.cjs"), "host", "relay"], { encoding: "utf8" }).stdout.trim() };
}
const REFUSED = { status: 1, said: "Installation in progress or existing folder unverified. Check .local-zeros-alpha before retrying." };

unix.each([1, 2] as const)("ends an interrupted exchange with a newer package's own files, whichever waiting file is lost or damaged (form %i)", async form => {
  const pc = await interrupted(form);
  for (let step = 1; step <= 5; step++) {
    pc.restore("step-" + step);
    for (const [i, name] of pc.waiting().entries()) {
      pc.restore("step-" + step);
      if ((step + i) % 2) fs.rmSync(pc.slot(name));
      else fs.writeFileSync(pc.slot(name), "damaged");
      expect([step, name, pc.typed("build-version").status, pc.served()]).toEqual([step, name, 1, "serving"]);
      expect([step, name, pc.install(9, { form, prepare: pc.prepare(9) })]).toEqual([step, name, { status: 0, said: expect.stringMatching(/^Installed Zeros Alpha 0\.4\.1-alpha\.9\nUpdated /) }]);
      expect([step, name, pc.now(), pc.typed("build-version"), pc.served()]).toEqual([step, name, pc.packaged(9), { status: 0, said: "Zeros Alpha 0.4.1-alpha.9" }, "serving"]);
      expect(fs.readdirSync(pc.root).filter(file => file.endsWith(".tmp"))).toEqual([]);
      expect(pc.typed("uninstall")).toEqual({ status: 0, said: expect.stringMatching(/^Uninstalled Zeros Alpha\./) });
      expect(fs.existsSync(join(pc.root, ".."))).toBe(false);
    }
  }
}, 240_000);

unix.each([1, 2] as const)("can be cut off at every step of that repair, too (form %i)", async form => {
  const pc = await interrupted(form);
  pc.restore("step-3");
  fs.rmSync(pc.slot("NODE-LICENSE"));
  pc.keep("lost");
  // Only so that the package is there. What it changed is put back.
  expect(pc.install(9, { form, prepare: pc.prepare(9) }).status).toBe(0);
  const repair = [join(pc.home, ".install-zeros.9", "manager.cjs"), "install-user"] as const;
  for (let step = 1; step <= 6; step++) {
    pc.restore("lost");
    pc.cut(step, ...repair);
    pc.keep("cut");
    expect([step, pc.served(), pc.typed("build-version"), pc.now()]).toEqual([step, "serving", { status: 0, said: "Zeros Alpha 0.4.1-alpha.8" }, pc.packaged(9)]);
    expect(fs.readdirSync(pc.root).filter(file => file.endsWith(".tmp"))).toEqual([]);
    expect(pc.install(9, { form, prepare: pc.prepare(9) }).said).toMatch(/^Installed .*\nUpdated /);
    pc.restore("cut");
    expect(pc.typed("uninstall").status).toBe(0);
    expect(fs.existsSync(join(pc.root, ".."))).toBe(false);
    // Something is lost once more: the same package, or one that is newer still.
    const again = ([["zeros", 9], ["bootstrap.json", 9], ["zeros", 10], ["bootstrap.json", 10], ["zeros", 9]] as const)[step - 1];
    if (!again) continue;
    const [name, version] = again;
    pc.restore("cut");
    fs.rmSync(pc.slot(name));
    expect([step, pc.typed("build-version").status, pc.served()]).toEqual([step, 1, "serving"]);
    expect([step, pc.install(version, { form, prepare: pc.prepare(version) }), pc.now()]).toEqual([step, { status: 0, said: expect.stringMatching(/^Installed .*\nUpdated /) }, pc.packaged(version)]);
    expect(pc.typed("build-version").said).toBe(`Zeros Alpha 0.4.1-alpha.${version}`);
  }
}, 240_000);

unix.each([1, 2] as const)("changes nothing with a newer package that can't be checked or doesn't work, and takes the next good one (form %i)", async form => {
  const pc = await interrupted(form), all = () => fs.readdirSync(pc.root).sort().filter(name => !name.endsWith(".lock") && fs.statSync(join(pc.root, name)).isFile()).map(name => [name, createHash("sha256").update(fs.readFileSync(join(pc.root, name))).digest("hex")]);
  pc.restore("step-2");
  fs.writeFileSync(pc.slot("manager.cjs"), "damaged");
  const before = all(), pair = pc.now(), good = pc.prepare(9);
  const { privateKey: unknown } = generateKeyPairSync("ed25519");
  for (const [what, version, options] of [
    ["a damaged Node", 9, { prepare: good, change: folder => { fs.appendFileSync(join(folder, "node"), "x"); } }],
    ["a damaged version", 9, { prepare: good, change: folder => { fs.appendFileSync(join(folder, "host.cjs"), "x"); } }],
    ["a missing license", 9, { prepare: good, change: folder => { fs.rmSync(join(folder, "NODE-LICENSE")); } }],
    ["a damaged list", 9, { prepare: good, change: folder => { fs.writeFileSync(join(folder, "bootstrap.json"), "{}"); } }],
    ["a foreign key", 9, { prepare: good, keys: [unknown] }],
    ["no list of its files", 9, { prepare: nativeParts }],
    ["an older version", 7, { prepare: pc.prepare(7) }],
    ["another version 8", 8, { prepare: folder => { fs.writeFileSync(join(folder, "NODE-LICENSE"), "another"); fs.appendFileSync(join(folder, "host.cjs"), "// another"); pc.prepare(8)(folder); } }],
  ] as [string, number, Package][]) {
    expect([what, pc.install(version, { form, ...options }), all()]).toEqual([what, REFUSED, before]);
  }
  // A program that neither version signed.
  fs.appendFileSync(join(pc.root, "zeros.cjs"), "x");
  const foreign = all();
  expect([pc.install(9, { form, prepare: good }), all()]).toEqual([REFUSED, foreign]);
  // A start file that waits for files which that version doesn't have.
  pc.restore("step-1");
  const [node, program] = pc.now();
  fs.writeFileSync(join(pc.root, "zeros"), transitionFile(process.platform, { node: node!, program: program! }, { node: "1".repeat(64), program: "2".repeat(64) }, 8));
  const strange = all();
  for (const version of [8, 9]) expect([version, pc.install(version, { form, prepare: pc.prepare(version) }), all()]).toEqual([version, REFUSED, strange]);
  pc.restore("step-2");
  fs.writeFileSync(pc.slot("manager.cjs"), "damaged");
  // Its files are genuine, but its Node doesn't start.
  expect(pc.install(9, { form, prepare: folder => { fs.writeFileSync(join(folder, "node"), "#!/bin/sh\nexit 3\n"); fs.appendFileSync(join(folder, "manager.cjs"), "\n// broken\n"); addExchangeList(folder, process.platform, true); } })).toEqual(REFUSED);
  expect([pc.now(), pc.served()]).toEqual([pair, "serving"]);
  expect(pc.install(10, { form, prepare: pc.prepare(10) }).said).toMatch(/^Installed .*\nUpdated /);
  expect([pc.now(), pc.typed("build-version").said]).toEqual([pc.packaged(10), "Zeros Alpha 0.4.1-alpha.10"]);
}, 120_000);

unix("repairs it beside a running host, which keeps the version it has", async () => {
  const pc = await interrupted(2);
  pc.restore("step-1");
  fs.rmSync(pc.slot("node"));
  const held = acquireHostProfileLock({ ...hostProfileLayout(pc.root), lockFile: join(pc.root, "run.lock") });
  try { expect(pc.install(9, { form: 2, prepare: pc.prepare(9) })).toEqual({ status: 1, said: expect.stringMatching(/^A host or a connection is running from this installation\./) }); } finally { held.release(); }
  expect([pc.now(), pc.typed("build-version"), pc.served(), builds(pc.root)]).toEqual([pc.packaged(9), { status: 0, said: "Zeros Alpha 0.4.1-alpha.8" }, "serving", ["build-7", "build-8"]]);
  expect(pc.install(9, { form: 2, prepare: pc.prepare(9) }).said).toMatch(/^Installed .*\nUpdated /);
}, 60_000);

unix("repairs it as well once newer versions came at night and the one that began is gone", async () => {
  const pc = await interrupted(2);
  pc.restore("step-2");
  fs.rmSync(pc.slot("zeros"));
  expect(pc.install(9, { form: 2, prepare: pc.prepare(9), automatic: true })).toMatchObject({ status: 0 });
  pc.keep("night");
  // The version that began is still kept, and its own package helps as well.
  expect(pc.install(8, { form: 2, prepare: pc.prepare(8) })).toEqual({ status: 0, said: expect.stringMatching(/^Reused /) });
  expect([pc.now(), pc.typed("build-version").said]).toEqual([pc.packaged(8), "Zeros Alpha 0.4.1-alpha.9"]);
  pc.restore("night");
  expect(pc.install(9, { form: 2, prepare: pc.prepare(9) })).toEqual({ status: 0, said: expect.stringMatching(/^Reused /) });
  expect([pc.now(), pc.typed("build-version").said]).toEqual([pc.packaged(9), "Zeros Alpha 0.4.1-alpha.9"]);
  pc.restore("night");
  expect(pc.install(10, { form: 2, prepare: pc.prepare(10), automatic: true })).toMatchObject({ status: 0 });
  expect([builds(pc.root), pc.typed("build-version").status, pc.served()]).toEqual([["build-10", "build-9"], 1, "serving"]);
  // Files that are all there again don't help without their version.
  expect(pc.install(8, { form: 2, prepare: pc.prepare(8) })).toEqual(REFUSED);
  expect(pc.install(9, { form: 2, prepare: pc.prepare(9) })).toEqual(REFUSED);
  expect(pc.install(10, { form: 2, prepare: pc.prepare(10) })).toEqual({ status: 0, said: expect.stringMatching(/^Reused /) });
  expect([pc.now(), pc.typed("build-version").said]).toEqual([pc.packaged(10), "Zeros Alpha 0.4.1-alpha.10"]);
  expect(pc.typed("uninstall").status).toBe(0);
  expect(fs.existsSync(join(pc.root, ".."))).toBe(false);
}, 90_000);

unix.each([7, 8])("leaves the original pair alone when version %i cannot start", broken => {
  const { root, install, uninstall } = computer();
  let source = "";
  for (const version of [7, 8]) {
    expect(install(version, { prepare(folder) {
      nativeParts(folder);
      if (version === broken) fs.appendFileSync(join(folder, "zeros.cjs"), '\nthrow Error("startup failed");');
      if (version === 8) {
        source = folder;
        fs.appendFileSync(join(folder, "manager.cjs"), "\n// replacement");
        addExchangeList(folder, process.platform, true);
      }
    } }).status).toBe(0);
  }
  const files = exchangeList(fs.readFileSync(join(root, "build-8", "zeros.cjs")), process.platform)!;
  for (const name of [...files.map(file => file.name), "bootstrap.json"]) fs.copyFileSync(join(source, name), join(root, waitingFile(name)));
  const hash = (file: string) => createHash("sha256").update(fs.readFileSync(join(root, file))).digest("hex");
  const originals = () => ["node", "zeros.cjs", "NODE-LICENSE", "bootstrap.json", "zeros"].map(hash);
  const before = originals();
  expect(() => exchangeInstallation({ root, files, versions: [7, 8], before: { node: before[0]!, program: before[1]! }, owned() {} })).toThrow(/trial/);
  expect(originals()).toEqual(before);
  expect(uninstall().status).toBe(0);
}, 60_000);

unix("the exit hook restarts only the services this worker stopped, at every interruption", () => {
  const { root, install, run } = computer();
  const home = join(root, "..", ".."), preload = join(home, "test.cjs");
  const hash = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  const prepare = (folder: string) => {
    nativeParts(folder);
    fs.writeFileSync(join(folder, "zeros"), startFile(process.platform, hash(join(folder, "node")), hash(join(folder, "manager.cjs"))));
  };
  expect(install(7, { prepare }).status).toBe(0);
  let source = "";
  expect(install(8, { prepare(folder) {
    source = folder;
    fs.appendFileSync(join(folder, "manager.cjs"), "\n// replacement");
    fs.appendFileSync(join(folder, "node"), "# changed\n");
    fs.writeFileSync(join(folder, "NODE-LICENSE"), "changed");
    prepare(folder);
    addExchangeList(folder, process.platform, true);
  } }).status).toBe(0);
  const slot = (name: string) => join(root, waitingFile(name));
  for (const name of ["zeros", "node", "manager.cjs", "NODE-LICENSE", "bootstrap.json"])
    fs.copyFileSync(join(source, name), slot(name));
  const recovery = slot("restart-program");
  fs.copyFileSync(slot("manager.cjs"), recovery);
  const snapshot = join(home, "snapshot");
  fs.cpSync(root, snapshot, { recursive: true });
  const units = join(home, process.platform === "linux" ? ".config/systemd/user" : "Library/LaunchAgents");
  fs.mkdirSync(units, { recursive: true });
  for (const name of ["a", "b", "c"]) {
    const profile = join(home, name);
    fs.mkdirSync(join(profile, "data"), { recursive: true, mode: 0o700 });
    for (const file of ["host.db", "zeros.db"]) fs.writeFileSync(join(profile, "data", file), "");
    const args = [join(root, "node"), "--no-global-search-paths", join(root, "zeros.cjs"), "host", "service", "run", "--profile", profile];
    const label = join(units, "build.zeros.host." + name);
    if (process.platform === "linux") fs.writeFileSync(label + ".service", "ExecStart=" + args.map(a => JSON.stringify(a)).join(" "));
    else fs.writeFileSync(label + ".plist", "<key>ProgramArguments</key><array>" + args.map(a => "<string>" + a + "</string>").join("") + "</array>");
  }
  const state = join(home, "services");
  // The manager, locking, trial, renames and process death are real. Simulate only the service commands.
  fs.writeFileSync(preload, `
    const fs = require("node:fs"), cp = require("node:child_process");
    const at = fs.readFileSync("point", "utf8"), die = point => { if (point === at) process.kill(process.pid, "SIGKILL"); };
    const spawn = cp.spawnSync, rename = fs.renameSync;
    let count = 0;
    fs.renameSync = (a, b) => {
      rename(a, b);
      if (["zeros", "node", "zeros.cjs", "NODE-LICENSE", "bootstrap.json"].includes(require("node:path").basename(b))) die(String(++count));
    };
    cp.spawnSync = (file, args, options) => {
      if (args[2] === "--exchange-installation") return spawn(file, ["--require", __filename, ...args], options);
      if (args[2] !== "host") return spawn(file, args, options);
      const running = new Set(fs.readFileSync("services", "utf8")), id = args.at(-1).slice(-1);
      if (args[4] === "stop") running.delete(id);
      if (args[4] === "start") { die("before start"); running.add(id); }
      fs.writeFileSync("services", [...running].sort().join(""));
      if (args[4] === "stop" && !running.size) die("stopped");
      return {status: 0, stdout: running.has(id) ? "enabled, running (supervisor process 9)." : "enabled, not running."};
    };
  `);
  for (const point of ["stopped", "1", "2", "3", "4", "5", "6", "before start", "manual", "nightly"]) {
    fs.writeFileSync(join(home, "point"), point === "manual" || point === "nightly" ? "6" : point);
    fs.writeFileSync(state, "ac");
    const worker = run("--require", preload, slot("manager.cjs"), "--exchange-installation");
    expect(worker.status, worker.said).toBeNull();
    expect(fs.readFileSync(state, "utf8")).toBe("");
    fs.writeFileSync(join(home, "point"), "");
    if (point === "nightly") fs.writeFileSync(join(root, "update-policy.json"), JSON.stringify({ enabled: false }), { mode: 0o600 });
    if (point === "manual") expect(run("--require", preload, join(root, "zeros.cjs"), "host", "service", "stop", "--profile", join(home, "a")).status).toBe(0);
    const recovered = point === "nightly" ? run("--require", preload, join(root, "zeros.cjs"), "update", "--automatic")
      : run("--require", preload, recovery, "--restore-installation");
    expect(recovered.status, point + " " + recovered.said).toBe(0);
    expect(fs.readFileSync(state, "utf8")).toBe(point === "manual" ? "c" : "ac");
    expect(fs.existsSync(slot("restart"))).toBe(false);
    fs.rmSync(root, { recursive: true });
    fs.cpSync(snapshot, root, { recursive: true });
  }
  // The Mac parent starts a real child and waits for its exit instead of using ExecStopPost.
  fs.writeFileSync(state, "ac");
  fs.writeFileSync(join(home, "point"), "3");
  const supervised = run("--require", preload, slot("manager.cjs"), "--exchange-installation", "--supervise");
  expect(supervised.status).toBe(1);
  expect(fs.existsSync(slot("manager.cjs"))).toBe(false);
  expect(fs.readFileSync(state, "utf8")).toBe("ac");
  expect(fs.existsSync(slot("restart"))).toBe(false);
}, 60_000);

unix("leaves no temporary home behind when the trial is stopped at its time limit", () => {
  const { root, install } = computer(), temp = join(root, "..", "..", "temp"), started = join(root, "..", "..", "started");
  fs.mkdirSync(temp);
  let source = "";
  expect(install(7, { prepare(folder) {
    source = folder;
    nativeParts(folder);
    // It ends by itself after a while, so that nothing of this test keeps running.
    fs.appendFileSync(join(folder, "zeros.cjs"), `
      if (process.argv[2] === "agents") {
        require("node:fs").writeFileSync(${JSON.stringify(started)}, process.cwd());
        setTimeout(() => process.exit(1), 20_000);
      }`);
    addExchangeList(folder, process.platform, true);
  } }).status).toBe(0);
  const files = exchangeList(fs.readFileSync(join(root, "build-7", "zeros.cjs")), process.platform)!;
  for (const name of [...files.map(file => file.name), "bootstrap.json"]) fs.copyFileSync(join(source, name), join(root, waitingFile(name)));
  vi.stubEnv("TMPDIR", temp);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  expect(() => tryInstallation(root, files, [7], 8000)).toThrow(/trial/);
  expect(fs.readFileSync(started, "utf8").startsWith(temp + "/")).toBe(true);
  expect(fs.readdirSync(temp)).toEqual([]);
}, 60_000);
