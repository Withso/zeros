import { beforeEach, describe, expect, it, vi } from "vitest";

const flags = vi.hoisted(() => ({ unified: true }));
vi.mock("../../../config/release-channel", async (original) => ({
  ...(await original<typeof import("../../../config/release-channel")>()),
  isFeatureEnabled: (feature: string) =>
    feature === "unified-workspaces" ? flags.unified : true,
}));

import { organizationDisplayName, organizationManagement } from "../organization-switcher";
import { PERSONAL_ORGANIZATION } from "../personal-organization";
import { normalizeOrganizationSummary } from "../organization-summary";
import { defaultOrganizationRow, teamOrganizationRow } from "../../../harnesses/default-organization-fixture";

beforeEach(() => {
  flags.unified = true;
});

describe("the Personal entry's name", () => {
  it("is the person's home, never Local, with unified-workspaces", () => {
    expect(organizationDisplayName(PERSONAL_ORGANIZATION, "Arun Kumar")).toBe("Arun Kumar");
    expect(organizationDisplayName(PERSONAL_ORGANIZATION, "  ")).toBe("Personal");
    expect(organizationDisplayName(PERSONAL_ORGANIZATION)).toBe("Personal");
    expect(PERSONAL_ORGANIZATION.id).toBe("local-personal");
  });

  it("shows a default organization's own name, which its owner can change", () => {
    const own = { id: "d3fa0170-0000-4000-8000-000000000001", isPersonal: true, name: "Arun's studio" };
    expect(organizationDisplayName(own, "Arun Kumar")).toBe("Arun's studio");
    expect(organizationDisplayName({ ...own, name: " " }, "Arun Kumar")).toBe("Arun Kumar");
  });

  it("stays Local without it, and organizations keep their names", () => {
    flags.unified = false;
    expect(organizationDisplayName(PERSONAL_ORGANIZATION, "Arun Kumar")).toBe("Local");
    expect(organizationDisplayName({ id: "org_1", isPersonal: false, name: "Withso" }, "Arun Kumar")).toBe("Withso");
  });
});

describe("where Manage leads", () => {
  it("manages a default organization as an organization, in Settings while it takes no invitations", () => {
    expect(organizationManagement(normalizeOrganizationSummary(defaultOrganizationRow()))).toBe("settings");
    // A control plane before invitation availability refused the default organization's too.
    expect(organizationManagement(normalizeOrganizationSummary(defaultOrganizationRow({ olderServer: true })))).toBe("settings");
  });

  it("keeps organizations on the web dashboard and the device entry on the account", () => {
    expect(organizationManagement(normalizeOrganizationSummary(teamOrganizationRow()))).toBe("web");
    expect(organizationManagement(normalizeOrganizationSummary(teamOrganizationRow({ olderServer: true })))).toBe("web");
    expect(organizationManagement(PERSONAL_ORGANIZATION)).toBe("account");
    expect(organizationManagement(null)).toBe("account");
  });
});
