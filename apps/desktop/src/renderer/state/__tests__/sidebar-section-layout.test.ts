import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

const toast = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn() }));
vi.mock("../../shared/ui/primitives/elements", async original => ({ ...await original<typeof import("../../shared/ui/primitives/elements")>(), toast }));
vi.mock("../team-sharing-actions", async original => {
  const actual = await original<typeof import("../team-sharing-actions")>();
  return { ...actual, setWorkspacePinned: vi.fn(actual.setWorkspacePinned) };
});

import type { Workspace } from "../../platform/git";
import { setWorkspacePinned } from "../team-sharing-actions";
import { workspacePinned } from "../cloud-workspace-creators";
import { resetPinnedWorkspacesForTests, setLocalWorkspacePinned } from "../pinned-workspaces";
import { adoptLocalSidebarOwnerPreferences, pruneSidebarOwnerPreferences, resetSidebarListPreferencesForTests, sidebarRepositoryFilterOwner } from "../sidebar-list-preferences";
import { deleteSection, moveSection, moveToSection, pinWorkspace, placeSection, resetSections, saveNewSection, setSectionHidden, setSectionsOff, setShownSections, takeOutOfSections } from "../sidebar-section-actions";
import { arrangeSections, resetSectionLayoutForTests, sectionLayout, sectionLayoutChanged } from "../sidebar-section-layout";
import { createOwnSection, ownSections, placeInOwnSection, resetOwnSectionsForTests, type OwnSection } from "../sidebar-sections";

const KEY = "zeros-sidebar-section-layout-v1";
let values: Map<string, string>, full: boolean;
const reopen = (value?: unknown) => {
  if (value !== undefined) values.set(KEY, JSON.stringify(value));
  resetSectionLayoutForTests();
  resetOwnSectionsForTests();
};
beforeEach(() => {
  values = new Map(); full = false; toast.mockClear(); toast.error.mockClear();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { if (full) throw new Error("QuotaExceededError"); values.set(key, value); },
    removeItem: (key: string) => void values.delete(key),
  });
  reopen();
  resetSidebarListPreferencesForTests();
  resetPinnedWorkspacesForTests();
  setShownSections({ owner: "local", onPage: true, onScreen: true });
});

const make = (name: string, owner = "local"): OwnSection => {
  const made = createOwnSection(owner, name);
  if (!made.ok) throw new Error(made.reason);
  return made.value;
};
const names = (owner = "local") => arrangeSections(ownSections(owner), sectionLayout(owner).order).map(id => ownSections(owner).find(section => section.id === id)?.name ?? id);

const undo = () => (toast.mock.lastCall![1] as { action: { onClick: () => void } }).action.onClick();

describe("From automations", () => {
  it("hides and comes back, is kept, and never has a place among the others", () => {
    setSectionHidden("local", "automations", "From automations", true);
    reopen();
    expect(sectionLayout("local").hidden).toEqual(["automations"]);
    expect(sectionLayoutChanged([], sectionLayout("local"), true)).toBe(true);
    // Who no longer has Automations has nothing to reset.
    expect(sectionLayoutChanged([], sectionLayout("local"))).toBe(false);
    expect(placeSection("local", "automations", { side: "before", key: "pinned" })).toBe(false);
    setSectionHidden("local", "automations", "From automations", false);
    expect(sectionLayout("local").hidden).toEqual([]);
    reopen({ local: { order: ["automations", "pinned"], hidden: [], off: false } });
    expect(names()).toEqual(["pinned", "following"]);
  });
});

