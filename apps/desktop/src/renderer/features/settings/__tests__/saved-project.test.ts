// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ControlPlaneError, type OrganizationSummary } from "../../team/control-plane";
import type { CloudProjects } from "../../../platform/cloud-github-levels";

const state = vi.hoisted(() => ({
  organization: null as OrganizationSummary | null,
  active: true,
  saved: new Map<string, string>(),
  writes: [] as string[],
  projects: [] as Array<{ id: string; name: string; repoRoot: string; originUrl?: string }>,
  list: vi.fn(),
  connections: vi.fn(),
  installed: vi.fn(),
  computer: vi.fn(),
  dispatch: vi.fn(),
}));
vi.mock("../../../platform/cloud-github-levels", async (original) => ({
  ...(await original<typeof import("../../../platform/cloud-github-levels")>()),
  getCloudProjects: state.list,
  getCloudGithubLevelConnections: state.connections,
}));
vi.mock("../../../platform/cloud-v2", async (original) => ({
  ...(await original<typeof import("../../../platform/cloud-v2")>()),
  getCloudV2InstalledRepositories: state.installed,
  getCloudV2Computer: state.computer,
}));
vi.mock("../../../config/release-channel", async (original) => ({
  ...(await original<typeof import("../../../config/release-channel")>()),
  isFeatureEnabled: () => true,
}));
vi.mock("../../team/team-store", async (original) => ({
  ...(await original<typeof import("../../team/team-store")>()),
  useActiveOrganization: () => state.organization,
  useTeams: () => ({ me: { user: { id: "member", staffRole: null }, capabilities: { createOrganization: false } } }),
  getTeamStoreState: () => ({ me: { user: { id: "member" } } }),
  getActiveOrganizationIdSnapshot: () => state.organization?.id ?? null,
}));
vi.mock("../../team/cloud-workspace-account-access", () => ({ hasCloudWorkspaceAccountAccess: () => true }));
vi.mock("../../../state/use-organization-projects", () => ({ useOrganizationProjects: () => ({ projects: state.projects }) }));
vi.mock("../../../state/store", async (original) => ({
  ...(await original<typeof import("../../../state/store")>()),
  useWorkspaceDispatch: () => state.dispatch,
  useActivePage: () => (state.active ? "settings" : "home"),
}));
vi.mock("../settings-scope", async (original) => ({
  ...(await original<typeof import("../settings-scope")>()),
  readScopedSettingsSelection: (owner: string, kind: string, fallback: string) => state.saved.get(`${owner}:${kind}`) ?? fallback,
  writeScopedSettingsSelection: (owner: string, kind: string, value: string) => {
    state.writes.push(value);
    state.saved.set(`${owner}:${kind}`, value);
  },
}));
vi.mock("../../team/organization-switcher", () => ({ OrganizationSwitcher: () => null }));
vi.mock("../../team/join-team-dialog", () => ({ JoinTeamDialog: () => null }));
vi.mock("../providers-panel", () => ({ ProvidersPanel: () => "agents-fixture" }));
vi.mock("../environment-panel", () => ({ EnvironmentPanel: () => "environment-fixture" }));
vi.mock("../cloud-computer-panel", () => ({ CloudComputerPanel: () => "cloud-computer-fixture" }));
vi.mock("../migrate-legacy", () => ({ ensureSettingsTomlMigrated: vi.fn() }));
vi.mock("../cloud-project-page", async (original) => ({
  ...(await original<typeof import("../cloud-project-page")>()),
  CloudProjectPage: ({ project }: { project: { id: string } }) => `cloud-project-fixture:${project.id}`,
}));
vi.mock("../project-page", async (original) => ({
  ...(await original<typeof import("../project-page")>()),
  ProjectPage: ({ project }: { project: { key: string } }) => `project-page-fixture:${project.key}`,
}));
vi.mock("../../../shell/add-project-provider", () => ({
  useAddProject: () => ({ openProject: vi.fn(), openGithubProject: vi.fn(), quickStart: vi.fn() }),
  useOptionalAddProject: () => null,
}));

import { ShellFrame } from "../../../shell/shell-frame";
import { SettingsPage } from "../settings-page";
import { cloudProjects, githubLevelConnections, githubLevelsKey } from "../cloud-github-levels";
import { cloudComputerRepositoriesCache } from "../cloud-computer-v2-create-gate";
import { computers } from "../cloud-computer-store";
import { clearScrollOffsets } from "../../../shell/scroll-memory";
import { stepSettingsHistory } from "../../../shell/settings-navigation-history";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";

