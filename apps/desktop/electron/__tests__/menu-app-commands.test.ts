import type { MenuItemConstructorOptions } from "electron";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readPersistedAppZoom } from "../app-zoom";

const mocks = vi.hoisted(() => ({
  buildFromTemplate: vi.fn((items: MenuItemConstructorOptions[]) => items),
  emitEvent: vi.fn(),
  contents: { zoom: 1, getZoomFactor: () => mocks.contents.zoom, setZoomFactor: vi.fn(), send: vi.fn() },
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
vi.mock("../ipc/events", () => ({ IPC_EVENT_CHANNEL: "zeros:event", emitEvent: mocks.emitEvent, getMainWindow: () => ({ webContents: mocks.contents }) }));
vi.mock("../updater", () => ({
  getUpdaterStatus: () => ({ kind: "idle" }),
  installStagedUpdate: vi.fn(),
  subscribeUpdaterStatus: vi.fn(),
}));
vi.mock("../workos-desktop-account", () => ({ controlPlaneBaseUrl: () => "https://api.zeros.build" }));

async function submenu(label: string): Promise<MenuItemConstructorOptions[]> {
  vi.resetModules();
  mocks.buildFromTemplate.mockClear();
  (await import("../menu")).installAppMenu();
  const template = mocks.buildFromTemplate.mock.lastCall?.[0] ?? [];
  return template.find((item) => item.label === label)?.submenu as MenuItemConstructorOptions[];
}

function click(item: MenuItemConstructorOptions | undefined, triggeredByAccelerator: boolean) {
  (item?.click as unknown as (...args: unknown[]) => void)(item, undefined, { triggeredByAccelerator });
}

describe("app menu commands", () => {
  beforeEach(() => mocks.emitEvent.mockClear());

  it("opens Settings from the Zeros menu with Command+Comma", async () => {
    const item = (await submenu("Zeros")).find((entry) => entry.label === "Settings…");
    expect(item?.accelerator).toBe("CmdOrCtrl+,");
    click(item, true);
    expect(mocks.emitEvent).toHaveBeenCalledWith("menu-app-command", { command: "settings", fromKey: true });
  });

  it("lists both panel toggles first in the View menu", async () => {
    const items = await submenu("View");
    expect(items.slice(0, 2).map((entry) => [entry.label, entry.accelerator])).toEqual([
      ["Toggle Sidebar", "CmdOrCtrl+B"],
      ["Toggle Right Panel", "Alt+CmdOrCtrl+B"],
    ]);
    click(items[0], false);
    click(items[1], true);
    expect(mocks.emitEvent.mock.calls).toEqual([
      ["menu-app-command", { command: "toggle-sidebar", fromKey: false }],
      ["menu-app-command", { command: "toggle-right-panel", fromKey: true }],
    ]);
  });

  it("leaves the panel keys to the window where Electron allows it", async () => {
    const items = await submenu("View");
    // macOS ignores registerAccelerator; the renderer applies its own text-field rule there.
    expect(items[0].registerAccelerator).toBe(false);
    expect(items[1].registerAccelerator).toBe(false);
  });

  it("zooms the app window from the View menu and keeps the zoom for the next launch", async () => {
    mocks.userData = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-menu-zoom-"));
    try {
      const items = await submenu("View");
      const item = (label: string) => items.find((entry) => entry.label === label);
      expect(["Actual Size", "Zoom In", "Zoom Out"].map((label) => item(label)?.accelerator))
        .toEqual(["CmdOrCtrl+0", "CmdOrCtrl+=", "CmdOrCtrl+-"]);
      click(item("Zoom In"), true);
      expect(mocks.contents.setZoomFactor).toHaveBeenLastCalledWith(1.1);
      expect(readPersistedAppZoom(mocks.userData)).toBe(1.1);
      mocks.contents.zoom = 1.1;
      click(item("Zoom Out"), true);
      expect(mocks.contents.send.mock.calls).toEqual([
        ["zeros:event", { name: "app-zoom-changed", payload: 1.1 }],
        ["zeros:event", { name: "app-zoom-changed", payload: 1 }],
      ]);
      mocks.contents.zoom = 0.8;
      click(item("Zoom Out"), false);
      expect(mocks.contents.setZoomFactor).toHaveBeenLastCalledWith(0.8);
      expect(mocks.contents.send).toHaveBeenCalledTimes(2);
    } finally {
      fs.rmSync(mocks.userData, { recursive: true, force: true });
    }
  });
});
