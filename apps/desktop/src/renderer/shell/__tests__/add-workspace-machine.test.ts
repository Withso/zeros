// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DevicePairingView } from "../../../../shared/device-pairing";
import { TooltipProvider } from "../../shared/ui/primitives";
import { toast } from "../../shared/ui/primitives/elements";
import { AddWorkspaceMachine } from "../conversation/add-workspace-machine";

const native = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("../../platform/runtime", async original => ({ ...await original<object>(), nativeInvoke: native.invoke }));

const workspaceId = "41111111-1111-4111-8111-111111111111", pairingId = "51111111-1111-4111-8111-111111111111";
const EXPIRED = "This code expired. Add the machine again.", FAILED = "Couldn’t add this machine.";
let view: DevicePairingView, answer: (command: string) => unknown, root: ReturnType<typeof createRoot>, closed: ReturnType<typeof vi.fn>, said: string[];
const value = (given: unknown) => ({ ok: true, value: given });
const sent = (command: string) => native.invoke.mock.calls.filter(([name]) => name === command).map(([, args]) => args);
const text = () => document.querySelector('[role="dialog"]')!.textContent.replaceAll("\u00a0", " ");
const button = (label: string) => [...document.querySelectorAll("button")].find(b => b.textContent === label);
const poll = () => act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
const entered = () => { view = { ...view, state: "redeemed", machine: { name: "build-box", platform: "linux", shell: "posix" }, comparisonCode: "4F7K2M" }; };

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  view = { pairingId, state: "pending", chatId: "chat", expiresAt: "", machine: null, comparisonCode: null, deviceConfirmed: false, appConfirmed: false, machineId: null };
  answer = command => command === "device_pairing_issue" ? value({ pairingId, code: "zc-abcde-fghij-kmnpq-rstuv-wxyz23", expiresAt: "" })
    : command === "device_pairing_cancel" ? true : value(view = command === "device_pairing_confirm" ? { ...view, appConfirmed: true } : view);
  native.invoke.mockReset().mockImplementation(async (command: string) => answer(command));
  said = [];
  vi.spyOn(toast, "error").mockImplementation(words => { said.push(String(words)); return ""; });
  closed = vi.fn();
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => { act(() => root.unmount()); document.body.replaceChildren(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const open = () => act(async () => root.render(createElement(TooltipProvider, { children: createElement(AddWorkspaceMachine, { workspaceId, chatId: "chat", onClose: closed as () => void }) })));

it("shows the command, then the code, and signs only after the person says that it matches", async () => {
  await open();
  expect(text()).toContain("Add machineRun this on the other computer.zeros connect zc-abcde-fghij-kmnpq-rstuv-wxyz23");
  expect(text()).toContain("Waiting for the computer…");
  expect(button("Codes match")).toBeUndefined();
  entered();
  await poll();
  expect(text()).toContain("Does build-box show this code?Agents here can then ask to run commands on it.4F7 K2M");
  await poll();
  expect(sent("device_pairing_confirm")).toEqual([]);
  act(() => button("Codes match")!.click());
  expect(text()).toContain("Waiting for build-box…");
  expect(button("Codes match")).toBeUndefined();
  await poll();
  await poll();
  expect(sent("device_pairing_confirm")).toEqual([{ workspaceId, pairingId, comparisonCode: "4F7K2M" }]);
  view = { ...view, state: "confirmed" };
  await poll();
  expect(closed).toHaveBeenCalledOnce();
  expect(said).toEqual([]);
  act(() => root.unmount());
  expect(sent("device_pairing_cancel")).toEqual([]);
});

it("goes on after a lost answer, also one to the person's yes", async () => {
  await open();
  entered();
  const working = answer;
  answer = () => { throw new Error("fetch failed"); };
  await poll();
  answer = () => ({ ok: false, retry: true });
  await poll();
  answer = working;
  await poll();
  act(() => button("Codes match")!.click());
  answer = command => command === "device_pairing_confirm" ? { ok: false, retry: true } : working(command);
  await poll();
  answer = working;
  await poll();
  expect(sent("device_pairing_confirm")).toHaveLength(2);
  expect(view.appConfirmed).toBe(true);
  expect(closed).not.toHaveBeenCalled();
});

it.each([
  ["expired", false, EXPIRED], ["cancelled", false, EXPIRED], ["cancelled", true, "The pairing was cancelled on the other computer."],
] as const)("closes and says why once the pairing is %s (entered: %s)", async (state, used, words) => {
  await open();
  if (used) entered();
  view = { ...view, state };
  await poll();
  expect([said, closed.mock.calls.length]).toEqual([[words], 1]);
  await poll();
  expect(said).toHaveLength(1);
});

it("closes when main refuses the code it shows, or has none", async () => {
  await open();
  answer = () => ({ ok: false, retry: false });
  await poll();
  expect([said, closed.mock.calls.length, sent("device_pairing_cancel").length]).toEqual([[FAILED], 1, 1]);
  act(() => root.unmount());
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await open();
  expect([said, closed.mock.calls.length]).toEqual([[FAILED, FAILED], 2]);
});

it("ends by itself when Zeros can't be reached until the code ran out", async () => {
  await open();
  answer = () => ({ ok: false, retry: true });
  await act(async () => { await vi.advanceTimersByTimeAsync(602_000); });
  expect([said, closed.mock.calls.length]).toEqual([[EXPIRED], 1]);
});

it("cancels the code when it is closed or its workspace goes, also before the code came", async () => {
  await open();
  act(() => button("Cancel")!.click());
  expect(closed).toHaveBeenCalledOnce();
  act(() => root.unmount());
  expect(sent("device_pairing_cancel")).toEqual([{ workspaceId, pairingId }]);
  let give = (_: unknown) => {};
  const working = answer;
  answer = command => command === "device_pairing_issue" ? new Promise(resolve => { give = resolve; }) : working(command);
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await open();
  act(() => root.unmount());
  await act(async () => give(value({ pairingId, code: "zc-late", expiresAt: "" })));
  expect(sent("device_pairing_cancel")).toHaveLength(2);
});