const organization = (id: string, role = "member", cloud = true) =>
  ({ id, name: `Harbor ${id}`, role, isPersonal: false, workspaceCapabilities: { cloud } }) as unknown as OrganizationSummary;
const project = (id: string, name: string, repository = `harbor/${id}`) => ({ id, name, level: "organization", ownerUserId: null, canEdit: true, canShare: false,
  repositories: [`${repository}`, `${repository}-api`].map((repo, position) => ({ repository: repo, repositoryId: repo, connectionId: null, defaultBranch: null, setup: null, setupScript: null, position })) });
const SHOP = project("shop", "Harbor Shop"), SITE = project("site", "Harbor Site");
const answer = (...projects: unknown[]) => ({ projects, personalAllowed: true, canCreateOrganization: true, limits: { personal: 20, repositories: 10 } }) as unknown as CloudProjects;
const down = () => new ControlPlaneError(503, "unavailable", "synthetic outage detail");
const later = <T>() => { let resolve!: (value: T) => void, reject!: (error: unknown) => void; const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; }); return { promise, resolve, reject }; };

let container: HTMLDivElement;
let root: Root | null = null;
const tree = () => createElement(TooltipProvider, null,
  createElement(ShellFrame, { sidebar: null, sidebarNavActive: true, children: createElement(SettingsPage) }));
const settle = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
async function open(saved?: string, owner = "org-a") {
  act(() => root?.unmount());
  container.replaceChildren();
  if (saved) state.saved.set(`${JSON.stringify(["member", owner])}:section`, saved);
  root = createRoot(container);
  await act(async () => { root!.render(tree()); });
  await settle();
}
const rerender = () => act(async () => { root!.render(tree()); });
const content = () => container.querySelector<HTMLElement>(".settings-type-scale")!;
const shown = () => [...content().children].filter(node => !node.closest('[aria-hidden="true"]')).map(node => node.textContent).join("|");
const busy = () => content().querySelector('[aria-busy="true"][aria-label="Project"]');
const retry = () => [...content().querySelectorAll("button")].filter(button => button.textContent === "Retry");
const entry = (label: string) => [...container.querySelectorAll<HTMLButtonElement>('nav [role="tab"]')].find(el => el.textContent === label)!;
const choice = (owner = "org-a") => state.saved.get(`${JSON.stringify(["member", owner])}:section`);
const FAILS = 6_000;

beforeEach(() => {
  vi.useFakeTimers();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  for (const cache of [cloudProjects, githubLevelConnections, cloudComputerRepositoriesCache, computers]) cache.clear();
  clearScrollOffsets();
  localStorage.clear();
  container = document.createElement("div");
  document.body.append(container);
  Object.assign(state, { organization: organization("org-a"), active: true, writes: [], projects: [] });
  state.saved.clear();
  state.list.mockReset().mockResolvedValue(answer(SHOP, SITE));
  state.connections.mockReset().mockResolvedValue({ organization: [], personal: [], solo: false });
  state.installed.mockReset().mockResolvedValue([]);
  state.computer.mockReset().mockResolvedValue({ recipe: { repositories: [] }, builds: [], activeBuildId: null });
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container.remove();
  vi.useRealTimers();
});

