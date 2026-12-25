// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ own: [] as object[], invoke: vi.fn() }));
vi.mock("../machine-people-store", () => ({ useOwnMachines: () => ({ own: state.own }) }));
vi.mock("../../../platform/runtime", async original => ({ ...(await original<object>()), nativeInvoke: state.invoke }));
const { machineGithubMoved, useMachineGithub } = await import("../machine-github-store");

it("asks only for somebody with a computer of their own, and shows what Zeros said last", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let shown: ReturnType<typeof useMachineGithub> = null;
  const root = createRoot(document.createElement("div")), Probe = () => { shown = useMachineGithub(true); return null; };
  const render = () => act(async () => root.render(createElement(Probe)));
  const at = () => shown?.github;
  await render();
  expect([shown, state.invoke.mock.calls]).toEqual([null, []]);

  state.own = [{}];
  state.invoke.mockResolvedValueOnce({ enabled: true, connected: true, login: "me" });
  await render();
  expect(at()).toEqual({ enabled: true, connected: true, login: "me" });
  state.invoke.mockResolvedValueOnce({ enabled: false, connected: true, login: "me" });
  await act(async () => { await shown!.set(false); });
  expect(at()).toEqual({ enabled: false, connected: true, login: "me" });
  expect(state.invoke.mock.calls).toEqual([["remote_hosts_github", { action: "read" }], ["remote_hosts_github", { action: "set", on: false }]]);
  // No answer leaves what was there.
  state.invoke.mockResolvedValueOnce(null);
  await act(async () => { await expect(shown!.set(true)).rejects.toThrow(); });
  expect(at()?.enabled).toBe(false);
  state.invoke.mockResolvedValueOnce({ enabled: false, connected: false, login: null });
  await act(async () => { machineGithubMoved(); });
  await vi.waitFor(() => expect(at()?.connected).toBe(false));
  act(() => root.unmount());
  vi.unstubAllGlobals();
});
