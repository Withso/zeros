import type { MenuItemConstructorOptions } from "electron";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ShortcutChanges } from "../../shared/shortcut-changes";
import { readPersistedAppZoom } from "../app-zoom";

const mocks = vi.hoisted(() => ({
  buildFromTemplate: vi.fn((items: MenuItemConstructorOptions[]) => items),
  tellWindow: vi.fn(),
  contents: { zoom: 1, getZoomFactor: () => mocks.contents.zoom, setZoomFactor: vi.fn(), send: vi.fn(), focus: vi.fn() },
  userData: "",
}));
vi.mock("electron", () => ({
  app: { getPath: () => mocks.userData },
  BrowserWindow: class {},
  dialog: {},
  Menu: { buildFromTemplate: mocks.buildFromTemplate, setApplicationMenu: vi.fn() },
}));
vi.mock("../../src/engine/runtime", () => ({ channel: () => "stable" }));
vi.mock("../runtime-mode", () => ({ IS_DEV: false, IS_LOCAL_DEVELOPMENT: false }));
vi.mock("../devtools", () => ({ devToolsAccelerator: () => "Alt+CmdOrCtrl+I", toggleDevTools: vi.fn() }));
vi.mock("../edit-history", () => ({ editHistoryItem: () => ({}) }));
vi.mock("../ipc/events", () => ({ IPC_EVENT_CHANNEL: "zeros:event", tellWindow: mocks.tellWindow, getMainWindow: () => ({ webContents: mocks.contents }) }));
vi.mock("../updater", () => ({
  getUpdaterStatus: () => ({ kind: "idle" }),
  installStagedUpdate: vi.fn(),
  subscribeUpdaterStatus: vi.fn(),
}));
vi.mock("../workos-desktop-account", () => ({ controlPlaneBaseUrl: () => "https://api.zeros.build" }));

const shortcuts = (changes: ShortcutChanges) => {
  fs.writeFileSync(path.join(process.env.ZEROS_DATA_DIR!, "shortcuts.json"), JSON.stringify({ version: 1, changes }));
};

async function submenu(label: string): Promise<MenuItemConstructorOptions[]> {
  vi.resetModules();
  mocks.buildFromTemplate.mockClear();
  (await import("../menu")).installAppMenu();
  const template = mocks.buildFromTemplate.mock.lastCall?.[0] ?? [];
  return template.find((item) => item.label === label)?.submenu as MenuItemConstructorOptions[];
}

function click(item: MenuItemConstructorOptions | undefined) {
  (item?.click as unknown as () => void)();
}

