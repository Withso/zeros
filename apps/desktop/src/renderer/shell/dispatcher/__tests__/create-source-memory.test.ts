// @vitest-environment jsdom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { DispatcherBase } from "../dispatcher-source";
import type { Project } from "../../../state/projects-store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const catalog = {
  remotes: [{ name: "origin", url: "https://github.com/example/repo", isGitHub: true }],
  effectiveRemote: "origin", remoteExists: true, baseExplicit: false, effectiveBase: "main", detectedDefault: "main",
  listedRemote: "origin", branchSource: "remote", branches: [{ name: "main", lastCommitDate: 0 }, { name: "feature", lastCommitDate: 0 }],
};
vi.mock("../../../platform/bridge/use-bridge", () => ({ useBridgeStatus: () => "connected" }));
vi.mock("../../../features/repositories/repository-icon", () => ({ RepositoryIcon: () => null }));
vi.mock("../../../state/use-recovering-read", async () => {
  const caches = await vi.importActual<typeof import("../../../state/read-caches")>("../../../state/read-caches");
  return {
    useRecoveringRead: (cache: unknown) => ({
      loading: false, refreshing: false, error: null, refresh: () => {}, updatedAt: 1,
      data: cache === caches.createBranchCatalogCache || cache === caches.createRemoteCatalogCache ? catalog : [],
    }),
  };
});

import { CloudComputerSourcePicker } from "../cloud-computer-source";
import { CreateFromSource } from "../create-from-source";
import { createSourceTabStorageKey } from "../create-source-tab";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  Element.prototype.scrollIntoView ??= () => {};
});

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  localStorage.clear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const render = (element: ReactElement) => act(() => root.render(createElement(TooltipProvider, null, element)));
const project = { id: "repo", name: "repo", repoRoot: "/fixture/repo", repoSlug: "repo", originUrl: "https://github.com/example/repo" } as Project;
const repository = { id: "example/repo", owner: "example", name: "repo", defaultBranch: "main" };
const pr: DispatcherBase = { kind: "pr", label: "#7 Fix it", branch: "refs/heads/fix", prNumber: 7, prUrl: "https://github.com/example/repo/pull/7" } as DispatcherBase;
const feature: DispatcherBase = { kind: "branch", label: "feature", branch: "refs/heads/feature", source: "github" } as DispatcherBase;

const issueActions = { onPick: () => {}, onOpenSettings: () => {} };
const local = (value: DispatcherBase | null, onChange = vi.fn()) => createElement(CreateFromSource, { project, value, onChange, issueActions });
const cloud = (value: DispatcherBase | null, onChange = vi.fn()) =>
  createElement(CloudComputerSourcePicker, { readKey: "source", repository, defaultBranch: "main", value, onChange, active: true, disabled: false, issueActions });
/** A computer's own menu, with GitHub's lists. */
const computer = (value: DispatcherBase | null, onChange = vi.fn()) =>
  createElement(CloudComputerSourcePicker, { readKey: "source", placement: "computer", repository, defaultBranch: "main", value, onChange, active: true, disabled: false, issueActions });

const trigger = () => document.querySelector<HTMLElement>("[data-create-source-trigger]")!;
const clear = () => document.querySelector<HTMLElement>("[data-create-source-clear]");
const activeTab = () => document.querySelector('[role="tab"][data-state="active"]')?.textContent;
const tab = (name: string) => [...document.querySelectorAll<HTMLElement>('[role="tab"]')].find(node => node.textContent?.includes(name))!;
// Radix tabs activate on mousedown.
const press = (node: HTMLElement) => act(() => { node.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })); });
const openPicker = () => act(() => trigger().click());
const closePicker = () => act(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });

describe.each([
  ["Local", local, "Pull requests", "local"],
  ["cloud", cloud, "Pull requests", "cloud"],
  ["another computer's", computer, "Pull requests", "computer"],
])("%s 'Create from'", (_, picker, prsLabel, placement) => {
  it("remembers the issues too, though none becomes the source", () => {
    render(picker(null));
    openPicker();
    press(tab("Issues"));
    closePicker();
    expect(JSON.parse(localStorage.getItem(createSourceTabStorageKey)!)[placement]).toBe("issues");
    openPicker();
    expect(activeTab()).toBe("Issues");
  });

  it("reopens on the tab used last when no source is chosen", () => {
    render(picker(null));
    openPicker();
    expect(activeTab()).not.toContain(prsLabel);
    press(tab(prsLabel));
    expect(activeTab()).toContain(prsLabel);
    expect(JSON.parse(localStorage.getItem(createSourceTabStorageKey)!)[placement]).toBe("prs");
    closePicker();
    // A new Create (a remount) still opens on Pull requests.
    act(() => root.unmount());
    root = createRoot(host);
    render(picker(null));
    openPicker();
    expect(activeTab()).toContain(prsLabel);
  });

  it("opens a chosen source's own tab over the remembered one", () => {
    localStorage.setItem(createSourceTabStorageKey, JSON.stringify({ [placement]: "prs" }));
    render(picker(feature));
    openPicker();
    expect(activeTab()).not.toContain(prsLabel);
  });

  it("clears a chosen source back to the default branch", () => {
    const onChange = vi.fn();
    render(picker(null, onChange));
    expect(clear()).toBeNull();
    render(picker(pr, onChange));
    expect(clear()?.getAttribute("aria-label")).toBe("Use default branch");
    act(() => clear()!.click());
    expect(onChange).toHaveBeenCalledWith(null);
  });
});
