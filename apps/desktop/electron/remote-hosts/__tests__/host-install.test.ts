import { linkSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
  const temp = mkdtempSync(join(realpathSync(tmpdir()), "install-"));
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
