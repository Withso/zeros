import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Workspace } from "../../platform/git";
import { cloudWorkspaceKey } from "../../platform/bridge/cloud-workspace-key";
import { localMainWorkspaceId } from "../local-main-workspace";
import { adoptLocalSidebarOwnerPreferences, pruneSidebarOwnerPreferences, resetSidebarListPreferencesForTests, sidebarRepositoryFilterOwner } from "../sidebar-list-preferences";
import {
  createOwnSection, deleteOwnSection, forgetSectionWorkspaces, ownSectionLookup, ownSections, placeInOwnSection, renameOwnSection, resetOwnSectionsForTests,
  restoreOwnSection, SECTION_LIMIT, SECTION_NAME_LIMIT, sectionWorkspaceId, setOwnSectionCollapsed, setOwnSectionView, subscribeOwnSections, type OwnSection,
} from "../sidebar-sections";

const KEY = "zeros-sidebar-own-sections-v1";
let values: Map<string, string>;
let full: boolean;
const reopen = (value?: unknown) => {
  if (value !== undefined) values.set(KEY, typeof value === "string" ? value : JSON.stringify(value));
  resetOwnSectionsForTests();
};
beforeEach(() => {
  values = new Map();
  full = false;
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { if (full) throw new Error("QuotaExceededError"); values.set(key, value); },
    removeItem: (key: string) => void values.delete(key),
  });
  resetOwnSectionsForTests();
  resetSidebarListPreferencesForTests();
});

const make = (name: string, workspaceId?: string, owner = "local"): OwnSection => {
  const made = createOwnSection(owner, name, workspaceId);
  if (!made.ok) throw new Error(made.reason);
  return made.value;
};
const listed = (owner = "local") => Object.fromEntries(ownSections(owner).map(section => [section.name, section.workspaceIds]));

