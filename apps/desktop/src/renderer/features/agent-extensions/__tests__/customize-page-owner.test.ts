import { beforeEach, describe, expect, it, vi } from "vitest";

const flags = vi.hoisted(() => ({ unified: true, cloud: true }));
vi.mock("../../../config/release-channel", async (original) => ({
  ...(await original<typeof import("../../../config/release-channel")>()),
  isFeatureEnabled: (feature: string) =>
    feature === "unified-workspaces" ? flags.unified : feature === "cloud-workspaces" ? flags.cloud : false,
}));

import { customizeOwnerPage } from "../customize-page";
import { normalizeOrganizationSummary } from "../../team/organization-summary";
import { PERSONAL_ORGANIZATION } from "../../team/personal-organization";
import { defaultOrganizationRow, teamOrganizationRow } from "../../../harnesses/default-organization-fixture";

beforeEach(() => { flags.unified = true; flags.cloud = true; });

describe("which Customize page an owner gets", () => {
  it("gives a default organization the organization page once the control plane keeps its MCP servers", () => {
    expect(customizeOwnerPage(normalizeOrganizationSummary(defaultOrganizationRow({ cloud: true, seat: "pro" })))).toBe("organization");
    expect(customizeOwnerPage(normalizeOrganizationSummary(teamOrganizationRow()))).toBe("organization");
  });

  it("keeps this computer's servers where the control plane keeps none for the owner", () => {
    // No cloud offered, or no Pro: the MCP store answers 404 for a default organization.
    expect(customizeOwnerPage(normalizeOrganizationSummary(defaultOrganizationRow()))).toBe("device");
    expect(customizeOwnerPage(normalizeOrganizationSummary(defaultOrganizationRow({ cloud: true, seat: "free" })))).toBe("device");
    // Signed out, stable or no control plane: the device entry.
    expect(customizeOwnerPage(PERSONAL_ORGANIZATION)).toBe("device");
    expect(customizeOwnerPage(null)).toBe("device");
  });
});
