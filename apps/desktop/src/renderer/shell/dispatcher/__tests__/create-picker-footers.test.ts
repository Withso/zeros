// @vitest-environment jsdom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { CloudProject, CloudProjects } from "../../../platform/cloud-github-levels";
import type { Project } from "../../../state/projects-store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({ navigate: vi.fn(), dispatch: vi.fn() }));
vi.mock("../../../state/store", () => ({ useWorkspaceDispatch: () => mocks.dispatch }));
vi.mock("../../../features/settings/settings-navigation", () => ({ requestUserSettingsSection: mocks.navigate }));
vi.mock("../../../features/repositories/repository-icon", () => ({ RepositoryIcon: () => null }));

import { CloudComputerRepositoryPicker } from "../cloud-computer-repository-picker";
import { CloudProjectPicker } from "../cloud-project-picker";
import { LocalProjectPicker } from "../local-project-picker";

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  Element.prototype.scrollIntoView ??= () => {};
});

let root: Root | null = null;
let host: HTMLDivElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
  vi.clearAllMocks();
});

function render(element: ReactElement) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(element));
  const menu = document.querySelector<HTMLElement>('[role="menu"]')!;
  const labels = (selector: string) =>
    [...(menu.querySelector(selector)?.querySelectorAll('[role="menuitem"]') ?? [])].map(node => node.textContent);
  return { menu, rows: labels('[data-slot="dropdown-menu-rows"]'), footer: labels('[data-slot="dropdown-menu-footer"]') };
}
const item = (name: string) =>
  [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(node => node.textContent === name)!;
const arrow = (key: "ArrowDown" | "ArrowUp") =>
  act(async () => {
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    await new Promise(resolve => setTimeout(resolve, 0));
  });

const many = (count: number) => Array.from({ length: count }, (_, index) => `project-${index + 1}`);
const localProject = (name: string) => ({ id: name, name, repoRoot: `/fixture/${name}`, repoSlug: name, originUrl: null, addedAt: 0 }) as Project;
const local = (names: string[], actions = { open: vi.fn(), github: vi.fn(), scratch: vi.fn() }) =>
  createElement(LocalProjectPicker, {
    projects: names.map(localProject), selected: null, open: true, onOpenChange: vi.fn(), disabled: false,
    onSelect: vi.fn(), warm: vi.fn(), onOpenProject: actions.open, onOpenGithubProject: actions.github, onQuickStart: actions.scratch,
  });
const repository = (name: string) => ({ id: `example/${name}`, owner: "example", name, defaultBranch: "main" });
const cloudRepositories = (names: string[]) =>
  createElement(CloudComputerRepositoryPicker, {
    repositories: names.map(repository), selected: null, active: true, open: true, onOpenChange: vi.fn(), disabled: false,
    onSelect: vi.fn(), warm: vi.fn(),
  });
const cloudProject = (name: string) => ({ id: name, name, level: "organization", repositories: [] }) as unknown as CloudProject;
const cloudProjects = (names: string[]) =>
  createElement(CloudProjectPicker, {
    projects: { projects: names.map(cloudProject), personalAllowed: true, canCreateOrganization: true } as unknown as CloudProjects,
    selected: null, rememberedId: null, organizationName: "Example", active: true, open: true, onOpenChange: vi.fn(), disabled: false,
    onSelect: vi.fn(), warm: vi.fn(), onNewProject: vi.fn(),
  });

describe("Create's project pickers", () => {
  it.each([
    ["Local projects", local, ["Open project", "Open GitHub project", "Start from scratch"]],
    ["cloud repositories", cloudRepositories, ["Add repository"]],
    ["cloud projects", cloudProjects, ["New project", "Manage projects"]],
  ])("pin the %s add actions below the scrolling rows", (_, picker, actions) => {
    const names = many(40);
    const { rows, footer } = render(picker(names));
    expect(rows.map(row => row?.replace(/^example\//, ""))).toEqual(names);
    expect(footer).toEqual(actions);
  });

  it.each([
    ["Local projects", local, ["Open project", "Open GitHub project", "Start from scratch"]],
    ["cloud repositories", cloudRepositories, ["Add repository"]],
    ["cloud projects", cloudProjects, ["New project", "Manage projects"]],
  ])("show only the %s footer for an empty list", (_, picker, actions) => {
    const { menu, rows, footer } = render(picker([]));
    expect(rows).toEqual([]);
    expect(footer).toEqual(actions);
    expect([...menu.children].map(child => child.getAttribute("data-slot"))).toEqual(["dropdown-menu-footer"]);
  });

  it.each([
    ["Local projects", local, "project-3", "Open project"],
    ["cloud repositories", cloudRepositories, "example/project-3", "Add repository"],
    ["cloud projects", cloudProjects, "project-3", "New project"],
  ])("reach the %s footer from the last row by keyboard and back", async (_, picker, last, first) => {
    render(picker(many(3)));
    act(() => item(last).focus());
    await arrow("ArrowDown");
    expect(document.activeElement?.textContent).toBe(first);
    await arrow("ArrowUp");
    expect(document.activeElement?.textContent).toBe(last);
  });

  it("keeps what each Local action does", () => {
    const actions = { open: vi.fn(), github: vi.fn(), scratch: vi.fn() };
    render(local(many(2), actions));
    for (const name of ["Open project", "Open GitHub project", "Start from scratch"]) act(() => item(name).click());
    expect([actions.open, actions.github, actions.scratch].map(action => action.mock.calls.length)).toEqual([1, 1, 1]);
  });

  it("marks, warms and selects Local project rows", () => {
    const projects = many(3).map(localProject);
    const warm = vi.fn();
    const select = vi.fn();
    render(createElement(LocalProjectPicker, {
      projects, selected: projects[1]!, open: true, onOpenChange: vi.fn(), disabled: false, onSelect: select, warm,
      onOpenProject: vi.fn(), onOpenGithubProject: vi.fn(), onQuickStart: vi.fn(),
    }));
    expect(document.querySelectorAll('[role="menuitem"][data-selected="true"]')).toHaveLength(1);
    expect(item("project-2").getAttribute("data-selected")).toBe("true");
    act(() => item("project-3").dispatchEvent(new MouseEvent("pointerover", { bubbles: true })));
    act(() => item("project-1").focus());
    expect(warm.mock.calls.map(([project]) => (project as Project).id)).toEqual(expect.arrayContaining(["project-3", "project-1"]));
    act(() => item("project-3").click());
    expect(select).toHaveBeenCalledWith("project-3");
  });
});

const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
const search = () => document.querySelector<HTMLInputElement>('[data-slot="dropdown-menu-search"]');
const type = (value: string) => act(() => {
  const input = search()!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
});
const key = (target: Element, name: string) =>
  act(() => { target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })); });
const rowLabels = () =>
  [...document.querySelectorAll('[data-slot="dropdown-menu-rows"] [role="menuitem"]')].map(node => node.textContent?.replace(/^example\//, ""));
const footerLabels = () =>
  [...document.querySelectorAll('[data-slot="dropdown-menu-footer"] [role="menuitem"]')].map(node => node.textContent);

describe("Create's project picker search", () => {
  const names = ["delta", "Alpha", "echo", "charlie", "Bravo", "project-10", "project-9"];
  it.each([
    ["Local projects", local],
    ["cloud repositories", cloudRepositories],
    ["cloud projects", cloudProjects],
  ])("sorts the %s by name, ignoring case", (_, picker) => {
    render(picker(names));
    expect(rowLabels()).toEqual(["Alpha", "Bravo", "charlie", "delta", "echo", "project-9", "project-10"]);
  });

  it.each([
    ["Local projects", local, "No projects match", ["Open project", "Open GitHub project", "Start from scratch"]],
    ["cloud repositories", cloudRepositories, "No repositories match", ["Add repository"]],
    ["cloud projects", cloudProjects, "No projects match", ["New project", "Manage projects"]],
  ])("filters the %s from a focused search, keeping the footer", async (_, picker, empty, actions) => {
    render(picker(names));
    await flush();
    expect(document.activeElement).toBe(search());
    type("CH");
    expect(rowLabels()).toEqual(["charlie", "echo"]);
    expect(footerLabels()).toEqual(actions);
    type("zzz");
    expect(rowLabels()).toEqual([]);
    expect(document.querySelector('[role="status"]')?.textContent).toBe(empty);
    expect(footerLabels()).toEqual(actions);
  });

  it.each([
    ["Local projects", local],
    ["cloud repositories", cloudRepositories],
    ["cloud projects", cloudProjects],
  ])("shows no search for four %s", (_, picker) => {
    render(picker(many(4)));
    expect(search()).toBeNull();
  });

  it("moves between the search and the rows by keyboard and picks the first match with Enter", async () => {
    const select = vi.fn();
    render(createElement(LocalProjectPicker, {
      projects: names.map(localProject), selected: null, open: true, onOpenChange: vi.fn(), disabled: false, onSelect: select, warm: vi.fn(),
      onOpenProject: vi.fn(), onOpenGithubProject: vi.fn(), onQuickStart: vi.fn(),
    }));
    await flush();
    key(search()!, "ArrowDown");
    expect(document.activeElement?.textContent).toBe("Alpha");
    // Typing on a row keeps filtering instead of jumping by first letter.
    key(document.activeElement!, "e");
    expect(document.activeElement).toBe(search());
    expect(search()!.value).toBe("e");
    key(search()!, "ArrowDown");
    key(document.activeElement!, "ArrowUp");
    expect(document.activeElement).toBe(search());
    type("bra");
    key(search()!, "Enter");
    expect(select).toHaveBeenCalledWith("Bravo");
  });

  it.each([
    ["Local projects", () => createElement(LocalProjectPicker, {
      projects: [localProject("a-very-long-project-name-that-truncates")], selected: localProject("a-very-long-project-name-that-truncates"),
      open: false, onOpenChange: vi.fn(), disabled: false, onSelect: vi.fn(), warm: vi.fn(),
      onOpenProject: vi.fn(), onOpenGithubProject: vi.fn(), onQuickStart: vi.fn(),
    }), "a-very-long-project-name-that-truncates"],
    ["cloud repositories", () => createElement(CloudComputerRepositoryPicker, {
      repositories: [repository("a-very-long-repository-name")], selected: repository("a-very-long-repository-name"), active: true, open: false,
      onOpenChange: vi.fn(), disabled: false, onSelect: vi.fn(), warm: vi.fn(),
    }), "example/a-very-long-repository-name"],
    ["cloud projects", () => createElement(CloudProjectPicker, {
      projects: { projects: [cloudProject("a-very-long-project")], personalAllowed: true, canCreateOrganization: true } as unknown as CloudProjects,
      selected: cloudProject("a-very-long-project"), rememberedId: null, organizationName: "Example", active: true, open: false,
      onOpenChange: vi.fn(), disabled: false, onSelect: vi.fn(), warm: vi.fn(), onNewProject: null,
    }), "a-very-long-project"],
  ])("names the chosen %s in full on the button's tooltip", async (_, picker, full) => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => root!.render(picker()));
    act(() => document.querySelector<HTMLElement>('[aria-label="Choose project"]')!.focus());
    await flush();
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(full);
  });
});
