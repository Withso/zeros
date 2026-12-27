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
import { addToSection, placeNewWorkspace, saveNewSection, setShownSections, startNewSection, useNewSectionDraft, useSectionAnnouncement } from "../../state/sidebar-section-actions";
import { resetSectionLayoutForTests, sectionLayout, setSectionLayout } from "../../state/sidebar-section-layout";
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
  resetSectionLayoutForTests();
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

  it("lists the sections as the sidebar shows them, hidden ones too", () => {
    const [week, waiting] = ["This week", "Waiting"].map(name => {
      createOwnSection("local", name);
      return ownSections("local").at(-1)!.id;
    });
    setSectionLayout("local", { order: [waiting!, "pinned", week!], hidden: [waiting!] });
    expect(menu()).toEqual(["Waiting", "This week", "New section…"]);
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

describe("Add workspaces and Create", () => {
  const named = (name: string) => ({ ...atlanta, id: `ws_${name}`, path: `/fixture/.zeros/${name}`, title: name, branch: `zeros/${name}` }) as unknown as Workspace;
  const [boston, seville, lisbon] = [named("boston"), named("seville"), named("lisbon")];
  const section = (name: string) => ownSections("local").find(entry => entry.name === name)!;

  it("moves several together, unpins the pinned ones and says so once", async () => {
    createOwnSection("local", "This week");
    createOwnSection("local", "Waiting", "ws_boston");
    setLocalWorkspacePinned("ws_seville", true);
    setLocalWorkspacePinned("ws_other", true);
    expect(addToSection("local", [boston, seville, lisbon], section("This week"))).toBe(true);
    await Promise.resolve();
    expect(placed()).toEqual({ "This week": ["ws_boston", "ws_seville", "ws_lisbon"], Waiting: [] });
    expect([...pinnedWorkspaceIds()]).toEqual(["ws_other"]);
    expect(said()).toBe("<p>3 workspaces moved to This week|</p>");
    expect(mocks.toast).not.toHaveBeenCalled();
    addToSection("local", [boston], section("Waiting"));
    expect(said()).toBe("<p>boston moved to Waiting|</p>");
  });

  it("shows where a workspace went when the filters keep it out of view", () => {
    createOwnSection("local", "This week");
    addToSection("local", [boston, seville, lisbon], section("This week"), 2);
    expect(mocks.toast).toHaveBeenLastCalledWith("3 workspaces moved to This week", { description: "The sidebar's filters hide 2 of them." });
    addToSection("local", [atlanta], section("This week"), 1);
    expect(mocks.toast).toHaveBeenLastCalledWith("atlanta moved to This week", { description: "The sidebar's filters hide it." });
  });

  it("brings sections back when they are off, and names one that is hidden", () => {
    createOwnSection("local", "This week");
    const { id } = section("This week");
    setSectionLayout("local", { off: true });
    addToSection("local", [boston, seville], section("This week"));
    expect(sectionLayout("local").off).toBe(false);
    setSectionLayout("local", { off: true, hidden: [id] });
    placeNewWorkspace({ owner: "local", sectionId: id }, "ws_new");
    expect(sectionLayout("local").off).toBe(false);
    addToSection("local", [lisbon, atlanta], section("This week"), 1);
    expect(mocks.toast).toHaveBeenLastCalledWith("2 workspaces moved to This week", { description: "This week is hidden" });
  });

  it("moves nothing when it can't be saved, or the section is gone", () => {
    createOwnSection("local", "This week");
    const week = section("This week");
    setLocalWorkspacePinned("ws_boston", true);
    full = true;
    expect(addToSection("local", [boston, seville], week)).toBe(false);
    expect(mocks.toast.error).toHaveBeenLastCalledWith("Couldn't move workspaces", { description: "Try again." });
    expect([placed(), [...pinnedWorkspaceIds()]]).toEqual([{ "This week": [] }, ["ws_boston"]]);
    full = false;
    expect(addToSection("acme", [boston], week)).toBe(false);
  });

  it("puts a new workspace in the section Create was given, for the owner it was given", () => {
    createOwnSection("local", "This week");
    const place = { owner: "local", sectionId: section("This week").id };
    show("acme");
    placeNewWorkspace(place, "ws_new");
    expect(placed()).toEqual({ "This week": ["ws_new"] });
    full = true;
    placeNewWorkspace(place, "ws_newer");
    expect(mocks.toast.error).toHaveBeenLastCalledWith("Couldn't put the workspace in its section", { description: "Use Move to section in its menu to try again." });
    // A section deleted while the workspace was being made is no failure.
    mocks.toast.error.mockClear();
    placeNewWorkspace({ ...place, sectionId: "own-gone" }, "ws_newest");
    expect(mocks.toast.error).not.toHaveBeenCalled();
  });
});
