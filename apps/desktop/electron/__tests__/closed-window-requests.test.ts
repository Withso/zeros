import type { MenuItemConstructorOptions } from "electron";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { windowStub } from "./fixtures/main-window";

const mocks = vi.hoisted(() => ({
  buildFromTemplate: vi.fn((items: MenuItemConstructorOptions[]) => items),
  openExternal: vi.fn(async () => undefined),
  spawnEngine: vi.fn(async () => 4242),
  systemDir: vi.fn(() => false),
}));
vi.mock("electron", () => ({
  app: { on: vi.fn(), getPath: () => "/tmp", setAsDefaultProtocolClient: vi.fn(), whenReady: async () => undefined },
  BrowserWindow: class {},
  dialog: {},
  shell: { openExternal: mocks.openExternal },
  Menu: { buildFromTemplate: mocks.buildFromTemplate, setApplicationMenu: vi.fn() },
}));
vi.mock("../../src/engine/runtime", () => ({ channel: () => "stable", schemeForChannel: () => "zeros" }));
vi.mock("../runtime-mode", () => ({ IS_DEV: false, IS_LOCAL_DEVELOPMENT: false }));
vi.mock("../devtools", () => ({ devToolsAccelerator: () => "Alt+Command+I", toggleDevTools: vi.fn() }));
vi.mock("../updater", () => ({ getUpdaterStatus: () => ({ kind: "idle" }), installStagedUpdate: vi.fn(), subscribeUpdaterStatus: vi.fn() }));
vi.mock("../workos-desktop-account", () => ({ controlPlaneBaseUrl: () => "https://control.example.test" }));
vi.mock("../sidecar", () => ({
  assertIsDirectory: vi.fn(),
  isPlausibleProject: () => true,
  isSystemDir: mocks.systemDir,
  spawnEngine: mocks.spawnEngine,
}));

beforeEach(() => { vi.resetModules(); vi.clearAllMocks(); });

/** Zeros runs, and its window was closed with the red button. */
async function closedApp() {
  const events = await import("../ipc/events");
  const closed = windowStub(), next = windowStub();
  events.setMainWindow(closed.win);
  closed.close();
  const opened = vi.fn();
  events.setLocalNavigationWindowOpener(() => {
    if (!events.getMainWindow()) { opened(); events.setMainWindow(next.win); }
    return true;
  });
  return { events, next, opened };
}

async function menuItem(label: string): Promise<() => void> {
  (await import("../menu")).installAppMenu();
  const items = mocks.buildFromTemplate.mock.lastCall![0].flatMap((menu) => menu.submenu as MenuItemConstructorOptions[]);
  return items.find((item) => item.label === label)!.click as unknown as () => void;
}

describe("a menu item chosen while the window is closed", () => {
  it.each([
    ["Settings…", "menu-app-command", { command: "settings" }],
    ["Search Text in Files…", "menu-app-command", { command: "search-text" }],
    ["Check for Updates", "menu-check-for-updates", {}],
    ["Open Folder…", "menu-open-project", {}],
    ["Keyboard Shortcuts", "menu-help", { item: "shortcuts" }],
    ["Send Feedback…", "menu-help", { item: "feedback" }],
  ])("%s opens the window and then runs once", async (label, name, payload) => {
    const { next, opened } = await closedApp();
    const choose = await menuItem(label);
    choose();
    choose();
    expect(opened).toHaveBeenCalledOnce();
    expect(next.sent()).toEqual([]);
    next.page()([name]);
    expect(next.sent()).toEqual([{ name, payload }]);
    expect(next.contents.focus).toHaveBeenCalledTimes(label === "Search Text in Files…" ? 1 : 0);
  });

  it.each(["Toggle Sidebar", "Toggle Right Panel", "Toggle Sidebar and Right Panel"])("%s opens nothing", async (label) => {
    const { events, next, opened } = await closedApp();
    (await menuItem(label))();
    expect(opened).not.toHaveBeenCalled();
    events.setMainWindow(next.win);
    next.page()(["menu-app-command"]);
    expect(next.sent()).toEqual([]);
  });

  it("What's New opens the web page, not the window", async () => {
    const { opened } = await closedApp();
    (await menuItem("What's New"))();
    expect(mocks.openExternal).toHaveBeenCalledOnce();
    expect(opened).not.toHaveBeenCalled();
  });
});

const FOLDER = { name: "project-changed", payload: { root: "/work/app", port: 4242 } };
const LINKS = [
  ["a folder", "zeros://open?path=/work/app", FOLDER],
  ["a link without a folder", "zeros://open", { name: "project-open-failed", payload: { root: null, reason: "The link didn't include a folder to open." } }],
  ["an invite", "zeros://invite?token=abc", { name: "deep-link", payload: "zeros://invite?token=abc" }],
] as const;

describe("a link clicked while the window is closed", () => {
  it.each(LINKS)("%s opens the window and then runs once", async (_what, link, event) => {
    const { next, opened } = await closedApp();
    const { handleUrl } = await import("../deep-link");
    const handled = [handleUrl(link), handleUrl(link)];
    expect(opened).toHaveBeenCalledOnce();
    expect(mocks.spawnEngine).not.toHaveBeenCalled();
    next.page()([event.name]);
    await Promise.all(handled);
    expect(next.sent()).toEqual([event]);
    expect(mocks.spawnEngine).toHaveBeenCalledTimes(event === FOLDER ? 1 : 0);
  });

  it("says why a folder can't be opened", async () => {
    const { next } = await closedApp();
    mocks.systemDir.mockReturnValueOnce(true);
    vi.spyOn(console, "error").mockImplementationOnce(() => {});
    await (await import("../deep-link")).handleUrl("zeros://open?path=/");
    next.page()(["project-open-failed"]);
    expect(next.sent()).toEqual([{ name: "project-open-failed", payload: { root: "/", reason: expect.stringContaining("system directory") } }]);
  });

  it.each(["zeros://something", "https://example.test/invite?token=abc", "zeros-dev://invite?token=abc"])("%s opens nothing", async (link) => {
    const { opened } = await closedApp();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await (await import("../deep-link")).handleUrl(link);
    expect(opened).not.toHaveBeenCalled();
  });
});

describe("a link that starts Zeros", () => {
  it.each(LINKS)("%s waits for the first window and then runs once", async (_what, link, event) => {
    const { handleUrl } = await import("../deep-link");
    const handled = handleUrl(link);
    await Promise.resolve();
    const events = await import("../ipc/events");
    const first = windowStub();
    events.setMainWindow(first.win);
    first.contents.emit("did-finish-load");
    // The engine Zeros starts with comes first.
    expect(mocks.spawnEngine).not.toHaveBeenCalled();
    first.page()([event.name]);
    await handled;
    expect(first.sent()).toEqual([event]);
  });
});
