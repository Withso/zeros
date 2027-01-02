// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { OrganizationSummary } from "../../team/control-plane";
import { getCloudReadyCopy, removeCloudProject, type CloudProjects } from "../../../platform/cloud-github-levels";
import { notifyCloudWorkspaceRefresh } from "../../../state/cloud-workspace-catalog";

const state = vi.hoisted(() => ({
  githubLevels: null as null | { solo: boolean },
  cloudProjects: undefined as CloudProjects | undefined,
  unified: true,
  staff: false,
  computers: undefined as true | undefined,
  paired: true,
  sharedDesktopApp: true,
  cloudRead: "ready",
  organization: null as OrganizationSummary | null,
  saved: new Map<string, string>(),
  writes: [] as Array<[string, string, string]>,
  projects: [] as Array<{ id: string; name: string; repoRoot?: string; originUrl?: string | null; addedAt?: number }>,
  cloudRepositories: [] as string[],
  cloudAccess: true,
  dispatch: vi.fn(),
  openUrl: vi.fn(async (_url: string) => {}),
}));
vi.mock("../../../platform/app", async (original) => ({
  ...(await original<typeof import("../../../platform/app")>()),
  shellOpenUrl: state.openUrl,
}));
vi.mock("../../../platform/cloud-github-levels", async (original) => ({
  ...(await original<typeof import("../../../platform/cloud-github-levels")>()),
  removeCloudProject: vi.fn(async () => {}),
  getCloudReadyCopy: vi.fn(async () => null),
}));
vi.mock("../../../state/cloud-workspace-catalog", async (original) => ({
  ...(await original<typeof import("../../../state/cloud-workspace-catalog")>()),
  notifyCloudWorkspaceRefresh: vi.fn(),
}));
vi.mock("../../../config/release-channel", async (original) => ({
  ...(await original<typeof import("../../../config/release-channel")>()),
  isFeatureEnabled: (feature: string) =>
    feature === "unified-workspaces" ? state.unified : true,
}));
vi.mock("../../team/team-store", async (original) => ({
  ...(await original<typeof import("../../team/team-store")>()),
  useActiveOrganization: () => state.organization,
  useTeams: () => ({ me: { user: { id: "member", staffRole: state.staff ? "developer" : null },
    capabilities: { createOrganization: false, remoteMachines: state.computers } } }),
  getActiveOrganizationIdSnapshot: () =>
    state.organization && !state.organization.isPersonal ? state.organization.id : null,
}));
vi.mock("../../team/cloud-workspace-account-access", () => ({
  hasCloudWorkspaceAccountAccess: () => state.cloudAccess,
}));
vi.mock("../../../state/use-organization-projects", () => ({
  useOrganizationProjects: () => ({ projects: state.projects }),
}));
vi.mock("../../../state/store", async (original) => ({
  ...(await original<typeof import("../../../state/store")>()),
  useWorkspaceDispatch: () => state.dispatch,
  useActivePage: () => "settings",
}));
vi.mock("../settings-scope", async (original) => ({
  ...(await original<typeof import("../settings-scope")>()),
  readScopedSettingsSelection: (owner: string, kind: string, fallback: string) =>
    state.saved.get(`${owner}:${kind}`) ?? fallback,
  writeScopedSettingsSelection: (owner: string, kind: string, value: string) => {
    state.writes.push([owner, kind, value]);
    state.saved.set(`${owner}:${kind}`, value);
  },
}));
vi.mock("../experimental-features", async (original) => ({
  ...(await original<typeof import("../experimental-features")>()),
  useExperimentalFeature: () => [true, () => {}],
}));
vi.mock("../../remote-hosts/remote-workspaces-sync", () => ({
  connectMachine: vi.fn(), disconnectMachine: vi.fn(),
  useOwnHosts: () => [], useRemoteMachines: () => !state.paired ? [] : [
    { name: "studio-linux", hostId: "a", pairing: "first", connected: true },
    { name: "build-pc", hostId: "b", pairing: "second", connected: false },
  ],
}));
vi.mock("../../team/organization-switcher", () => ({ OrganizationSwitcher: () => null }));
vi.mock("../../team/join-team-dialog", () => ({ JoinTeamDialog: () => null }));
vi.mock("../cloud-computer-panel", () => ({ CloudComputerPanel: () => "cloud-computer-fixture" }));
vi.mock("../cloud-computer-store", () => ({
  computerKey: (userId: string, organizationId: string) => JSON.stringify([userId, organizationId]),
  prefetchCloudComputer: () => {},
  refreshCloudComputerRecipe: () => {},
  useCloudComputerRepositories: () => ({ repositories: state.cloudRepositories, list: null }),
}));
vi.mock("../cloud-computer-v2-create-gate", async (original) => ({
  ...(await original<typeof import("../cloud-computer-v2-create-gate")>()),
  refreshCloudComputerRepositories: () => {},
}));
vi.mock("../cloud-github-section", () => ({
  CloudGithubSection: ({ title }: { title?: unknown }) =>
    createElement("div", null, "cloud-github-fixture", title as never),
}));
vi.mock("../use-shared-github", () => ({
  useSharedGithub: () => ({ read: { data: state.cloudRead === "ready" ? { sharedDesktopApp: state.sharedDesktopApp } : undefined,
    readError: state.cloudRead === "failed" ? new Error("offline") : null } }),
}));
vi.mock("../github-section", () => ({
  GitHubSection: ({ title, owner, workspaceIdentity }: { title?: unknown; owner?: { organizationId: string }; workspaceIdentity?: boolean }) =>
    createElement("div", { "data-workspace-identity": workspaceIdentity }, owner ? `shared-github-${owner.organizationId}` : "local-github-fixture", title as never),
}));
vi.mock("../providers-panel", () => ({
  ProvidersPanel: ({ unified }: { unified?: boolean }) =>
    unified ? "unified-agents-fixture" : "agents-fixture",
}));
vi.mock("../environment-panel", () => ({
  EnvironmentPanel: ({ unified }: { unified?: boolean }) =>
    unified ? "unified-environment-fixture" : "environment-fixture",
}));
vi.mock("../computer-use-panel", () => ({
  ComputerUseSettingsSection: ({ device }: { device?: boolean }) =>
    device ? "computer-use-device-fixture" : "computer-use-fixture",
  ComputerPermissionRows: () => null,
}));
vi.mock("../workspace-api-access-setting", async (original) => ({
  ...(await original<typeof import("../workspace-api-access-setting")>()),
  WorkspaceApiAccessSetting: () => "workspace-api-access-fixture",
}));
vi.mock("../local-commands-settings", () => ({
  AlwaysAllowLocalCommands: () => "local-commands-fixture",
}));
vi.mock("../migrate-legacy", () => ({ ensureSettingsTomlMigrated: vi.fn() }));
vi.mock("../../team/members-panel", () => ({
  MembersPanel: ({ settingsPage }: { settingsPage?: boolean }) => `members-panel-fixture:${settingsPage ? "settings" : "standalone"}`,
}));
vi.mock("../cloud-github-levels", () => ({
  evictCloudProject: () => {},
  useGithubLevels: () => ({ connections: state.githubLevels && { organization: [], personal: [], solo: state.githubLevels.solo },
    repositories: state.githubLevels && { shared: [], private: [], personalAllowed: true }, projects: state.cloudProjects,
    projectList: { fresh: !!state.cloudProjects, failed: false, reading: !state.cloudProjects, idle: false, refresh: () => {} }, refresh: () => {} }),
  GithubConnectionGroups: ({ organizationName, personal, onConfigureIdentity }: { organizationName: string; personal?: boolean; onConfigureIdentity?: () => void }) =>
    `github-levels-fixture:organization:${personal ? "Projects" : organizationName} github-levels-fixture:personal:Only you identity:${typeof onConfigureIdentity}`,
  PersonalProjectsSetting: () => "personal-repositories-fixture",
}));
vi.mock("../project-page", async (original) => ({
  ...(await original<typeof import("../project-page")>()),
  ProjectPage: ({ project, initialFolderId, onFolderChange, deleteCloudProject }: {
    project: { key: string }; initialFolderId?: string | null; onFolderChange?(id: string): void; deleteCloudProject?: ReactNode;
  }) => createElement("div", null,
    createElement("button", { "data-project-fixture": "", onClick: () => onFolderChange?.("project-zeros-second") },
      `project-page-fixture:${project.key}`, initialFolderId ? ` folder:${initialFolderId}` : ""),
    deleteCloudProject),
}));
vi.mock("../../../shell/add-project-provider", () => ({
  useAddProject: () => ({ openProject: vi.fn(), openGithubProject: vi.fn(), quickStart: vi.fn() }),
  useOptionalAddProject: () => null,
}));

