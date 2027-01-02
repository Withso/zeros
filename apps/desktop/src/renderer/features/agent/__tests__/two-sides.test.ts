// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const team = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return { state: { me: null as unknown, status: "ready" }, listeners, set(next: object) { team.state = { ...team.state, ...next }; for (const listener of listeners) listener(); } };
});
vi.mock("../../team/team-store", async () => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (listener: () => void) => { team.listeners.add(listener); return () => team.listeners.delete(listener); };
  return { getTeamStoreState: () => team.state, useTeams: () => useSyncExternalStore(subscribe, () => team.state) };
});

import { setInternalFeatureEnabled } from "../../settings/internal-features";
import { twoSides } from "../two-sides";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
const host = document.createElement("div");
let drawn = 0;
const Place = twoSides<{ text: string }>(({ text }) => { drawn++; return `today ${text}`; }, ({ text }) => `new ${text}`);
const show = (text: string) => act(() => root.render(createElement(Place, { text })));
const as = (staffRole: string | null) => act(() => team.set({ me: { user: { staffRole }, teams: [] } }));
const turn = (on: boolean) => act(() => setInternalFeatureEnabled("agentChat", on));
beforeEach(() => { root = createRoot(host); drawn = 0; team.set({ me: null, status: "ready" }); });
afterEach(() => { act(() => root.unmount()); setInternalFeatureEnabled("agentChat", false); });

it("shows the new side only to staff who turned it on, and follows the switch while it is open", () => {
  show("one");
  expect(host.textContent).toBe("today one");
  turn(true);
  expect(host.textContent).toBe("today one");
  as("support_admin");
  expect(host.textContent).toBe("today one");
  as("developer");
  expect(host.textContent).toBe("new one");
  show("two");
  expect(host.textContent).toBe("new two");
  turn(false);
  expect(host.textContent).toBe("today two");
  turn(true);
  as(null);
  expect(host.textContent).toBe("today two");
});

it("draws nothing again for news about the account that changes nothing", () => {
  show("one");
  act(() => team.set({ status: "loading" }));
  act(() => team.set({ status: "ready" }));
  expect(drawn).toBe(1);
});
