import type { MenuItemConstructorOptions } from "electron";
import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  runtime: { channel: "dev", local: false, base: "https://dev-api.zeros.build/p/zd-fixture1/abcdef012345" },
  buildFromTemplate: vi.fn((items: MenuItemConstructorOptions[]) => items),
}));
vi.mock("electron", () => ({
  Menu: { buildFromTemplate: mocks.buildFromTemplate, setApplicationMenu: vi.fn() },
}));
vi.mock("../../src/engine/runtime", () => ({ channel: () => mocks.runtime.channel }));
vi.mock("../runtime-mode", () => ({ IS_DEV: true, get IS_LOCAL_DEVELOPMENT() { return mocks.runtime.local; } }));
vi.mock("../devtools", () => ({ devToolsAccelerator: () => "", toggleDevTools: vi.fn() }));
vi.mock("../edit-history", () => ({ editHistoryItem: () => ({}) }));
vi.mock("../ipc/commands/auth-session", () => ({ getValidAccessTokenForMain: vi.fn() }));
vi.mock("../ipc/events", () => ({ emitEvent: vi.fn(), getMainWindow: vi.fn() }));
vi.mock("../updater", () => ({
  getUpdaterStatus: () => ({ kind: "idle" }),
  installStagedUpdate: vi.fn(),
  subscribeUpdaterStatus: vi.fn(),
}));
vi.mock("../workos-desktop-account", () => ({ controlPlaneBaseUrl: () => mocks.runtime.base }));

describe("Dev fixture action in the native File menu", () => {
  const preview = "https://dev-api.zeros.build/p/zd-fixture1/abcdef012345";
  it.each([
    { channel: "dev", local: false, base: preview, offered: true },
    { channel: "dev", local: true, base: preview, offered: false },
    { channel: "dev", local: false, base: "https://api-alpha.zeros.build", offered: false },
    { channel: "alpha", local: false, base: preview, offered: false },
    { channel: "stable", local: false, base: preview, offered: false },
  ])("exposes the action for the signed-in Dev preview launch only ($channel, Local=$local)", async ({ offered, ...runtime }) => {
    Object.assign(mocks.runtime, runtime);
    vi.resetModules();
    (await import("../menu")).installAppMenu();
    const items = mocks.buildFromTemplate.mock.lastCall?.[0].find(item => item.label === "File")
      ?.submenu as MenuItemConstructorOptions[];
    expect(items.some(item => item.label === "Run Dev Fixture Workflow…")).toBe(offered);
  });
});