describe("own sections", () => {
  it("survive a relaunch with their order, rows and fold, and tell the sidebar once", () => {
    const seen = vi.fn();
    subscribeOwnSections(seen);
    const week = make("  This week ", "ws_a");
    make("Waiting", "ws_b");
    setOwnSectionCollapsed("local", week.id, true);
    setOwnSectionCollapsed("local", week.id, true);
    expect(seen).toHaveBeenCalledTimes(3);
    reopen();
    expect(ownSections("local")).toEqual([
      { id: week.id, name: "This week", workspaceIds: ["ws_a"], collapsed: true },
      { id: expect.stringMatching(/^own-/) as string, name: "Waiting", workspaceIds: ["ws_b"], collapsed: false },
    ]);
  });

  it("holds a workspace in one section, whichever it was put in last", () => {
    const week = make("This week", "ws_a");
    const waiting = make("Waiting", "ws_a");
    expect(listed()).toEqual({ "This week": [], Waiting: ["ws_a"] });
    expect(placeInOwnSection("local", "ws_a", week.id)).toBe(true);
    expect(listed()).toEqual({ "This week": ["ws_a"], Waiting: [] });
    expect(placeInOwnSection("local", "ws_a", null)).toBe(true);
    expect(listed()).toEqual({ "This week": [], Waiting: [] });
    deleteOwnSection("local", waiting.id);
    expect(placeInOwnSection("local", "ws_a", waiting.id)).toBe(false);
  });

  it("moves several at once in one save, from wherever each one is", () => {
    const week = make("This week", "ws_a");
    make("Waiting", "ws_b");
    const seen = vi.fn();
    subscribeOwnSections(seen);
    expect(placeInOwnSection("local", ["ws_b", "ws_c", "ws_a", "ws_c"], week.id)).toBe(true);
    expect(listed()).toEqual({ "This week": ["ws_a", "ws_b", "ws_c"], Waiting: [] });
    expect(seen).toHaveBeenCalledOnce();
    // Nothing to change is no save, and one bad id moves nothing.
    expect(placeInOwnSection("local", ["ws_a", "ws_c"], week.id)).toBe(true);
    expect(placeInOwnSection("local", ["ws_d", ""], week.id)).toBe(false);
    expect(seen).toHaveBeenCalledOnce();
    expect(placeInOwnSection("local", ["ws_a", "ws_b", "ws_d"], null)).toBe(true);
    expect(listed()).toEqual({ "This week": ["ws_c"], Waiting: [] });
    full = true;
    expect(placeInOwnSection("local", ["ws_a", "ws_b"], week.id)).toBe(false);
    expect(listed()).toEqual({ "This week": ["ws_c"], Waiting: [] });
  });

  it("refuses a name that is taken, in any capitals, and Zeros' own names", () => {
    make("This week");
    const waiting = make("Waiting");
    for (const name of ["this WEEK", " This week "])
      expect(createOwnSection("local", name)).toEqual({ ok: false, reason: "You already have a section called This week." });
    for (const name of ["Pinned", "my workspaces", "FOLLOWING", "Archived"])
      expect(createOwnSection("local", name)).toMatchObject({ ok: false, reason: `Zeros already has a section called ${name}.` });
    expect(renameOwnSection("local", waiting.id, "THIS week")).toMatchObject({ ok: false });
    expect(createOwnSection("local", "   ").ok).toBe(false);
    expect(createOwnSection("local", "a\u200bb")).toMatchObject({ ok: false });
    expect(createOwnSection("local", "é".repeat(SECTION_NAME_LIMIT + 1))).toMatchObject({ ok: false });
    expect(createOwnSection("local", "😀".repeat(SECTION_NAME_LIMIT)).ok).toBe(true);
  });

  it("renames in place, and lets a name change only its capitals", () => {
    const week = make("This week", "ws_a");
    make("Waiting");
    expect(renameOwnSection("local", week.id, "THIS WEEK")).toMatchObject({ ok: true });
    expect(listed()).toEqual({ "THIS WEEK": ["ws_a"], Waiting: [] });
    expect(ownSections("local")[0]!.id).toBe(week.id);
  });

  it("stops at the limit, for a new one and for Undo", () => {
    for (let n = 1; n <= SECTION_LIMIT; n++) make(`Section ${n}`);
    expect(createOwnSection("local", "One more")).toEqual({ ok: false, reason: "50 sections is the limit." });
    const deleted = deleteOwnSection("local", ownSections("local")[0]!.id)!;
    make("One more");
    expect(restoreOwnSection("local", deleted)).toEqual({ ok: false, reason: "50 sections is the limit." });
  });

  it("comes back with Undo: name, place, fold and rows, except a row moved since", () => {
    make("First");
    const week = make("This week", "ws_a");
    placeInOwnSection("local", "ws_b", week.id);
    setOwnSectionCollapsed("local", week.id, true);
    const last = make("Last");
    const deleted = deleteOwnSection("local", week.id)!;
    expect(Object.keys(listed())).toEqual(["First", "Last"]);
    placeInOwnSection("local", "ws_b", last.id);
    expect(restoreOwnSection("local", deleted)).toMatchObject({ ok: true });
    expect(listed()).toEqual({ First: [], "This week": ["ws_a"], Last: ["ws_b"] });
    expect(ownSections("local")[1]).toMatchObject({ id: week.id, collapsed: true });
    // A second press, and a name taken meanwhile, make no twin.
    expect(restoreOwnSection("local", deleted).ok).toBe(true);
    expect(ownSections("local")).toHaveLength(3);
    const again = deleteOwnSection("local", week.id)!;
    make("this week");
    expect(restoreOwnSection("local", again)).toMatchObject({ ok: false });
  });

  it("stays as it was when a change can't be saved, and says so", () => {
    const week = make("This week", "ws_a");
    full = true;
    expect(createOwnSection("local", "Waiting")).toEqual({ ok: false, reason: "Try again." });
    expect(renameOwnSection("local", week.id, "Later")).toEqual({ ok: false, reason: "Try again." });
    expect(placeInOwnSection("local", "ws_b", week.id)).toBe(false);
    expect(deleteOwnSection("local", week.id)).toBeNull();
    expect(listed()).toEqual({ "This week": ["ws_a"] });
  });

  it("reads damaged storage without losing what is good", () => {
    for (const damaged of ["{", [], 5, { local: 3 }]) {
      reopen(damaged);
      expect(ownSections("local")).toEqual([]);
    }
    reopen({ local: [null, { id: "mine", name: "Fake" }, { id: "own-1", name: " " }, { id: "own-2", name: "Good", workspaceIds: ["ws_a", 4, "ws_a"] },
      { id: "own-2", name: "Twin" }, { id: "own-3", name: "Second", workspaceIds: ["ws_a", "ws_b"], collapsed: "yes" }] });
    expect(ownSections("local")).toEqual([
      { id: "own-2", name: "Good", workspaceIds: ["ws_a"], collapsed: false },
      { id: "own-3", name: "Second", workspaceIds: ["ws_b"], collapsed: false },
    ]);
  });
});

