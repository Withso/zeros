// Selections the device entry kept are copied once to the account's default
// organization when unified-workspaces selects it directly. One case per
// persisted key; the device keys stay readable for signed-out and stable use.
import { beforeEach, describe, expect, it, vi } from "vitest";

const flags = vi.hoisted(() => ({ unified: true }));
vi.mock("../control-plane", async (original) => ({
  ...(await original<typeof import("../control-plane")>()),
  CONTROL_PLANE_URL: "https://api.example.test",
}));
vi.mock("../team-sync", () => ({ requestTeamResync: vi.fn() }));
vi.mock("../../../config/release-channel", async (original) => ({
  ...(await original<typeof import("../../../config/release-channel")>()),
  isFeatureEnabled: (feature: string) => feature === "unified-workspaces" ? flags.unified : true,
}));

const storage = new Map<string, string>();
(globalThis as typeof globalThis & { localStorage: Storage }).localStorage = {
  getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => void storage.set(key, value),
  removeItem: (key) => void storage.delete(key), clear: () => storage.clear(),
  key: (index) => [...storage.keys()][index] ?? null, get length() { return storage.size; },
};

const { acceptOrganizationSnapshot, clearTeamStore, getActiveOrganizationIdSnapshot } = await import("../team-store");
const { getActiveTeamId, setActiveOrganizationSelection } = await import("../active-team");
const { getSetting, setSetting } = await import("../../../platform/settings");
const { readScopedSettingsSelection, settingsOwnerKey } = await import("../../settings/settings-scope");
const { OPEN_CODE_MODEL_SELECTION_PREFIX } = await import("../../agent/opencode-model-selection-storage");
const sidebar = await import("../../../state/sidebar-list-preferences");
const accountModels = await import("../../agent/account-model-cache");
const destinations = await import("../../../state/organization-destination-cache");
const { SHELL_TABS_STORAGE_PREFIX } = await import("../../../shell/shell-tabs-storage");
const { agentModelOwner, PERSONAL_ORGANIZATION_ID } = await import("../personal-organization");
const { accountSnapshot, DEFAULT_ORGANIZATION_ID, defaultOrganizationRow, TEAM_ORGANIZATION_ID, teamOrganizationRow } =
  await import("../../../harnesses/default-organization-fixture");

const USER = "user-default-org";
const account = () => accountSnapshot([defaultOrganizationRow(), teamOrganizationRow()], USER);
const orgSettingsOwner = settingsOwnerKey(USER, DEFAULT_ORGANIZATION_ID);
const orgSidebarOwner = sidebar.sidebarRepositoryFilterOwner(USER, DEFAULT_ORGANIZATION_ID);
const models = { models: [{ value: "gemini-pro", label: "Gemini Pro" }] };

function seedDeviceSelections() {
  setSetting("settings:active-section", "user:git");
  setSetting("providers:active-tab", "codex");
  storage.set(`${OPEN_CODE_MODEL_SELECTION_PREFIX}local`, JSON.stringify({ ids: ["opencode/a"], models: [] }));
  sidebar.setSidebarRepositoryIds("local", ["repo-1", "repo-2"]);
  sidebar.setSidebarHiddenPlacements("local", ["cloud"]);
  accountModels.saveAccountModels("antigravity", "personal", models);
  destinations.rememberOrganizationDestination(PERSONAL_ORGANIZATION_ID, "/Users/ada/project", null);
  storage.set(`${SHELL_TABS_STORAGE_PREFIX}${PERSONAL_ORGANIZATION_ID}`, "device-strip");
}

function seedHistory({ userId, personalId }: { userId: string; personalId: string }) {
  setSetting("organization:membership-history-v1", {
    version: 1,
    accounts: [{ userId, personalId, organizationIds: [personalId], retiredOrganizationIds: [], updatedAt: 1 }],
  });
}

beforeEach(() => {
  storage.clear();
  sidebar.resetSidebarListPreferencesForTests();
  accountModels.resetAccountModelsForTests();
  flags.unified = true;
  clearTeamStore({ resetSelection: true });
  setActiveOrganizationSelection(PERSONAL_ORGANIZATION_ID, true);
  seedDeviceSelections();
});

