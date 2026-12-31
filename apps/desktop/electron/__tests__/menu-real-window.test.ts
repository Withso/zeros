import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import { build, type BuildOptions } from "esbuild";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { ElectronApplication } from "@playwright/test";

const { launchNativeElectron } = createRequire(import.meta.url)("../../../../scripts/design-native-electron.mjs");
const root = path.resolve(import.meta.dirname, "../../../..");

/** The page hears an event only after a moment, as the app does once its first screen is there. */
const PAGE = `<!doctype html><script>
  window.heard = [];
  setTimeout(() => {
    for (const name of ["menu-app-command", "menu-open-project"]) __ZEROS_NATIVE__.on(name, payload => heard.push({ name, payload }));
  }, 400);
</script>`;

const MAIN = (dir: string) => `
  const { app, BrowserWindow, ipcMain, Menu, dialog } = require("electron");
  const events = require("./apps/desktop/electron/ipc/events");
  app.setPath("userData", ${JSON.stringify(dir)});
  app.on("window-all-closed", () => {});
  ipcMain.on("zeros:local-development", event => { event.returnValue = false; });
  const open = () => {
    const win = new BrowserWindow({ width: 600, height: 400, webPreferences: { preload: ${JSON.stringify(path.join(dir, "preload.cjs"))}, sandbox: true, contextIsolation: true } });
    events.setMainWindow(win);
    win.webContents.on("will-navigate", event => event.preventDefault());
    void win.loadFile(${JSON.stringify(path.join(dir, "page.html"))});
    return win;
  };
  events.setLocalNavigationWindowOpener(() => {
    const win = events.getMainWindow() ?? open();
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    return true;
  });
  const pickers = [];
  dialog.showOpenDialog = async (win) => {
    pickers.push(win === events.getMainWindow() && win.isVisible() && !win.isMinimized());
    return { canceled: true, filePaths: [] };
  };
  globalThis.probe = {
    ready: app.whenReady().then(() => {
      const menu = require("./apps/desktop/electron/menu");
      menu.setAppMenuSignedIn(true);
      menu.installAppMenu();
    }),
    open, pickers, events,
    pick: () => require("./apps/desktop/electron/ipc/pick-folder").pickFolder(),
    choose: label => Menu.getApplicationMenu().items.flatMap(menu => menu.submenu.items).find(item => item.label === label).click(),
    heard: async () => (await events.getMainWindow()?.webContents.executeJavaScript("window.heard")) ?? null,
    state: () => {
      const win = events.getMainWindow();
      return { windows: BrowserWindow.getAllWindows().length, open: !!win, minimized: !!win?.isMinimized(), focused: !!win?.isFocused() };
    },
  };
`;

interface Probe {
  open(): Electron.BrowserWindow;
  pickers: boolean[];
  events: typeof import("../ipc/events");
  pick(): Promise<string | null>;
  choose(label: string): void;
  heard(): Promise<unknown[] | null>;
  state(): { windows: number; open: boolean; minimized: boolean; focused: boolean };
  ready: Promise<void>;
}
declare const probe: Probe;

const SETTINGS = { name: "menu-app-command", payload: { command: "settings" } };

