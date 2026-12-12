// The account's default organization, selected directly through the real team
// store (unified-workspaces): one organization model with its own cloud,
// device-owned Local rows under every organization, gone at once on sign-out
// or another account, and exactly the device entry without the flag.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Me, OrganizationSummary } from "../control-plane";

const flags = vi.hoisted(() => ({ unified: true, cloud: true }));
vi.mock("../control-plane", () => ({
  CONTROL_PLANE_URL: "https://api.example.test",
  ControlPlaneError: class ControlPlaneError extends Error {},
  controlPlane: { me: vi.fn() },
}));
vi.mock("../team-sync", () => ({ requestTeamResync: vi.fn() }));
vi.mock("../../../config/release-channel", async (original) => ({
  ...(await original<typeof import("../../../config/release-channel")>()),
  isFeatureEnabled: (feature: string) => feature === "unified-workspaces"
    ? flags.unified
    : feature === "cloud-workspaces"
      ? flags.cloud
      : true,
}));

const storage = new Map<string, string>();
(globalThis as typeof globalThis & { localStorage: Storage }).localStorage = {
  getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => void storage.set(key, value),
  removeItem: (key) => void storage.delete(key), clear: () => storage.clear(),
  key: (index) => [...storage.keys()][index] ?? null, get length() { return storage.size; },
};

const { acceptOrganizationSnapshot, clearTeamStore, getActiveCloudOrganizationIdSnapshot, getActiveOrganizationSnapshot, getActiveOrganizationIdSnapshot, getTeamStoreState, refreshTeams } =
  await import("../team-store");
const { controlPlane } = await import("../control-plane");
const { getActiveTeamId, setActiveOrganizationSelection } = await import("../active-team");
const {
  filterProjectsForOrganization,
  filterRowsForOrganization,
  canCreateWorkspaceIn,
  cloudCreateSeatReason,
  cloudWorkspacesVisibleForOrganization,
  archivedWorkspaceListCompleteForOrganization,
  localWorkspaceOwner,
  personalCloudApplicabilityState,
} = await import("../organization-capabilities");
const { cloudOrganizationFor } = await import("../cloud-owner");
const { normalizeOrganizationSummary } = await import("../organization-summary");
const { PERSONAL_ORGANIZATION_ID } = await import("../personal-organization");

const A_PERSONAL = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", B_PERSONAL = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ORG = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
function account(user: string, personal: string, seat?: "pro" | "free", offered = true): Me {
  const rows = [
    { id: personal, slug: `personal-${user}`, name: user, role: "owner" as const, isPersonal: true, isDefault: true, defaultTeamId: null,
      workspaceCapabilities: { local: true, cloud: offered }, teamCapabilities: { multiple: false, canCreate: false }, ...(seat ? { seat } : {}) },
    { id: ORG, slug: "acme", name: "Acme", role: "member" as const, isPersonal: false, isDefault: false, defaultTeamId: null,
      workspaceCapabilities: { local: false, cloud: true }, teamCapabilities: { multiple: false, canCreate: false }, seat: "pro" as const },
  ];
  const organizations = rows.map(normalizeOrganizationSummary);
  return { user: { id: user, email: `${user}@example.test`, displayName: null, staffRole: null }, organizations, teams: organizations };
}
const cloudRow = (organizationId: string) => ({ path: `cloud://${organizationId}/dddddddd-dddd-4ddd-8ddd-dddddddddddd`, organizationId, placement: "cloud" as const });
const localRow = { path: "/Users/ada/project", organizationId: null, placement: "local" as const };
const legacyLocalRow = (organizationId: string) => ({ path: `/Users/ada/legacy-${organizationId.slice(0, 4)}`, organizationId, placement: "local" as const });
const project = (organizationId: string) => ({ repoRoot: `cloud://${organizationId}/dddddddd-dddd-4ddd-8ddd-dddddddddddd` });
const rows = () => [localRow, cloudRow(A_PERSONAL), cloudRow(B_PERSONAL), cloudRow(ORG)];
const active = () => getActiveOrganizationSnapshot() as OrganizationSummary;

beforeEach(() => {
  storage.clear();
  flags.unified = true;
  flags.cloud = true;
  clearTeamStore({ resetSelection: true });
  setActiveOrganizationSelection(PERSONAL_ORGANIZATION_ID, true);
});