describe("app menu commands", () => {
  beforeEach(() => {
    mocks.tellWindow.mockClear();
    vi.stubEnv("ZEROS_DATA_DIR", fs.mkdtempSync(path.join(os.tmpdir(), "zeros-menu-")));
  });
  afterEach(() => {
    fs.rmSync(process.env.ZEROS_DATA_DIR!, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it("shows the person's keys, or none while a command is off", async () => {
    shortcuts({
      "toggle-sidebar": { keys: "⌃⌘S", code: "KeyS" },
      "toggle-right-panel": { off: true },
      // Terminals and Design keep these, so the menu must not take them.
      "toggle-both-sides": { keys: "⌃G", code: "KeyG" },
      "open-folder": { keys: "F2", code: "F2" },
      "open-settings": { keys: "⌥⌘S", code: "KeyS" },
    });
    expect((await submenu("View")).slice(0, 3).map((entry) => [entry.accelerator, entry.registerAccelerator]))
      .toEqual([["Control+CmdOrCtrl+S", false], [undefined, undefined], [undefined, undefined]]);
    expect((await submenu("File"))[0]).not.toHaveProperty("accelerator");
    // The window runs the person's own keys; the menu item is there for the mouse and for a page that has the keyboard.
    expect((await submenu("Zeros")).find((entry) => entry.label === "Settings…")).toMatchObject({ accelerator: "Alt+CmdOrCtrl+S", registerAccelerator: false });
  });

  it("gives Close Window no keys of its own while it is off", async () => {
    const closeWindow = async () => (await submenu("File")).find((entry) => entry.label === "Close Window");
    expect(await closeWindow()).toMatchObject({ role: "close", accelerator: "Shift+CmdOrCtrl+W" });
    shortcuts({ "close-window": { off: true } });
    const item = await closeWindow();
    // The role alone would bring back ⌘W, which closes a tab.
    expect(item).not.toHaveProperty("role");
    const close = vi.fn();
    (item?.click as unknown as (item: unknown, win: unknown) => void)(item, { close });
    expect(close).toHaveBeenCalledOnce();
  });

  it("has no keys at all while a shortcut is being changed, and all of them after", async () => {
    await submenu("Zeros");
    const { setMenuKeysPaused } = await import("../menu");
    const flat = (items: MenuItemConstructorOptions[]): MenuItemConstructorOptions[] =>
      items.flatMap((item) => [item, ...(Array.isArray(item.submenu) ? flat(item.submenu) : [])]);
    const items = () => flat(mocks.buildFromTemplate.mock.lastCall![0]);
    const before = items();
    setMenuKeysPaused(true);
    expect(items().filter((item) => item.accelerator)).toEqual([]);
    // Roles bring their keys themselves.
    expect(items().flatMap((item) => item.role ?? [])).toEqual(["about", "services", "unhide", "zoom", "help"]);
    expect(items().map((item) => item.label ?? item.role ?? item.type)).toHaveLength(before.length);
    setMenuKeysPaused(false);
    expect(items().map((item) => [item.label, item.role, item.accelerator])).toEqual(before.map((item) => [item.label, item.role, item.accelerator]));
  });

  it("opens Settings from the Zeros menu with Command+Comma", async () => {
    const item = (await submenu("Zeros")).find((entry) => entry.label === "Settings…");
    expect(item?.accelerator).toBe("CmdOrCtrl+,");
    click(item);
    expect(mocks.tellWindow).toHaveBeenCalledExactlyOnceWith("menu-app-command", { command: "settings" }, { open: true });
  });

  it("lists the panel toggles first in the View menu", async () => {
    const items = await submenu("View");
    expect(items.slice(0, 3).map((entry) => [entry.label, entry.accelerator])).toEqual([
      ["Toggle Sidebar", "CmdOrCtrl+B"],
      ["Toggle Right Panel", "Alt+CmdOrCtrl+B"],
      ["Toggle Sidebar and Right Panel", "CmdOrCtrl+."],
    ]);
    items.slice(0, 3).forEach(click);
    // Showing or hiding a side means nothing without a window.
    expect(mocks.tellWindow.mock.calls).toEqual([
      ["menu-app-command", { command: "toggle-sidebar" }, { open: false }],
      ["menu-app-command", { command: "toggle-right-panel" }, { open: false }],
      ["menu-app-command", { command: "toggle-both-sides" }, { open: false }],
    ]);
  });

  it("searches the files from the Edit menu, with the keyboard in the window", async () => {
    const item = (await submenu("Edit")).find((entry) => entry.label === "Search Text in Files…");
    // macOS would run a key here before the window has seen the press.
    expect(item).not.toHaveProperty("accelerator");
    mocks.contents.focus.mockClear();
    click(item);
    expect(mocks.tellWindow.mock.calls).toEqual([["menu-app-command", { command: "search-text" }, { open: true, sent: expect.any(Function) }]]);
    // The window reads what was selected before it takes the keyboard from a page.
    expect(mocks.contents.focus).not.toHaveBeenCalled();
    mocks.tellWindow.mock.calls[0]![2].sent({ webContents: mocks.contents });
    expect(mocks.contents.focus).toHaveBeenCalledOnce();
  });

  it("leaves the panel keys to the window where Electron allows it", async () => {
    const items = await submenu("View");
    expect(items.slice(0, 3).map((entry) => entry.registerAccelerator)).toEqual([false, false, false]);
  });

  it("zooms the app window from the View menu and keeps the zoom for the next launch", async () => {
    mocks.userData = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-menu-zoom-"));
    try {
      const items = await submenu("View");
      const item = (label: string) => items.find((entry) => entry.label === label);
      expect(["Actual Size", "Zoom In", "Zoom Out"].map((label) => item(label)?.accelerator))
        .toEqual(["CmdOrCtrl+0", "CmdOrCtrl+=", "CmdOrCtrl+-"]);
      click(item("Zoom In"));
      expect(mocks.contents.setZoomFactor).toHaveBeenLastCalledWith(1.1);
      expect(readPersistedAppZoom(mocks.userData)).toBe(1.1);
      mocks.contents.zoom = 1.1;
      click(item("Zoom Out"));
      expect(mocks.contents.send.mock.calls).toEqual([
        ["zeros:event", { name: "app-zoom-changed", payload: 1.1 }],
        ["zeros:event", { name: "app-zoom-changed", payload: 1 }],
      ]);
      mocks.contents.zoom = 0.8;
      click(item("Zoom Out"));
      expect(mocks.contents.setZoomFactor).toHaveBeenLastCalledWith(0.8);
      expect(mocks.contents.send).toHaveBeenCalledTimes(2);
    } finally {
      fs.rmSync(mocks.userData, { recursive: true, force: true });
    }
  });
});
