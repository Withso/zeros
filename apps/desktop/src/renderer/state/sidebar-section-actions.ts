// The moves a person makes with their own sidebar sections, from the
// workspace menu, a section's header and ⌘K, and what the sidebar must do for
// them: open a name field for a new section, and say a move aloud.

import { useSyncExternalStore } from "react";
import type { Workspace } from "../platform/git";
import { toast } from "../shared/ui/primitives/elements";
import { setSidebarCollapsed } from "../shell/sidebar-collapsed";
import { dockSidebarPeek } from "../shell/sidebar-peek";
import type { SidebarPlace } from "../shell/sidebar-reorder-list";
import { workspaceLabel } from "../shell/workspace-tabs";
import { workspacePinned } from "./cloud-workspace-creators";
import { arrangeSections, SECTION_LAYOUT_DEFAULT, sectionLayout, setSectionLayout, type HideableSectionId, type MovableSectionId } from "./sidebar-section-layout";
import {
  createOwnSection, deleteOwnSection, ownSectionLookup, ownSections, placeInOwnSection, restoreOwnSection, sectionWorkspaceId, SECTION_LIMIT, SECTION_LIMIT_REASON, setOwnSectionView, type OwnSection, type OwnSectionId, type SectionPlace,
} from "./sidebar-sections";
import type { OwnSectionView } from "./sidebar-section-view";
import { setWorkspacePinned } from "./team-sharing-actions";

/** A section being named in the sidebar; saving it moves `workspace` there. */
export interface NewSectionDraft { id: number; owner: string; workspace: Workspace | null }
/** What the sidebar shows, as it says itself. */
export interface ShownSections {
  /** Whose sections: the menus and ⌘K change these. */
  owner: string;
  /** The page has a list, folded or not. Home, Customize and Settings have none. */
  onPage: boolean;
  /** The list is in view, so a move there can be seen. */
  onScreen: boolean;
}

let shown: ShownSections = { owner: "local", onPage: true, onScreen: true };
let drafts = 0;
let draft: NewSectionDraft | null = null;
let announcement = "";
const listeners = new Set<() => void>();
const publish = () => { for (const listener of listeners) listener(); };
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export function setShownSections(next: ShownSections): void {
  if (shown.owner === next.owner && shown.onPage === next.onPage && shown.onScreen === next.onScreen) return;
  // An unnamed section belongs to the owner it was started for, and what was
  // said about a list isn't said again when it comes back.
  if (shown.owner !== next.owner) draft = null;
  announcement = "";
  shown = next;
  publish();
}
export const shownSections = (): ShownSections => shown;
export function useShownSections(): ShownSections {
  return useSyncExternalStore(subscribe, shownSections, shownSections);
}

/** Open the name field in the sidebar, which comes on screen for it. Nothing
 * is saved until it has a name. */
export function startNewSection(owner: string, workspace: Workspace | null = null): void {
  if (!shown.onPage) return;
  if (ownSections(owner).length >= SECTION_LIMIT) {
    toast.error("Couldn't create section", { description: `${SECTION_LIMIT_REASON}.` });
    return;
  }
  if (!dockSidebarPeek()) setSidebarCollapsed(false, { instant: true });
  draft = { id: ++drafts, owner, workspace };
  publish();
}
export function endNewSection(): void {
  if (!draft) return;
  draft = null;
  publish();
}
export function useNewSectionDraft(): NewSectionDraft | null {
  const read = () => draft;
  return useSyncExternalStore(subscribe, read, read);
}

/** What a screen reader hears about the last move in the list. */
export function useSectionAnnouncement(): string {
  const read = () => announcement;
  return useSyncExternalStore(subscribe, read, read);
}
/** `hidden` names the hidden section that took the row out of view. */
function announce(message: string, hidden?: string): void {
  if (hidden) {
    toast(message, { description: `${hidden} is hidden` });
    return;
  }
  if (!shown.onScreen) {
    toast(message);
    return;
  }
  // The same words again are a new move: a trailing space makes them new text.
  announcement = announcement === message ? `${message}\u00a0` : message;
  publish();
}

const hiddenName = (owner: string, { id, name }: Pick<OwnSection, "name"> & { id: MovableSectionId }) =>
  sectionLayout(owner).hidden.includes(id) ? name : undefined;

/** The section that shows this workspace, unless it is pinned. */
function ownSectionWith(owner: string, workspace: Workspace): OwnSection | undefined {
  const own = sectionLayout(owner).off ? [] : ownSections(owner), id = ownSectionLookup(own)(workspace);
  return own.find(section => section.id === id);
}

