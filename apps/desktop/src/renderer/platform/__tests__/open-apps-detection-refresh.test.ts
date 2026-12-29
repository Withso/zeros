import { beforeEach, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({ settings: new Map<string, unknown>(), invoke: vi.fn() }));
vi.mock("../settings", () => ({
  getSetting: <T,>(key: string, fallback: T) => (store.settings.has(key) ? store.settings.get(key) : fallback) as T,
  setSetting: (key: string, value: unknown) => store.settings.set(key, value),
}));
vi.mock("../runtime", () => ({ isNativeRuntime: () => true, nativeInvoke: store.invoke }));
vi.mock("../app", () => ({ canOpenPathLocally: () => true, openInTerminal: vi.fn(), revealInFinder: vi.fn() }));

import { ensureDetectedOpenApps, getDetectedOpenApps } from "../open-apps";

const finder = { id: "finder", name: "Finder", kind: "system", iconDataUrl: null };
const iterm = { id: "iterm", name: "iTerm", kind: "ide", iconDataUrl: null };

beforeEach(() => {
  store.settings.clear();
  store.invoke.mockReset().mockResolvedValue([finder, iterm]);
});

it("probes again once when the cache predates the current app list", async () => {
  store.settings.set("open-in-detected-apps", [finder]);
  await ensureDetectedOpenApps();
  expect(store.invoke).toHaveBeenCalledExactlyOnceWith("detect_open_apps");
  expect(getDetectedOpenApps()).toEqual([finder, iterm]);
  await ensureDetectedOpenApps();
  expect(store.invoke).toHaveBeenCalledTimes(1);
});

it("probes a cold cache", async () => {
  await ensureDetectedOpenApps();
  expect(store.invoke).toHaveBeenCalledExactlyOnceWith("detect_open_apps");
});

it("refreshes a revision 2 cache", async () => {
  store.settings.set("open-in-detected-apps", [finder]);
  store.settings.set("open-in-detected-registry", 2);
  await ensureDetectedOpenApps();
  expect(store.settings.get("open-in-detected-registry")).toBe(3);
});
