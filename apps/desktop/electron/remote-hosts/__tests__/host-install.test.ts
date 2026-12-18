import { linkSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { startInstalledHost } from "../host-install";
import { releaseFixture } from "./installation-fixtures";

// Each Windows ownership check starts the system ACL reader. Keep the
// application deadlines unchanged even on a cold Windows Server guest.
const installTimeout = process.platform === "win32" ? 120_000 : 20_000;
const boot = 'process.on("message", () => {}); process.send({ready:true});';
function fixture() {
  const temp = mkdtempSync(join(realpathSync.native(tmpdir()), "install-"));
  onTestFinished(() => rmSync(temp, { recursive: true, force: true, maxRetries: 3 }));
  const root = join(temp, "runtime");
  const stop = new AbortController();
  onTestFinished(() => stop.abort());
  const options = { root, environment: "dev" as const, signal: stop.signal, current: () => true, ...releaseFixture(boot) };
  return { temp, root, options, stop };
}

it("installs a signed host once, locks while running, rechecks stored bytes, and drains on loss of ownership", async () => {
  const { options, root } = fixture();
  let live = true;
  const start = () => startInstalledHost({ ...options, current: () => live });
  const first = await start();
  expect(first.child.connected).toBe(true);
  try { await expect(start()).rejects.toThrow(); } finally { await first.stop(); }
  const resumed = await start();
  expect(options.download).toHaveBeenCalledTimes(1);
  live = false;
  expect(await resumed.ended).toBe(0);
  live = true;
  const saved = join(root, readdirSync(root).find(x => x.endsWith(".cjs"))!);
  writeFileSync(saved, "damaged");
  await expect(start()).rejects.toThrow();
  expect(options.download).toHaveBeenCalledTimes(1);
}, installTimeout);

it("rejects another signer, channel, platform, signature, size and digest before running", async () => {
  const { options } = fixture();
  for (const other of [
    { publicKey: releaseFixture(boot).publicKey }, releaseFixture(boot, 1, "staging"),
    releaseFixture(boot, 1, "production"), releaseFixture(boot, 1, "dev", "other"),
    { release: { ...options.release, version: 2 } }, { release: { ...options.release, bytes: 0 } },
  ]) {
    const download = vi.fn(options.download);
    await expect(startInstalledHost({ ...options, ...other, download })).rejects.toThrow();
    expect(download).not.toHaveBeenCalled();
  }
  await expect(startInstalledHost({ ...options, download: async () => Buffer.alloc(options.release.bytes) })).rejects.toThrow();
  await expect(startInstalledHost({ ...options, download: async () => Buffer.alloc(0) })).rejects.toThrow();
}, installTimeout);

it("rechecks consent after fetching and never publishes a cancelled install", async () => {
  const { options, root, stop } = fixture();
  await expect(startInstalledHost({ ...options, current: () => false })).rejects.toThrow();
  expect(options.download).not.toHaveBeenCalled();
  await expect(startInstalledHost({ ...options, download: async () => {
    stop.abort();
    return options.download();
  } })).rejects.toThrow();
  expect(readdirSync(root)).toEqual([]);
}, installTimeout);

it("refuses downgrade, same version substitution and files with another name", async () => {
  const { options, root, temp } = fixture();
  await (await startInstalledHost(options)).stop();
  const next = releaseFixture(boot, 2);
  await (await startInstalledHost({ ...options, ...next })).stop();
  await expect(startInstalledHost(options)).rejects.toThrow();
  await expect(startInstalledHost({ ...options, ...releaseFixture(boot + "\n", 2) })).rejects.toThrow();
  const saved = join(root, readdirSync(root).find(x => x.endsWith(".cjs") && x.startsWith("dev-2-"))!);
  linkSync(saved, join(temp, "alias"));
  await expect(startInstalledHost({ ...options, ...next })).rejects.toThrow();
}, installTimeout);

it("refuses an indirect install directory and never touches its destination", async () => {
  const { options, root, temp } = fixture();
  symlinkSync(temp, root, "junction");
  await expect(startInstalledHost(options)).rejects.toThrow();
  expect(readdirSync(temp)).toEqual(["runtime"]);
}, installTimeout);

it("closes an interrupted startup and releases the installation for a later run", async () => {
  const { options, stop } = fixture();
  const hanging = releaseFixture('process.on("message", () => {}); process.send({ready:true});');
  await expect(startInstalledHost({ ...options, ...hanging, current: () => !stop.signal.aborted,
    initialize: () => { stop.abort(); } })).rejects.toThrow();
  await (await startInstalledHost({ ...options, ...hanging, signal: new AbortController().signal })).stop();
}, installTimeout);

it("rejects an indirect parent before creating an installation", async () => {
  const { options, temp } = fixture();
  const alias = join(temp, "indirect");
  symlinkSync(temp, alias, "junction");
  await expect(startInstalledHost({ ...options, root: join(alias, "new") })).rejects.toThrow();
  expect(readdirSync(temp)).toEqual(["indirect"]);
}, installTimeout);

it("does not run after the private installation directory changes during download", async () => {
  const { options, root } = fixture();
  const { mkdirSync, renameSync } = await import("node:fs");
  await expect(startInstalledHost({ ...options, download: async () => {
    renameSync(root, root + "-saved");
    mkdirSync(root, { mode: 0o700 });
    return options.download();
  } })).rejects.toThrow();
  expect(readdirSync(root)).toEqual([]);
}, installTimeout);

it("never hands out the child after the owner changed during initialization", async () => {
  const { options } = fixture();
  let current = true;
  await expect(startInstalledHost({ ...options, current: () => current,
    initialize: () => { current = false; } })).rejects.toThrow();
  await (await startInstalledHost(options)).stop();
}, installTimeout);

it("ends a blocked download when access expires even if the source ignores cancellation", async () => {
  const { options, root } = fixture();
  let current = true;
  const downloading = startInstalledHost({ ...options, current: () => current, download: async () => {
    current = false;
    return new Promise<Buffer>(() => {});
  } });
  await expect(downloading).rejects.toThrow();
  expect(readdirSync(root)).toEqual([]);
}, process.platform === "win32" ? 30_000 : 4000);

it("stages a signed update without launching it and removes only authenticated releases after exit", async () => {
  const { stageHostRelease, uninstallHostReleases } = await import("../host-install");
  const { options, root, temp } = fixture();
  const start = vi.fn();
  const one = { ...options, initialize: start };
  expect(await stageHostRelease(one)).toEqual({ version: 1, installed: true });
  expect(await stageHostRelease(one)).toEqual({ version: 1, installed: false });
  expect(start).not.toHaveBeenCalled();
  expect(options.download).toHaveBeenCalledTimes(1);
  const next = releaseFixture(boot, 2);
  const two = { ...options, ...next };
  expect(await stageHostRelease(two)).toEqual({ version: 2, installed: true });
  const uninstall = () => uninstallHostReleases(options, [options, next]);
  const saved = readdirSync(root);
  expect(saved).toHaveLength(2);
  const host = await startInstalledHost(two);
  try { expect(uninstall).toThrow(); } finally { await host.stop(); }
  expect(() => uninstallHostReleases(options, [next])).toThrow();
  expect(() => uninstallHostReleases({ ...options, current: () => false }, [options, next])).toThrow();
  expect(readdirSync(root)).toEqual(saved);
  const unrelated = join(temp, "work");
  mkdirSync(unrelated);
  expect(uninstall()).toBe(2);
  expect(readdirSync(root)).toEqual([]);
  expect(readdirSync(temp)).toContain("work");
}, installTimeout);

it("refuses uninstall before removing anything on unexpected or damaged content", async () => {
  const { stageHostRelease, uninstallHostReleases } = await import("../host-install");
  const { options, root } = fixture();
  const next = releaseFixture(boot, 2);
  await stageHostRelease(options);
  await stageHostRelease({ ...options, ...next });
  const uninstall = () => uninstallHostReleases(options, [options, next]);
  const saved = readdirSync(root);
  const file = join(root, "unrelated");
  writeFileSync(file,"preserve");
  expect(uninstall).toThrow();
  expect(readdirSync(root).length).toBe(3);
  const { unlinkSync } = await import("node:fs");
  unlinkSync(file);
  writeFileSync(join(root, saved.find(f => f.startsWith("dev-2-"))!), "changed");
  expect(uninstall).toThrow();
  expect(readdirSync(root)).toEqual(saved);
}, installTimeout);

it("restarts a crashed child from the verified cache without re-enrolling or relaunching after stop", async () => {
  const { superviseInstalledHost } = await import("../host-install");
  const { options } = fixture();
  const modes: string[] = [];
  const processes: import("node:child_process").ChildProcess[] = [];
  const service = await superviseInstalledHost({
    ...options, initialize(child, mode) { modes.push(mode); processes.push(child); },
  });
  expect(modes).toEqual(["initial"]);
  processes[0]!.kill("SIGKILL");
  await expect.poll(() => service.generation, { timeout: installTimeout / 2 }).toBe(2);
  expect(modes).toEqual(["initial", "resume"]);
  expect(options.download).toHaveBeenCalledTimes(1);
  await Promise.all([service.stop(), service.stop()]);
  expect(await service.ended).toBe("stopped");
  expect(processes[1]!.connected).toBe(false);
}, installTimeout);

it("never restarts when the owner withdraws permission or the installed file changes", async () => {
  const { superviseInstalledHost } = await import("../host-install");
  for (const tamper of [false, true]) {
    const { options, root } = fixture();
    let authorized = true;
    const processes: import("node:child_process").ChildProcess[] = [];
    const service = await superviseInstalledHost({
      ...options, current: () => authorized, initialize(child) { processes.push(child); },
    });
    if (tamper) writeFileSync(join(root, readdirSync(root).find(name => name.endsWith(".cjs"))!), "changed");
    else authorized = false;
    processes[0]!.kill("SIGKILL");
    expect(await service.ended).toBe(tamper ? "restart-failed" : "access-ended");
    expect(processes.length).toBe(1);
    expect(options.download).toHaveBeenCalledTimes(1);
  }
}, installTimeout);

it("bounds restarts and never retries a failed first start", async () => {
  const { superviseInstalledHost } = await import("../host-install");
  const { options, root } = fixture();
  const attempts: import("node:child_process").ChildProcess[] = [];
  const service = await superviseInstalledHost({
    ...options, initialize(child) { attempts.push(child); },
  });
  try {
    for (let n = 1; n <= 3; n++) {
      await expect.poll(() => service.generation, { timeout: installTimeout / 2 }).toBe(n);
      attempts[n - 1]!.kill("SIGKILL");
    }
    expect(await service.ended).toBe("restart-limit");
    expect(attempts).toHaveLength(3);
    expect(options.download).toHaveBeenCalledTimes(1);
  } finally { await service.stop(); }
  const initialize = vi.fn();
  await expect(superviseInstalledHost({
    ...options, root, ...releaseFixture("process.exit(1)", 2), initialize,
  })).rejects.toThrow();
  expect(initialize).toHaveBeenCalledTimes(1);
}, installTimeout);

it("never resumes a replaced installation with identical signed bytes or recreates a missing installation", async () => {
  const { superviseInstalledHost } = await import("../host-install");
  const { renameSync, existsSync } = await import("node:fs");
  for (const replace of [true, false]) {
    const { options, root, temp } = fixture();
    const children: import("node:child_process").ChildProcess[] = [];
    const service = await superviseInstalledHost({
      ...options, initialize(child) { children.push(child); if (children.length > 1) child.kill("SIGKILL"); },
    });
    try {
      const file = readdirSync(root).find(entry => entry.endsWith(".cjs"))!;
      children[0]!.kill("SIGKILL");
      await new Promise(resolve => children[0]!.once("exit", resolve));
      renameSync(root, join(temp, "original"));
      if (replace) {
        if (process.platform === "win32") {
          const { createPrivateWindowsProfile } = await import("../../../src/engine/host/windows-profile");
          createPrivateWindowsProfile(root);
        } else mkdirSync(root, { mode: 0o700 });
        writeFileSync(join(root, file), boot, { mode: 0o600 });
      }
      expect(await service.ended).toBe("restart-failed");
      expect(children).toHaveLength(1);
      expect(existsSync(root)).toBe(replace);
      expect(options.download).toHaveBeenCalledTimes(1);
    } finally { await service.stop(); }
  }
}, installTimeout);

it("keeps child AppData and working files out of the release inventory across restarts", async () => {
  const { root, options } = fixture();
  const app = releaseFixture(`
    const fs = require("node:fs"), path = require("node:path");
    const home = process.env.USERPROFILE;
    const dir = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    fs.mkdirSync(dir, {recursive:true});
    fs.writeFileSync(path.join(dir, "cache"), "temporary");
    fs.writeFileSync("run.tmp", "temporary");
    process.on("message", () => {});
    process.send({ready:true, home, cwd:process.cwd(), dir, temp:require("node:os").tmpdir()});
  `);
  const homes: string[] = [];
  for (let i = 0; i < 2; i++) {
    let seen!: { home: string; cwd: string; dir: string; temp: string };
    const host = await startInstalledHost({ ...options, ...app,
      initialize(child) { child.once("message", value => { seen = value as typeof seen; }); },
    });
    try {
      expect(seen.home).not.toBe(root);
      expect(seen.cwd).toBe(seen.home);
      expect(seen.temp).toBe(seen.home);
      expect(seen.dir).toBe(join(seen.home, "AppData", "Local"));
      expect(homes).not.toContain(seen.home);
      homes.push(seen.home);
    } finally { await host.stop(); }
    expect(() => readdirSync(seen.home)).toThrow();
    expect(readdirSync(root)).toEqual([expect.stringMatching(/^dev-1-[a-f0-9]{64}\.cjs$/)]);
  }
  expect(app.download).toHaveBeenCalledOnce();
  mkdirSync(join(root, "AppData"));
  await expect(startInstalledHost({ ...options, ...app })).rejects.toThrow();
}, installTimeout);

it.skipIf(process.platform === "win32")("does not remove a substituted launch home and releases the installation lock", async () => {
  // Windows locks the working directory for the life of a process.
  const { options } = fixture();
  const { readFileSync, renameSync } = await import("node:fs");
  let home = "";
  const host = await startInstalledHost({
    ...options, ...releaseFixture('process.on("message", () => {}); process.send({ ready: true, home: process.env.HOME });'),
    initialize(child) { child.once("message", value => { home = (value as { home: string }).home; }); },
  });
  expect(home).not.toBe(options.root);
  const moved = home + "-moved";
  renameSync(home, moved);
  mkdirSync(home, { mode: 0o700 });
  onTestFinished(() => { for (const dir of [home, moved]) rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(join(home, "keep"), "preserve");
  await expect(host.stop()).rejects.toThrow();
  expect(readFileSync(join(home, "keep"), "utf8")).toBe("preserve");
  expect(readdirSync(options.root)).not.toContain("install.lock");
}, installTimeout);