import { ShellFrame } from "../../../shell/shell-frame";
import { SettingsPage } from "../settings-page";
import { clearScrollOffsets } from "../../../shell/scroll-memory";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";

const ORGANIZATION = {
  id: "org-a",
  name: "Withso",
  isPersonal: false,
  workspaceCapabilities: { cloud: true },
} as unknown as OrganizationSummary;
const ORGANIZATION_OWNER = JSON.stringify(["member", "org-a"]);
/** The account's own default organization: one member, its owner, invitations
 * waiting for team plans (D58), no cloud offered. */
const DEFAULT_ORGANIZATION = {
  id: "default-org",
  name: "Acme",
  role: "owner",
  isPersonal: true,
  isDefault: true,
  invitations: { available: false },
  workspaceCapabilities: { local: true, cloud: false },
} as unknown as OrganizationSummary;
const DEFAULT_OWNER = JSON.stringify(["member", "default-org"]);

let container: HTMLDivElement;
let root: Root | null = null;

function render() {
  act(() => root?.unmount());
  container.replaceChildren();
  root = createRoot(container);
  // The section nav portals into the sidebar column the shell frame owns.
  act(() => root!.render(createElement(TooltipProvider, null,
    createElement(ShellFrame, { sidebar: null, sidebarNavActive: true, children: createElement(SettingsPage) }))));
  return container;
}
const heading = () => [...container.querySelectorAll("h1")].find(h => !h.closest('[aria-hidden="true"]'))?.textContent;
const rail = () =>
  [...container.querySelectorAll('nav[aria-label="Settings sections"] > *')]
    .map((node) => node.textContent?.trim())
    .filter(Boolean);
const activeEntry = () =>
  container.querySelector('nav [role="tab"][data-state="active"]')?.textContent;

