// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { addAppAndOpen, openAppFailure, removeApp } from "../open-app-actions";
import { getDetectedOpenApps, getOpenInDefaultId, refreshDetectedOpenApps, resolveOpenInDefault, setOpenInDefaultId } from "../../platform/open-apps";

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("../../shared/ui/primitives/elements", () => ({ toast }));
const app = { id: "added:1", added: true, kind: "ide", name: "Example", iconDataUrl: null } as const;
const invoke = vi.fn();
beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  Object.assign(window, { __ZEROS_NATIVE__: { invoke } });
  invoke.mockImplementation(async (cmd: string) => cmd === "detect_open_apps" ? [app] : null);
});
afterEach(() => vi.restoreAllMocks());
it("keeps added rows out of the old cache so older readers fall back to Finder", async () => {
  await refreshDetectedOpenApps();
  setOpenInDefaultId(app.id);
  expect(getDetectedOpenApps()).toContainEqual(app);
  const legacy = JSON.parse(localStorage.getItem("zeros-open-in-detected-apps")!);
  expect(resolveOpenInDefault(legacy, getOpenInDefaultId()).id).toBe("finder");
});
it("opens the initiating folder and sets the default when the picker resolves", async () => {
  let finish!: (value: unknown) => void;
  invoke.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const pending = addAppAndOpen("/original");
  finish({ app });
  await pending;
  expect(invoke).toHaveBeenCalledWith("open_in_app", { path: "/original", appId: app.id });
  expect(getOpenInDefaultId()).toBe(app.id);
});
it("cancels silently and blocks remote and cloud targets", async () => {
  setOpenInDefaultId("terminal");
  await addAppAndOpen("/original");
  await addAppAndOpen("cloud://a/b");
  await addAppAndOpen("remote://a/b");
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(getOpenInDefaultId()).toBe("terminal");
  expect(toast.error).not.toHaveBeenCalled();
});
it("reports a one-time launch without changing the default", async () => {
  invoke.mockResolvedValueOnce({ app, unsaved: true });
  await addAppAndOpen("/original");
  expect(getOpenInDefaultId()).toBe("finder");
  expect(toast.error).toHaveBeenCalledWith("Example opened, but couldn't be added to the list.");
});
it.each([
  ["openFailed", "file", "Couldn't open this file in Example.", true],
  ["openFailed", "folder", "Couldn't open this folder in Example.", true],
  ["openTimeout", "folder", "Example isn't responding.", false],
  ["appGone", "folder", "Example isn't on this Mac any more.", false],
  ["targetGone", "folder", "This folder is gone.", false],
  ["targetGone", "file", "This file is gone.", false],
] as const)("reports %s for a %s without raw errors", (code, kind, text, remove) => {
  openAppFailure(app, kind, { code, message: "/private/system: 10" });
  const [[message, options]] = toast.error.mock.calls;
  expect(message).toBe(text);
  expect(options?.action?.label).toBe(remove ? "Remove" : undefined);
});
it("removes the default, offers Undo and restores it", async () => {
  await refreshDetectedOpenApps();
  setOpenInDefaultId(app.id);
  invoke.mockResolvedValueOnce("token");
  await removeApp(app);
  expect(getOpenInDefaultId()).toBe("finder");
  expect(getDetectedOpenApps()).not.toContainEqual(app);
  const action = toast.success.mock.calls[0][1].action;
  expect(action.label).toBe("Undo");
  await action.onClick();
  expect(getOpenInDefaultId()).toBe(app.id);
  expect(getDetectedOpenApps()).toContainEqual(app);
});
it("keeps the default on a failed removal", async () => {
  setOpenInDefaultId(app.id);
  invoke.mockRejectedValueOnce(Error("raw failure"));
  await removeApp(app);
  expect(getOpenInDefaultId()).toBe(app.id);
  expect(toast.error).toHaveBeenCalledWith("Couldn't remove Example.");
});
it("discards a pending detection after a removal in another window", async () => {
  let finish!: (apps: unknown) => void;
  await refreshDetectedOpenApps();
  invoke.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const pending = refreshDetectedOpenApps();
  localStorage.setItem("zeros-open-in-added-apps", "[]");
  localStorage.setItem("zeros-open-in-change", "other-window");
  finish([app]);
  await pending;
  expect(getDetectedOpenApps()).not.toContainEqual(app);
});

