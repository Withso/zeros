import { createElement, Fragment, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

vi.mock("../../shared/ui/primitives", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../shared/ui/primitives")>()),
  Tooltip: ({ label, children }: { label: ReactNode; children: ReactNode }) =>
    createElement(Fragment, null, createElement("span", { "data-tooltip": label }), children),
}));
vi.mock("../../state/workspace-store", () => ({ useWorkspaceStore: () => true }));
vi.mock("../conversation/workspace-link-actions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../conversation/workspace-link-actions")>()),
  useWorkspaceLinkActions: () => ({}),
}));
vi.mock("../conversation/workspace-branch-label", () => ({
  useCheckedOutBranch: () => undefined,
  renameCheckedOutBranch: vi.fn(),
  WorkspaceBranchLabel: () => null,
}));

import { LocalWorkspaceDetails } from "../conversation/local-workspace-details";
import { WorkspaceIdentityTrigger } from "../conversation/workspace-identity";
import { Popover } from "../../shared/ui/primitives/popover";

/** The identity control's tooltip, the first one rendered. */
const tooltip = (html: string) => /data-tooltip="([^"]*)"/.exec(html)?.[1];

it("names a managed Local workspace's folder in its tooltip", () => {
  const html = renderToStaticMarkup(createElement(LocalWorkspaceDetails, {
    folder: "/Users/alex/.zeros/worktrees/zeros/lupine-1a2b", name: "w-310", title: "Fix login",
  }));
  expect(tooltip(html)).toBe("Fix login · w-310 · lupine-1a2b");
});

it("does not repeat a folder the name or title already shows", () => {
  const html = (props: { folder: string; name: string; title?: string }) =>
    renderToStaticMarkup(createElement(LocalWorkspaceDetails, props));
  expect(tooltip(html({ folder: "/Users/alex/marketing-site", name: "marketing-site" }))).toBe("marketing-site");
  expect(tooltip(html({ folder: "/Users/alex/site/", name: "w-4", title: "site" }))).toBe("site · w-4");
});

it("leaves the cloud tooltip without a folder", () => {
  const html = renderToStaticMarkup(createElement(Popover, null,
    createElement(WorkspaceIdentityTrigger, { name: "w-7", title: "Fix login", placement: "cloud", open: false })));
  expect(tooltip(html)).toBe("Fix login · w-7");
});
