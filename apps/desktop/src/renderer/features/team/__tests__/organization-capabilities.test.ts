import { describe, expect, it, vi } from "vitest";
// These cases cover today's owners; organization-capabilities-unified.test.ts covers unified-workspaces.
vi.mock("../../../config/release-channel", async (original) => ({
  ...(await original<typeof import("../../../config/release-channel")>()),
  isFeatureEnabled: (feature: string) => feature !== "unified-workspaces",
}));
import {
  archivedWorkspaceListCompleteForOrganization,
  personalCloudApplicabilityState,
  canCreateWorkspaceIn,
  cloudWorkspacesVisibleForOrganization,
  cloudCreateSeatReason,
  filterRowsForOrganization,
  filterProjectsForOrganization,
  localWorkspacesVisibleForOrganization,
  localWorkspaceOwner,
} from "../organization-capabilities";
import type { OrganizationSummary } from "../control-plane";

function organization(
  overrides: Partial<OrganizationSummary> = {},
): OrganizationSummary {
  return {
    id: "org_1",
    slug: "acme",
    name: "Acme",
    logo: null,
    role: "owner",
    isPersonal: false,
    defaultTeamId: "team_1",
    workspaceCapabilities: { local: true, cloud: true },
    teamCapabilities: { multiple: false, canCreate: false },
    ...overrides,
  };
}

/** The device entry: what Personal is without unified-workspaces. */
function device(): OrganizationSummary {
  return organization({ id: "local-personal", isPersonal: true, workspaceCapabilities: { local: true, cloud: false } });
}