// Real windows, the real menu and the real preload: whether a page listens is known only from what they tell each other.
describe.runIf(process.platform === "darwin" || Boolean(process.env.DISPLAY))("a menu item and the real window", () => {
  let dir: string;
  let app: ElectronApplication;
  const silent = http.createServer(() => {});
  const choose = (label: string) => app.evaluate((_, item) => probe.choose(item), label);
  const heard = () => app.evaluate(() => probe.heard());
  const state = () => app.evaluate(() => probe.state());
  const soon = { timeout: 8_000, interval: 50 };

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "zeros-menu-window-"));
    const options: BuildOptions = { bundle: true, platform: "node", format: "cjs", external: ["electron"], logLevel: "silent" };
    await fs.writeFile(path.join(dir, "page.html"), PAGE);
    await build({ ...options, entryPoints: [path.join(root, "apps/desktop/electron/preload.ts")], outfile: path.join(dir, "preload.cjs") });
    await build({ ...options, stdin: { resolveDir: root, contents: MAIN(dir) }, outfile: path.join(dir, "main.cjs") });
    const env = { ...process.env, ZEROS_DATA_DIR: dir };
    delete (env as Record<string, unknown>).ELECTRON_RUN_AS_NODE;
    app = await launchNativeElectron({ args: [path.join(dir, "main.cjs")], env, timeout: 15_000 });
    await app.evaluate(() => probe.ready);
  }, 40_000);
  afterEach(() => app.evaluate(({ BrowserWindow }) => { for (const win of BrowserWindow.getAllWindows()) win.destroy(); }));
  afterAll(async () => {
    await app?.close();
    silent.closeAllConnections();
    silent.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("opens one window, waits until its page listens, and runs once however often it was chosen", async () => {
    await choose("Settings…");
    await choose("Settings…");
    expect(await state()).toMatchObject({ windows: 1, open: true });
    await expect.poll(heard, soon).toEqual([SETTINGS]);
    await choose("Settings…");
    await expect.poll(heard, soon).toEqual([SETTINGS, SETTINGS]);
  }, 20_000);

  it("waits for a page that is loading again", async () => {
    await app.evaluate(() => { probe.open(); });
    await expect.poll(heard, soon).toEqual([]);
    await app.evaluate(() => { probe.events.getMainWindow()!.webContents.reload(); probe.choose("Settings…"); });
    await expect.poll(heard, soon).toEqual([SETTINGS]);
  }, 20_000);

  it("runs after a blocked link while a page inside never finishes loading", async () => {
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
    await app.evaluate(() => { probe.open(); });
    await choose("Settings…");
    await expect.poll(heard, soon).toEqual([SETTINGS]);
    await app.evaluate((_, url) => probe.events.getMainWindow()!.webContents.executeJavaScript(`
      document.body.append(Object.assign(document.createElement("iframe"), { src: ${JSON.stringify(url)} }));
      setTimeout(() => { location.href = "https://example.invalid/"; }, 100);
      new Promise(resolve => setTimeout(resolve, 400));
    `), `http://127.0.0.1:${(silent.address() as AddressInfo).port}/`);
    expect(await app.evaluate(() => probe.events.getMainWindow()!.webContents.isLoading())).toBe(true);
    await choose("Settings…");
    await expect.poll(heard, soon).toEqual([SETTINGS, SETTINGS]);
  }, 20_000);

  it("shows the folder picker as a sheet on the window it opened", async () => {
    await choose("Open Folder…");
    await expect.poll(heard, soon).toEqual([{ name: "menu-open-project", payload: {} }]);
    await app.evaluate(() => probe.pick());
    expect(await app.evaluate(() => probe.pickers)).toEqual([true]);
  }, 20_000);

  // A virtual display has no window manager, so nothing is minimised or brought forward there.
  it.runIf(process.platform === "darwin")("brings back a minimised window, and one behind another", async () => {
    await app.evaluate(() => { probe.open(); });
    await expect.poll(state, soon).toMatchObject({ open: true });
    await app.evaluate(() => { probe.events.getMainWindow()!.minimize(); });
    await expect.poll(state, soon).toMatchObject({ minimized: true });
    await choose("Settings…");
    await expect.poll(heard, soon).toEqual([SETTINGS]);
    await expect.poll(state, soon).toMatchObject({ windows: 1, minimized: false });

    await app.evaluate(({ BrowserWindow }) => { new BrowserWindow({ width: 300, height: 200 }).focus(); });
    await choose("Settings…");
    await expect.poll(heard, soon).toEqual([SETTINGS, SETTINGS]);
    expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(2);
    await expect.poll(state, soon).toMatchObject({ focused: true });
  }, 30_000);
});