/** Pin and Unpin from a workspace's menu. The row's own move says the rest, unless it goes where nothing shows. */
export async function pinWorkspace(workspace: Workspace, pinned: boolean): Promise<void> {
  const { owner } = shown;
  try {
    await setWorkspacePinned(workspace, pinned);
  } catch {
    toast.error(pinned ? "Couldn't pin workspace" : "Couldn't unpin workspace", { description: "Try again." });
    return;
  }
  const place = pinned ? { id: "pinned" as const, name: "Pinned" } : ownSectionWith(owner, workspace);
  const hidden = place && hiddenName(owner, place);
  if (hidden) announce(`${workspaceLabel(workspace)} ${pinned ? "pinned" : "unpinned"}`, hidden);
}

/** The last thing a person did wins: pinned rows that move are unpinned. While
 * that can't be done they stay pinned, and remember the section they were in. */
function unpin(owner: string, moved: readonly { workspace: Workspace; before: OwnSectionId | null }[]): void {
  const pinned = moved.filter(({ workspace }) => workspacePinned(workspace));
  void Promise.allSettled(pinned.map(({ workspace }) => setWorkspacePinned(workspace, false))).then(results => {
    const kept = pinned.filter((_, index) => results[index]!.status === "rejected");
    for (const { workspace, before } of kept) {
      const id = sectionWorkspaceId(workspace);
      if (id !== null) placeInOwnSection(owner, id, before);
    }
    if (kept.length > 0) toast.error(kept.length === 1 ? "Couldn't unpin workspace" : `Couldn't unpin ${kept.length} workspaces`, { description: "Try again." });
  });
}

export function moveToSection(owner: string, workspace: Workspace, section: OwnSection): void {
  const id = sectionWorkspaceId(workspace), before = ownSectionLookup(ownSections(owner))(workspace);
  if (id === null) return;
  if (!placeInOwnSection(owner, id, section.id)) {
    toast.error("Couldn't move workspace", { description: "Try again." });
    return;
  }
  showOwnSections(owner);
  announce(`${workspaceLabel(workspace)} moved to ${section.name}`, hiddenName(owner, section));
  unpin(owner, [{ workspace, before }]);
}

/** Several at once, saved together. `hidden` is how many of them the sidebar's
 * filters keep out of view: those would seem lost, so a toast says where they are. */
export function addToSection(owner: string, workspaces: readonly Workspace[], section: OwnSection, hidden = 0): boolean {
  const sectionOf = ownSectionLookup(ownSections(owner));
  const moving = workspaces.flatMap(workspace => {
    const id = sectionWorkspaceId(workspace);
    return id === null ? [] : [{ id, workspace, before: sectionOf(workspace) }];
  });
  if (moving.length === 0) return false;
  if (!placeInOwnSection(owner, moving.map(({ id }) => id), section.id)) {
    toast.error(moving.length === 1 ? "Couldn't move workspace" : "Couldn't move workspaces", { description: "Try again." });
    return false;
  }
  showOwnSections(owner);
  const only = moving.length === 1 ? moving[0]!.workspace : null, away = hiddenName(owner, section);
  const message = `${only ? workspaceLabel(only) : `${moving.length} workspaces`} moved to ${section.name}`;
  if (hidden > 0 && !away) toast(message, { description: only ? "The sidebar's filters hide it." : `The sidebar's filters hide ${hidden} of them.` });
  else announce(message, away);
  unpin(owner, moving);
  return true;
}

/** A new workspace goes to the section chosen in Create. If that section was
 * deleted since, it goes where the section's other workspaces went. */
export function placeNewWorkspace({ owner, sectionId }: SectionPlace, workspaceId: string): void {
  if (!ownSections(owner).some(section => section.id === sectionId)) return;
  if (placeInOwnSection(owner, workspaceId, sectionId)) showOwnSections(owner);
  else toast.error("Couldn't put the workspace in its section", { description: "Use Move to section in its menu to try again." });
}

export function removeFromSection(owner: string, workspace: Workspace, section: OwnSection): void {
  const id = sectionWorkspaceId(workspace);
  if (id === null) return;
  if (placeInOwnSection(owner, id, null)) announce(`${workspaceLabel(workspace)} removed from ${section.name}`);
  else toast.error("Couldn't move workspace", { description: "Try again." });
}

/** Out of Pinned and of its section, back to where it shows without them. */
export function takeOutOfSections(owner: string, workspace: Workspace): void {
  const section = ownSectionWith(owner, workspace), before = ownSectionLookup(ownSections(owner))(workspace);
  if (section) removeFromSection(owner, workspace, section);
  unpin(owner, [{ workspace, before }]);
}

/** A move to a section, and a new one, are there to be seen. */
function showOwnSections(owner: string): void {
  if (sectionLayout(owner).off) setSectionLayout(owner, { off: false });
}

const layoutSaved = (saved: boolean, failure: string): boolean => {
  if (!saved) toast.error(failure, { description: "Try again." });
  return saved;
};