describe("organization workspace capabilities", () => {
  it("requires the selected organization's Cloud source before declaring its archive list empty", () => {
    const owner = organization();

    expect(cloudWorkspacesVisibleForOrganization(owner)).toBe(true);
    expect(localWorkspacesVisibleForOrganization(owner)).toBe(true);
    expect(archivedWorkspaceListCompleteForOrganization(false, true, owner)).toBe(false);
    expect(archivedWorkspaceListCompleteForOrganization(false, false, owner)).toBe(false);
    expect(archivedWorkspaceListCompleteForOrganization(true, false, owner)).toBe(false);
    expect(archivedWorkspaceListCompleteForOrganization(true, true, owner)).toBe(true);
  });

  it("does not wait for Personal Cloud when unified workspaces are disabled", () => {
    const personal = device();
    const applicability = personalCloudApplicabilityState({
      unifiedWorkspacesEnabled: false,
      cloudWorkspacesEnabled: true,
      localDevelopment: false,
      authStatus: "authenticated",
      accountStatus: "idle",
      accountSnapshotConfirmed: false,
    });

    expect(applicability).toBe("not-applicable");
    expect(archivedWorkspaceListCompleteForOrganization(true, false, personal, applicability)).toBe(true);
  });

  it.each([
    ["Local development", { localDevelopment: true }, "not-applicable"],
    ["Cloud workspaces disabled", { cloudWorkspacesEnabled: false }, "not-applicable"],
    ["signed out", { authStatus: "unauthenticated" }, "not-applicable"],
    ["auth startup", { authStatus: "loading" }, "pending"],
    ["initial account read", { accountStatus: "idle" }, "pending"],
    ["account read failure", { accountStatus: "error" }, "error"],
    ["confirmed account with Cloud", { accountStatus: "ready", accountSnapshotConfirmed: true }, "confirmed"],
  ] as const)("resolves Personal Cloud applicability for %s", (_name, overrides, expected) => {
    expect(personalCloudApplicabilityState({
      unifiedWorkspacesEnabled: true,
      cloudWorkspacesEnabled: true,
      localDevelopment: false,
      authStatus: "authenticated",
      accountStatus: "loading",
      accountSnapshotConfirmed: false,
      ...overrides,
    })).toBe(expected);
  });

  it.each([
    ["Local development", { localDevelopment: true }],
    ["signed out", { authStatus: "unauthenticated" }],
    ["an unconfigured Control Plane", { controlPlaneAvailable: false }],
  ] as const)("does not wait for a cached Personal Cloud owner in %s", (_name, overrides) => {
    const personal = device();
    const applicability = personalCloudApplicabilityState({
      unifiedWorkspacesEnabled: true,
      cloudWorkspacesEnabled: true,
      localDevelopment: false,
      authStatus: "authenticated",
      accountStatus: "loading",
      accountSnapshotConfirmed: false,
      ...overrides,
    });

    expect(applicability).toBe("not-applicable");
    expect(archivedWorkspaceListCompleteForOrganization(true, false, personal, applicability)).toBe(true);
  });

  it("keeps pending and failed Personal applicability incomplete, but respects confirmed and unavailable modes", () => {
    const personal = device();
    const pending = personalCloudApplicabilityState({
      unifiedWorkspacesEnabled: true,
      cloudWorkspacesEnabled: true,
      localDevelopment: false,
      authStatus: "authenticated",
      accountStatus: "loading",
      accountSnapshotConfirmed: false,
    });
    const failed = personalCloudApplicabilityState({
      unifiedWorkspacesEnabled: true,
      cloudWorkspacesEnabled: true,
      localDevelopment: false,
      authStatus: "authenticated",
      accountStatus: "error",
      accountSnapshotConfirmed: false,
    });
    // A default organization whose row offers cloud.
    const cloudOwner = organization({ id: "personal-cloud", isPersonal: true });

    expect(archivedWorkspaceListCompleteForOrganization(true, true, personal, pending)).toBe(false);
    expect(archivedWorkspaceListCompleteForOrganization(true, true, personal, failed)).toBe(false);
    expect(archivedWorkspaceListCompleteForOrganization(true, false, personal, "not-applicable")).toBe(true);
    expect(archivedWorkspaceListCompleteForOrganization(true, false, cloudOwner, "confirmed")).toBe(false);
    expect(archivedWorkspaceListCompleteForOrganization(true, true, cloudOwner, "confirmed")).toBe(true);
  });

  it("requires Local confirmation when a non-legacy owner can see historical Local archives", () => {
    const owner = organization();
    const historicalLocal = {
      id: "historical-local",
      organizationId: owner.id,
      placement: "local" as const,
    };

    expect(filterRowsForOrganization([historicalLocal], owner)).toEqual([historicalLocal]);
    expect(localWorkspacesVisibleForOrganization(owner)).toBe(true);
    expect(archivedWorkspaceListCompleteForOrganization(false, true, owner)).toBe(false);
  });

  it("requires Local confirmation for owners whose visible archives include Local rows", () => {
    const legacyOwner = organization({ legacyFlat: true });

    expect(localWorkspacesVisibleForOrganization(null)).toBe(true);
    expect(archivedWorkspaceListCompleteForOrganization(false, true, null)).toBe(false);
    expect(localWorkspacesVisibleForOrganization(legacyOwner)).toBe(true);
    expect(archivedWorkspaceListCompleteForOrganization(false, true, legacyOwner)).toBe(false);
  });

  it("keeps cloud repositories out of Local and local paths out of organizations, including membership refresh", () => {
    const orgId = "11111111-1111-4111-8111-111111111111";
    const cloud = {repoRoot:`cloud://${orgId}/22222222-2222-4222-8222-222222222222`};
    const local = {repoRoot:"/local/project"};
    const other = {repoRoot:"cloud://33333333-3333-4333-8333-333333333333/44444444-4444-4444-8444-444444444444"};
    const malformed = {repoRoot:"cloud://invalid"};
    const rows = [local,cloud,other,malformed];
    expect(filterProjectsForOrganization(rows,null)).toEqual([local]);
    expect(filterProjectsForOrganization(rows,device())).toEqual([local]);
    expect(filterProjectsForOrganization(rows,organization({id:orgId}))).toEqual([cloud]);
    expect(filterProjectsForOrganization(rows,null,orgId)).toEqual([cloud]);
    const locals=[local];expect(filterProjectsForOrganization(locals,null)).toBe(locals);
    const clouds=[cloud];expect(filterProjectsForOrganization(clouds,organization({id:orgId}))).toBe(clouds);
  });
  it("allows local workspaces only in Personal, including signed-out use", () => {
    expect(canCreateWorkspaceIn(null, "local")).toBe(true);
    expect(
      canCreateWorkspaceIn(
        organization({
          isPersonal: true,
          workspaceCapabilities: { local: true, cloud: false },
        }),
        "local",
      ),
    ).toBe(true);
    expect(canCreateWorkspaceIn(organization(), "local")).toBe(false);
  });

  it("creates in cloud only with Pro, explaining a free seat and Hold", () => {
    expect(canCreateWorkspaceIn(organization({ seat: "pro" }), "cloud")).toBe(true);
    // An older control plane sends no seat; the server still enforces Pro.
    expect(canCreateWorkspaceIn(organization(), "cloud")).toBe(true);
    expect(cloudCreateSeatReason(organization())).toBeNull();
    expect(canCreateWorkspaceIn(organization({ seat: "free" }), "cloud")).toBe(false);
    expect(cloudCreateSeatReason(organization({ seat: "free" }))).toBe("Creating a cloud workspace requires Pro.");
    expect(canCreateWorkspaceIn(organization({ seat: "hold" }), "cloud")).toBe(false);
    expect(cloudCreateSeatReason(organization({ seat: "hold" }))).toMatch(/^You're on Hold/);
  });

  it("never allows Personal to create a cloud workspace", () => {
    expect(
      canCreateWorkspaceIn(
        organization({
          isPersonal: true,
          workspaceCapabilities: { local: true, cloud: false },
        }),
        "cloud",
      ),
    ).toBe(false);
  });

  it("requires the collaborative organization's server capability for cloud", () => {
    expect(canCreateWorkspaceIn(organization(), "cloud")).toBe(true);
    expect(
      canCreateWorkspaceIn(
        organization({
          workspaceCapabilities: { local: true, cloud: false },
        }),
        "cloud",
      ),
    ).toBe(false);
    expect(canCreateWorkspaceIn(null, "cloud")).toBe(false);
  });

  it("rejects organization local creation even while membership revalidates", () => {
    expect(() => localWorkspaceOwner(organization())).toThrow(/cloud/i);
    expect(localWorkspaceOwner(null)).toEqual({
      organizationId: null,
      placement: "local",
    });
    expect(() => localWorkspaceOwner(null, "org_confirmed")).toThrow(/cloud/i);
  });

  it("never stamps Personal workspaces with a signed-in account's organization", () => {
    for (const id of ["personal_account_a", "personal_account_b"]) {
      expect(
        localWorkspaceOwner(organization({ id, isPersonal: true })),
      ).toEqual({
        organizationId: null,
        placement: "local",
      });
    }
  });

  it("never treats the device Personal selection as a cloud organization id", () => {
    expect(localWorkspaceOwner(null, "local-personal")).toEqual({
      organizationId: null,
      placement: "local",
    });
  });

  it("never exposes cloud rows in Personal, even with malformed legacy ownership", () => {
    const personal = organization({ id: "personal_1", isPersonal: true });
    const rows = [
      { id: "local", organizationId: null, placement: "local" as const },
      { id: "cloud-null", organizationId: null, placement: "cloud" as const },
      {
        id: "cloud-personal",
        organizationId: personal.id,
        placement: "cloud" as const,
      },
    ];
    expect(
      filterRowsForOrganization(rows, personal).map((row) => row.id),
    ).toEqual(["local"]);
  });

  it("treats legacy unowned rows as Personal and accepts explicit Personal ownership", () => {
    const personal = organization({
      id: "personal_1",
      slug: "personal-user",
      name: "Personal",
      isPersonal: true,
      workspaceCapabilities: { local: true, cloud: false },
    });
    const rows = [
      { id: "legacy" },
      { id: "personal", organizationId: "personal_1" },
      { id: "acme", organizationId: "org_1" },
    ];

    expect(
      filterRowsForOrganization(rows, personal).map((row) => row.id),
    ).toEqual(["legacy", "personal"]);
  });

  it("matches collaborative organization rows by exact owner", () => {
    const rows = [
      { id: "legacy" },
      { id: "acme", organizationId: "org_1" },
      { id: "other", organizationId: "org_2" },
    ];

    expect(
      filterRowsForOrganization(rows, organization()).map((row) => row.id),
    ).toEqual(["acme"]);
  });

  it("keeps pre-ownership local rows visible under a legacy flat Team", () => {
    const rows = [
      { id: "legacy" },
      { id: "flat-team", organizationId: "legacy_team_1" },
      { id: "other", organizationId: "org_2" },
    ];

    expect(
      filterRowsForOrganization(
        rows,
        organization({ id: "legacy_team_1", legacyFlat: true }),
      ).map((row) => row.id),
    ).toEqual(["legacy", "flat-team"]);
  });

  it("fails open before organization state is available and preserves stable arrays", () => {
    const rows = [{ id: "legacy" }, { id: "acme", organizationId: "org_1" }];

    expect(filterRowsForOrganization(rows, null)).toBe(rows);
    expect(filterRowsForOrganization(rows, organization())).not.toBe(rows);
    const allAcme = [{ id: "acme", organizationId: "org_1" }];
    expect(filterRowsForOrganization(allAcme, organization())).toBe(allAcme);
  });
});