describe("a saved cloud project", () => {
  it("shows that it is loading, keeps the choice, and opens when the list arrives", async () => {
    const list = later<CloudProjects>();
    state.list.mockReturnValue(list.promise);
    await open("project:cloud:shop");
    expect(busy()).not.toBeNull();
    expect(shown()).toBe("");
    expect(state.writes).toEqual([]);
    await act(async () => { list.resolve(answer(SHOP, SITE)); });
    await settle();
    expect(shown()).toContain("cloud-project-fixture:shop");
    expect(busy()).toBeNull();
    expect(state.writes).toEqual([]);
  });

  it("offers one Retry after a failed read, which reads once and opens the project", async () => {
    state.list.mockRejectedValue(down());
    await open("project:cloud:shop");
    expect(busy()).not.toBeNull();
    await settle(FAILS);
    expect(retry()).toHaveLength(1);
    expect(content().querySelector('[role="alert"]')?.textContent).toContain("Couldn’t load the project");
    expect(content().textContent).not.toContain("synthetic outage detail");
    const reads = state.list.mock.calls.length, list = later<CloudProjects>();
    await settle(120_000);
    expect(state.list).toHaveBeenCalledTimes(reads);
    state.list.mockReturnValue(list.promise);
    const button = retry()[0]!;
    button.focus();
    await act(async () => { button.click(); button.click(); });
    expect(state.list).toHaveBeenCalledTimes(reads + 1);
    expect(document.activeElement).toBe(button);
    expect(button.getAttribute("aria-busy")).toBe("true");
    await act(async () => { list.resolve(answer(SHOP)); });
    await settle();
    expect(shown()).toContain("cloud-project-fixture:shop");
    expect(state.writes).toEqual([]);
  });

  it("goes to the page a deleted project goes to, once, when a fresh list no longer has it", async () => {
    state.list.mockResolvedValue(answer(SITE));
    await open("project:cloud:shop");
    expect(shown()).toContain("agents-fixture");
    expect(state.writes).toEqual(["user:providers"]);
    act(() => entry("Environment").click());
    act(() => { stepSettingsHistory(-1); });
    await settle();
    expect(shown()).toContain("agents-fixture");
    act(() => { stepSettingsHistory(-1); });
    await settle();
    expect(state.dispatch).toHaveBeenCalledWith({ type: "RETURN_FROM_SETTINGS" });
    await open();
    expect(choice()).toBe("user:providers");
    expect(shown()).toContain("agents-fixture");
  });

  it("keeps the way forward when Back reaches a project that is gone", async () => {
    const list = later<CloudProjects>();
    state.list.mockReturnValue(list.promise);
    await open("project:cloud:shop");
    act(() => entry("Environment").click());
    await act(async () => { list.resolve(answer(SITE)); });
    await settle();
    const next = choice();
    act(() => { stepSettingsHistory(-1); });
    await settle();
    expect(shown()).toContain("agents-fixture");
    act(() => { expect(stepSettingsHistory(1)).toBe(true); });
    await settle();
    expect(choice()).toBe(next);
    expect(shown()).not.toContain("agents-fixture");
  });

  it("asks again before an older list may say that it is gone", async () => {
    cloudProjects.setData(githubLevelsKey("member", "org-a"), answer(SITE));
    await vi.advanceTimersByTimeAsync(60_000);
    const list = later<CloudProjects>();
    state.list.mockReturnValue(list.promise);
    await open("project:cloud:shop");
    expect(busy()).not.toBeNull();
    expect(choice()).toBe("project:cloud:shop");
    await act(async () => { list.resolve(answer(SHOP, SITE)); });
    await settle();
    expect(shown()).toContain("cloud-project-fixture:shop");
    expect(state.writes).toEqual([]);
  });

  it("reads once more when Back reaches a project an open page's older list lacks", async () => {
    await open("project:cloud:shop");
    act(() => entry("Environment").click());
    act(() => cloudProjects.setData(githubLevelsKey("member", "org-a"), answer(SITE)));
    await settle(60_000);
    const reads = state.list.mock.calls.length;
    await act(async () => { stepSettingsHistory(-1); });
    await settle();
    expect(state.list).toHaveBeenCalledTimes(reads + 1);
    expect(shown()).toContain("cloud-project-fixture:shop");
  });

  it("offers Retry when an older list lacks it and the new read fails", async () => {
    cloudProjects.setData(githubLevelsKey("member", "org-a"), answer(SITE));
    await vi.advanceTimersByTimeAsync(60_000);
    state.list.mockRejectedValue(down());
    await open("project:cloud:shop");
    await settle(FAILS);
    expect(retry()).toHaveLength(1);
    expect(choice()).toBe("project:cloud:shop");
    expect(state.writes).toEqual([]);
  });

  it("keeps showing a known project while its list is read again or that read fails", async () => {
    cloudProjects.setData(githubLevelsKey("member", "org-a"), answer(SHOP));
    await vi.advanceTimersByTimeAsync(60_000);
    state.list.mockRejectedValue(down());
    await open("project:cloud:shop");
    expect(shown()).toContain("cloud-project-fixture:shop");
    await settle(FAILS);
    expect(shown()).toContain("cloud-project-fixture:shop");
    expect(retry()).toHaveLength(0);
  });

  it("leaves another page and another organization alone when the answer comes late", async () => {
    const list = later<CloudProjects>();
    state.list.mockReturnValue(list.promise);
    await open("project:cloud:shop");
    act(() => entry("Environment").click());
    await act(async () => { list.resolve(answer(SITE)); });
    await settle();
    expect(shown()).toContain("environment-fixture");
    expect(choice()).toBe("user:environment");

    const other = later<CloudProjects>();
    cloudProjects.clear();
    state.list.mockReturnValue(other.promise);
    await open("project:cloud:shop");
    state.organization = organization("org-b");
    state.saved.set(`${JSON.stringify(["member", "org-b"])}:section`, "project:cloud:site");
    state.list.mockReturnValue(new Promise(() => {}));
    await rerender();
    await act(async () => { other.resolve(answer(SITE)); });
    await settle();
    expect(busy()).not.toBeNull();
    expect(choice("org-a")).toBe("project:cloud:shop");
    expect(choice("org-b")).toBe("project:cloud:site");
  });

  it("asks for nothing and decides nothing while Settings is not the open page", async () => {
    state.active = false;
    await open("project:cloud:shop");
    await settle(120_000);
    expect(state.list).not.toHaveBeenCalled();
    expect(choice()).toBe("project:cloud:shop");
    expect(state.writes).toEqual([]);
  });

  it("shows the usual first page, and keeps the choice, where the organization has no cloud projects", async () => {
    state.organization = organization("org-a", "member", false);
    await open("project:cloud:shop");
    expect(shown()).toContain("agents-fixture");
    state.organization = organization("org-a");
    state.list.mockRejectedValue(new ControlPlaneError(404, "not_found", "missing"));
    await open("project:cloud:shop");
    expect(shown()).toContain("agents-fixture");
    expect(choice()).toBe("project:cloud:shop");
    expect(state.writes).toEqual([]);
  });
});

