// The moves a person makes with their own sidebar sections, from the
// workspace menu, a section's header and ⌘K, and what the sidebar must do for
// them: open a name field for a new section, and say a move aloud.

import { useSyncExternalStore } from "react";
import type { Workspace } from "../platform/git";
import { toast } from "../shared/ui/primitives/elements";
import { setSidebarCollapsed } from "../shell/sidebar-collapsed";
import { dockSidebarPeek } from "../shell/sidebar-peek";
import { workspaceLabel } from "../shell/workspace-tabs";
import { workspacePinned } from "./cloud-workspace-creators";
import {
  createOwnSection, deleteOwnSection, ownSections, placeInOwnSection, restoreOwnSection, sectionWorkspaceId, SECTION_LIMIT, SECTION_LIMIT_REASON, setOwnSectionView, type OwnSection,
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
function announce(message: string): void {
  if (!shown.onScreen) {
    toast(message);
    return;
  }
  // The same words again are a new move: a trailing space makes them new text.
  announcement = announcement === message ? `${message}\u00a0` : message;
  publish();
}

/** The last thing a person did wins: a pinned row that moves is unpinned. */
function unpin(workspace: Workspace): void {
  if (workspacePinned(workspace))
    void setWorkspacePinned(workspace, false).catch(() => toast.error("Couldn't unpin workspace", { description: "Try again." }));
}

export function moveToSection(owner: string, workspace: Workspace, section: OwnSection): void {
  const id = sectionWorkspaceId(workspace);
  if (id === null) return;
  if (!placeInOwnSection(owner, id, section.id)) {
    toast.error("Couldn't move workspace", { description: "Try again." });
    return;
  }
  announce(`${workspaceLabel(workspace)} moved to ${section.name}`);
  unpin(workspace);
}

export function removeFromSection(owner: string, workspace: Workspace, section: OwnSection): void {
  const id = sectionWorkspaceId(workspace);
  if (id === null) return;
  if (placeInOwnSection(owner, id, null)) announce(`${workspaceLabel(workspace)} removed from ${section.name}`);
  else toast.error("Couldn't move workspace", { description: "Try again." });
}

/** Save the named draft. Returns why it was refused, or null when it is saved. */
export function saveNewSection({ owner, workspace }: Omit<NewSectionDraft, "id">, name: string): string | null {
  const created = createOwnSection(owner, name, workspace && sectionWorkspaceId(workspace));
  if (!created.ok) return created.reason;
  if (workspace) {
    announce(`${workspaceLabel(workspace)} moved to ${created.value.name}`);
    unpin(workspace);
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
  const deleted = deleteOwnSection(owner, section.id);
  if (!deleted) {
    toast.error("Couldn't delete section", { description: "Try again." });
    return;
  }
  toast(`Deleted ${section.name}`, {
    description: deletedRowsLine(rows),
    action: {
      label: "Undo",
      onClick: () => {
        const restored = restoreOwnSection(owner, deleted);
        if (!restored.ok) toast.error("Couldn't restore section", { description: restored.reason });
      },
    },
  });
}
