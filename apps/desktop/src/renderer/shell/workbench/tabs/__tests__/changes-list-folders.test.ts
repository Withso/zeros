// @vitest-environment jsdom
// The Changes tree joins single-folder chains, shows a folded folder's line
// totals, and keeps folds per workspace across a remount (a workspace switch).
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../scroll-memory", () => ({
  useScrollMemoryRef: () => () => undefined,
}));

import { ChangesList, type RowActions, type Section } from "../changes-tab";
import type { ChangedFile } from "../changes-parse";
import {
  getChangesCollapsedFolders,
  resetChangesCollapsedFoldersForTests,
} from "../changes-collapsed-folders";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const LOCAL = "/workspaces/personal/project";
const CLOUD = "cloud://organization/workspace";

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  localStorage.clear();
  resetChangesCollapsedFoldersForTests();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const file = (path: string, additions: number, deletions: number): ChangedFile => ({
  path,
  status: "modified",
  additions,
  deletions,
  patch: "",
  binary: false,
});
const sections: Section[] = [{
  kind: "changes",
  title: null,
  files: [
    file("apps/desktop/src/a.ts", 4, 1),
    file("apps/desktop/src/b.ts", 2, 3),
    file("README.md", 1, 0),
  ],
} as Section];
const rowActions = (target: string): RowActions => ({
  selected: null,
  busy: false,
  committed: false,
  interactive: false,
  viewedKey: target,
  viewedVersion: 0,
  onSelect: () => undefined,
  onDiscard: () => undefined,
});
const mount = (target: string, searchQuery = "") =>
  act(() => root.render(createElement(ChangesList, {
    sections,
    detailEmptyStateVisible: false,
    view: "tree",
    loading: false,
    error: null,
    turnFilterActive: false,
    rowActions: rowActions(target),
    searchQuery,
    foldKey: target,
  })));
const folder = () => host.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
const fileRows = () => host.querySelectorAll("[data-change-file]").length;

describe.each([LOCAL, CLOUD])("Changes folders in %s", (target) => {
  it("joins the single-folder chain into one row", () => {
    mount(target);
    expect(host.querySelectorAll("button[aria-expanded]")).toHaveLength(1);
    expect(folder().textContent).toBe("apps/desktop/src");
    expect(fileRows()).toBe(3);
  });

  it("shows a folded folder's totals and keeps the fold after a remount", () => {
    mount(target);
    act(() => folder().click());
    expect(folder().getAttribute("aria-expanded")).toBe("false");
    expect(folder().textContent).toBe("apps/desktop/src+6−4");
    expect(fileRows()).toBe(1);
    expect([...getChangesCollapsedFolders(target)]).toEqual(["apps/desktop/src"]);

    act(() => root.unmount());
    root = createRoot(host);
    mount(target);
    expect(folder().getAttribute("aria-expanded")).toBe("false");

    // Another workspace keeps its own folds.
    mount(target === LOCAL ? CLOUD : LOCAL);
    expect(folder().getAttribute("aria-expanded")).toBe("true");
  });

  it("opens folded folders for a search without changing the saved fold", () => {
    mount(target);
    act(() => folder().click());
    mount(target, "a.ts");
    expect(folder().getAttribute("aria-expanded")).toBe("true");
    expect(getChangesCollapsedFolders(target).has("apps/desktop/src")).toBe(true);
  });
});
