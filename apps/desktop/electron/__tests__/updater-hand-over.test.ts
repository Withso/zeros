// Restart with electron-updater's own MacUpdater: its folder, its local server
// and a stand-in for Squirrel.Mac that fetches the zip from that server.
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import http, { type Server } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MacUpdater } from "electron-updater";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UpdaterStatusSnapshot } from "../updater";

const fixture = vi.hoisted(() => ({ library: null as unknown, squirrel: null as unknown, app: new Map<string, () => void>() }));
vi.mock("electron", () => ({
  app: { on: (name: string, handler: () => void) => { fixture.app.set(name, handler); }, quit: vi.fn(), getVersion: () => "0.1.34" },
  get autoUpdater() { return fixture.squirrel; },
  net: { fetch: vi.fn() },
  powerMonitor: { on: vi.fn() },
}));
vi.mock("electron-updater", () => ({ get autoUpdater() { return fixture.library; } }));
vi.mock("../ipc/events", () => ({ emitEvent: vi.fn() }));
vi.mock("../runtime-mode", () => ({ IS_PACKAGED: true }));
vi.mock("../installed-version", () => ({ installedVersion: () => null }));
vi.mock("../relaunch-guard", () => ({ startUpdateRelaunchGuard: () => null }));
vi.mock("../../src/engine/runtime", () => ({ channel: () => "stable" }));
vi.mock("../../src/engine/db/paths", () => ({ appIdentity: () => "com.zeros" }));
vi.mock("../client-upgrade-signal", () => ({ onClientUpgrade: vi.fn() }));

const LOST = "The network connection was lost.";
/** Fetches like Squirrel.Mac: the address of the zip, then the zip, which it unpacks in its own folder. */
class Squirrel extends EventEmitter {
  feed = { url: "", headers: {} as Record<string, string> };
  handOvers = 0;
  failures = 0;
  /** Unpacking and verifying, until this settles. */
  slow: Promise<void> = Promise.resolve();
  installed: string | null = null;
  private received: Buffer | null = null;
  setFeedURL(feed: Squirrel["feed"]) { this.feed = feed; }
  checkForUpdates() {
    this.handOvers++;
    if (this.failures-- > 0) { setImmediate(() => this.emit("error", new Error(LOST))); return; }
    void this.read(this.feed.url)
      .then(answer => this.read((JSON.parse(answer.toString()) as { url: string }).url))
      .then(async zip => {
        await this.slow;
        this.received = zip;
        mkdirSync(join(unpacked(), `update.${this.handOvers}`, "Zeros.app"), { recursive: true });
        this.emit("update-downloaded");
      }).catch(() => this.emit("error", new Error(LOST)));
  }
  quitAndInstall() { this.end(); }
  /** The app ends: the waiting installer puts in what it finds. */
  end() { if (existsSync(unpacked()) && readdirSync(unpacked()).some(name => existsSync(join(unpacked(), name, "Zeros.app")))) this.installed = this.received?.toString() ?? null; }
  private read(url: string): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      http.get(url, { headers: this.feed.headers, agent: new http.Agent({ keepAlive: true }) }, response => {
        const parts: Buffer[] = [];
        response.on("data", (part: Buffer) => parts.push(part)).on("end", () => resolve(Buffer.concat(parts))).on("error", reject);
      }).on("error", reject);
    });
  }
}

const require = createRequire(import.meta.url), fromLibrary = createRequire(require.resolve("electron-updater"));
const platform = Object.getOwnPropertyDescriptor(process, "platform")!, program = process.execPath, home = process.env.HOME;
const zips: Record<string, string> = { "Zeros-0.1.35.zip": "stable 0.1.35 ".repeat(9_000), "Zeros-Alpha-0.1.35-alpha.2.zip": "alpha ".repeat(9_000) };
let root: string, server: Server, base: string, downloads: string[], squirrel: Squirrel;

