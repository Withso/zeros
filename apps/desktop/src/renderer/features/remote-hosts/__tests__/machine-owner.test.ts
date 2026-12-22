import { beforeEach, expect, it, vi } from "vitest";
import type { Me } from "../../team/control-plane";

const flags = vi.hoisted(() => ({ unified: true }));
vi.mock("../../team/control-plane", () => ({
  CONTROL_PLANE_URL: "https://api.example.test", ControlPlaneError: class ControlPlaneError extends Error {}, controlPlane: { me: vi.fn() },
}));
vi.mock("../../team/team-sync", () => ({ requestTeamResync: vi.fn() }));
vi.mock("../../../config/release-channel", async original => ({
  ...await original<typeof import("../../../config/release-channel")>(),
  isFeatureEnabled: (feature: string) => feature !== "unified-workspaces" || flags.unified,
}));
const storage = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => void storage.set(key, value),
  removeItem: (key: string) => void storage.delete(key), clear: () => storage.clear(), key: () => null, length: 0,
});

const { acceptOrganizationSnapshot, clearTeamStore } = await import("../../team/team-store");
const { setActiveOrganizationSelection } = await import("../../team/active-team");
const { normalizeOrganizationSummary } = await import("../../team/organization-summary");
const { PERSONAL_ORGANIZATION_ID } = await import("../../team/personal-organization");
const { machineShownHere } = await import("../machine-owner");

const OWN = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", TEAM = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
function signedIn(): Me {
  const organizations = [
    { id: OWN, slug: "personal-ada", name: "Ada", role: "owner" as const, isPersonal: true, isDefault: true, defaultTeamId: null,
      workspaceCapabilities: { local: true, cloud: true }, teamCapabilities: { multiple: false, canCreate: false } },
    { id: TEAM, slug: "acme", name: "Acme", role: "member" as const, isPersonal: false, isDefault: false, defaultTeamId: null,
      workspaceCapabilities: { local: false, cloud: true }, teamCapabilities: { multiple: false, canCreate: false } },
  ].map(normalizeOrganizationSummary);
  return { user: { id: "ada", email: "ada@example.test", displayName: null, staffRole: null }, organizations, teams: organizations };
}
const shown = () => [null, OWN, TEAM, undefined].map(owner => machineShownHere(owner));

beforeEach(() => {
  storage.clear();
  flags.unified = true;
  clearTeamStore({ resetSelection: true });
  setActiveOrganizationSelection(PERSONAL_ORGANIZATION_ID, true);
});

it("shows a personal computer's work under Personal, though that is an organization with an id", () => {
  expect(shown()).toEqual([true, false, false, false]);
  acceptOrganizationSnapshot(signedIn());
  expect(shown()).toEqual([true, true, false, false]);
  setActiveOrganizationSelection(TEAM, false);
  expect(shown()).toEqual([false, false, true, false]);
});

it("doesn't take someone else's Personal for one's own", () => {
  const me = signedIn(), rows = me.organizations!.map(row => row.id === TEAM ? { ...row, isPersonal: true } : row);
  acceptOrganizationSnapshot({ ...me, organizations: rows, teams: rows });
  setActiveOrganizationSelection(TEAM, false);
  expect(shown()).toEqual([false, false, true, false]);
});

it("does the same where Personal is only this device's", () => {
  flags.unified = false;
  acceptOrganizationSnapshot(signedIn());
  expect(shown()).toEqual([true, false, false, false]);
  setActiveOrganizationSelection(TEAM, false);
  expect(shown()).toEqual([false, false, true, false]);
});
