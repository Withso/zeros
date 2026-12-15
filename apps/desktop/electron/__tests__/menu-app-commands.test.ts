import type { MenuItemConstructorOptions } from "electron";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  buildFromTemplate: vi.fn((items: MenuItemConstructorOptions[]) => items),
  emitEvent: vi.fn(),
}));
vi.mock("electron", () => ({
  BrowserWindow: class {},
  dialog: {},
  Menu: { buildFromTemplate: mocks.buildFromTemplate, setApplicationMenu: vi.fn() },
}));
vi.mock("../../src/engine/runtime", () => ({ channel: () => "stable" }));
vi.mock("../runtime-mode", () => ({ IS_DEV: false, IS_LOCAL_DEVELOPMENT: false }));
vi.mock("../devtools", () => ({ devToolsAccelerator: () => "Alt+CmdOrCtrl+I", toggleDevTools: vi.fn() }));
vi.mock("../edit-history", () => ({ editHistoryItem: () => ({}) }));
vi.mock("../ipc/events", () => ({ emitEvent: mocks.emitEvent, getMainWindow: vi.fn() }));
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
});
