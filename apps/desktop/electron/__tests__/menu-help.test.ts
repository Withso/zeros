import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { MenuItemConstructorOptions } from "electron";

const mocks = vi.hoisted(() => ({
  template: [] as MenuItemConstructorOptions[],
  tellWindow: vi.fn(),
  openExternal: vi.fn(async () => undefined),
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
  shell: { openExternal: mocks.openExternal },
}));
vi.mock("../ipc/events", () => ({ tellWindow: mocks.tellWindow, getMainWindow: () => null }));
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
  const click = (label: string) =>
    items().find((candidate) => candidate.label === label)!.click!({} as never, undefined, {} as never);

  it("is the last menu, the macOS Help menu", () => {
    expect(mocks.template.at(-1)).toBe(help());
    expect(help()!.role).toBe("help");
    expect(items().map((item) => item.label)).toEqual(["Keyboard Shortcuts", "Send Feedback…", "What's New"]);
  });

  it.each([
    ["Keyboard Shortcuts", "shortcuts"],
    ["Send Feedback…", "feedback"],
  ])("routes %s to the renderer's own dialog", (label, item) => {
    click(label);
    expect(mocks.tellWindow).toHaveBeenCalledExactlyOnceWith("menu-help", { item });
    expect(mocks.openExternal).not.toHaveBeenCalled();
  });

  it("opens What's New in the browser, without a window", () => {
    click("What's New");
    expect(mocks.openExternal).toHaveBeenCalledExactlyOnceWith("https://zeros.build/changelog");
    expect(mocks.tellWindow).not.toHaveBeenCalled();
  });

  // ⌥⌘/ and ⌥⌘F work inside the composer and terminal. macOS registers a menu
  // accelerator even with registerAccelerator false, so the menu names none.
  it("leaves the renderer's chords to the renderer", () => {
    expect(items().every((item) => item.accelerator === undefined)).toBe(true);
  });
});
