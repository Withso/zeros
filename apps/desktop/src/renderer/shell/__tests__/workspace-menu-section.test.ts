import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Workspace } from "../../platform/git";

const mocks = vi.hoisted(() => ({
  items: [] as Array<{ label: string; checked: boolean; disabled?: string | null; onSelect?: () => void }>,
  toast: Object.assign(vi.fn(), { error: vi.fn() }),
}));
vi.mock("../../shared/ui/primitives/elements", async original => ({
  ...await original<typeof import("../../shared/ui/primitives/elements")>(),
  toast: mocks.toast,
}));
vi.mock("../../shared/ui/primitives/context-menu", () => {
  const pass = ({ children }: { children: ReactNode }) => children;
  return {
    ContextMenuSub: pass, ContextMenuSubContent: pass, ContextMenuSubTrigger: pass, ContextMenuSeparator: () => null,
    ContextMenuItem: ({ children, onSelect, disabledReason }: { children: ReactNode; onSelect?: () => void; disabledReason?: string | null }) => {
      const markup = renderToStaticMarkup(createElement("div", null, children));
      mocks.items.push({ label: /<span[^>]*>([^<]*)<\/span>/.exec(markup)?.[1] ?? "", checked: markup.includes("Current section"), disabled: disabledReason, onSelect });
      return null;
    },
  };
});

import { WorkspaceSectionMenu } from "../../shared/ui/workspace-section-menu";
import { localMainWorkspaceId } from "../../state/local-main-workspace";
import { pinnedWorkspaceIds, resetPinnedWorkspacesForTests, setLocalWorkspacePinned } from "../../state/pinned-workspaces";
import { saveNewSection, setShownSections, startNewSection, useNewSectionDraft, useSectionAnnouncement } from "../../state/sidebar-section-actions";
import { createOwnSection, ownSections, resetOwnSectionsForTests, SECTION_LIMIT } from "../../state/sidebar-sections";

const atlanta = { id: "ws_atlanta", path: "/fixture/.zeros/atlanta", repoRoot: "/fixture", repoSlug: "fixture", status: "in-progress",
  placement: "local", organizationId: null, title: "atlanta", branch: "zeros/atlanta", baseBranch: "main" } as unknown as Workspace;
const afterClose = vi.fn();
const said = () => renderToStaticMarkup(createElement(() => createElement("p", null, useSectionAnnouncement(), "|", useNewSectionDraft()?.owner)));
const menu = (workspace = atlanta) => {
  mocks.items = [];
  const markup = renderToStaticMarkup(createElement(WorkspaceSectionMenu, { workspace, afterClose }));
  return markup ? mocks.items.map(item => `${item.label}${item.checked ? " ✓" : ""}${item.disabled ? ` (${item.disabled})` : ""}`) : null;
};
const choose = (label: string) => mocks.items.find(item => item.label === label)!.onSelect!();
const show = (owner: string, page = { onPage: true, onScreen: true }) => setShownSections({ owner, ...page });
const placed = (owner = "local") => Object.fromEntries(ownSections(owner).map(section => [section.name, section.workspaceIds]));

let values: Map<string, string>, full: boolean;
beforeEach(() => {
  values = new Map(); full = false; mocks.toast.mockClear(); mocks.toast.error.mockClear(); afterClose.mockClear();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null, removeItem: (key: string) => void values.delete(key),
    setItem: (key: string, value: string) => { if (full) throw new Error("QuotaExceededError"); values.set(key, value); },
  });
  resetPinnedWorkspacesForTests();
  resetOwnSectionsForTests();
  show("local");
});

describe("Move to section", () => {
  it("starts with New section… alone, which waits for the menu to close and moves the workspace once it is named", () => {
    expect(menu()).toEqual(["New section…"]);
    choose("New section…");
    expect(afterClose).toHaveBeenCalledOnce();
    expect(placed()).toEqual({});
    expect(saveNewSection({ owner: "local", workspace: atlanta }, "This week")).toBeNull();
    expect(placed()).toEqual({ "This week": ["ws_atlanta"] });
    expect(saveNewSection({ owner: "local", workspace: null }, "this week")).toBe("You already have a section called This week.");
  });

  it("checks the section the workspace is in, moves it to another and takes it out", () => {
    createOwnSection("local", "This week", "ws_atlanta");
    createOwnSection("local", "Waiting");
    expect(menu()).toEqual(["This week ✓", "Waiting", "New section…", "Remove from This week"]);
    choose("Waiting");
    expect(menu()).toEqual(["This week", "Waiting ✓", "New section…", "Remove from Waiting"]);
    choose("Remove from Waiting");
    expect(placed()).toEqual({ "This week": [], Waiting: [] });
  });

  it("unpins a pinned workspace that is moved, and shows no section for one that is only remembered", async () => {
    createOwnSection("local", "This week", "ws_atlanta");
    setLocalWorkspacePinned("ws_atlanta", true);
    expect(menu()).toEqual(["This week", "New section…"]);
    choose("This week");
    await Promise.resolve();
    expect([...pinnedWorkspaceIds()]).toEqual([]);
    expect(menu()).toContain("This week ✓");
  });

  it("changes the sections of the owner the sidebar shows", () => {
    createOwnSection("local", "Home");
    show("acme");
    expect(menu()).toEqual(["New section…"]);
    createOwnSection("acme", "Launch");
    expect(menu()).toEqual(["Launch", "New section…"]);
    choose("Launch");
    expect([placed(), placed("acme")]).toEqual([{ Home: [] }, { Launch: ["ws_atlanta"] }]);
  });

  it("offers no new section where the page has no list to name it in", () => {
    show("local", { onPage: false, onScreen: false });
    expect(menu()).toBeNull();
    createOwnSection("local", "This week");
    expect(menu()).toEqual(["This week"]);
    // Nothing on this page shows the move, so a message does.
    choose("This week");
    expect(mocks.toast).toHaveBeenCalledWith("atlanta moved to This week");
    startNewSection("local");
    expect(said()).toBe("<p>|</p>");
  });

  it("says a move aloud once: not again when the list comes back, and drops an unnamed section with its owner", () => {
    createOwnSection("local", "This week");
    menu();
    choose("This week");
    startNewSection("local");
    expect(said()).toBe("<p>atlanta moved to This week|local</p>");
    show("local", { onPage: true, onScreen: false });
    show("local");
    expect(said()).toBe("<p>|local</p>");
    show("acme");
    expect(said()).toBe("<p>|</p>");
  });

  it("isn't offered for a plain folder or a workspace on another computer", () => {
    createOwnSection("local", "This week");
    expect(menu({ ...atlanta, id: localMainWorkspaceId("fixture") })).toBeNull();
    expect(menu({ ...atlanta, placement: "remote" } as unknown as Workspace)).toBeNull();
  });

  it("says when the limit is reached, and when a move couldn't be saved", () => {
    for (let n = 1; n <= SECTION_LIMIT; n++) createOwnSection("local", `Section ${n}`);
    expect(menu()!.at(-1)).toBe("New section… (50 sections is the limit)");
    startNewSection("local");
    expect(mocks.toast.error).toHaveBeenLastCalledWith("Couldn't create section", { description: "50 sections is the limit." });
    full = true;
    choose("Section 1");
    expect(mocks.toast.error).toHaveBeenLastCalledWith("Couldn't move workspace", { description: "Try again." });
    expect(placed()["Section 1"]).toEqual([]);
  });
});