describe("the order of sections", () => {
  it("starts as Pinned, own sections, Following, with a new one after the last own one wherever that is", () => {
    const week = make("This week"), waiting = make("Waiting");
    expect(names()).toEqual(["pinned", "This week", "Waiting", "following"]);
    placeSection("local", waiting.id, { side: "before", key: "pinned" });
    placeSection("local", week.id, { side: "before", key: "pinned" });
    expect(names()).toEqual(["Waiting", "This week", "pinned", "following"]);
    make("Someday");
    reopen();
    expect(names()).toEqual(["Waiting", "This week", "Someday", "pinned", "following"]);
  });

  it("moves one beside its neighbour in sight, and what is out of sight keeps its place", () => {
    const week = make("This week"), quiet = make("Quiet"), waiting = make("Waiting");
    // Quiet is hidden, and nothing is pinned or followed.
    const inSight = [{ id: week.id, label: "This week" }, { id: waiting.id, label: "Waiting" }];
    moveSection("local", inSight, waiting.id, 0);
    expect(names()).toEqual(["pinned", "Waiting", "This week", "Quiet", "following"]);
    moveSection("local", [...inSight].reverse(), waiting.id, 1);
    expect(names()).toEqual(["pinned", "This week", "Waiting", "Quiet", "following"]);
    for (const [id, to] of [[week.id, -1], [waiting.id, 2], ["mine", 0], [week.id, 0]] as const) moveSection("local", inSight, id, to);
    placeSection("local", "mine", { side: "before", key: "pinned" });
    placeSection("local", quiet.id, { side: "after", key: "mine" });
    expect(names()).toEqual(["pinned", "This week", "Waiting", "Quiet", "following"]);
  });

  it("stands as it was after Delete, and Undo puts the section back after the one it followed", () => {
    const week = make("This week");
    placeSection("local", week.id, { side: "before", key: "pinned" });
    const waiting = make("Waiting"), later = make("Later");
    deleteSection("local", week, []);
    expect(names()).toEqual(["Waiting", "Later", "pinned", "following"]);
    undo();
    expect(names()).toEqual(["This week", "Waiting", "Later", "pinned", "following"]);
    setSectionHidden("local", waiting.id, waiting.name, true);
    deleteSection("local", waiting, []);
    expect(sectionLayout("local").hidden).toEqual([]);
    placeSection("local", week.id, { side: "after", key: later.id });
    undo();
    expect(names()).toEqual(["Later", "This week", "Waiting", "pinned", "following"]);
    expect(sectionLayout("local").hidden).toEqual([waiting.id]);
  });

  it("has something to reset only when it differs from the start", () => {
    const week = make("This week");
    const changed = () => sectionLayoutChanged(ownSections("local"), sectionLayout("local"));
    expect(changed()).toBe(false);
    placeSection("local", week.id, { side: "before", key: "pinned" });
    expect(changed()).toBe(true);
    placeSection("local", week.id, { side: "after", key: "pinned" });
    expect(changed()).toBe(false);
    setSectionHidden("local", week.id, week.name, true);
    expect(changed()).toBe(true);
    deleteSection("local", week, []);
    expect(changed()).toBe(false);
    setSectionsOff("local", true);
    resetSections("local");
    expect(sectionLayout("local")).toEqual({ order: [], hidden: [], off: false });
  });

  it("reads damaged storage as the start, and stays as it was when a move can't be saved", () => {
    for (const damaged of [5, [], { local: 3 }, { local: { order: ["mine", 4, "own-1", "own-1"], hidden: "pinned", off: "yes" } }]) {
      reopen(damaged);
      expect(names()).toEqual(["pinned", "following"]);
      expect(sectionLayout("local")).toMatchObject({ hidden: [], off: false });
    }
    full = true;
    placeSection("local", "following", { side: "before", key: "pinned" });
    expect(names()).toEqual(["pinned", "following"]);
    expect(toast.error).toHaveBeenCalledWith("Couldn't move section", { description: "Try again." });
  });
});