describe("adopting device selections for the default organization", () => {
  it("selects the default organization in place of the device key", () => {
    acceptOrganizationSnapshot(account());
    expect(getActiveTeamId()).toBe(DEFAULT_ORGANIZATION_ID);
    expect(getActiveOrganizationIdSnapshot()).toBe(DEFAULT_ORGANIZATION_ID);
  });

  it("copies the Settings section and provider tab", () => {
    acceptOrganizationSnapshot(account());
    expect(readScopedSettingsSelection(orgSettingsOwner, "section", "none")).toBe("user:git");
    expect(readScopedSettingsSelection(orgSettingsOwner, "provider", "none")).toBe("codex");
    expect(readScopedSettingsSelection("local", "section", "none")).toBe("user:git");
  });

  it("copies the OpenCode model selection", () => {
    acceptOrganizationSnapshot(account());
    expect(storage.get(`${OPEN_CODE_MODEL_SELECTION_PREFIX}${orgSettingsOwner}`)).toBe(JSON.stringify({ ids: ["opencode/a"], models: [] }));
    expect(storage.has(`${OPEN_CODE_MODEL_SELECTION_PREFIX}local`)).toBe(true);
  });

  it("copies the sidebar's repository filter and hidden placements", () => {
    acceptOrganizationSnapshot(account());
    expect(sidebar.sidebarRepositoryIds(orgSidebarOwner)).toEqual(["repo-1", "repo-2"]);
    expect(sidebar.sidebarHiddenPlacements(orgSidebarOwner)).toEqual(["cloud"]);
    expect(sidebar.sidebarRepositoryIds("local")).toEqual(["repo-1", "repo-2"]);
  });

  it("copies the agent model lists of the device model owner", () => {
    acceptOrganizationSnapshot(account());
    expect(agentModelOwner({ id: DEFAULT_ORGANIZATION_ID })).toBe(DEFAULT_ORGANIZATION_ID);
    expect(accountModels.getAccountModels("antigravity", DEFAULT_ORGANIZATION_ID)).toEqual(models);
    expect(accountModels.getAccountModels("antigravity", "personal")).toEqual(models);
  });

  it("copies the remembered destination and the shell tab strip", () => {
    acceptOrganizationSnapshot(account());
    expect(destinations.getOrganizationDestination(DEFAULT_ORGANIZATION_ID)).toMatchObject({ folder: "/Users/ada/project", owner: null });
    expect(storage.get(`${SHELL_TABS_STORAGE_PREFIX}${DEFAULT_ORGANIZATION_ID}`)).toBe("device-strip");
  });

  it("copies once: a later change under the organization is kept, a cleared one stays cleared", () => {
    acceptOrganizationSnapshot(account());
    sidebar.setSidebarRepositoryIds(orgSidebarOwner, []);
    accountModels.saveAccountModels("antigravity", DEFAULT_ORGANIZATION_ID, { models: [] });
    setActiveOrganizationSelection(PERSONAL_ORGANIZATION_ID, true);
    acceptOrganizationSnapshot(account());
    expect(sidebar.sidebarRepositoryIds(orgSidebarOwner)).toEqual([]);
    expect(accountModels.getAccountModels("antigravity", DEFAULT_ORGANIZATION_ID)).toEqual({ models: [] });
    expect(getActiveTeamId()).toBe(DEFAULT_ORGANIZATION_ID);
  });

  it("never overwrites what the organization already has", () => {
    const owner = settingsOwnerKey(USER, DEFAULT_ORGANIZATION_ID);
    setSetting("settings:organization-selections:v1", [{ owner, section: "user:models" }]);
    acceptOrganizationSnapshot(account());
    expect(readScopedSettingsSelection(owner, "section", "none")).toBe("user:models");
  });

  it("copies nothing to another organization", () => {
    acceptOrganizationSnapshot(account());
    expect(sidebar.sidebarRepositoryIds(sidebar.sidebarRepositoryFilterOwner(USER, TEAM_ORGANIZATION_ID))).toEqual([]);
    expect(accountModels.getAccountModels("antigravity", TEAM_ORGANIZATION_ID)).toBeNull();
  });

  it("changes nothing without unified-workspaces", () => {
    flags.unified = false;
    acceptOrganizationSnapshot(account());
    expect(getActiveTeamId()).toBe(PERSONAL_ORGANIZATION_ID);
    expect(getActiveOrganizationIdSnapshot()).toBeNull();
    expect(readScopedSettingsSelection(orgSettingsOwner, "section", "none")).toBe("none");
    expect(sidebar.sidebarRepositoryIds(orgSidebarOwner)).toEqual([]);
    expect(accountModels.getAccountModels("antigravity", DEFAULT_ORGANIZATION_ID)).toBeNull();
    expect(getSetting("organization:default-adoption-v1", null)).toBeNull();
  });

  it("keeps the device keys for the signed-out device entry", () => {
    acceptOrganizationSnapshot(account());
    clearTeamStore({ resetSelection: true });
    expect(getActiveOrganizationIdSnapshot()).toBeNull();
    expect(agentModelOwner(null)).toBe("personal");
    expect(readScopedSettingsSelection("local", "provider", "none")).toBe("codex");
    expect(sidebar.sidebarRepositoryIds(sidebar.sidebarRepositoryFilterOwner(USER, null))).toEqual(["repo-1", "repo-2"]);
  });

  it("never hands another account's tab strip to this account's default organization", () => {
    const otherDefault = "0d7e2c1a-9b8f-4e6d-a5c4-3b2a19f8e7d6";
    seedHistory({ userId: "someone-else", personalId: otherDefault });
    storage.set(`${SHELL_TABS_STORAGE_PREFIX}${otherDefault}`, "other-account-strip");
    setActiveOrganizationSelection(otherDefault, true);
    acceptOrganizationSnapshot(account());
    expect(storage.get(`${SHELL_TABS_STORAGE_PREFIX}${DEFAULT_ORGANIZATION_ID}`)).toBe("device-strip");
  });

  it("hands this account's own earlier default organization's tab strip forward", () => {
    const earlierDefault = "5c4b3a29-1807-4f6e-9d5c-4b3a2918f7e6";
    seedHistory({ userId: USER, personalId: earlierDefault });
    storage.set(`${SHELL_TABS_STORAGE_PREFIX}${earlierDefault}`, "earlier-default-strip");
    setActiveOrganizationSelection(earlierDefault, true);
    acceptOrganizationSnapshot(account());
    expect(storage.get(`${SHELL_TABS_STORAGE_PREFIX}${DEFAULT_ORGANIZATION_ID}`)).toBe("earlier-default-strip");
  });

  it("works for an older control plane that sends only isPersonal", () => {
    acceptOrganizationSnapshot(accountSnapshot([defaultOrganizationRow({ olderServer: true }), teamOrganizationRow({ olderServer: true })], USER));
    expect(getActiveTeamId()).toBe(DEFAULT_ORGANIZATION_ID);
    expect(sidebar.sidebarRepositoryIds(orgSidebarOwner)).toEqual(["repo-1", "repo-2"]);
  });
});
