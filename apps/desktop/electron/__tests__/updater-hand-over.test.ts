// Restart with electron-updater's own MacUpdater: its folder, its local server
// and a stand-in for Squirrel.Mac that fetches the zip from that server.
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readdirSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import http, { type Server } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MacUpdater } from "electron-updater";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UpdaterStatusSnapshot } from "../updater";

const fixture = vi.hoisted(() => ({ library: null as unknown, squirrel: null as unknown }));
vi.mock("electron", () => ({
  app: { on: vi.fn(), quit: vi.fn(), getVersion: () => "0.1.34" },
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
vi.mock("../client-upgrade-signal", () => ({ onClientUpgrade: vi.fn() }));

const LOST = "The network connection was lost.";
/** Fetches like Squirrel.Mac: the address of the zip, then the zip. */
class Squirrel extends EventEmitter {
  feed = { url: "", headers: {} as Record<string, string> };
  handOvers = 0;
  failures = 0;
  installed: string | null = null;
  private received: Buffer | null = null;
  setFeedURL(feed: Squirrel["feed"]) { this.feed = feed; }
  checkForUpdates() {
    this.handOvers++;
    if (this.failures-- > 0) { setImmediate(() => this.emit("error", new Error(LOST))); return; }
    void this.read(this.feed.url)
      .then(answer => this.read((JSON.parse(answer.toString()) as { url: string }).url))
      .then(zip => { this.received = zip; this.emit("update-downloaded"); }, () => this.emit("error", new Error(LOST)));
  }
  quitAndInstall() { this.installed = this.received?.toString() ?? null; }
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
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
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
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

const pending = () => join(root, "zeros-updater", "pending");
const staged = () => join(pending(), "Zeros-0.1.35.zip");
async function downloaded() {
  const updater = await import("../updater"), seen: UpdaterStatusSnapshot[] = [];
  updater.setupUpdater();
  await vi.waitFor(() => expect(updater.getUpdaterStatus()).toMatchObject({ kind: "ready", version: "0.1.35" }));
  expect(existsSync(staged())).toBe(true);
  updater.subscribeUpdaterStatus(status => seen.push(status));
  return { updater, seen };
}
async function alphaFindsAnUpdate() {
  const alpha = library("alpha", new Squirrel());
  Object.assign(alpha, { autoInstallOnAppQuit: false, disableDifferentialDownload: true });
  await (await alpha.checkForUpdates())!.downloadPromise;
  (alpha as unknown as { closeServerIfExists(): void }).closeServerIfExists();
}
const installs = () => vi.waitFor(() => expect(squirrel.installed).toBe(zips["Zeros-0.1.35.zip"]), { timeout: 4_000 });

describe("Restart after the update was downloaded", () => {
  it("installs with one press", async () => {
    const { updater } = await downloaded();
    expect(updater.installStagedUpdate()).toBe(true);
    await installs();
    expect(downloads).toEqual(["Zeros-0.1.35.zip"]);
  });

  it("installs with one press although an Alpha on this Mac emptied the shared folder since", async () => {
    const { updater, seen } = await downloaded();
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
    const { updater } = await downloaded();
    truncateSync(staged(), 100);
    updater.installStagedUpdate();
    await installs();
    expect(downloads).toHaveLength(2);
  });

  it("hands the same file over once more when Squirrel loses it", async () => {
    const { updater, seen } = await downloaded();
    squirrel.failures = 1;
    updater.installStagedUpdate();
    await installs();
    expect(squirrel.handOvers).toBe(2);
    expect(downloads).toEqual(["Zeros-0.1.35.zip"]);
    expect(seen.map(status => status.kind)).toEqual(["ready"]);
  });

  it("says so when the second hand-over fails too, and offers Restart again", async () => {
    const { updater, seen } = await downloaded();
    squirrel.failures = 2;
    updater.installStagedUpdate();
    await vi.waitFor(() => expect(seen.map(status => status.kind)).toContain("error"), { timeout: 4_000 });
    expect(squirrel.handOvers).toBe(2);
    await vi.waitFor(() => expect(updater.getUpdaterStatus()).toMatchObject({ kind: "ready", version: "0.1.35" }));
    expect(updater.getUpdaterStatus()).not.toHaveProperty("installing");
    expect(downloads).toHaveLength(1);
  });

  it("says so when the file is gone and can't be downloaded again", async () => {
    const { updater, seen } = await downloaded();
    rmSync(staged());
    server.closeAllConnections(); server.close();
    updater.installStagedUpdate();
    // The library asks an unreachable server three times.
    await vi.waitFor(() => expect(seen.at(-1)).toMatchObject({ kind: "error" }), { timeout: 8_000 });
    expect(squirrel.handOvers).toBe(0);
  });

  it("only offers Restart again when no person pressed it: an agent may have started meanwhile", async () => {
    const { updater, seen } = await downloaded();
    rmSync(staged());
    await updater.updaterInstall({ requireReady: true, whenIdle: true }, {} as never);
    await vi.waitFor(() => expect(downloads).toHaveLength(2));
    await vi.waitFor(() => expect(seen.at(-1)).toMatchObject({ kind: "ready", version: "0.1.35" }));
    expect(seen.at(-1)).not.toHaveProperty("installing");
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(squirrel.handOvers).toBe(0);
  });
});
