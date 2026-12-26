// ──────────────────────────────────────────────────────────
// Create's Section: which own sidebar section the new workspace goes to
// ──────────────────────────────────────────────────────────
//
// The + on a section, or on a repository inside one, names the section and
// then opens Create. This module carries only that one-shot request, as
// create-source-request.ts does for "Create from…". The page consumes it and
// keeps the choice while it is open; "None" is where every other way starts.

import { useLayoutEffect, useState, useSyncExternalStore } from "react";
import { useShownSections } from "../../state/sidebar-section-actions";
import { useOwnSections, type OwnSection, type OwnSectionId, type SectionPlace } from "../../state/sidebar-sections";

interface CreateSectionRequest {
  /** Null asks for None: a repository's own + outside the person's sections. */
  sectionId: OwnSectionId | null;
  /** Monotonic identity, so the same section can be asked for again. */
  id: number;
}

let current: CreateSectionRequest | null = null;
let nextId = 0;
const listeners = new Set<() => void>();
const emit = () => { for (const listener of listeners) listener(); };
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/** Choose a section in Create. Publish it immediately before opening the page. */
export function requestCreateSection(sectionId: OwnSectionId | null): void {
  current = { sectionId, id: ++nextId };
  emit();
}

/** Settle one request. A newer one is left untouched. */
function consume(id: number): void {
  if (current?.id !== id) return;
  current = null;
  emit();
}

export interface CreateSectionChoice {
  /** The person's sections, in the sidebar's order. */
  sections: readonly OwnSection[];
  /** Null for None, and for a section that is gone or another owner's. */
  value: OwnSection | null;
  /** The same as a place, to keep from the moment Create is pressed. */
  place: SectionPlace | null;
  choose: (id: OwnSectionId | null) => void;
}

/** The choice belongs to the open Create page, whichever computer it shows. */
export function useCreateSection(active: boolean): CreateSectionChoice {
  const request = useSyncExternalStore(subscribe, () => current, () => null);
  const { owner } = useShownSections();
  const sections = useOwnSections(owner);
  const [chosen, choose] = useState<OwnSectionId | null>(null);
  // Before paint, so the picker never shows the old choice first.
  useLayoutEffect(() => {
    if (!active || !request) return;
    consume(request.id);
    choose(request.sectionId);
  }, [active, request]);
  const value = sections.find(section => section.id === chosen) ?? null;
  return { sections, value, place: value && { owner, sectionId: value.id }, choose };
}

/** Test-only reset for the module singleton. */
export function resetCreateSectionForTests(): void {
  current = null;
  nextId = 0;
  listeners.clear();
}
