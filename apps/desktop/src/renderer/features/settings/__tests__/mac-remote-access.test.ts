// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { MacRemoteAccess } from "../mac-remote-access";

const state = vi.hoisted(() => ({ gate: true, invoke: vi.fn() }));
vi.mock("../internal-features", () => ({ useInternalFeatureActive: () => state.gate }));
vi.mock("../../../platform/runtime", () => ({ nativeInvoke: state.invoke }));

const off = { enabled: false, selection: "all", projects: [] };
const mount = async () => {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const root = createRoot(parent);
  await act(async () => root.render(createElement(MacRemoteAccess, { active: true })));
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
  expect(document.body.textContent).toContain("Your other computers can use this Mac's projects.");
  expect(toggle().getAttribute("aria-checked")).toBe("false");
  await act(async () => toggle().click());
  expect(state.invoke).toHaveBeenLastCalledWith("remote_hosts_mac_access", { action: "enable" });
  expect(toggle().getAttribute("aria-checked")).toBe("false");
  expect(document.body.textContent).not.toContain("All my projects");
  await act(async () => toggle().click());
  expect(document.body.textContent).toContain("New ones are included.");
  expect(document.body.textContent).toContain("All my projects");
  await act(async () => toggle().click());
  expect(state.invoke).toHaveBeenLastCalledWith("remote_hosts_mac_access", { action: "disable" });
  await close();
});