function matchedMacProject(role: OrganizationSummary["role"], canEdit: boolean) {
  state.organization = { ...ORGANIZATION, role };
  state.projects = [{ id: "project-zeros", name: "Zeros", repoRoot: "/fixture/zeros", originUrl: "https://github.com/withso/zeros.git" }];
  state.cloudRepositories = ["withso/zeros"];
  state.cloudProjects = { projects: [{ id: "cloud-zeros", name: "Zeros Cloud", level: "organization", ownerUserId: null, canEdit, canShare: false,
    repositories: [{ repository: "withso/zeros", repositoryId: "1", connectionId: null, defaultBranch: null, setup: null, setupScript: null, position: 0 }] }],
    personalAllowed: true, canCreateOrganization: true, limits: { personal: 20, repositories: 10 } };
  state.saved.set(`${ORGANIZATION_OWNER}:section`, "project:github:withso/zeros");
}

beforeEach(() => {
  state.sharedDesktopApp = true;
  state.cloudRead = "ready";
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  state.githubLevels = null;
  state.cloudProjects = undefined;
  container = document.createElement("div");
  document.body.append(container);
  state.unified = true;
  state.staff = false;
  state.computers = undefined;
  state.paired = true;
  state.organization = null;
  state.saved.clear();
  state.writes = [];
  state.projects = [];
  state.cloudRepositories = [];
  state.cloudAccess = true;
  state.dispatch.mockClear();
  vi.mocked(removeCloudProject).mockClear();
  vi.mocked(notifyCloudWorkspaceRefresh).mockClear();
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  localStorage.removeItem("zeros.internalFeatures");
  container.remove();
});

