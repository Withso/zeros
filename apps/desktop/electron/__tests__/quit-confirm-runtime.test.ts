import { beforeEach, expect, it, vi } from "vitest";
import { holdQuitForConfirm, reportWorkingAgents, resetQuitConfirmForTests } from "../quit-confirm";
import { installQuitConfirm } from "../quit-confirm-runtime";

const mock = vi.hoisted(() => ({
  closed: false,
  settings: new Map<string, string>(),
  commands: new Map<string, (args: object, event: object) => unknown>(),
  dialog: vi.fn(),
  quit: vi.fn(),
  contents: { mainFrame: {}, on: vi.fn(), once: vi.fn() },
}));
vi.mock("electron", () => ({ app: { quit: mock.quit }, dialog: { showMessageBox: mock.dialog } }));
vi.mock("../ipc/router", () => ({ setCommand: (key: string, fn: never) => mock.commands.set(key, fn) }));
vi.mock("../ipc/commands/app", () => ({
  getAppSetting: (key: string) => mock.settings.get(key),
  setAppSetting: (key: string, value: string) => mock.settings.set(key, value),
}));
vi.mock("../ipc/events", () => ({ getMainWindow: () => mock.closed ? null : ({ webContents: mock.contents, show: vi.fn(), isMinimized: () => false }) }));

const invoke = (action: string, args = {}) => mock.commands.get("quit_confirm_" + action)!(args,
  { sender: mock.contents, senderFrame: mock.contents.mainFrame });
const quit = () => holdQuitForConfirm({ preventDefault: vi.fn() });
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

beforeEach(() => {
  resetQuitConfirmForTests();
  mock.contents = { mainFrame: {}, on: vi.fn(), once: vi.fn() };
  mock.closed = false;
  mock.settings.clear();
  vi.resetAllMocks();
});

it("keeps ordinary Quit and its preference separate", async () => {
  installQuitConfirm();
  expect(invoke("get")).toEqual({ enabled: true });
  expect(() => invoke("set", { engine: "keep" })).toThrow();
  reportWorkingAgents(1);
  mock.dialog.mockResolvedValueOnce({ response: 1, checkboxChecked: true });
  quit();
  await settle();
  expect(mock.dialog.mock.calls[0]![1]).toMatchObject({ message: "Quit Zeros?", buttons: ["Quit", "Cancel"], cancelId: 1, checkboxLabel: "Don't ask again" });
  expect(mock.quit).not.toHaveBeenCalled();
  expect(mock.settings.size).toBe(0);
});

it("closes without asking, then asks without a parent window and lets Cancel keep work running", async () => {
  installQuitConfirm(undefined, () => 1);
  invoke("report", { working: 2 });
  mock.closed = true;
  mock.contents.once.mock.calls.find(([name]) => name === "destroyed")![1]();
  expect(mock.dialog).not.toHaveBeenCalled();
  mock.dialog.mockResolvedValueOnce({ response: 1, checkboxChecked: false });
  expect(quit()).toBe(true);
  await settle();
  expect(mock.dialog).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    message: "Quit Zeros?", detail: "1 agent is still working. Quitting stops it.", cancelId: 1,
  }));
  expect(mock.quit).not.toHaveBeenCalled();
});

it.each([0, 1, 2])("uses the saving failure button order for choice %i", async response => {
  const stop = vi.fn().mockRejectedValueOnce(new Error("busy")).mockResolvedValue(undefined);
  installQuitConfirm(stop);
  reportWorkingAgents(2);
  mock.dialog.mockResolvedValueOnce({ response: 1, checkboxChecked: false })
    .mockResolvedValueOnce({ response, checkboxChecked: true });
  quit();
  await settle();
  expect(mock.dialog.mock.calls[0]![1]).toMatchObject({
    buttons: ["Keep in Background", "Quit Completely", "Cancel"], cancelId: 2, checkboxLabel: "Don't ask again",
  });
  const failure = mock.dialog.mock.calls[1]![1];
  expect(failure).toMatchObject({ message: "Zeros is still running", buttons: ["Try Again", "Keep in Background", "Cancel"], defaultId: 0, cancelId: 2 });
  expect(failure).not.toHaveProperty("checkboxLabel");
  expect(stop).toHaveBeenCalledTimes(response === 0 ? 2 : 1);
  expect(mock.quit).toHaveBeenCalledTimes(response === 2 ? 0 : 1);
  expect(invoke("get")).toEqual({ enabled: true, engine: response === 1 ? "keep" : "stop" });
});

it("uses the remembered answer, including resetting it to Ask from Machines", async () => {
  const stop = vi.fn();
  installQuitConfirm(stop);
  expect(invoke("get")).toEqual({ enabled: true, engine: "ask" });
  expect(() => invoke("set", { engine: "other" })).toThrow();
  expect(invoke("set", { engine: "stop" })).toEqual({ enabled: false, engine: "stop" });
  resetQuitConfirmForTests();
  installQuitConfirm(stop);
  reportWorkingAgents(2);
  quit();
  await settle();
  expect(stop).toHaveBeenCalledOnce();
  expect(mock.dialog).not.toHaveBeenCalled();
  resetQuitConfirmForTests();
  installQuitConfirm(stop);
  expect(invoke("set", { engine: "ask" })).toEqual({ enabled: true, engine: "ask" });
  mock.dialog.mockResolvedValueOnce({ response: 0, checkboxChecked: true });
  quit();
  await settle();
  expect(invoke("get")).toEqual({ enabled: false, engine: "keep" });
  expect(stop).toHaveBeenCalledOnce();
});

it.each([
  ["crashes", "render-process-gone", {}],
  ["is loaded again", "did-start-navigation", { isMainFrame: true, isSameDocument: false }],
])("asks with the engine's number when the window %s, even after a partial report", async (_name, event, details) => {
  const agents = { count: 2 };
  installQuitConfirm(undefined, () => agents.count);
  invoke("report", { working: 1 });
  const fire = mock.contents.on.mock.calls.find(([name]) => name === event)![1] as (details: object) => void;
  mock.dialog.mockResolvedValue({ response: 1, checkboxChecked: false });
  fire(details);
  quit();
  await settle();
  expect(mock.dialog.mock.calls[0]![1]).toMatchObject({ detail: "2 agents are still working. Quitting stops them." });
  invoke("report", { working: 1 });
  quit();
  await settle();
  expect(mock.dialog.mock.calls[1]![1]).toMatchObject({ detail: "2 agents are still working. Quitting stops them." });
});