describe("the default organization, selected directly", () => {
  it("replaces the device selection with the organization's own id and owns its cloud", () => {
    acceptOrganizationSnapshot(account("ada", A_PERSONAL, "pro"));
    expect(getActiveTeamId()).toBe(A_PERSONAL);
    expect(active()).toMatchObject({ id: A_PERSONAL, name: "ada", role: "owner", isPersonal: true, seat: "pro" });
    expect(getActiveOrganizationIdSnapshot()).toBe(A_PERSONAL);
    expect(getActiveCloudOrganizationIdSnapshot()).toBe(A_PERSONAL);
    expect(filterRowsForOrganization(rows(), active()).map(row => row.path)).toEqual([localRow.path, cloudRow(A_PERSONAL).path]);
    expect(cloudWorkspacesVisibleForOrganization(active())).toBe(true);
    expect(archivedWorkspaceListCompleteForOrganization(true, false, active())).toBe(false);
    expect(filterProjectsForOrganization([project(A_PERSONAL), project(B_PERSONAL), project(ORG)], active()).map(row => row.repoRoot))
      .toEqual([project(A_PERSONAL).repoRoot]);
    expect(canCreateWorkspaceIn(active(), "cloud")).toBe(true);
    expect(canCreateWorkspaceIn(active(), "local")).toBe(true);
    // New Local work stays device-owned whichever organization is selected.
    expect(localWorkspaceOwner(active(), getActiveOrganizationIdSnapshot())).toEqual({ organizationId: null, placement: "local" });
    expect(getActiveOrganizationSnapshot()).toBe(active());
  });

  it("shows device-owned Local rows, null-owned and earlier default ids, under every organization", () => {
    acceptOrganizationSnapshot(account("ada", A_PERSONAL, "pro"));
    const local = [localRow, legacyLocalRow(A_PERSONAL), legacyLocalRow(ORG)];
    expect(filterRowsForOrganization(local, active()).map(row => row.path)).toEqual([localRow.path, legacyLocalRow(A_PERSONAL).path]);
    setActiveOrganizationSelection(ORG, false);
    expect(filterRowsForOrganization(local, active()).map(row => row.path)).toEqual(local.map(row => row.path));
    setActiveOrganizationSelection(A_PERSONAL, true);
    expect(getActiveOrganizationIdSnapshot()).toBe(A_PERSONAL);
    expect(filterRowsForOrganization(local, active()).map(row => row.path)).toEqual([localRow.path, legacyLocalRow(A_PERSONAL).path]);
  });

  it("withholds Archive emptiness while the device entry stands in for a pending account", () => {
    const standIn = getActiveOrganizationSnapshot();
    expect(getTeamStoreState().me).toBeNull();
    expect(standIn?.id).toBe(PERSONAL_ORGANIZATION_ID);
    const pending = personalCloudApplicabilityState({ unifiedWorkspacesEnabled: true, cloudWorkspacesEnabled: true,
      localDevelopment: false, authStatus: "authenticated", accountStatus: getTeamStoreState().status,
      accountSnapshotConfirmed: getTeamStoreState().me !== null });
    expect(pending).toBe("pending");
    expect(archivedWorkspaceListCompleteForOrganization(true, true, standIn, pending)).toBe(false);

    acceptOrganizationSnapshot(account("ada", A_PERSONAL, undefined, false));
    const localOnly = getActiveOrganizationSnapshot();
    expect(localOnly?.id).toBe(A_PERSONAL);
    expect(cloudOrganizationFor(localOnly)).toBeNull();
    const confirmed = personalCloudApplicabilityState({ unifiedWorkspacesEnabled: true, cloudWorkspacesEnabled: true,
      localDevelopment: false, authStatus: "authenticated", accountStatus: getTeamStoreState().status,
      accountSnapshotConfirmed: getTeamStoreState().me !== null });
    expect(confirmed).toBe("confirmed");
    expect(archivedWorkspaceListCompleteForOrganization(true, false, localOnly, confirmed)).toBe(true);

    acceptOrganizationSnapshot(account("ada", A_PERSONAL, "pro"));
    const withCloud = getActiveOrganizationSnapshot();
    expect(cloudOrganizationFor(withCloud)?.id).toBe(A_PERSONAL);
    expect(archivedWorkspaceListCompleteForOrganization(true, false, withCloud, confirmed)).toBe(false);
    expect(archivedWorkspaceListCompleteForOrganization(true, true, withCloud, confirmed)).toBe(true);
  });

  it("surfaces failed initial account applicability as retryable instead of absence", async () => {
    vi.mocked(controlPlane.me).mockRejectedValueOnce(new Error("offline"));
    await refreshTeams();
    expect(getTeamStoreState().status).toBe("error");
    const failed = personalCloudApplicabilityState({ unifiedWorkspacesEnabled: true, cloudWorkspacesEnabled: true,
      localDevelopment: false, authStatus: "authenticated", accountStatus: getTeamStoreState().status,
      accountSnapshotConfirmed: getTeamStoreState().me !== null });
    expect(failed).toBe("error");
    expect(archivedWorkspaceListCompleteForOrganization(true, true, getActiveOrganizationSnapshot(), failed)).toBe(false);

    vi.mocked(controlPlane.me).mockResolvedValueOnce(account("ada", A_PERSONAL, "pro"));
    await refreshTeams();
    expect(getTeamStoreState().status).toBe("ready");
    expect(getActiveOrganizationIdSnapshot()).toBe(A_PERSONAL);
  });

  it("waits for Cloud while an unresolved owner filter can expose Cloud rows", () => {
    expect(filterRowsForOrganization(rows(), null)).toEqual(rows());
    expect(cloudWorkspacesVisibleForOrganization(null)).toBe(true);
    expect(archivedWorkspaceListCompleteForOrganization(true, false, null)).toBe(false);
  });

  it("lists the rows without Pro but refuses Create with the one free-seat sentence", () => {
    acceptOrganizationSnapshot(account("ada", A_PERSONAL, "free"));
    expect(filterRowsForOrganization(rows(), active()).map(row => row.path)).toContain(cloudRow(A_PERSONAL).path);
    expect(canCreateWorkspaceIn(active(), "cloud")).toBe(false);
    expect(cloudCreateSeatReason(cloudOrganizationFor(active()))).toBe("Creating a cloud workspace requires Pro.");
  });

  it("is gone at once on sign-out and never follows into another account", () => {
    acceptOrganizationSnapshot(account("ada", A_PERSONAL, "pro"));
    expect(getActiveCloudOrganizationIdSnapshot()).toBe(A_PERSONAL);
    clearTeamStore({ resetSelection: true });
    expect(getActiveTeamId()).toBeNull();
    expect(active().id).toBe(PERSONAL_ORGANIZATION_ID);
    expect(getActiveOrganizationIdSnapshot()).toBeNull();
    expect(getActiveCloudOrganizationIdSnapshot()).toBeNull();
    expect(filterRowsForOrganization(rows(), active()).map(row => row.path)).toEqual([localRow.path]);
    // Another account on the same Mac: its own default organization only, though A's id is now known on this device.
    acceptOrganizationSnapshot(account("bo", B_PERSONAL, "pro"));
    expect(getActiveTeamId()).toBe(B_PERSONAL);
    expect(getActiveCloudOrganizationIdSnapshot()).toBe(B_PERSONAL);
    expect(filterRowsForOrganization(rows(), active()).map(row => row.path)).toEqual([localRow.path, cloudRow(B_PERSONAL).path]);
    expect(filterProjectsForOrganization([project(A_PERSONAL)], active())).toEqual([]);
  });

  it("is exactly the device entry without unified-workspaces", () => {
    flags.unified = false;
    acceptOrganizationSnapshot(account("ada", A_PERSONAL, "pro"));
    expect(active().id).toBe(PERSONAL_ORGANIZATION_ID);
    expect(getActiveTeamId()).toBe(PERSONAL_ORGANIZATION_ID);
    expect(getActiveOrganizationIdSnapshot()).toBeNull();
    expect(getActiveCloudOrganizationIdSnapshot()).toBeNull();
    expect(cloudWorkspacesVisibleForOrganization(active())).toBe(false);
    expect(archivedWorkspaceListCompleteForOrganization(true, false, active())).toBe(true);
    expect(filterRowsForOrganization(rows(), active()).map(row => row.path)).toEqual([localRow.path]);
    expect(canCreateWorkspaceIn(active(), "cloud")).toBe(false);
  });

  it("has no cloud while its row offers none", () => {
    acceptOrganizationSnapshot(account("ada", A_PERSONAL, undefined, false));
    expect(active().id).toBe(A_PERSONAL);
    expect(getActiveCloudOrganizationIdSnapshot()).toBeNull();
    expect(cloudWorkspacesVisibleForOrganization(active())).toBe(false);
    expect(archivedWorkspaceListCompleteForOrganization(true, false, active())).toBe(true);
    expect(filterRowsForOrganization(rows(), active()).map(row => row.path)).toEqual([localRow.path]);
    expect(canCreateWorkspaceIn(active(), "cloud")).toBe(false);
  });

  it("keeps a confirmed-empty Local archive authoritative when Cloud is disabled", () => {
    acceptOrganizationSnapshot(account("ada", A_PERSONAL, "pro"));
    flags.cloud = false;

    expect(cloudWorkspacesVisibleForOrganization(active())).toBe(false);
    expect(archivedWorkspaceListCompleteForOrganization(true, false, active())).toBe(true);
    expect(filterRowsForOrganization(rows(), active()).map(row => row.path)).toEqual([localRow.path]);
  });

  it("is exactly as before signed out", () => {
    expect(getActiveCloudOrganizationIdSnapshot()).toBeNull();
    expect(filterRowsForOrganization(rows(), active()).map(row => row.path)).toEqual([localRow.path]);
    expect(canCreateWorkspaceIn(active(), "cloud")).toBe(false);
  });

  it("never shows the default organization's cloud under another organization", () => {
    acceptOrganizationSnapshot(account("ada", A_PERSONAL, "pro"));
    setActiveOrganizationSelection(ORG, false);
    expect(getActiveCloudOrganizationIdSnapshot()).toBe(ORG);
    const shown = filterRowsForOrganization(rows(), active()).map(row => row.path);
    expect(shown).toContain(cloudRow(ORG).path);
    expect(shown).not.toContain(cloudRow(A_PERSONAL).path);
    expect(filterProjectsForOrganization([project(A_PERSONAL), project(ORG)], active()).map(row => row.repoRoot)).toEqual([project(ORG).repoRoot]);
  });
});
