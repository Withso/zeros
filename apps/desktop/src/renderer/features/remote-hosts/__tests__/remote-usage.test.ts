// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { RemoteUsage } from "../remote-usage";

const state = vi.hoisted(() => ({
  report: vi.fn(async (_machineIds: string[], _org: string | null) => {}),
  organization: { id: "one", isPersonal: false },
  enabled: false,
  own: [{ hostId: "laptop", machineId: "mine" }, { hostId: "desktop", machineId: "other" }],
}));
vi.mock("../../settings/machine-people-store", () => ({ useOwnMachines: () => ({ own: state.own }) }));
vi.mock("../../team/control-plane", () => ({ controlPlane: { selectUsage: state.report } }));
vi.mock("../../team/team-store", () => ({
  useTeams: () => ({ me: { capabilities: { remoteUsage: state.enabled }, user: { id: "me" } } }),
  useActiveOrganizationContext: () => ({ organization: state.organization }),
  getOrganizationStoreGeneration: () => 1,
}));

it("sends the selected organization only for computers in use and only when the server asks", async () => {
  const root = createRoot(document.createElement("div"));
  const render = async (hosts = "laptop") => act(async () => root.render(createElement(RemoteUsage, { hosts })));
  try {
    await render();
    expect(state.report).not.toHaveBeenCalled();
    state.enabled = true;
    await render();
    await render();
    expect(state.report.mock.calls).toEqual([[["mine"], "one"]]);
    state.organization = { id: "two", isPersonal: false };
    await render();
    state.organization = { id: "personal", isPersonal: true };
    await render();
    await render("");
    expect(state.report.mock.calls).toEqual([[["mine"], "one"], [["mine"], "two"], [["mine"], null]]);
  } finally {
    await act(async () => root.unmount());
  }
});

it("uses one request for 200 computers and keeps the latest selection last across a hidden window", async () => {
  const root = createRoot(document.createElement("div"));
  const render = (hosts: string) => act(async () => root.render(createElement(RemoteUsage, { hosts })));
  const previous = state.own;
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  state.enabled = true;
  state.organization = { id: "first", isPersonal: false };
  state.own = Array.from({ length: 200 }, (_, i) => ({ machineId: "mine" + i, hostId: "host" + i }));
  const all = state.own.map(row => row.hostId).join(" ");
  const ids = state.own.map(row => row.machineId).sort();
  state.report.mockClear().mockImplementationOnce(() => pending);
  try {
    await render(all);
    expect(state.report).toHaveBeenCalledExactlyOnceWith(ids, "first");
    await render("");
    state.organization = { id: "last", isPersonal: false };
    await render(all);
    expect(state.report).toHaveBeenCalledTimes(1);
    await act(async () => release());
    expect(state.report.mock.calls).toEqual([[ids, "first"], [ids, "last"]]);
  } finally {
    release();
    await act(async () => root.unmount());
    state.own = previous;
    state.report.mockClear();
  }
});

it("retries a failed selection once per reconnection and leaves a successful selection alone", async () => {
  const root = createRoot(document.createElement("div"));
  state.enabled = true;
  state.organization = { id: "selected", isPersonal: false };
  state.report.mockClear().mockRejectedValueOnce(Error("offline")).mockRejectedValueOnce(Error("still offline"));
  const render = (connected: boolean) => act(async () => root.render(createElement(RemoteUsage, { hosts: "laptop", online: String(connected) })));
  try {
    await render(true);
    await render(true);
    await render(false);
    expect(state.report).toHaveBeenCalledTimes(1);
    await render(true);
    await render(true);
    expect(state.report).toHaveBeenCalledTimes(2);
    await render(false);
    await render(true);
    await render(false);
    await render(true);
    expect(state.report.mock.calls).toEqual(Array(3).fill([["mine"], "selected"]));
  } finally {
    await act(async () => root.unmount());
    state.report.mockClear();
  }
});
