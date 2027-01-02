// @vitest-environment jsdom
import { act, cloneElement, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { HostUpdate } from "@zeros/protocol/remote-host-update";

const hostUpdate = vi.hoisted(() => ({ show: vi.fn(), start: vi.fn(), cancel: vi.fn() }));
const page = vi.hoisted(() => ({ generation: 0, details: true, said: vi.fn() }));
vi.mock("../../../platform/bridge/remote-host-bridge", () => ({ activeRemoteHostBridge: () => ({ hostUpdate }) }));
vi.mock("../internal-features", () => ({ useInternalFeatureActive: () => page.details }));
vi.mock("../../team/team-store", () => ({ getOrganizationStoreGeneration: () => page.generation }));
vi.mock("../../../shared/ui/primitives/tooltip", async original => ({ ...await original<object>(),
  Tooltip: ({ label, children }: { label: string; children: ReactElement }) => cloneElement(children, { "data-reason": label }) }));
vi.mock("../../../shared/ui/primitives/elements", () => ({ toast: { error: (text: string) => page.said("error", text), success: (text: string) => page.said("success", text) } }));

import { RemoteRefusedError } from "../../../platform/bridge/remote-unavailable";
import { MachineUpdate, machineUpdateView } from "../machine-update";

let there: HostUpdate | "none";
const newer: HostUpdate = { version: "0.4.1", available: "0.4.2", state: "idle" };
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.resetAllMocks();
  page.generation++;
  page.details = true;
  there = newer;
  hostUpdate.show.mockImplementation(async () => structuredClone(there));
});
afterEach(() => { vi.useRealTimers(); });

const settle = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
async function show(connected = true) {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const root = createRoot(parent);
  onTestFinished(() => { act(() => root.unmount()); parent.remove(); });
  const draw = async (connected: boolean) => {
    await act(async () => { root.render(createElement(MachineUpdate, { machine: { hostId: "h", pairing: "p", name: "Studio", connected } as never, computer: "Studio", surfaceActive: true })); });
    await settle();
  };
  await draw(connected);
  return { parent, draw };
}
const button = (label: string) => document.querySelector<HTMLElement>(`[aria-label="${label}: Zeros"]`);
const press = async (label: string) => { await act(async () => button(label)!.click()); await settle(); };

it.each<[string, Partial<HostUpdate>, object]>([
  ["current", { available: undefined }, { line: "Version 0.4.1", offers: null }],
  ["a build without a name", { version: "Build 41", available: undefined }, { line: "Build 41", offers: null }],
  ["behind", {}, { line: "Version 0.4.1 · 0.4.2 available", offers: "update" }],
  ["waiting for its work to end", { state: "waiting" }, { line: "Updates to 0.4.2 when nothing runs", offers: "cancel" }],
  ["being updated", { state: "updating" }, { line: "Updating to 0.4.2…", offers: null }],
  ["looking at night, with nothing new", { state: "updating", available: undefined }, { line: "Version 0.4.1", offers: null }],
  ["started by hand", { state: "by-hand" }, { line: "Version 0.4.1 · 0.4.2 available", offers: "update", off: "Update it on that computer." }],
])("shows a computer that is %s", (_, change, expected) => { expect(machineUpdateView({ ...newer, ...change })).toEqual(expected); });

it("shows nothing for a computer that can't say", async () => {
  there = "none";
  expect((await show()).parent.textContent).toBe("");
});

it("offers a newer version that the computer only finds once somebody looks, and doesn't ask on and on", async () => {
  there = { version: "0.4.1", state: "idle" };
  const { parent } = await show();
  expect([parent.textContent, button("Update")]).toEqual([expect.stringContaining("Version 0.4.1"), null]);
  there = newer;
  await settle(3_000);
  expect(parent.textContent).toContain("0.4.2 available");
  expect(button("Update")).not.toBeNull();
  there = { version: "0.4.2", state: "idle" };
  page.generation++;
  page.details = true;
  await show();
  hostUpdate.show.mockClear();
  await settle(600_000);
  expect(hostUpdate.show).toHaveBeenCalledTimes(2);
});

it("waits with the computer, follows it through its restart, and names what was installed", async () => {
  hostUpdate.start.mockImplementation(async () => { there = { ...newer, state: "waiting" }; });
  const { parent, draw } = await show();
  await press("Update");
  expect(parent.textContent).toContain("Updates to 0.4.2 when nothing runs");
  there = { ...newer, state: "updating" };
  await settle(3_000);
  expect([parent.textContent, button("Cancel")]).toEqual([expect.stringContaining("Updating to 0.4.2…"), null]);
  // Offline for it.
  await draw(false);
  const reads = hostUpdate.show.mock.calls.length;
  await settle(60_000);
  expect([parent.textContent, hostUpdate.show.mock.calls.length]).toEqual([expect.stringContaining("Updating to 0.4.2…"), reads]);
  there = { version: "0.4.3", state: "idle", lastUpdate: { outcome: "updated", at: 9, version: "0.4.3" } };
  await draw(true);
  await settle(3_000);
  expect(parent.textContent).toContain("Version 0.4.3");
  expect(page.said.mock.calls).toEqual([["success", "Updated Zeros on Studio."]]);
});

it.each([["not-started", "The new version didn’t start. Studio still uses 0.4.1."], ["download-failed", "Couldn’t download Zeros. Check Studio’s connection."],
  ["no-space", "Not enough space on Studio."], ["failed", "Couldn’t install Zeros on Studio."]] as const)("says why it stayed as it was: %s", async (outcome, words) => {
  hostUpdate.start.mockImplementation(async () => { there = { ...newer, lastUpdate: { outcome, at: 9, version: "0.4.2" } }; });
  await show();
  await press("Update");
  expect(page.said.mock.calls).toEqual([["error", words]]);
  expect(button("Update")).not.toBeNull();
});