it("updates the visible default when a second window removes the app", async () => {
  const { createElement } = await import("react");
  const { flushSync } = await import("react-dom");
  const { createRoot } = await import("react-dom/client");
  const { useDetectedOpenApps, useOpenInDefaultId } = await import("../../platform/open-apps");
  const container = document.createElement("div");
  const root = createRoot(container);
  function Label() {
    return resolveOpenInDefault(useDetectedOpenApps(), useOpenInDefaultId()).name;
  }
  await refreshDetectedOpenApps();
  setOpenInDefaultId(app.id);
  flushSync(() => root.render(createElement(Label)));
  expect(container.textContent).toBe("Example");
  localStorage.setItem("zeros-open-in-added-apps", "[]");
  flushSync(() => window.dispatchEvent(new StorageEvent("storage", { key: "zeros-open-in-added-apps" })));
  expect(container.textContent).toBe("Finder");
  root.unmount();
});

it.each([["ownApp", "You can't add Zeros."], ["invalidApp", "That app can't be added."], ["appLimit", "You can add up to 50 apps."]])(
  "reports %s once without opening or changing defaults", async (code, message) => {
    invoke.mockRejectedValueOnce(Error("Error invoking remote method 'zeros:invoke': NativeCommandError(" + code + "): private"));
    await addAppAndOpen("/original");
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(message);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(getOpenInDefaultId()).toBe("finder");
  },
);

it("drops a missing app when the choice is still current", async () => {
  invoke.mockResolvedValueOnce({ app }).mockRejectedValueOnce(Error("NativeCommandError(appGone): missing"));
  await addAppAndOpen("/original");
  expect(getDetectedOpenApps()).not.toContainEqual(app);
  expect(resolveOpenInDefault(getDetectedOpenApps(), getOpenInDefaultId()).id).toBe("finder");
  expect(toast.error).toHaveBeenCalledExactlyOnceWith("Example isn't on this Mac any more.");
});

it("reports a late missing result without discarding a newer choice of the same app", async () => {
  let fail!: (error: Error) => void;
  const started = new Promise<void>(resolve => {
    invoke.mockResolvedValueOnce({ app }).mockImplementationOnce(() => new Promise((_, reject) => {
      fail = reject;
      resolve();
    }));
  });
  const first = addAppAndOpen("/first");
  await started;
  invoke.mockResolvedValueOnce({ app: { ...app, name: "Renamed" } });
  await addAppAndOpen("/second");
  fail(Error("NativeCommandError(appGone): missing"));
  await first;
  expect(resolveOpenInDefault(getDetectedOpenApps(), getOpenInDefaultId()).name).toBe("Renamed");
  expect(toast.error).toHaveBeenCalledExactlyOnceWith("Example isn't on this Mac any more.");
});

it.each(["zeros-open-in-added-apps", "zeros-open-in-default-app"])("reports a failed renderer write to %s after opening", async key => {
  const write = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(function(this: Storage, name, value) {
    if (key === name) throw Error("Storage full");
    write.call(this, name, value);
  });
  invoke.mockResolvedValueOnce({ app });
  await addAppAndOpen("/original");
  expect(invoke).toHaveBeenCalledWith("open_in_app", { appId: app.id, path: "/original" });
  expect(toast.error).toHaveBeenCalledExactlyOnceWith("Example opened, but couldn't be added to the list.");
});

it("limits focus probes to once in ten minutes but still refreshes menus", async () => {
  const { createElement } = await import("react");
  const { flushSync } = await import("react-dom");
  const { createRoot } = await import("react-dom/client");
  const { useDetectedOpenApps } = await import("../../platform/open-apps");
  const root = createRoot(document.createElement("div"));
  function Rows() { useDetectedOpenApps(); return null; }
  vi.useFakeTimers();
  try {
    vi.setSystemTime(Date.now() + 700_000);
    flushSync(() => root.render(createElement(Rows)));
    const focus = async () => {
      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(1);
    };
    await focus();
    await focus();
    expect(invoke).toHaveBeenCalledTimes(1);
    await refreshDetectedOpenApps();
    expect(invoke).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(600_000);
    await focus();
    expect(invoke).toHaveBeenCalledTimes(3);
  } finally {
    root.unmount();
    vi.useRealTimers();
  }
});