/** electron-updater as an installed app has it. Both apps keep downloads in one folder, as every older Alpha does. */
function library(app: "stable" | "alpha", native: EventEmitter): MacUpdater {
  const electron = fromLibrary.resolve("electron");
  fromLibrary.cache[electron] = Object.assign(Object.create(null) as NodeJS.Module, { id: electron, filename: electron, loaded: true, exports: { autoUpdater: native } });
  const { MacUpdater: Updater } = require("electron-updater/out/MacUpdater") as { MacUpdater: new (options: null, app: object) => MacUpdater };
  const { HttpExecutor, configureRequestUrl } = fromLibrary("builder-util-runtime") as {
    HttpExecutor: new () => { doDownload(request: object, download: object, redirects: number): void };
    configureRequestUrl(url: URL, options: object): void;
  };
  const config = join(root, `${app}-update.yml`);
  writeFileSync(config, `provider: generic\nurl: ${base}/${app}?static=1\nupdaterCacheDirName: zeros-updater\n`);
  const updater = new Updater(null, { version: "0.1.34", name: "Zeros", isPackaged: true, appUpdateConfigPath: config, userDataPath: root,
    baseCachePath: root, whenReady: async () => {}, relaunch() {}, quit() {}, onQuit() {} });
  Object.assign(updater, { logger: null, httpExecutor: new (class extends HttpExecutor {
    createRequest(options: http.RequestOptions, callback: (response: http.IncomingMessage) => void) { return http.request(options, callback); }
    download(url: URL, destination: string, options: { headers: object }) {
      return new Promise((resolve, reject) => {
        const request = { headers: options.headers };
        configureRequestUrl(url, request);
        this.doDownload(request, { destination, options, onCancel() {}, responseHandler: null, callback: (error: Error | null) => error ? reject(error) : resolve(destination) }, 0);
      });
    }
  })() });
  return updater;
}

