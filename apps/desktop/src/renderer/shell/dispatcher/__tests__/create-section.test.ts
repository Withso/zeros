// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { create } from "zustand";
import { createComposerDraftKey, createComposerDrafts } from "../../../state/create-composer-drafts";
import { setShownSections } from "../../../state/sidebar-section-actions";
import { createOwnSection, resetOwnSectionsForTests, type OwnSectionId } from "../../../state/sidebar-sections";
import {
  chooseCreateSection, openCreateSection, resetCreateSectionForTests, restoreCreateSection, settleCreateSection, useCreateSection,
} from "../create-section";

vi.hoisted(() => Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }));

const key = (project: string, placement: "local" | "cloud" = "local") => createComposerDraftKey({ owner: "local", placement, project });
const web = key("/web"), api = key("/api"), cloud = key("acme/web", "cloud");
const write = (prompt: string, text = "Fix the menu") => void createComposerDrafts.set(prompt, { text, attachments: [] });

let root: Root | null = null;
let week: OwnSectionId, later: OwnSectionId;
let section: string | null;
/** The page follows a store, like the project that Create is opened for. */
const useShown = create<{ prompt: string | null }>(() => ({ prompt: null }));
function Page() {
  section = useCreateSection(useShown(state => state.prompt)).value?.name ?? null;
  return null;
}
const page = (prompt: string | null) => act(() => {
  useShown.setState({ prompt });
  if (root) return;
  root = createRoot(document.createElement("div"));
  root.render(createElement(Page));
});
const leave = () => { act(() => root?.unmount()); root = null; };
const open = (prompt: string, id?: OwnSectionId | null) => act(() => {
  openCreateSection(id);
  page(prompt);
});
const make = (name: string) => {
  const made = createOwnSection("local", name);
  if (!made.ok) throw new Error(made.reason);
  return made.value.id;
};

beforeEach(() => {
  localStorage.clear();
  resetOwnSectionsForTests();
  resetCreateSectionForTests();
  setShownSections({ owner: "local", onPage: true, onScreen: true });
  week = make("This week");
  later = make("Later");
});
afterEach(() => {
  leave();
  for (const prompt of [web, api, cloud]) createComposerDrafts.delete(prompt);
});

describe("Create's section", () => {
  it("stays with an unsent prompt, whichever way somebody comes back to it", () => {
    open(web, week);
    write(web);
    leave();
    open(web);
    expect(section).toBe("This week");
    // + or ⌘N while it is on screen.
    open(web);
    expect(section).toBe("This week");
    act(() => chooseCreateSection(later));
    leave();
    open(web);
    expect(section).toBe("Later");
    act(() => chooseCreateSection(null));
    leave();
    open(web);
    expect(section).toBeNull();
  });

  it("starts at None where nothing is written", () => {
    open(web, week);
    leave();
    open(web);
    expect(section).toBeNull();
    // Its words were deleted again.
    act(() => chooseCreateSection(week));
    write(web);
    leave();
    createComposerDrafts.delete(web);
    open(web);
    expect(section).toBeNull();
  });

  it("follows the + it is opened from, also over a prompt that waits", () => {
    open(web, week);
    write(web);
    open(web, later);
    expect(section).toBe("Later");
    open(web, null);
    expect(section).toBeNull();
    leave();
    open(web);
    expect(section).toBeNull();
  });

  it("never goes from one project's prompt to another's", () => {
    write(api);
    open(web, week);
    write(web);
    // Picked in Create.
    page(api);
    expect(section).toBeNull();
    act(() => chooseCreateSection(later));
    page(web);
    expect(section).toBe("This week");
    page(api);
    expect(section).toBe("Later");
    // Opened from a +, while the other one is on screen.
    open(web, null);
    open(api);
    expect(section).toBe("Later");
    open(web);
    expect(section).toBeNull();
  });

  it("goes along to a project without a prompt", () => {
    open(web, week);
    page(null);
    page(api);
    expect(section).toBe("This week");
    write(api);
    page(web);
    page(api);
    expect(section).toBe("This week");
  });

  it("moves with the words to the other side", () => {
    open(web, week);
    write(web);
    leave();
    open(web);
    act(() => { expect(createComposerDrafts.carry(web, cloud)).toBe(true); });
    page(cloud);
    expect(section).toBe("This week");
    page(web);
    expect(section).toBeNull();
  });

  it("moves with words that go to another project, also when they join a prompt there", () => {
    const before = createComposerDraftKey({ owner: "local", placement: "local", project: null });
    open(before, week);
    write(before);
    act(() => void createComposerDrafts.adoptPending(web));
    page(web);
    expect(section).toBe("This week");
    write(api);
    act(() => { expect(createComposerDrafts.moveInto(web, api)).toBe(true); });
    page(api);
    expect(section).toBe("This week");
    // Words without a section leave the other prompt's as it is.
    write(web);
    act(() => { expect(createComposerDrafts.moveInto(web, api)).toBe(true); });
    expect(section).toBe("This week");
  });

  it("ends with the workspace, and comes back with a prompt whose workspace can't be made", () => {
    open(web, week);
    write(web);
    act(() => settleCreateSection(web));
    leave();
    open(web);
    expect(section).toBeNull();
    // On screen already.
    act(() => restoreCreateSection(web, week));
    expect(section).toBe("This week");
    act(() => settleCreateSection(web));
    page(api);
    act(() => restoreCreateSection(web, week));
    expect(section).toBeNull();
    page(web);
    expect(section).toBe("This week");
    // One that was chosen while the workspace was being made stays.
    act(() => settleCreateSection(web));
    act(() => chooseCreateSection(later));
    leave();
    restoreCreateSection(web, week);
    open(web);
    expect(section).toBe("Later");
  });

  it("leaves the next prompt alone when an earlier one's workspace is ready late", () => {
    open(web, week);
    write(web);
    leave();
    open(api, later);
    act(() => settleCreateSection(web, false));
    expect(section).toBe("Later");
  });
});