it("reports the failed click even when menu detection finishes first", async () => {
  const { openPathWithApp } = await import("../../platform/open-apps");
  let finish!: (apps: unknown) => void;
  let fail!: (error: Error) => void;
  await refreshDetectedOpenApps();
  invoke.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const search = refreshDetectedOpenApps();
  invoke.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
  setOpenInDefaultId(app.id);
  const opening = openPathWithApp(app.id, "/original").catch(error => openAppFailure(app, "folder", error));
  finish([app]);
  await search;
  fail(Error("NativeCommandError(appGone): missing"));
  await opening;
  expect(getDetectedOpenApps()).not.toContainEqual(app);
  expect(resolveOpenInDefault(getDetectedOpenApps(), getOpenInDefaultId()).id).toBe("finder");
  expect(toast.error).toHaveBeenCalledExactlyOnceWith("Example isn't on this Mac any more.");
});

it("keeps the row and default on an inconclusive launch", async () => {
  invoke.mockResolvedValueOnce({ app }).mockRejectedValueOnce(Error("NativeCommandError(openFailed): lookup timed out"));
  await addAppAndOpen("/original");
  expect(resolveOpenInDefault(getDetectedOpenApps(), getOpenInDefaultId())).toEqual(app);
  expect(toast.error).toHaveBeenCalledWith("Couldn't open this folder in Example.", expect.anything());
});

it("keeps artwork by ID when a refresh cannot read it and replaces it when available", async () => {
  const other = { ...app, id: "added:2" };
  invoke.mockResolvedValueOnce([{ ...app, iconDataUrl: "first" }]);
  await refreshDetectedOpenApps();
  invoke.mockResolvedValueOnce([other, { ...app, name: "Renamed" }]);
  await refreshDetectedOpenApps();
  expect(getDetectedOpenApps()).toEqual([other, { ...app, name: "Renamed", iconDataUrl: "first" }]);
  invoke.mockResolvedValueOnce([{ ...app, iconDataUrl: "updated" }]);
  await refreshDetectedOpenApps();
  expect(getDetectedOpenApps()?.[0].iconDataUrl).toBe("updated");
});

it("keeps cached added and built-in rows and the default only while detection is inconclusive", async () => {
  const known = { id: "rider", name: "Rider", kind: "ide", iconDataUrl: "cached" };
  invoke.mockResolvedValueOnce([known, app]);
  await refreshDetectedOpenApps();
  setOpenInDefaultId(app.id);
  invoke.mockResolvedValueOnce(["rider", "phpstorm", app.id, "added:2"].map(id => ({ id, uncertain: true })));
  await refreshDetectedOpenApps();
  expect(getDetectedOpenApps()).toEqual([known, app]);
  expect(resolveOpenInDefault(getDetectedOpenApps(), getOpenInDefaultId())).toEqual(app);
  invoke.mockResolvedValueOnce([]);
  await refreshDetectedOpenApps();
  expect(getDetectedOpenApps()).toEqual([]);
  expect(resolveOpenInDefault(getDetectedOpenApps(), getOpenInDefaultId()).id).toBe("finder");
});

it("restores the row in order and the default before a failed refresh finishes", async () => {
  const next = { ...app, id: "added:2" };
  invoke.mockResolvedValueOnce([app, next]);
  await refreshDetectedOpenApps();
  setOpenInDefaultId(app.id);
  invoke.mockResolvedValueOnce("token");
  await removeApp(app);
  let fail!: (error: Error) => void;
  const started = new Promise<void>(resolve => {
    invoke.mockResolvedValueOnce(null).mockImplementationOnce(() => new Promise((_, reject) => {
      fail = reject;
      resolve();
    }));
  });
  const undo = toast.success.mock.calls[0][1].action.onClick();
  await started;
  const beforeRefresh = getDetectedOpenApps();
  const pending = refreshDetectedOpenApps();
  fail(Error("unavailable"));
  await Promise.all([undo, pending]);
  expect(beforeRefresh).toEqual([app, next]);
  expect(getDetectedOpenApps()).toEqual([app, next]);
  expect(resolveOpenInDefault(getDetectedOpenApps(), getOpenInDefaultId())).toEqual(app);
});