it("says nothing about an update that another device asked for, or one taken back", async () => {
  hostUpdate.start.mockImplementation(async () => { there = { ...newer, state: "waiting" }; });
  hostUpdate.cancel.mockImplementation(async () => { there = newer; });
  await show();
  await press("Update");
  await press("Cancel");
  there = { version: "0.4.2", state: "idle", lastUpdate: { outcome: "updated", at: 9, version: "0.4.2" } };
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  await settle(30_000);
  expect(page.said).not.toHaveBeenCalled();
});

it("says when the computer refuses, and offers nothing while it is offline", async () => {
  hostUpdate.start.mockRejectedValue(new RemoteRefusedError("host-operation-failed"));
  const { draw } = await show();
  await press("Update");
  expect(page.said).toHaveBeenCalledOnce();
  await draw(false);
  expect(button("Update")?.dataset.reason).toBe("Connect to that computer first.");
  hostUpdate.start.mockClear();
  await press("Update");
  expect(hostUpdate.start).not.toHaveBeenCalled();
});

const counts = { terminals: 0, agents: 0, signIns: 0, installations: 0 };
it.each([
  [{ terminals: 1 }, "once 1 terminal is closed"],
  [{ terminals: 2 }, "once 2 terminals are closed"],
  [{ agents: 1 }, "once 1 agent is finished"],
  [{ agents: 2 }, "once 2 agents are finished"],
  [{ signIns: 1 }, "once 1 sign-in is finished"],
  [{ installations: 2 }, "once 2 installations are finished"],
  [{ terminals: 2, agents: 1 }, "once 2 terminals are closed and 1 agent is finished"],
] as const)("shows what holds an update with %o", (change, words) => {
  const blockers = { ...counts, ...change };
  expect(machineUpdateView({ ...newer, state: "waiting", blockers }).line).toBe("Updates to 0.4.2 " + words);
});

it("refreshes the reason while waiting and clears it when the last agent ends", async () => {
  there = { ...newer, state: "waiting", blockers: { ...counts, agents: 2 } };
  const { parent } = await show();
  expect(parent.textContent).toContain("once 2 agents are finished");
  there.blockers = { ...counts, agents: 1 };
  await settle(3000);
  expect(parent.textContent).toContain("once 1 agent is finished");
  there.blockers = counts;
  await settle(3000);
  expect(parent.textContent).toContain("Updates when it’s quiet");
});

it("offers to update now while nothing runs there, and stops as soon as something does", async () => {
  there = { ...newer, state: "waiting", blockers: counts };
  const { parent } = await show();
  const offers = () => [...parent.querySelectorAll("button")].map(button => button.textContent);
  expect(offers()).toEqual(["Cancel", "Update now"]);
  for (const busy of [{ terminals: 1 }, { agents: 1 }, { signIns: 1 }, { installations: 1 }]) {
    there.blockers = { ...counts, ...busy };
    await settle(3000);
    expect(offers()).toEqual(["Cancel"]);
    there.blockers = counts;
    await settle(3000);
    expect(offers()).toEqual(["Cancel", "Update now"]);
  }
  // One that doesn't say what runs.
  there.blockers = undefined;
  await settle(3000);
  expect([offers(), parent.textContent]).toEqual([["Cancel"], expect.stringContaining("Updates to 0.4.2 when nothing runs")]);
  there = { ...newer, state: "updating" };
  await settle(3000);
  expect(offers()).toEqual([]);
});

it("updates now, and says how it ended", async () => {
  there = { ...newer, state: "waiting", blockers: counts };
  hostUpdate.start.mockImplementation(async () => { there = { ...newer, state: "updating" }; });
  const { parent } = await show();
  await press("Update now");
  expect([hostUpdate.start.mock.calls, parent.textContent]).toEqual([[["h"]], expect.stringContaining("Updating to 0.4.2…")]);
  there = { version: "0.4.2", state: "idle", lastUpdate: { outcome: "updated", at: 9, version: "0.4.2" } };
  await settle(3000);
  expect(page.said.mock.calls).toEqual([["success", "Updated Zeros on Studio."]]);
});

it("says why the computer doesn't update now, and goes on waiting", async () => {
  there = { ...newer, state: "waiting", blockers: counts };
  hostUpdate.start.mockRejectedValue(new RemoteRefusedError("capability-not-granted"));
  await show();
  await press("Update now");
  expect(page.said).toHaveBeenCalledExactlyOnceWith("error", expect.any(String));
  expect([button("Update now"), button("Cancel")]).not.toContain(null);
  // Its answer got lost, but it began.
  page.said.mockClear();
  hostUpdate.start.mockImplementation(async () => { there = { ...newer, state: "updating" }; throw new RemoteRefusedError("uncertain"); });
  await press("Update now");
  expect(page.said).not.toHaveBeenCalled();
});

it("keeps showing update reasons even with the old flag off", async () => {
  there = { ...newer, state: "waiting", blockers: { ...counts, terminals: 2 } };
  const { parent, draw } = await show();
  expect(hostUpdate.show).toHaveBeenLastCalledWith("h", true);
  expect(parent.textContent).toContain("once 2 terminals are closed");
  page.details = false;
  await draw(true);
  expect(hostUpdate.show).toHaveBeenLastCalledWith("h", true);
  expect(parent.textContent).toContain("once 2 terminals are closed");
});