describe("a saved project of this Mac or a cloud repository", () => {
  const installed = (name: string) => [{ owner: "harbor", name }];
  it("waits for the installed repositories, and opens with them", async () => {
    const list = later<unknown>();
    state.installed.mockReturnValue(list.promise);
    await open("project:github:harbor/docs");
    expect(busy()).not.toBeNull();
    await act(async () => { list.resolve(installed("docs")); });
    await settle();
    expect(shown()).toContain("project-page-fixture:github:harbor/docs");
    expect(state.writes).toEqual([]);
  });

  it("offers Retry when they can't be read, also for an old repository link", async () => {
    state.installed.mockRejectedValue(down());
    await open("cloud-repo:git:harbor/docs");
    await settle(FAILS);
    expect(retry()).toHaveLength(1);
    state.installed.mockResolvedValue(installed("docs"));
    await act(async () => { retry()[0]!.click(); });
    await settle();
    expect(shown()).toContain("project-page-fixture:github:harbor/docs");
    expect(state.writes).toEqual([]);
  });

  it("asks a manager's own list too before it says that the project is gone", async () => {
    state.organization = organization("org-a", "admin");
    const recipe = later<unknown>();
    state.computer.mockReturnValue(recipe.promise);
    await open("project:github:harbor/docs");
    expect(busy()).not.toBeNull();
    await act(async () => { recipe.resolve({ recipe: { repositories: [] }, builds: [], activeBuildId: null }); });
    await settle();
    expect(shown()).toContain("agents-fixture");
    expect(state.writes).toEqual(["user:providers"]);
  });

  it("opens this Mac's folder at once, without waiting for the cloud", async () => {
    state.projects = [{ id: "docs", name: "docs", repoRoot: "/fixture/docs", originUrl: "https://github.com/harbor/docs.git" }];
    state.installed.mockReturnValue(new Promise(() => {}));
    state.list.mockReturnValue(new Promise(() => {}));
    await open("repo:docs:overview");
    expect(shown()).toContain("project-page-fixture:github:harbor/docs");
  });

  it("leaves a removed folder of this Mac in Personal for the usual first page", async () => {
    state.organization = null;
    state.saved.set("local:section", "repo:gone:overview");
    await open();
    expect(shown()).not.toBe("");
    expect(state.saved.get("local:section")).toBe("user:general");
    expect(state.list).not.toHaveBeenCalled();
  });
});