describe("what brings sections back", () => {
  const atlanta = { id: "ws_atlanta", path: "/w/atlanta", repoRoot: "/w", repoSlug: "w", placement: "local", title: "atlanta", branch: "zeros/atlanta" } as unknown as Workspace;

  it("is a workspace moved to one, or a new one", () => {
    const week = make("This week");
    setSectionsOff("local", true);
    moveToSection("local", atlanta, week);
    expect(sectionLayout("local").off).toBe(false);
    setSectionsOff("local", true);
    saveNewSection({ owner: "local", workspace: null }, "Waiting");
    expect(sectionLayout("local").off).toBe(false);
  });

  it("says a move into a hidden section, whose rows don't show", () => {
    const week = make("This week");
    moveToSection("local", atlanta, week);
    expect(toast).not.toHaveBeenCalled();
    setSectionHidden("local", week.id, week.name, true);
    moveToSection("local", atlanta, week);
    expect(toast).toHaveBeenLastCalledWith("atlanta moved to This week", { description: "This week is hidden" });
    expect(sectionLayout("local").hidden).toEqual([week.id]);
  });

  it("takes a workspace out of its section and of Pinned, but out of no section while those are off", async () => {
    const week = make("This week"), pinned = () => workspacePinned(atlanta);
    placeInOwnSection("local", atlanta.id, week.id);
    setLocalWorkspacePinned(atlanta.id, true);
    setSectionsOff("local", true);
    takeOutOfSections("local", atlanta);
    expect([pinned(), ownSections("local")[0]!.workspaceIds]).toEqual([false, [atlanta.id]]);
    setSectionsOff("local", false);
    setLocalWorkspacePinned(atlanta.id, true);
    takeOutOfSections("local", atlanta);
    expect([pinned(), ownSections("local")[0]!.workspaceIds]).toEqual([false, []]);
    takeOutOfSections("local", atlanta);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("keeps a pinned one in the section it was in while it can't be unpinned", async () => {
    const week = make("This week"), waiting = make("Waiting"), kept = () => ownSections("local").map(section => section.workspaceIds.length);
    placeInOwnSection("local", atlanta.id, week.id);
    setLocalWorkspacePinned(atlanta.id, true);
    vi.mocked(setWorkspacePinned).mockRejectedValue(new Error("offline"));
    onTestFinished(() => void vi.mocked(setWorkspacePinned).mockReset());
    for (const move of [() => takeOutOfSections("local", atlanta), () => moveToSection("local", atlanta, waiting)]) {
      move();
      await vi.waitFor(() => expect(toast.error).toHaveBeenCalledWith("Couldn't unpin workspace", { description: "Try again." }));
      expect(kept()).toEqual([1, 0]);
      toast.error.mockClear();
    }
  });

  it("says a pin, or the end of one, that takes the row out of view", async () => {
    const week = make("This week");
    placeInOwnSection("local", atlanta.id, week.id);
    await pinWorkspace(atlanta, true);
    await pinWorkspace(atlanta, false);
    expect(toast).not.toHaveBeenCalled();
    setSectionHidden("local", "pinned", "Pinned", true);
    await pinWorkspace(atlanta, true);
    expect(toast).toHaveBeenLastCalledWith("atlanta pinned", { description: "Pinned is hidden" });
    setSectionHidden("local", week.id, week.name, true);
    await pinWorkspace(atlanta, false);
    expect(toast).toHaveBeenLastCalledWith("atlanta unpinned", { description: "This week is hidden" });
  });
});

describe("whose layout it is", () => {
  const acme = sidebarRepositoryFilterOwner("me", "acme"), beta = sidebarRepositoryFilterOwner("me", "beta");

  it("copies Local's with its sections to a first organization, and goes with one that was left", () => {
    const week = make("This week");
    placeSection("local", week.id, { side: "before", key: "pinned" });
    adoptLocalSidebarOwnerPreferences(acme);
    expect(names(acme)).toEqual(["This week", "pinned", "following"]);
    placeSection(beta, "following", { side: "before", key: "pinned" });
    setSectionHidden(acme, "pinned", "Pinned", true);
    expect(sectionLayout("local").hidden).toEqual([]);
    pruneSidebarOwnerPreferences("me", ["beta"]);
    expect([names(acme), names(beta), names()]).toEqual([["pinned", "following"], ["following", "pinned"], ["This week", "pinned", "following"]]);
  });

  it("leaves an organization that has sections as it is", () => {
    make("This week");
    make("Launch", acme);
    setSectionsOff("local", true);
    setSectionHidden("local", "pinned", "Pinned", true);
    adoptLocalSidebarOwnerPreferences(acme);
    expect(names(acme)).toEqual(["pinned", "Launch", "following"]);
    expect(sectionLayout(acme)).toEqual({ order: [], hidden: [], off: false });
  });
});
