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
it("opens the initiating folder and sets the default even after a switch", async () => {
  let finish!: (value: unknown) => void;
  invoke.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  let folder = "/original";
  const pending = addAppAndOpen(folder);
  folder = "/second";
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
