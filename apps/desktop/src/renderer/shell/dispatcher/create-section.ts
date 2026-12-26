// ──────────────────────────────────────────────────────────
// Create's Section: which own sidebar section the new workspace goes to
// ──────────────────────────────────────────────────────────
//
// The + on a section, or on a repository inside one, names the section before
// it opens Create; every other way to a new Create asks for None. The choice
// then stays with the unsent prompt: a look at Settings or at another
// computer, or going back to Create, finds it as it was.

import { useMemo, useSyncExternalStore } from "react";
import { useShownSections } from "../../state/sidebar-section-actions";
import { useOwnSections, type OwnSection, type OwnSectionId, type SectionPlace } from "../../state/sidebar-sections";

let chosen: OwnSectionId | null = null;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
const readChosen = () => chosen;

/** Null chooses None. */
export function chooseCreateSection(id: OwnSectionId | null): void {
  if (chosen === id) return;
  chosen = id;
  for (const listener of listeners) listener();
}

/** Its workspace is made, so the next one starts at None. */
export function settleCreateSection(place: SectionPlace | null): void {
  if (place && chosen === place.sectionId) chooseCreateSection(null);
}

/** The workspace couldn't be made and its prompt is back in Create. A section
 * chosen since stays. */
export function restoreCreateSection(id: OwnSectionId | null): void {
  if (chosen === null) chooseCreateSection(id);
}

export interface CreateSectionChoice {
  /** The person's sections, in the sidebar's order. */
  sections: readonly OwnSection[];
  /** Null for None, and for a section that is gone or another owner's. */
  value: OwnSection | null;
  /** The same as a place, to keep from the moment Create is pressed. */
  place: SectionPlace | null;
}

export function useCreateSection(): CreateSectionChoice {
  const id = useSyncExternalStore(subscribe, readChosen, readChosen);
  const { owner } = useShownSections();
  const sections = useOwnSections(owner);
  return useMemo(() => {
    const value = sections.find(section => section.id === id) ?? null;
    return { sections, value, place: value && { owner, sectionId: value.id } };
  }, [id, owner, sections]);
}
