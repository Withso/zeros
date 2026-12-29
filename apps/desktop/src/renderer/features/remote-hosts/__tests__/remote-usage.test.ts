// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { RemoteUsage } from "../remote-usage";

const state = vi.hoisted(() => ({
  report: vi.fn(async (_machine: string, _org: string | null) => {}),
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
    expect(state.report.mock.calls).toEqual([["mine", "one"]]);
    state.organization = { id: "two", isPersonal: false };
    await render();
    state.organization = { id: "personal", isPersonal: true };
    await render();
    await render("");
    expect(state.report.mock.calls).toEqual([["mine", "one"], ["mine", "two"], ["mine", null]]);
  } finally {
    await act(async () => root.unmount());
  }
});
