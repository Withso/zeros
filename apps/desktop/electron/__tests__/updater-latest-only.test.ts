// Apps 0.1.30 to 0.1.34 could follow a second feed, the `rc` prerelease, and stored
// that choice in userData. An app that finds the stored choice, or that runs a
// version installed from that feed, updates from Latest like every other app.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NsisUpdater } from "electron-updater/out/NsisUpdater";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const BAKED = "https://github.com/Withso/zeros/releases/latest/download?static=1";
const fixture = vi.hoisted(() => ({
  userData: "",
  version: "0.1.34",
  latest: "0.1.34",
  candidate: "0.1.34",
  feed: "",
  requested: [] as string[],
  updateHandlers: new Map<string, (...args: unknown[]) => void>(),
  library: { allowDowngrade: true, checkForUpdates: async (): Promise<unknown> => null },
}));
const served = (url: string) => url.includes("/download/rc") ? fixture.candidate : fixture.latest;
vi.mock("electron", () => ({
  app: { on: vi.fn(), getVersion: () => fixture.version, getPath: () => fixture.userData },
  powerMonitor: { on: vi.fn(), getSystemIdleTime: () => 0 },
  net: { fetch: async (url: string) => {
    fixture.requested.push(url);
    return { ok: true, text: async () => `version: ${served(url)}\n` };
  } },
}));
vi.mock("electron-updater", () => ({ autoUpdater: Object.assign(fixture.library, {
  setFeedURL: ({ url }: { url: string }) => { fixture.feed = url; },
  on: (event: string, handler: (...args: unknown[]) => void) => fixture.updateHandlers.set(event, handler),
}) }));
vi.mock("../runtime-mode", () => ({ IS_PACKAGED: true }));
vi.mock("../installed-version", () => ({ installedVersion: () => null }));
vi.mock("../../src/engine/runtime", () => ({ channel: () => "stable" }));
vi.mock("../ipc/events", () => ({ emitEvent: vi.fn() }));
vi.mock("../client-upgrade-signal", () => ({ onClientUpgrade: vi.fn() }));

/** electron-updater's own rule for whether a feed's version is an update. */
async function offers(version: string): Promise<boolean> {
  const updater = new NsisUpdater(null, { version: fixture.version, name: "Zeros", isPackaged: true, appUpdateConfigPath: "", userDataPath: fixture.userData,
    baseCachePath: fixture.userData, whenReady: async () => {}, relaunch() {}, quit() {}, onQuit() {} });
  updater.allowDowngrade = fixture.library.allowDowngrade;
  return (updater as unknown as { isUpdateAvailable(info: { version: string }): Promise<boolean> }).isUpdateAvailable({ version });
}

beforeEach(() => {
  vi.resetModules(); vi.useFakeTimers();
  Object.assign(fixture, { userData: mkdtempSync(join(tmpdir(), "zeros-updater-latest-")), version: "0.1.34", latest: "0.1.34", candidate: "0.1.34", feed: BAKED, requested: [] });
  fixture.updateHandlers.clear();
  fixture.library.allowDowngrade = true;
  fixture.library.checkForUpdates = async () => {
    fixture.requested.push(fixture.feed);
    const version = served(fixture.feed), isUpdateAvailable = await offers(version);
    if (isUpdateAvailable) for (const event of ["update-available", "update-downloaded"]) fixture.updateHandlers.get(event)?.({ version });
    return { isUpdateAvailable, updateInfo: { version } };
  };
});
afterEach(() => {
  vi.clearAllTimers(); vi.useRealTimers();
  rmSync(fixture.userData, { recursive: true, force: true });
});

const minutes = (count: number) => vi.advanceTimersByTimeAsync(count * 60_000);
const choice = () => join(fixture.userData, "release-candidates.json");
async function launch() {
  const updater = await import("../updater");
  updater.setupUpdater(); await minutes(0);
  return updater.getUpdaterStatus;
}
const askedForCandidate = () => fixture.requested.some(url => url.includes("/download/rc"));

describe("a stable app that once followed release candidates", () => {
  beforeEach(() => writeFileSync(choice(), JSON.stringify({ version: 1, enabled: true })));

  it("updates to Latest by itself although a newer candidate is still served", async () => {
    Object.assign(fixture, { latest: "0.1.35", candidate: "0.1.36" });
    const status = await launch();
    expect(status()).toMatchObject({ kind: "ready", version: "0.1.35" });
    await minutes(120);
    expect(status()).toMatchObject({ kind: "ready", version: "0.1.35" });
    expect(askedForCandidate()).toBe(false);
  });

  it("keeps a candidate's version while Latest is older, then takes the next Latest", async () => {
    Object.assign(fixture, { version: "0.1.35", candidate: "0.1.35", latest: "0.1.34" });
    const status = await launch();
    expect(status().kind).toBe("idle");
    // The same version becomes Latest: already installed.
    fixture.latest = "0.1.35"; await minutes(6);
    expect(status().kind).toBe("idle");
    fixture.latest = "0.1.36"; await minutes(6);
    expect(status()).toMatchObject({ kind: "ready", version: "0.1.36" });
    expect(askedForCandidate()).toBe(false);
  });

  it("neither needs nor changes the stored choice", async () => {
    await launch(); await minutes(6);
    expect(JSON.parse(readFileSync(choice(), "utf8"))).toEqual({ version: 1, enabled: true });
    writeFileSync(choice(), "not json{{");
    fixture.latest = "0.1.35"; vi.resetModules();
    expect((await launch())()).toMatchObject({ kind: "ready", version: "0.1.35" });
  });
});
