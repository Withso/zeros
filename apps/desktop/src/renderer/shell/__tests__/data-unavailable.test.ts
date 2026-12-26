// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DataProblem } from "../../../../shared/data-problem";
import type { UpdaterStatus } from "../../platform/updater";

const native = vi.hoisted(() => ({
  problem: null as unknown, listener: undefined as undefined | ((payload: unknown) => void), retry: vi.fn(), opened: vi.fn(), copied: vi.fn(async (_text: string) => true), toast: vi.fn(),
  status: { kind: "idle", revision: 1 } as unknown, check: vi.fn(async () => {}), install: vi.fn(async () => {}),
}));
vi.mock("../../platform/runtime", async load => ({
  ...await load<object>(), isElectron: () => true,
  nativeListen: async (_event: string, listener: (payload: unknown) => void) => { native.listener = listener; return () => {}; },
  nativeInvoke: async (command: string, args?: { retry?: boolean }) => {
    if (command === "app_info") return { version: "0.2.0", platform: "darwin", arch: "arm64" };
    if (args?.retry) await native.retry();
    return native.problem;
  },
}));
vi.mock("../../platform/app", () => ({ shellOpenUrl: async (url: string) => { native.opened(url); } }));
vi.mock("../../platform/updater", () => ({ useUpdater: () => ({ status: native.status as UpdaterStatus, checkNow: native.check, install: native.install }) }));
vi.mock("../../shared/lib/clipboard", () => ({ copyToClipboardWithFallback: native.copied }));
vi.mock("../../shared/ui/primitives/elements", () => ({ toast: { success: native.toast, error: native.toast } }));

let root: Root, host: HTMLElement, DataGate: typeof import("../data-unavailable")["DataGate"];
beforeEach(async () => {
  vi.resetModules();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.assign(native, { problem: null, listener: undefined, status: { kind: "idle", revision: 1 } });
  for (const mock of [native.retry, native.opened, native.copied, native.toast, native.check, native.install]) mock.mockClear();
  ({ DataGate } = await import("../data-unavailable"));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const draw = () => act(async () => { root.render(createElement(DataGate, null, createElement("main", null, "the app"))); });
const say = (problem: DataProblem | null) => act(async () => { native.problem = problem; native.listener!(problem); });
const button = (name: string) => [...host.querySelectorAll("button")].find(entry => entry.textContent === name)!;
const press = (name: string) => act(async () => { button(name).click(); });
const words = () => [...host.querySelectorAll("p, button")].map(entry => entry.textContent);

it("stays out of the way of an app whose data is there", async () => {
  await draw();
  expect(host.textContent).toBe("the app");
});

it.each<[DataProblem["reason"], (string | null)[]]>([
  ["newer", ["Update Zeros to open your data", "A newer version of Zeros was used on this Mac. Your chats and workspaces are still here.", "Download Zeros"]],
  ["no-space", ["Free up some space to open Zeros", "This Mac's disk is full. Your chats and workspaces are still here.", "Try again"]],
  ["other", ["Zeros couldn't open your data", "Nothing was deleted. Try again, or send us the details.", "Try again", "Copy details"]],
])("stands in place of the app: %s", async (reason, shown) => {
  native.problem = { reason, detail: "x" };
  await draw();
  expect(words()).toEqual(shown);
  expect(host.querySelector("main")).toBeNull();
  await say(null);
  expect(host.textContent).toBe("the app");
});

it("tries again until the data can be opened, one try at a time", async () => {
  native.problem = { reason: "no-space", detail: "x" };
  await draw();
  let done = () => {};
  native.retry.mockImplementationOnce(() => new Promise<void>(resolve => { done = resolve; }));
  await press("Try again");
  expect(host.querySelector("button")!.disabled).toBe(true);
  await act(async () => { host.querySelector("button")!.click(); done(); });
  expect(native.retry).toHaveBeenCalledTimes(1);
  expect(button("Try again").disabled).toBe(false);
  native.retry.mockImplementationOnce(async () => { native.problem = null; });
  await press("Try again");
  expect(host.textContent).toBe("the app");
});

it("copies what we need to know", async () => {
  native.problem = { reason: "other", detail: "SQLITE_NOTADB: file is not a database" };
  await draw();
  await press("Copy details");
  expect(native.copied).toHaveBeenCalledWith("Zeros 0.2.0 darwin arm64\nThe data can't be opened (other)\nSQLITE_NOTADB: file is not a database");
  expect(native.toast).toHaveBeenCalledWith("Copied");
});

it("updates where there is an update, and otherwise leads to the download", async () => {
  native.problem = { reason: "newer", detail: "x" };
  let checked = () => {};
  native.check.mockImplementationOnce(() => new Promise<void>(resolve => { checked = resolve; }));
  await draw();
  expect(button("Update Zeros").disabled).toBe(true);
  await act(async () => checked());
  await press("Download Zeros");
  expect(native.opened).toHaveBeenCalledWith("https://zeros.build/");
  const status = async (next: object) => { native.status = { revision: 2, ...next }; await draw(); };
  await status({ kind: "downloading", version: "0.3.0", downloaded: 1 });
  await press("Update Zeros");
  expect(native.install).not.toHaveBeenCalled();
  expect(button("Update Zeros").disabled).toBe(true);
  // It goes on by itself once the update is there.
  await status({ kind: "ready", version: "0.3.0" });
  expect(native.install).toHaveBeenCalledExactlyOnceWith({ requireReady: true });
  await status({ kind: "error", message: "gone" });
  expect(button("Download Zeros").disabled).toBe(false);
});