describe("unified Settings rail", () => {
  const section = (label: string) =>
    [...container.querySelectorAll<HTMLButtonElement>('nav [role="tab"]')].find(el => el.textContent === label);

  it("shows Machines with Add machine before the first pairing to an account that may use computers", () => {
    state.computers = true;
    state.paired = false;
    render();
    expect(section("Internal")).toBeUndefined();
    act(() => section("Machines")!.click());
    expect(heading()).toBe("Machines");
    const group = container.querySelector('section[aria-label="Machines"]');
    expect(group?.textContent).toBe("Add machine");
  });

  it("keeps Machines off the rail of an account that may not, staff or not, whatever an older version saved", () => {
    localStorage.setItem("zeros.internalFeatures", JSON.stringify({ remoteWorkspaces: true }));
    window.dispatchEvent(new StorageEvent("storage", { key: "zeros.internalFeatures" }));
    render();
    expect(section("Internal")).toBeUndefined();
    expect(section("Machines")).toBeUndefined();
    state.staff = true;
    render();
    act(() => section("Internal")!.click());
    expect(section("Machines")).toBeUndefined();
    expect(container.querySelector('[role="switch"][aria-label="Remote workspaces"]')).toBeNull();
  });

  it("shows current machine states and drops the page once the account may no longer use computers", () => {
    state.computers = true;
    render();
    const tab = section("Machines");
    expect(tab).toBeDefined();
    act(() => tab!.click());
    expect(heading()).toBe("Machines");
    expect(container.textContent).toContain("studio-linuxOnline");
    expect(container.textContent).toContain("build-pcOffline");
    state.computers = undefined;
    render();
    expect(heading()).not.toBe("Machines");
    expect(container.textContent).not.toContain("studio-linux");
  });

  /** Opens Machines on a page this wide, and the machine in its first row. */
  function openMachine(width: number) {
    const measured = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(width);
    onTestFinished(() => measured.mockRestore());
    state.computers = true;
    render();
    act(() => section("Machines")!.click());
    const row = container.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!;
    act(() => row.click());
    const drawer = () => container.querySelector<HTMLElement>("[data-side-drawer]");
    return { row, drawer, covered: () => !!row.closest("[inert]") };
  }

  it("opens a machine beside the list, and Escape closes it before it leaves Settings", () => {
    const { row, drawer, covered } = openMachine(1_100);
    const escape = () => act(() => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect([heading(), drawer()!.querySelector("h2")!.textContent, drawer()!.dataset.sideDrawer, covered()]).toEqual(["Machines", "studio-linux", "side", false]);
    // The focus is nowhere, as after a button that went away.
    (document.activeElement as HTMLElement).blur();
    escape();
    expect([!!drawer(), state.dispatch.mock.calls]).toEqual([false, []]);
    escape();
    expect(state.dispatch).toHaveBeenCalledWith({ type: "RETURN_FROM_SETTINGS" });
    // Another section has no drawer, and Machines opens with its list again.
    act(() => row.click());
    act(() => section("Agents")!.click());
    expect(!!drawer()).toBe(false);
    act(() => section("Machines")!.click());
    expect(!!drawer()).toBe(false);
  });

  it("opens a machine in place of the list where the page is narrow", () => {
    const { row, drawer, covered } = openMachine(620);
    expect([drawer()!.dataset.sideDrawer, covered(), !!drawer()!.closest("[inert]")]).toEqual(["full", true, false]);
    act(() => drawer()!.querySelector<HTMLButtonElement>('[aria-label="Back"]')!.click());
    expect([!!drawer(), covered(), document.activeElement === row]).toEqual([false, false, true]);
  });

  it("returns Back to the page that opened Settings", () => {
    render();
    const back = [...container.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.trim() === "Back");
    expect(back).toBeDefined();
    act(() => back!.click());
    expect(state.dispatch).toHaveBeenCalledWith({ type: "RETURN_FROM_SETTINGS" });
  });

  it.each([null, ORGANIZATION])("confirms before clearing saved Mac terminal history under %o", async (owner) => {
    state.organization = owner;
    state.saved.set(`${owner ? ORGANIZATION_OWNER : "local"}:section`, "user:general");
    const invoke = vi.fn().mockImplementation(async (_command, args) => args?.action === "clear" ? 1 : true);
    const clears = () => invoke.mock.calls.filter(([command, args]) => command === "terminal_history" && args?.action === "clear");
    const native = window.__ZEROS_NATIVE__;
    window.__ZEROS_NATIVE__ = { ...native, invoke } as Window["__ZEROS_NATIVE__"];
    try {
      render();
      expect(container.textContent).toContain("Saved output on this Mac.");
      const clearButton = () => [...container.querySelectorAll("button")]
        .find(button => button.getAttribute("aria-label") === "Clear terminal history")!;
      const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
      expect(clearButton()).toBeDefined();
      act(() => clearButton().click());
      expect(dialog()?.textContent).toContain("this Mac");
      expect(dialog()?.textContent).toContain("Open tabs keep their current scrollback.");
      const descriptionId = dialog()?.getAttribute("aria-describedby");
      expect(document.getElementById(descriptionId!)?.closest('[data-slot="dialog-body"]')).not.toBeNull();
      const confirmationButton = (label: string) => [...dialog()!.querySelectorAll("button")]
        .find(button => button.textContent === label)!;
      act(() => confirmationButton("Cancel").click());
      expect(clears()).toEqual([]);
      act(() => clearButton().click());
      await act(async () => confirmationButton("Clear history").click());
      expect(clears()).toEqual([["terminal_history", { action: "clear", keys: [] }]]);
    } finally {
      window.__ZEROS_NATIVE__ = native;
    }
  });

  it.each([["member", false], ["owner", true]] as const)("uses Cloud edit permission for a %s on the matched Mac folder page", (role, canEdit) => {
    matchedMacProject(role, canEdit);
    render();
    expect(container.textContent).toContain("project-page-fixture:github:withso/zeros");
    expect([...container.querySelectorAll("button")].some(button => button.textContent === "Delete cloud project")).toBe(canEdit);
  });

  it("warms only the intended Cloud builds on pointer or focus, skipping local-only projects", async () => {
    matchedMacProject("member", false);
    state.projects.push({ id: "mac", name: "Local only", repoRoot: "/fixture/mac" });
    const cloud = state.cloudProjects!.projects[0]!;
    state.cloudProjects!.projects.push({ ...cloud, id: "pair", name: "Pair", repositories: [
      ...cloud.repositories, { ...cloud.repositories[0]!, repository: "withso/api", position: 1 },
    ] });
    render();
    expect(getCloudReadyCopy).not.toHaveBeenCalled();
    await act(async () => { section("Local only")!.focus(); });
    expect(getCloudReadyCopy).not.toHaveBeenCalled();
    await act(async () => { section("Zeros")!.dispatchEvent(new MouseEvent("pointerover", { bubbles: true })); });
    expect(getCloudReadyCopy).toHaveBeenCalledWith("org-a", "cloud-zeros");
    await act(async () => { section("Pair")!.focus(); });
    expect(getCloudReadyCopy).toHaveBeenCalledWith("org-a", "pair");
    expect(getCloudReadyCopy).toHaveBeenCalledTimes(2);
  });

  it("notifies the workspace catalog for the organization after a Cloud project is deleted", async () => {
    matchedMacProject("owner", true);
    let completeDelete!: () => void;
    const deletion = new Promise<void>(resolve => { completeDelete = resolve; });
    vi.mocked(removeCloudProject).mockReturnValueOnce(deletion);
    render();
    const deleteButton = (scope: ParentNode) => [...scope.querySelectorAll("button")]
      .find(button => button.textContent === "Delete cloud project")!;
    act(() => deleteButton(container).click());
    expect(notifyCloudWorkspaceRefresh).not.toHaveBeenCalled();
    const dialog = document.querySelector('[role="dialog"]')!;
    act(() => deleteButton(dialog).click());
    expect(removeCloudProject).toHaveBeenCalledExactlyOnceWith(ORGANIZATION.id, "cloud-zeros");
    expect(notifyCloudWorkspaceRefresh).not.toHaveBeenCalled();
    await act(async () => completeDelete());
    expect(notifyCloudWorkspaceRefresh).toHaveBeenCalledExactlyOnceWith(new Set([ORGANIZATION.id]));
  });

  it("lists Personal and Projects under the Personal owner, without an organization group", () => {
    state.projects = [{ id: "project-zeros", name: "Zeros" }];
    render();
    const groups = rail();
    expect(groups[0]).toBe("Personal");
    expect(groups).toContain("Projects");
    expect(groups).not.toContain("Withso");
    const text = container.querySelector("nav")!.textContent!;
    for (const label of ["General", "Computer use", "Agents", "Integrations", "Environment", "Git & PR", "Profile"])
      expect(text).toContain(label);
    expect(text).not.toMatch(/Terminal Agents|Cloud Computer/);
    const project = [...container.querySelectorAll('nav [role="tab"]')].find(
      (node) => node.textContent === "Zeros",
    ) as HTMLElement;
    act(() => project.click());
    expect(state.dispatch).not.toHaveBeenCalled();
    expect(heading()).toBe("Zeros");
    expect(container.textContent).toContain("project-page-fixture:local:project-zeros");
    expect(state.saved.get("local:section")).toBe("project:local:project-zeros");
  });

  it("opens the provider directory from the rail and keeps the integrations selection on GitHub", () => {
    render();
    const tab = [...container.querySelectorAll<HTMLElement>("nav [role=tab]")]
      .find(node => node.textContent === "Integrations")!;
    act(() => tab.click());
    expect(heading()).toBe("Integrations");
    const provider = container.querySelector<HTMLButtonElement>('[aria-label="Open GitHub integration"]')!;
    expect(provider).toBeTruthy();
    act(() => provider.click());
    expect(heading()).toBe("GitHub");
    expect(state.saved.get("local:section")).toBe("user:integrations");
    const back = container.querySelector<HTMLButtonElement>('button[aria-label="Back to Integrations"]');
    expect(back).toBeDefined();
    act(() => back!.click());
    expect(heading()).toBe("Integrations");
  });

  it.each(["loading", "failed"])("keeps workspace identity during a %s Cloud capability read", phase => {
    state.organization = ORGANIZATION;
    state.cloudRead = phase;
    state.saved.set(`${ORGANIZATION_OWNER}:section`, "user:integrations");
    render();
    expect(container.querySelector('[data-workspace-identity="true"]')).toBeTruthy();
    expect(container.textContent).not.toContain("cloud-github-fixture");
  });

  it("keeps both existing adapters when Cloud omits the shared capability", () => {
    state.organization = ORGANIZATION;
    state.sharedDesktopApp = false;
    state.saved.set(`${ORGANIZATION_OWNER}:section`, "user:integrations");
    render();
    expect(container.textContent).toContain("local-github-fixture");
    expect(container.textContent).toContain("cloud-github-fixture");
  });

  it("adds the organization's group by name and its cloud repositories as Projects", () => {
    state.organization = ORGANIZATION;
    state.cloudRepositories = ["withso/zeros"];
    render();
    expect(rail()).toEqual([
      "Personal",
      expect.stringContaining("General"),
      "Withso",
      "GeneralMembersAPI keysBillingCloud Computer",
      "Projects",
      "zeros",
    ]);
  });

  it("opens Members on the organization's web dashboard, marked as leaving the app", () => {
    state.organization = ORGANIZATION;
    render();
    const members = [...container.querySelectorAll('nav [role="tab"]')].find(
      (node) => node.textContent === "Members",
    ) as HTMLElement;
    expect(members.getAttribute("aria-description")).toBe("Opens in your browser");
    act(() => members.click());
    const url = new URL(state.openUrl.mock.calls[0][0] as string);
    expect(url.searchParams.get("organization")).toBe("org-a");
    expect(url.searchParams.get("section")).toBe("members");
    expect(state.writes).toEqual([]);
  });

  it.each([["API keys", "api-keys"], ["Billing", "billing"]])("opens %s on the organization's web dashboard", (label, section) => {
    state.organization = ORGANIZATION;
    state.openUrl.mockClear();
    render();
    const row = [...container.querySelectorAll('nav [role="tab"]')].find(
      (node) => node.textContent === label,
    ) as HTMLElement;
    expect(row.getAttribute("aria-description")).toBe("Opens in your browser");
    act(() => row.click());
    const url = new URL(state.openUrl.mock.calls[0][0] as string);
    expect(url.searchParams.get("organization")).toBe("org-a");
    expect(url.searchParams.get("section")).toBe(section);
    expect(state.writes).toEqual([]);
  });

  it("gives a default organization an organization's group, decided by its data, with its members in the app", () => {
    state.organization = DEFAULT_ORGANIZATION;
    state.cloudAccess = false;
    state.openUrl.mockClear();
    render();
    // One rail as any organization's: no Cloud Computer without cloud, no
    // General without rows of its own, Members here because invitations wait.
    expect(rail()).toEqual(["Personal", expect.stringContaining("General"), "Acme", "Members"]);
    const members = [...container.querySelectorAll('nav [role="tab"]')].find(
      (node) => node.textContent === "Members",
    ) as HTMLElement;
    expect(members.getAttribute("aria-description")).toBeNull();
    act(() => members.click());
    expect(state.openUrl).not.toHaveBeenCalled();
    expect(heading()).toBe("Members");
    expect(container.textContent).toContain("members-panel-fixture:settings");
    expect(state.saved.get(`${DEFAULT_OWNER}:section`)).toBe("user:org-members");
  });

  it("adds a default organization's Cloud Computer once its cloud is offered with Pro", () => {
    state.organization = { ...DEFAULT_ORGANIZATION, seat: "pro", workspaceCapabilities: { local: true, cloud: true } } as OrganizationSummary;
    render();
    expect(rail()).toEqual(["Personal", expect.stringContaining("General"), "Acme", "MembersCloud Computer"]);
    state.organization = { ...DEFAULT_ORGANIZATION, seat: "free", workspaceCapabilities: { local: true, cloud: true } } as OrganizationSummary;
    render();
    expect(rail()).toEqual(["Personal", expect.stringContaining("General"), "Acme", "Members"]);
  });

  it("joins a repository on this Mac and in the cloud into one project, and old saved pages land on it", () => {
    state.organization = ORGANIZATION;
    state.projects = [{ id: "project-zeros", name: "Zeros", repoRoot: "/Users/me/zeros", originUrl: "git@github.com:withso/zeros.git", addedAt: 1 }];
    state.cloudRepositories = ["withso/zeros"];
    for (const saved of ["cloud-repo:git:withso/zeros", "repo:project-zeros:git", "project:github:withso/zeros"]) {
      state.saved.set(`${ORGANIZATION_OWNER}:section`, saved);
      render();
      expect(rail().slice(-2)).toEqual(["Projects", "Zeros"]);
      expect(heading()).toBe("Zeros");
      expect(container.querySelector("header p")?.textContent).toBe("withso/zeros");
      expect(container.textContent).toContain("project-page-fixture:github:withso/zeros");
      expect(activeEntry()).toBe("Zeros");
    }
    expect(state.writes).toEqual([]);
    expect(state.dispatch).not.toHaveBeenCalled();
  });

  it("opens the clone a saved or linked folder names, and remembers a folder chosen on the page", () => {
    state.organization = ORGANIZATION;
    state.projects = [
      { id: "project-zeros", name: "Zeros", repoRoot: "/Users/me/zeros", originUrl: "git@github.com:withso/zeros.git", addedAt: 1 },
      { id: "project-zeros-second", name: "Zeros", repoRoot: "/Users/me/zeros-2", originUrl: "https://github.com/withso/zeros.git", addedAt: 5 },
    ];
    state.saved.set(`${ORGANIZATION_OWNER}:section`, "repo:project-zeros-second:git");
    render();
    expect(rail().slice(-2)).toEqual(["Projects", "Zeros"]);
    expect(container.textContent).toContain("project-page-fixture:github:withso/zeros folder:project-zeros-second");

    state.saved.set(`${ORGANIZATION_OWNER}:section`, "project:github:withso/zeros");
    render();
    expect(container.textContent).toContain("project-page-fixture:github:withso/zeros");
    expect(container.textContent).not.toContain("folder:");
    act(() => (container.querySelector("[data-project-fixture]") as HTMLElement).click());
    expect(state.writes.at(-1)).toEqual([ORGANIZATION_OWNER, "section", "repo:project-zeros-second:overview"]);
    expect(container.textContent).toContain("folder:project-zeros-second");
  });

  it("shows this Mac's projects under the Personal owner with no cloud side", () => {
    state.projects = [{ id: "project-zeros", name: "Zeros", repoRoot: "/Users/me/zeros", originUrl: "git@github.com:withso/zeros.git", addedAt: 1 }];
    state.cloudRepositories = ["withso/zeros"];
    render();
    expect(rail().slice(-2)).toEqual(["Projects", "Zeros"]);
  });

  it("gives the organization its own GitHub page, and a one-person organization one page under Personal", () => {
    state.organization = ORGANIZATION;
    state.githubLevels = { solo: false };
    state.saved.set(`${ORGANIZATION_OWNER}:section`, "user:integrations");
    render();
    const githubEntries = () => rail().join(" ").split("Connections").length - 1;
    expect(githubEntries()).toBe(1);
    expect(container.textContent).not.toContain("github-levels-fixture:personal:Only you");
    expect(container.textContent).not.toContain("github-levels-fixture:organization");
    state.saved.set(`${ORGANIZATION_OWNER}:section`, "user:org-github");
    render();
    expect(container.textContent).toContain("github-levels-fixture:organization:Withso");
    expect(container.textContent).toContain("github-levels-fixture:personal:Only you");
    expect(container.textContent).not.toContain("personal-repositories-fixture");
    const click = (label: string) => act(() => {
      // A link row's name is its label followed by its hint.
      [...container.querySelectorAll<HTMLElement>("button")].find(el => el.getAttribute("aria-label") === label
        || el.textContent?.trim() === label || el.querySelector("span span")?.textContent === label)!.click();
    });
    click("Configure account identity");
    expect(activeEntry()).toBe("Integrations");
    expect(heading()).toBe("GitHub");
    click("Connections");
    expect(heading()).toBe("Connections");
    act(() => container.querySelector<HTMLElement>('[aria-label="Open GitHub connections"]')!.click());
    expect(heading()).toBe("GitHub");
    click("Back to Connections");
    expect(heading()).toBe("Connections");
    state.organization = { ...ORGANIZATION, role: "admin" };
    render();
    expect(container.textContent).toContain("personal-repositories-fixture");
    state.githubLevels = { solo: true };
    state.saved.set(`${ORGANIZATION_OWNER}:section`, "user:integrations");
    render();
    expect(githubEntries()).toBe(0);
    // One member: one list of connections, as a default organization of one shows it.
    expect(container.textContent).toContain("github-levels-fixture:organization:Projects");
    expect(container.textContent).not.toContain("github-levels-fixture:organization:Withso");
    // The identity controls are on this page, so the connections' identity action must lead there.
    expect(container.textContent).toContain("identity:function");
    state.githubLevels = null;
  });

  it("opens Personal's GitHub for a link to a one-person organization's connections", () => {
    state.organization = ORGANIZATION;
    state.githubLevels = { solo: true };
    state.saved.set(`${ORGANIZATION_OWNER}:section`, "user:org-github");
    render();
    expect(activeEntry()).toBe("Integrations");
    expect(heading()).toBe("GitHub");
    // The request is kept: once the organization has more members it opens Connections.
    expect(state.saved.get(`${ORGANIZATION_OWNER}:section`)).toBe("user:org-github");
    state.githubLevels = null;
  });

  it("hides Connections under an organization-local owner even if levels were previously cached", () => {
    state.organization = { ...ORGANIZATION, workspaceCapabilities: { local: true, cloud: false } };
    state.githubLevels = { solo: false };
    render();
    expect(rail().join(" ")).not.toContain("Connections");
  });

  it("groups General into Chat, Dashboard and System; organization rows on their own page", () => {
    state.organization = ORGANIZATION;
    state.saved.set(`${ORGANIZATION_OWNER}:section`, "user:general");
    render();
    expect(heading()).toBe("General");
    const page = container.textContent!;
    expect([...container.querySelectorAll("h2")].map(h => h.textContent)).toEqual(expect.arrayContaining(["Chat", "Dashboard", "System"]));
    expect(page).toContain("Follow-up messages");
    expect(page).toContain("Resume chats when usage limits reset");
    expect(page).toContain("Send messages with");
    expect(page).toContain("Hidden workspaces");
    expect(page).not.toContain("This Mac");
    expect(page).toContain("Restart on update");
    expect(page).toContain("Share anonymous usage data");
    expect(page).not.toMatch(/computer-use-fixture|workspace-api-access-fixture|local-commands-fixture/);

    state.saved.set(`${ORGANIZATION_OWNER}:section`, "user:org-general");
    render();
    expect(heading()).toBe("General");
    expect(container.querySelector("header p")?.textContent).toBe("Withso");
    expect(container.textContent).toContain("workspace-api-access-fixture");
    expect(container.textContent).toContain("local-commands-fixture");
    expect(container.textContent).not.toContain("Follow-up messages");
    expect(container.textContent).not.toContain("Send messages with");

    state.saved.set(`${ORGANIZATION_OWNER}:section`, "user:computer-use");
    render();
    expect(heading()).toBe("Computer use");
    expect(container.textContent).toContain("computer-use-device-fixture");
  });

  it("hides the organization General when the organization has no rows of its own", () => {
    state.organization = ORGANIZATION;
    state.cloudAccess = false;
    state.saved.set(`${ORGANIZATION_OWNER}:section`, "user:org-general");
    render();
    expect(heading()).toBe("Agents");
    const groups = rail();
    expect(groups.slice(groups.indexOf("Withso"), groups.indexOf("Withso") + 2)).toEqual([
      "Withso",
      "MembersAPI keysBillingCloud Computer",
    ]);
  });

  it("uses one GitHub panel scoped to the active organization and passes unified to Agents and Environment", () => {
    state.organization = ORGANIZATION;
    state.saved.set(`${ORGANIZATION_OWNER}:section`, "user:integrations");
    render();
    expect(heading()).toBe("GitHub");
    expect(container.textContent).toContain("shared-github-org-a");
    expect(container.textContent).not.toContain("cloud-github-fixture");
    expect(container.textContent).not.toContain("local-github-fixture");
    state.saved.set(`${ORGANIZATION_OWNER}:section`, "user:providers");
    render();
    expect(container.textContent).toContain("unified-agents-fixture");
    state.saved.set(`${ORGANIZATION_OWNER}:section`, "user:environment");
    render();
    expect(heading()).toBe("Environment");
    expect(container.textContent).toContain("unified-environment-fixture");
  });

  it("shows only this Mac's GitHub under the Personal owner", () => {
    state.saved.set("local:section", "user:integrations");
    render();
    expect(container.textContent).toContain("local-github-fixture");
    expect(container.textContent).not.toContain("cloud-github-fixture");
  });

  it("keeps Mac GitHub available for an organization with Cloud disabled", () => {
    state.organization = { ...ORGANIZATION, workspaceCapabilities: { local: true, cloud: false } };
    state.saved.set(`${ORGANIZATION_OWNER}:section`, "user:integrations");
    render();
    expect(container.textContent).toContain("local-github-fixture");
    expect(container.textContent).not.toContain("shared-github-org-a");
  });

  it("uses the shared connection on the legacy settings rail when the server supports it", () => {
    state.organization = ORGANIZATION;
    state.unified = false;
    state.saved.set(`${ORGANIZATION_OWNER}:section`, "user:integrations");
    render();
    expect(container.textContent).toContain("shared-github-org-a");
    state.sharedDesktopApp = false;
    render();
    expect(container.textContent).toContain("cloud-github-fixture");
    expect(container.textContent).not.toContain("shared-github-org-a");
  });
});

describe("saved selections across the unified-workspaces flag", () => {
  it.each([
    ["user:computer-use", "Computer use", "General"],
    ["user:terminal-agents", "Agents", "Terminal Agents"],
  ])("keeps %s through on → off → on without rewriting it", (saved, unifiedHeading, legacyHeading) => {
    state.saved.set("local:section", saved);
    render();
    expect(heading()).toBe(unifiedHeading);
    state.unified = false;
    render();
    expect(heading()).toBe(legacyHeading);
    state.unified = true;
    render();
    expect(heading()).toBe(unifiedHeading);
    expect(state.writes).toEqual([]);
    expect(state.saved.get("local:section")).toBe(saved);
  });

  it("opens the organization's legacy General for a saved organization General with the flag off", () => {
    state.organization = ORGANIZATION;
    state.saved.set(`${ORGANIZATION_OWNER}:section`, "user:org-general");
    state.unified = false;
    render();
    expect(heading()).toBe("General");
    expect(container.textContent).toContain("workspace-api-access-fixture");
    expect(container.textContent).toContain("computer-use-fixture");
    expect(state.writes).toEqual([]);
    expect(activeEntry()).toBe("General");
  });

  it("keeps the legacy rail when the flag is off", () => {
    state.organization = ORGANIZATION;
    state.unified = false;
    render();
    const text = container.querySelector("nav")!.textContent!;
    expect(text).not.toMatch(/Personal|Withso|Projects|Computer use|GitHub/);
    expect(text).toContain("Integrations");
    expect(heading()).toBe("Agents");
  });
});

describe("the scroll position of a project's page", () => {
  const entry = (label: string) => [...container.querySelectorAll<HTMLButtonElement>('nav [role="tab"]')].find(el => el.textContent === label)!;
  const open = (label: string) => act(() => entry(label).click());
  const scroller = () => container.querySelector<HTMLElement>(".settings-type-scale")!.parentElement!;
  const scroll = (top: number) => act(() => {
    // jsdom has no layout, and a scroller without a height counts as hidden.
    Object.defineProperty(scroller(), "clientHeight", { configurable: true, value: 600 });
    scroller().scrollTop = top;
    scroller().dispatchEvent(new Event("scroll"));
  });
  const cloudProject = (id: string, name: string, ...repositories: string[]) => ({ id, name, level: "organization", ownerUserId: null, canEdit: true, canShare: false,
    repositories: repositories.map((repository, position) => ({ repository, repositoryId: repository, connectionId: null, defaultBranch: null, setup: null, setupScript: null, position })) });
  const cloudProjects = () => ({ projects: [cloudProject("shop", "Harbor Shop", "harbor/shop", "harbor/api"), cloudProject("site", "Harbor Site", "harbor/site", "harbor/docs")],
    personalAllowed: true, canCreateOrganization: true, limits: { personal: 20, repositories: 10 } }) as never;
  beforeEach(() => {
    clearScrollOffsets();
    state.organization = ORGANIZATION;
    state.projects = [
      { id: "tokens", name: "design-tokens", repoRoot: "/fixture/tokens", originUrl: "https://github.com/harbor/tokens.git" },
      { id: "tokens-2", name: "design-tokens-2", repoRoot: "/fixture/tokens-2", originUrl: "https://github.com/harbor/tokens.git" },
      { id: "notes", name: "notes", repoRoot: "/fixture/notes" },
    ] as never;
    state.cloudProjects = cloudProjects();
  });

  it("belongs to the project, on this Mac and in the cloud, and leaves the sections' own", () => {
    render();
    open("Environment");
    scroll(288);
    open("Harbor Shop");
    expect(heading()).toBe("Harbor Shop");
    expect(scroller().scrollTop).toBe(0);
    scroll(221);
    const page = scroller();
    open("design-tokens");
    expect(scroller().scrollTop).toBe(0);
    scroll(377);
    for (const [label, top] of [["Harbor Site", 0], ["notes", 0], ["Harbor Shop", 221], ["design-tokens", 377], ["Environment", 288]] as const) {
      open(label);
      expect([label, scroller().scrollTop]).toEqual([label, top]);
    }
    expect(scroller()).toBe(page);
  });

  it("belongs to the owner, and Back and a return keep it", () => {
    render();
    open("notes");
    scroll(150);
    state.organization = null;
    render();
    open("notes");
    expect(scroller().scrollTop).toBe(0);
    scroll(90);
    state.organization = ORGANIZATION;
    render();
    expect(heading()).toBe("notes");
    expect(scroller().scrollTop).toBe(150);
  });

  it("is each folder's own when a repository has two", () => {
    render();
    open("design-tokens");
    scroll(200);
    state.saved.set(`${ORGANIZATION_OWNER}:section`, "repo:tokens-2:overview");
    render();
    expect(heading()).toBe("design-tokens");
    expect(scroller().scrollTop).toBe(0);
    scroll(60);
    // The default folder is the project's page, by either route.
    for (const [selection, top] of [["repo:tokens:overview", 200], ["project:github:harbor/tokens", 200], ["repo:tokens-2:overview", 60]] as const) {
      state.saved.set(`${ORGANIZATION_OWNER}:section`, selection);
      render();
      expect([selection, scroller().scrollTop]).toEqual([selection, top]);
    }
  });

  it("stays put while a project's page fills in, until the person scrolls", () => {
    render();
    open("Harbor Shop");
    expect(scroller().style.getPropertyValue("overflow-anchor")).toBe("none");
    act(() => { scroller().dispatchEvent(new Event("wheel")); });
    expect(scroller().style.getPropertyValue("overflow-anchor")).toBe("");
    open("Harbor Site");
    open("Environment");
    expect(scroller().style.getPropertyValue("overflow-anchor")).toBe("");
  });

  it("waits for a late list of projects without saving a position meanwhile", () => {
    render();
    open("Harbor Shop");
    scroll(221);
    state.githubLevels = { solo: false };
    state.cloudProjects = undefined;
    render();
    expect(heading()).toBeUndefined();
    scroll(40);
    state.cloudProjects = cloudProjects();
    render();
    expect(heading()).toBe("Harbor Shop");
    expect(scroller().scrollTop).toBe(221);
    open("Agents");
    expect(scroller().scrollTop).toBe(0);
  });
});
