import { spawnSync } from "node:child_process";
import { createPublicKey, generateKeyPairSync } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { beforeAll, expect, it, onTestFinished } from "vitest";
import { signRelease, signStandalone } from "../../../../../../scripts/internal-release/sign.mjs";
import { acquireHostProfileLock } from "../profile-lock";
import { hostProfileLayout } from "../profile";
import { SERVICE_EXIT } from "../service-exit";

const { privateKey } = generateKeyPairSync("ed25519"), unix = it.runIf(process.platform !== "win32" && process.versions.node.startsWith("24."));
let manager: Uint8Array;
beforeAll(async () => {
  const issuer = createPublicKey(privateKey).export({ type: "spki", format: "der" }).toString("base64");
  manager = (await build({ entryPoints: ["apps/desktop/electron/remote-hosts/internal-installer.ts"], bundle: true, write: false, platform: "node", target: "node24", format: "cjs",
    define: { __ZEROS_INTERNAL_ISSUER__: JSON.stringify(issuer), __ZEROS_INTERNAL_STANDALONE__: "true", __ZEROS_CLI_PLACE__: '{"place":"alpha","title":"Zeros Alpha","packages":"https://github.com/o/r/releases/download/zeros-alpha/"}', "import.meta.url": "entryUrl" },
    banner: { js: 'const entryUrl = require("node:url").pathToFileURL(__filename).href;' } })).outputFiles[0]!.contents;
});

/** What install.sh leaves for `install-user`: a whole, signed package. Its Node is the one that runs this test. */
function computer() {
  const home = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "install-again-"))), root = join(home, ".local-zeros-alpha", "install");
  onTestFinished(() => fs.rmSync(home, { recursive: true, force: true }));
  const run = (...command: [string, ...string[]]) => { const done = spawnSync(process.execPath, command, { cwd: home, encoding: "utf8", timeout: 30_000, env: { HOME: home, PATH: "/usr/bin:/bin" } }); return { status: done.status, said: (done.stdout + done.stderr).trim() }; };
  const install = (version: number) => {
    const from = join(home, `.install-zeros.${version}`), files = ["host.cjs", "pty.node", "sqlite.node", "zeros.cjs"], kept = ["node", "NODE-LICENSE", "zeros"];
    fs.rmSync(from, { recursive: true, force: true });
    fs.mkdirSync(from, { mode: 0o700 });
    for (const name of files) fs.writeFileSync(join(from, name), `// ${name} of ${version}`);
    // Of the program itself, only what an uninstall asks it. Its service ends unless a file says otherwise.
    fs.appendFileSync(join(from, "zeros.cjs"), `\nif (process.argv[3] === "service") { const fs = require("node:fs"), at = process.argv[7]; if (fs.existsSync(at + "/stuck")) { console.error("It is busy."); process.exitCode = 1; } else { fs.writeFileSync(at + "/ended", process.argv.slice(2, 7).join(" ")); fs.rmSync(at + "/service.json"); } }`);
    fs.appendFileSync(join(from, "zeros.cjs"), `\nif (process.argv[3] === "enrollment") console.log(JSON.stringify({ enrollment: require("node:fs").existsSync(process.argv[5] + "/added") ? { machineId: "m" } : null }));`);
    for (const name of kept) fs.writeFileSync(join(from, name), name === "node" ? `#!/bin/sh\nexec "${process.execPath}" "$@"\n` : name, { mode: 0o700 });
    fs.writeFileSync(join(from, "manager.cjs"), manager, { mode: 0o700 });
    const { platform, arch } = process, release = signRelease(from, { platform, arch, version, files, name: `0.4.1-alpha.${version}`, compatibility: { node: 24, protocol: 22, remote: [3], schema: 56, hostSchema: 18 } }, privateKey);
    signStandalone(from, { platform, arch, release, files: kept }, privateKey);
    return run(join(from, "manager.cjs"), "install-user");
  };
  return { root, install, version: () => run(join(root, "zeros.cjs"), "build-version").said, uninstall: () => run(join(root, "zeros.cjs"), "uninstall") };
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