beforeEach(async () => {
  vi.resetModules();
  for (const key of ["log", "warn", "error"] as const) vi.spyOn(console, key).mockImplementation(() => {});
  Object.defineProperty(process, "platform", { configurable: true, value: "darwin" });
  root = mkdtempSync(join(tmpdir(), "zeros-hand-over-"));
  process.env.HOME = root;
  fixture.app.clear();
  downloads = [];
  server = http.createServer((request, response) => {
    const path = new URL(request.url!, base).pathname, file = path.split("/").at(-1)!;
    if (zips[file]) { downloads.push(file); response.end(zips[file]); return; }
    const alpha = path.startsWith("/alpha/"), name = alpha ? "Zeros-Alpha-0.1.35-alpha.2.zip" : "Zeros-0.1.35.zip";
    const sha512 = createHash("sha512").update(zips[name]!).digest("base64");
    response.end(`version: ${alpha ? "0.1.35-alpha.2" : "0.1.35"}\nfiles:\n  - url: ${name}\n    sha512: ${sha512}\n    size: ${zips[name]!.length}\npath: ${name}\nsha512: ${sha512}\n`);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  squirrel = new Squirrel();
  fixture.squirrel = squirrel;
  fixture.library = library("stable", squirrel);
});
afterEach(async () => {
  (await import("../quit-barrier")).resetQuitBarrierForTests();
  (fixture.library as { closeServerIfExists(): void }).closeServerIfExists();
  server.closeAllConnections(); server.close();
  Object.defineProperty(process, "platform", platform);
  process.execPath = program;
  if (home === undefined) delete process.env.HOME; else process.env.HOME = home;
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

const pending = () => join(root, "zeros-updater", "pending");
const unpacked = () => join(root, "Library", "Caches", "com.zeros.ShipIt");
const staged = () => join(pending(), "Zeros-0.1.35.zip");
async function downloaded() {
  const updater = await import("../updater"), seen: UpdaterStatusSnapshot[] = [];
  updater.setupUpdater();
  await vi.waitFor(() => expect(updater.getUpdaterStatus()).toMatchObject({ kind: "ready", version: "0.1.35" }));
  expect(existsSync(staged())).toBe(true);
  updater.subscribeUpdaterStatus(status => seen.push(status));
  return { updater, seen };
}
const logged = (line: string) => vi.mocked(console.log).mock.calls.flat().some(text => String(text).includes(line));
async function prepared() {
  const found = await downloaded();
  await vi.waitFor(() => expect(logged("[updater] prepared 0.1.35 in")).toBe(true));
  return found;
}
/** Squirrel lost the file right after the download, so a press starts from the zip. */
async function unprepared() {
  squirrel.failures = 1;
  const found = await downloaded();
  await vi.waitFor(() => expect(squirrel.handOvers).toBe(1));
  squirrel.handOvers = 0;
  return found;
}
const quit = () => { fixture.app.get("will-quit")!(); squirrel.end(); };
async function alphaFindsAnUpdate() {
  const alpha = library("alpha", new Squirrel());
  Object.assign(alpha, { autoInstallOnAppQuit: false, disableDifferentialDownload: true });
  await (await alpha.checkForUpdates())!.downloadPromise;
  (alpha as unknown as { closeServerIfExists(): void }).closeServerIfExists();
}
const installs = () => vi.waitFor(() => expect(squirrel.installed).toBe(zips["Zeros-0.1.35.zip"]), { timeout: 5_000 });

describe("an update that is prepared before the press", () => {
  it("leaves only the closing to the press", async () => {
    const { updater, seen } = await prepared();
    expect(squirrel.installed).toBeNull();
    expect(updater.installStagedUpdate()).toBe(true);
    await installs();
    fixture.app.get("will-quit")!();
    expect(readdirSync(unpacked())).toEqual(["update.1"]);
    expect(existsSync(join(unpacked(), "update.1", "Zeros.app"))).toBe(true);
    expect(squirrel.handOvers).toBe(1);
    expect(seen.map(status => status.kind)).toEqual(["ready"]);
  });

  it("leaves the next start a line about how long the restart took", async () => {
    const resources = Object.getOwnPropertyDescriptor(process, "resourcesPath");
    Object.defineProperty(process, "resourcesPath", { configurable: true, value: root });
    try {
      writeFileSync(join(root, "app-update.yml"), "updaterCacheDirName: zeros-updater\n");
      mkdirSync(join(root, "Library", "Caches", "zeros-updater"), { recursive: true });
      const { updater } = await prepared();
      updater.installStagedUpdate();
      await installs();
      fixture.app.get("will-quit")!();
      vi.resetModules();
      (await import("../updater")).setupUpdater();
      expect(logged("[updater] restarted, but it is still 0.1.34: after the press 0.")).toBe(true);
    } finally {
      if (resources) Object.defineProperty(process, "resourcesPath", resources); else delete (process as { resourcesPath?: string }).resourcesPath;
    }
  });

  it("isn't put in by an ordinary quit", async () => {
    await prepared();
    quit();
    expect(squirrel.installed).toBeNull();
    // The next start finds the verified zip and needs no download.
    expect(existsSync(staged())).toBe(true);
  });

  it("isn't put in by a quit that comes while it is being prepared either", async () => {
    let ready!: () => void;
    squirrel.slow = new Promise(resolve => { ready = resolve; });
    await downloaded();
    // The app saves for a moment between two rounds of will-quit.
    fixture.app.get("will-quit")!();
    ready();
    await vi.waitFor(() => expect(logged("[updater] prepared")).toBe(true));
    quit();
    expect(squirrel.installed).toBeNull();
  });

  it("is waited for by a press that comes earlier, without a second hand-over", async () => {
    let ready!: () => void;
    squirrel.slow = new Promise(resolve => { ready = resolve; });
    const { updater } = await downloaded();
    updater.installStagedUpdate();
    expect(updater.getUpdaterStatus()).toMatchObject({ kind: "ready", installing: true });
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(squirrel.installed).toBeNull();
    ready();
    await installs();
    expect(squirrel.handOvers).toBe(1);
  });

  it("installs although the download is gone since", async () => {
    const { updater } = await prepared();
    await alphaFindsAnUpdate();
    updater.installStagedUpdate();
    await installs();
    expect(downloads.filter(name => name === "Zeros-0.1.35.zip")).toHaveLength(1);
  });

  it("is handed over again when its folder was emptied", async () => {
    const { updater } = await prepared();
    rmSync(unpacked(), { recursive: true });
    updater.installStagedUpdate();
    await installs();
    expect(squirrel.handOvers).toBe(2);
    expect(downloads).toHaveLength(1);
  });

  it("waits for the press where an administrator would be asked for a password", async () => {
    mkdirSync(join(root, "locked", "Zeros.app"), { recursive: true });
    chmodSync(join(root, "locked"), 0o555);
    process.execPath = join(root, "locked", "Zeros.app", "Contents", "MacOS", "Zeros");
    try {
      const { updater } = await downloaded();
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(squirrel.handOvers).toBe(0);
      updater.installStagedUpdate();
      await installs();
    } finally {
      // Nothing can be removed from a folder that is read-only.
      chmodSync(join(root, "locked"), 0o755);
    }
  });
});

describe("Restart after an update that couldn't be prepared", () => {
  it("installs with one press", async () => {
    const { updater } = await unprepared();
    expect(updater.installStagedUpdate()).toBe(true);
    await installs();
    expect(downloads).toEqual(["Zeros-0.1.35.zip"]);
  });

  it("installs with one press although an Alpha on this Mac emptied the shared folder since", async () => {
    const { updater, seen } = await unprepared();
    await alphaFindsAnUpdate();
    expect(readdirSync(pending())).not.toContain("Zeros-0.1.35.zip");
    expect(updater.installStagedUpdate()).toBe(true);
    await installs();
    // The window hears that the restart goes on, and how far the download is.
    expect(seen.length).toBeGreaterThan(1);
    expect(seen.every(status => "installing" in status && status.installing)).toBe(true);
    expect(seen.map(status => status.kind)).not.toContain("error");
    expect(squirrel.handOvers).toBe(1);
  });

  it("downloads a file again that was cut short", async () => {
    const { updater } = await unprepared();
    truncateSync(staged(), 100);
    updater.installStagedUpdate();
    await installs();
    expect(downloads).toHaveLength(2);
  });

  it("hands the same file over once more when Squirrel loses it", async () => {
    const { updater, seen } = await unprepared();
    squirrel.failures = 1;
    updater.installStagedUpdate();
    await installs();
    expect(squirrel.handOvers).toBe(2);
    expect(downloads).toEqual(["Zeros-0.1.35.zip"]);
    expect(seen.map(status => status.kind)).toEqual(["ready"]);
  });

  it("says so when the second hand-over fails too, and offers Restart again", async () => {
    const { updater, seen } = await unprepared();
    squirrel.failures = 2;
    updater.installStagedUpdate();
    await vi.waitFor(() => expect(seen.map(status => status.kind)).toContain("error"), { timeout: 4_000 });
    await vi.waitFor(() => expect(updater.getUpdaterStatus()).toMatchObject({ kind: "ready", version: "0.1.35" }));
    // Two for that press, and one to prepare the next.
    await vi.waitFor(() => expect(squirrel.handOvers).toBe(3));
    expect(updater.getUpdaterStatus()).not.toHaveProperty("installing");
    expect(downloads).toHaveLength(1);
  });

  it("says so when the file is gone and can't be downloaded again", async () => {
    const { updater, seen } = await unprepared();
    rmSync(staged());
    server.closeAllConnections(); server.close();
    updater.installStagedUpdate();
    // The library asks an unreachable server three times.
    await vi.waitFor(() => expect(seen.at(-1)).toMatchObject({ kind: "error" }), { timeout: 8_000 });
    expect(squirrel.handOvers).toBe(0);
  });

  it("only offers Restart again when no person pressed it: an agent may have started meanwhile", async () => {
    const { updater, seen } = await unprepared();
    rmSync(staged());
    await updater.updaterInstall({ requireReady: true, whenIdle: true }, {} as never);
    await vi.waitFor(() => expect(downloads).toHaveLength(2), { timeout: 4_000 });
    await vi.waitFor(() => expect(seen.at(-1)).toMatchObject({ kind: "ready", version: "0.1.35" }));
    expect(seen.at(-1)).not.toHaveProperty("installing");
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(squirrel.installed).toBeNull();
  });
});
