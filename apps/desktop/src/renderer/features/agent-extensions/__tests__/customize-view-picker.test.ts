// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { CustomizeViewPicker, repositoryGroups } from "../customize/customize-view-picker";
import type { CustomizeViewId } from "../customize/customize-view-model";
import type { Project } from "../../../state/projects-store";

vi.mock("../../repositories/repository-icon", () => ({ RepositoryIcon: () => null }));
vi.mock("../../settings/use-settings", () => ({ prefetchSettingsForRepo: vi.fn() }));

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  Element.prototype.scrollIntoView ??= () => {};
});

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const project = { id: "p1", name: "app", repoRoot: "/repos/app", repoSlug: "app" } as unknown as Project;
const render = (view: CustomizeViewId, attention: CustomizeViewId[]) => act(async () => root.render(createElement(CustomizeViewPicker, {
  view, label: view === "local" ? "This computer" : view, organizationName: "Acme", localRepos: [project],
  githubRepos: [{ value: "acme/app", label: "acme/app" }], attention: new Set(attention), onChange: () => {}, onWarmRepositories: () => {}, onOpenGithubSettings: () => {},
})));
const trigger = () => host.querySelector<HTMLButtonElement>("button[aria-label^='Install MCPs for']")!;
const openMenu = () => act(async () => {
  trigger().focus();
  trigger().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
});

describe("the Install MCPs for menu", () => {
  it("names the current view on the trigger and draws no tick or count for it (D24)", async () => {
    await render("user", ["org"]);
    expect(trigger().getAttribute("aria-label")).toBe("Install MCPs for user, another view needs attention");
    await openMenu();
    const rows = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')];
    expect(rows.map((row) => row.textContent)).toEqual([
      "This computerSessions on this computer only",
      "Myselfin AcmeYour own sessions, here and in the cloud",
      "AcmeNeeds attentionEveryone in Acme",
    ]);
    expect(document.querySelectorAll('[role="menuitemradio"] svg')).toHaveLength(0);
    expect(rows[1]!.getAttribute("aria-checked")).toBe("true");
    expect(rows[1]!.getAttribute("data-state")).toBe("checked");
    // The dot sits right after the label: nothing between, nothing after.
    const dot = rows[2]!.querySelector("[data-attention-dot]")!;
    expect(dot.previousElementSibling?.textContent).toBe("Acme");
    expect(dot.nextElementSibling).toBeNull();
    expect(/\d/.test(rows[2]!.textContent ?? "")).toBe(false);
  });

  it("has no attention suffix when only the current view needs attention", async () => {
    await render("org", ["org"]);
    expect(trigger().getAttribute("aria-label")).toBe("Install MCPs for org");
    expect(trigger().querySelector("[data-attention-dot]")).toBeNull();
  });

  it("marks the current repository with the selected fill, not a tick", async () => {
    await render("gh:acme/app", ["repo:p1"]);
    await openMenu();
    const sub = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((node) => node.textContent?.startsWith("Repositories"))!;
    await act(async () => {
      sub.focus();
      sub.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    const items = [...document.querySelectorAll<HTMLElement>('[data-slot="command-item"]')];
    // GitHub accounts first, then the checkouts that aren't one of them.
    expect(items.map((item) => item.textContent)).toEqual(["acme/app", "appNeeds attentionNot on GitHub"]);
    expect(items[0]!.getAttribute("data-current")).toBe("true");
    expect(items[1]!.hasAttribute("data-current")).toBe(false);
    expect([...document.querySelectorAll("[cmdk-group-heading]")].map((node) => node.textContent)).toEqual(["acme · GitHub", "Only on this computer"]);
    expect(document.querySelectorAll('[data-slot="command-item"] svg')).toHaveLength(0);
    expect(document.querySelector('[aria-label="Current"]')).toBeNull();
  });

  it("moves focus into the repository search when the submenu opens from the keyboard", async () => {
    const onChange = vi.fn();
    await act(async () => root.render(createElement(CustomizeViewPicker, {
      view: "local", label: "This computer", organizationName: "Acme", localRepos: [project],
      githubRepos: [{ value: "acme/app", label: "acme/app" }], attention: new Set<CustomizeViewId>(), onChange, onWarmRepositories: () => {}, onOpenGithubSettings: () => {},
    })));
    await openMenu();
    const sub = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((node) => node.textContent?.startsWith("Repositories"))!;
    await act(async () => {
      sub.focus();
      sub.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    const search = document.querySelector<HTMLInputElement>("input[aria-label='Search repositories']")!;
    expect(document.activeElement).toBe(search);
    // cmdk keeps the arrows and Enter: the second row is chosen.
    const key = (name: string) => act(async () => {
      search.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));
    });
    await key("ArrowDown");
    await key("Enter");
    expect(onChange).toHaveBeenCalledWith("repo:p1");
  });

  it("shows Connect GitHub instead of the footer when the organization has no GitHub", async () => {
    const onOpenGithubSettings = vi.fn();
    await act(async () => root.render(createElement(CustomizeViewPicker, {
      view: "local", label: "This computer", organizationName: "Acme", localRepos: [project],
      githubRepos: [], attention: new Set<CustomizeViewId>(), onChange: () => {}, onWarmRepositories: () => {}, onOpenGithubSettings,
    })));
    await openMenu();
    const sub = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((node) => node.textContent?.startsWith("Repositories"))!;
    await act(async () => {
      sub.focus();
      sub.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    const panel = document.querySelector<HTMLElement>("[data-customize-no-github]")!;
    expect(panel.textContent).toContain("Connect GitHub to see the repositories Acme can use in cloud chats.");
    const button = [...panel.querySelectorAll("button")].find((node) => node.textContent === "Connect GitHub")!;
    await act(async () => button.click());
    expect(onOpenGithubSettings).toHaveBeenCalledTimes(1);
  });
});

describe("repositoryGroups", () => {
  it("groups GitHub repositories by account and joins a matching checkout to its row", () => {
    const here = { id: "p1", originUrl: "git@github.com:Acme/App.git" };
    const other = { id: "p2", originUrl: "https://gitlab.com/x/y.git" };
    const { groups, localOnly } = repositoryGroups([
      { value: "acme/app", label: "acme/app" }, { value: "beta/site", label: "beta/site" }, { value: "acme/api", label: "acme/api" },
    ], [here, other]);
    expect(groups.map((group) => [group.owner, group.repos.map((entry) => [entry.repo.value, entry.checkout?.id ?? null])])).toEqual([
      ["acme", [["acme/app", "p1"], ["acme/api", null]]],
      ["beta", [["beta/site", null]]],
    ]);
    expect(localOnly).toEqual([other]);
  });
});