describe("whose sections they are", () => {
  const org = "11111111-1111-4111-8111-111111111111", other = "22222222-2222-4222-8222-222222222222";
  const acme = sidebarRepositoryFilterOwner("me", org), beta = sidebarRepositoryFilterOwner("me", other);

  it("keeps each owner apart, and gives a first organization the Local ones", () => {
    make("Acme launch", "ws_a", acme);
    make("Home", "ws_a");
    expect(listed(acme)).toEqual({ "Acme launch": ["ws_a"] });
    adoptLocalSidebarOwnerPreferences(acme);
    adoptLocalSidebarOwnerPreferences(beta);
    expect(listed(acme)).toEqual({ "Acme launch": ["ws_a"] });
    expect(listed(beta)).toEqual({ Home: ["ws_a"] });
  });

  it("goes with an organization that was left, and with a deleted workspace everywhere", () => {
    make("Acme launch", "ws_a", acme);
    make("Beta", "ws_b", beta);
    make("Home", "ws_a");
    pruneSidebarOwnerPreferences("me", [other]);
    expect(listed(acme)).toEqual({});
    expect(listed(beta)).toEqual({ Beta: ["ws_b"] });
    forgetSectionWorkspaces(["ws_a", "ws_unknown"]);
    expect(listed()).toEqual({ Home: [] });
    reopen();
    expect(listed()).toEqual({ Home: [] });
  });

  it("finds a cloud workspace by its key, and offers none for a folder or another computer", () => {
    const key = cloudWorkspaceKey({ organizationId: org, workspaceId: other });
    const cloud = { id: key, path: key, placement: "cloud" } as Workspace;
    const local = { id: "ws_a", path: "/w/a", placement: "local" } as unknown as Workspace;
    const week = make("This week", sectionWorkspaceId(cloud)!);
    placeInOwnSection("local", "ws_a", week.id);
    const sectionOf = ownSectionLookup(ownSections("local"));
    expect([sectionOf(cloud), sectionOf(local), sectionOf({ ...local, id: "ws_b" })]).toEqual([week.id, week.id, null]);
    expect(sectionWorkspaceId({ ...local, id: localMainWorkspaceId("repo") })).toBeNull();
    expect(sectionWorkspaceId({ ...local, placement: "remote" } as unknown as Workspace)).toBeNull();
  });

  describe("own Group, Sort and Filter", () => {
    const view = () => ownSections("local")[0]!.view;
    const stored = () => (JSON.parse(values.get(KEY)!) as { local: OwnSection[] }).local[0];

    it("start as the list's, change one at a time, survive a relaunch and leave nothing behind once undone", () => {
      const week = make("This week", "ws_a");
      expect(view()).toBeUndefined();
      expect(setOwnSectionView("local", week.id, { group: "none" })).toBe(true);
      expect(setOwnSectionView("local", week.id, { statuses: ["idle", "needs-you"], unreadOnly: true })).toBe(true);
      reopen();
      const changed = { group: "none", sort: null, direction: "desc", statuses: ["needs-you", "idle"], prStates: [], unreadOnly: true };
      expect(view()).toEqual(changed);
      renameOwnSection("local", week.id, "Now");
      setOwnSectionCollapsed("local", week.id, true);
      placeInOwnSection("local", "ws_b", week.id);
      expect(view()).toEqual(changed);
      setOwnSectionView("local", week.id, { group: null, statuses: [], unreadOnly: false });
      expect(view()).toBeUndefined();
      expect(stored()).not.toHaveProperty("view");
    });

    it("keep a direction only with a sort of its own", () => {
      const week = make("This week");
      setOwnSectionView("local", week.id, { direction: "asc" });
      expect(view()).toBeUndefined();
      setOwnSectionView("local", week.id, { sort: "created", direction: "asc" });
      expect(view()).toMatchObject({ sort: "created", direction: "asc" });
      setOwnSectionView("local", week.id, { group: "none", sort: null });
      expect(view()).toMatchObject({ group: "none", sort: null, direction: "desc" });
    });

    it("tell the sidebar only about a change, and stay as they were when it can't be saved", () => {
      const week = make("This week");
      const seen = vi.fn();
      subscribeOwnSections(seen);
      setOwnSectionView("local", week.id, { sort: null });
      expect(seen).not.toHaveBeenCalled();
      full = true;
      expect(setOwnSectionView("local", week.id, { sort: "name" })).toBe(false);
      expect(view()).toBeUndefined();
      expect(setOwnSectionView("local", "own-gone", { sort: "name" })).toBe(false);
    });

    it("come back with Undo, and go along when the Local sections are copied at sign-in", () => {
      const week = make("This week", "ws_a");
      setOwnSectionView("local", week.id, { prStates: ["open"] });
      restoreOwnSection("local", deleteOwnSection("local", week.id)!);
      expect(view()).toMatchObject({ prStates: ["open"] });
      const owner = sidebarRepositoryFilterOwner("user", "org");
      adoptLocalSidebarOwnerPreferences(owner);
      setOwnSectionView("local", week.id, { prStates: [] });
      expect(ownSections(owner)[0]!.view).toMatchObject({ prStates: ["open"] });
    });

    it("drop choices they don't know", () => {
      const damaged = (value: unknown) => {
        reopen({ local: [{ id: "own-a", name: "This week", workspaceIds: [], collapsed: false, view: value }] });
        return view();
      };
      for (const value of [null, "none", [], { group: "repository", sort: "size", statuses: "idle", prStates: ["later"], unreadOnly: 1 }]) expect(damaged(value)).toBeUndefined();
      expect(damaged({ sort: "name", direction: "up", statuses: ["idle", "gone", "idle"], extra: true }))
        .toEqual({ group: null, sort: "name", direction: "desc", statuses: ["idle"], prStates: [], unreadOnly: false });
    });
  });
});