/** Put a section right before or after another one. The others, hidden ones too, keep their order. */
export function placeSection(owner: string, id: string, { side, key }: SidebarPlace): boolean {
  const places = arrangeSections(ownSections(owner), sectionLayout(owner).order), moved = places.find(place => place === id);
  const order = places.filter(place => place !== id), beside = order.findIndex(place => place === key);
  if (!moved || beside < 0) return false;
  order.splice(side === "after" ? beside + 1 : beside, 0, moved);
  return layoutSaved(setSectionLayout(owner, { order }), "Couldn't move section");
}

/** Move a section to `to` among `places`, the ones in front of the person, My workspaces left out. */
export function moveSection(owner: string, places: readonly { id: string; label: string }[], id: string, to: number): void {
  const from = places.findIndex(place => place.id === id), beside = places[to];
  if (from < 0 || !beside || from === to) return;
  if (placeSection(owner, id, { side: to < from ? "before" : "after", key: beside.id })) announce(`${places[from]!.label}, ${to + 1} of ${places.length}`);
}

export function setSectionHidden(owner: string, id: HideableSectionId, label: string, hidden: boolean): void {
  const rest = sectionLayout(owner).hidden.filter(entry => entry !== id);
  if (layoutSaved(setSectionLayout(owner, { hidden: hidden ? [...rest, id] : rest }), hidden ? "Couldn't hide section" : "Couldn't show section"))
    announce(`${label} ${hidden ? "hidden" : "shown"}`);
}

/** Show sections, from View and ⌘K: off, their rows show where they would without them. */
export function setSectionsOff(owner: string, off: boolean): void {
  if (layoutSaved(setSectionLayout(owner, { off }), off ? "Couldn't hide sections" : "Couldn't show sections"))
    announce(off ? "Sections hidden" : "Sections shown");
}

export const resetSections = (owner: string): boolean => layoutSaved(setSectionLayout(owner, SECTION_LAYOUT_DEFAULT), "Couldn't reset sections");

/** Save the named draft. Returns why it was refused, or null when it is saved. */
export function saveNewSection({ owner, workspace }: Omit<NewSectionDraft, "id">, name: string): string | null {
  const before = workspace && ownSectionLookup(ownSections(owner))(workspace);
  const created = createOwnSection(owner, name, workspace && sectionWorkspaceId(workspace));
  if (!created.ok) return created.reason;
  showOwnSections(owner);
  if (workspace) {
    announce(`${workspaceLabel(workspace)} moved to ${created.value.name}`);
    unpin(owner, [{ workspace, before }]);
  }
  return null;
}

export function changeSectionView(owner: string, section: OwnSection, patch: Partial<OwnSectionView>): void {
  if (!setOwnSectionView(owner, section.id, patch)) toast.error("Couldn't change section", { description: "Try again." });
}

/** Where a deleted section's rows show afterwards, as the toast says it. */
export function deletedRowsLine(rows: readonly ("mine" | "following" | null)[]): string | undefined {
  const places = ([["mine", "My workspaces"], ["following", "Following"], [null, "Home"]] as const)
    .map(([place, label]) => ({ count: rows.filter(row => row === place).length, label }))
    .filter(({ count }) => count > 0);
  if (places.length === 0) return undefined;
  const [first, ...rest] = places;
  return [`${first!.count} ${first!.count === 1 ? "workspace" : "workspaces"} moved to ${first!.label}`, ...rest.map(({ count, label }) => `${count} to ${label}`)].join(", ");
}

/** Delete at once; its workspaces go back where they were, and Undo brings all of it back. */
export function deleteSection(owner: string, section: OwnSection, rows: readonly ("mine" | "following" | null)[]): void {
  const layout = sectionLayout(owner), places = arrangeSections(ownSections(owner), layout.order);
  const deleted = deleteOwnSection(owner, section.id);
  if (!deleted) {
    toast.error("Couldn't delete section", { description: "Try again." });
    return;
  }
  const others = <T extends string>(ids: readonly T[]) => ids.filter(id => id !== section.id);
  // One that stood after it by default stays where it is.
  setSectionLayout(owner, { order: layout.order.length ? others(places) : [], hidden: others(layout.hidden) });
  toast(`Deleted ${section.name}`, {
    description: deletedRowsLine(rows),
    action: {
      label: "Undo",
      onClick: () => {
        const restored = restoreOwnSection(owner, deleted);
        if (!restored.ok) {
          toast.error("Couldn't restore section", { description: restored.reason });
          return;
        }
        // After the one it followed, wherever that is now.
        const now = sectionLayout(owner), order = others(arrangeSections(ownSections(owner), now.order));
        const before = places.slice(0, places.indexOf(section.id)).filter(id => order.includes(id)).at(-1);
        order.splice(before ? order.indexOf(before) + 1 : 0, 0, section.id);
        setSectionLayout(owner, { order, hidden: layout.hidden.includes(section.id) ? [...others(now.hidden), section.id] : now.hidden });
      },
    },
  });
}
