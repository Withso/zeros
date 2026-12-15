import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { MenuItemConstructorOptions } from "electron";

const mocks = vi.hoisted(() => ({
  template: [] as MenuItemConstructorOptions[],
  emitEvent: vi.fn(),
}));
vi.mock("electron", () => ({
  BrowserWindow: class BrowserWindow {},
  webContents: { getFocusedWebContents: () => null },
  Menu: {
    buildFromTemplate: (template: MenuItemConstructorOptions[]) => {
      mocks.template = template;
      return { template };
    },
    setApplicationMenu: vi.fn(),
  },
}));
vi.mock("../ipc/events", () => ({ emitEvent: mocks.emitEvent, getMainWindow: () => null }));
vi.mock("../runtime-mode", () => ({ IS_DEV: false, IS_LOCAL_DEVELOPMENT: false }));
vi.mock("../devtools", () => ({ devToolsAccelerator: () => "Alt+Command+I", toggleDevTools: vi.fn() }));
vi.mock("../updater", () => ({
  getUpdaterStatus: () => ({ kind: "idle" }),
  installStagedUpdate: vi.fn(),
  subscribeUpdaterStatus: vi.fn(),
}));

describe("Help menu", () => {
  beforeAll(async () => { (await import("../menu")).installAppMenu(); });
  beforeEach(() => vi.clearAllMocks());

  const help = () => mocks.template.find((item) => item.label === "Help");
  const items = () => help()!.submenu as MenuItemConstructorOptions[];

  it("is the last menu, the macOS Help menu", () => {
    expect(mocks.template.at(-1)).toBe(help());
    expect(help()!.role).toBe("help");
    expect(items().map((item) => item.label)).toEqual(["Keyboard Shortcuts", "Send Feedback…", "What's New"]);
  });

  it.each([
    ["Keyboard Shortcuts", "shortcuts"],
    ["Send Feedback…", "feedback"],
    ["What's New", "whats-new"],
  ])("routes %s to the renderer's own dialog", (label, item) => {
    const entry = items().find((candidate) => candidate.label === label)!;
    entry.click!({} as never, undefined, {} as never);
    expect(mocks.emitEvent).toHaveBeenCalledExactlyOnceWith("menu-help", { item });
  });

  // ⌥⌘/ and ⌥⌘F work inside the composer and terminal: a registered menu
  // accelerator would take them before the renderer sees them.
  it("shows the renderer's chords without registering them", () => {
    for (const item of items().filter((candidate) => candidate.accelerator)) {
      expect(item.registerAccelerator).toBe(false);
    }
    expect(items().map((item) => item.accelerator)).toEqual(["Alt+CmdOrCtrl+/", "Alt+CmdOrCtrl+F", undefined]);
  });
});
