// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { defaultOrganizationRow, teamOrganizationRow } from "../../../harnesses/default-organization-fixture";
import { normalizeOrganizationSummary } from "../../team/organization-summary";
import { PERSONAL_ORGANIZATION } from "../../team/personal-organization";
import { useBotsScope } from "../bots-data";

const account = vi.hoisted(() => ({ organization: null as unknown, enabled: true }));
vi.mock("../../team/team-store", () => ({
  useTeams: () => ({ me: { user: { id: "owner" } } }),
  useActiveOrganizationContext: () => account,
}));
vi.mock("../../settings/internal-features", () => ({
  useInternalFeatureActive: () => account.enabled,
  useIsInternalUser: () => true,
}));
vi.mock("../../../config/release-channel", async original => ({
  ...await original<typeof import("../../../config/release-channel")>(), isFeatureEnabled: () => true,
}));

it("switches between exact Cloud owners and never sends the device entry or a disabled scope", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div"), root = createRoot(host);
  function Probe() { return useBotsScope()?.organizationId ?? null; }
  function select(organization: unknown) {
    account.organization = organization;
    act(() => root.render(createElement(Probe)));
    return host.textContent;
  }
  try {
    const personal = normalizeOrganizationSummary(defaultOrganizationRow({ cloud: true, seat: "pro" }));
    const team = normalizeOrganizationSummary(teamOrganizationRow());
    expect(select(PERSONAL_ORGANIZATION)).toBe("");
    expect(select(personal)).toBe(personal.id);
    expect(select(team)).toBe(team.id);
    expect(select({ ...personal, seat: "free" })).toBe(personal.id);
    expect(select(normalizeOrganizationSummary(defaultOrganizationRow()))).toBe("");
    account.enabled = false;
    expect(select(personal)).toBe("");
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
