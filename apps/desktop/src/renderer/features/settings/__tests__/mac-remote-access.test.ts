// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { MAC_REFUSALS, type MacRefusal } from "../../../../../shared/mac-access";
import { toast } from "../../../shared/ui/primitives/elements";
import { MacRemoteAccess, useMacAccess } from "../mac-remote-access";

const state = vi.hoisted(() => ({ gate: true, invoke: vi.fn(), changed: undefined as (() => void) | undefined }));
vi.mock("../../remote-hosts/computers-gate", () => ({ useComputersActive: () => state.gate }));
vi.mock("../../../platform/runtime", () => ({
  nativeInvoke: state.invoke, nativeListen: async (_name: string, changed: () => void) => { state.changed = changed; return () => { state.changed = undefined; }; },
}));

const off = { enabled: false, selection: "all", projects: [] };
const Row = () => createElement(MacRemoteAccess, useMacAccess(true));
const mount = async () => {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const root = createRoot(parent);
  await act(async () => root.render(createElement(Row)));
  return async () => act(() => root.unmount());
};
afterEach(() => {
  state.invoke.mockReset();
  state.gate = true;
  document.body.replaceChildren();
});

it("has no control and asks nothing when the staff feature is off", async () => {
  state.gate = false;
  const close = await mount();
  expect(state.invoke).not.toHaveBeenCalled();
  expect(document.body.textContent).toBe("");
  await close();
});

it("waits for the system answer, keeps Cancel off and shows the approved project choice only after Allow", async () => {
  state.invoke.mockResolvedValueOnce(off).mockResolvedValueOnce(off)
    .mockResolvedValueOnce({ ...off, enabled: true }).mockResolvedValueOnce(off);
  const close = await mount();
  const toggle = () => document.querySelector<HTMLButtonElement>('[role="switch"]')!;
  const awake = "While plugged in, it stays awake, even if you choose Sleep.";
  expect(document.body.textContent).toContain("Your other computers can use this Mac's projects.");
  expect(document.body.textContent).not.toContain(awake);
  expect(toggle().getAttribute("aria-checked")).toBe("false");
  await act(async () => toggle().click());
  expect(state.invoke).toHaveBeenLastCalledWith("remote_hosts_mac_access", { action: "enable" });
  expect(toggle().getAttribute("aria-checked")).toBe("false");
  expect(document.body.textContent).not.toContain("All my projects");
  await act(async () => toggle().click());
  expect(document.body.textContent).toContain(awake);
  expect(document.body.textContent).toContain("New ones are included.");
  expect(document.body.textContent).toContain("All my projects");
  await act(async () => toggle().click());
  expect(state.invoke).toHaveBeenLastCalledWith("remote_hosts_mac_access", { action: "disable" });
  await close();
});

it.each([...Object.keys(MAC_REFUSALS) as MacRefusal[], null])("leaves the switch on and says once why this Mac isn't reachable: %s", async refused => {
  const error = vi.spyOn(toast, "error").mockImplementation(() => "");
  let answer!: (refused: MacRefusal | null) => void;
  const first = new Promise<MacRefusal | null>(resolve => { answer = resolve; });
  state.invoke.mockImplementation(async (_command: string, { action }: { action: string }) =>
    action === "outcome" ? first : { ...off, enabled: action === "enable" });
  const close = await mount();
  const toggle = document.querySelector<HTMLButtonElement>('[role="switch"]')!;
  await act(async () => toggle.click());
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  expect(error).not.toHaveBeenCalled();
  // Settings is closed before Relay answers.
  await close();
  await act(async () => { answer(refused); await first; });
  expect(error.mock.calls).toEqual(refused ? [[MAC_REFUSALS[refused]]] : []);
  error.mockRestore();
});

it("goes back and says the update failed when the switch itself did", async () => {
  const error = vi.spyOn(toast, "error").mockImplementation(() => "");
  state.invoke.mockImplementation(async (_command: string, { action }: { action: string }) => {
    if (action === "enable") throw new Error("Remote access unavailable");
    return off;
  });
  const close = await mount();
  const toggle = document.querySelector<HTMLButtonElement>('[role="switch"]')!;
  await act(async () => toggle.click());
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  expect(error.mock.calls).toEqual([["Couldn’t update remote access for this Mac."]]);
  expect(state.invoke).not.toHaveBeenCalledWith("remote_hosts_mac_access", { action: "outcome" });
  await close();
  error.mockRestore();
});

it.each([
  ["machine-limit", "Your account already has 200 computers, the most it can have. Remove one in Machines first."],
])("goes back and says once why it stays off: %s", async (refused, words) => {
  const error = vi.spyOn(toast, "error").mockImplementation(() => "");
  state.invoke.mockImplementation(async (_command: string, { action }: { action: string }) => action === "enable" ? { ...off, refused } : off);
  const close = await mount();
  const toggle = document.querySelector<HTMLButtonElement>('[role="switch"]')!;
  await act(async () => toggle.click());
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  expect(error.mock.calls).toEqual([[words]]);
  expect(state.invoke).toHaveBeenLastCalledWith("remote_hosts_mac_access", { action: "enable" });
  await close();
  error.mockRestore();
});

it("says nothing about a Mac that was already on", async () => {
  state.invoke.mockResolvedValue({ ...off, enabled: true });
  const close = await mount();
  expect(state.invoke.mock.calls).toEqual([["remote_hosts_mac_access", { action: "read" }]]);
  await close();
});

it("goes off by itself, without a word, when its owner removed this Mac", async () => {
  const error = vi.spyOn(toast, "error").mockImplementation(() => "");
  state.invoke.mockResolvedValueOnce({ ...off, enabled: true }).mockResolvedValue(off);
  const close = await mount();
  const toggle = document.querySelector<HTMLButtonElement>('[role="switch"]')!;
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  await act(async () => state.changed!());
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  expect(error).not.toHaveBeenCalled();
  await close();
  expect(state.changed).toBeUndefined();
  error.mockRestore();
});
