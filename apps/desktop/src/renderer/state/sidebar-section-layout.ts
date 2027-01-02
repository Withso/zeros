// ──────────────────────────────────────────────────────────
// The order of the sidebar's sections, and which of them show
// ──────────────────────────────────────────────────────────
//
// One layout per owner on this Mac, above any Group choice. My workspaces isn't
// part of it: it is always last and always shows. The person's own sections are
// in sidebar-sections.ts; an id here that names none of them is ignored.

import { useMemo } from "react";

import { createOwnerSetting } from "./owner-setting";
import { isOwnSectionId, useOwnSections, type OwnSection, type OwnSectionId } from "./sidebar-sections";

export type MovableSectionId = "pinned" | "following" | OwnSectionId;
/** From automations always stands below My workspaces. */
export type HideableSectionId = MovableSectionId | "automations";
export interface SectionLayout {
  /** Sections in the order the person gave them; the others stand where they start. */
  order: readonly MovableSectionId[];
  /** Taken out of the list, rows included. */
  hidden: readonly HideableSectionId[];
  /** Show sections is off: the rows of own sections show where they would without them. */
  off: boolean;
}

const MAX_SECTIONS = 128;
export const SECTION_LAYOUT_DEFAULT: SectionLayout = Object.freeze({ order: Object.freeze([]) as readonly MovableSectionId[], hidden: Object.freeze([]) as readonly HideableSectionId[], off: false });

const isMovable = (id: unknown): id is MovableSectionId => id === "pinned" || id === "following" || isOwnSectionId(id);
const isHideable = (id: unknown): id is HideableSectionId => id === "automations" || isMovable(id);
const ids = <T extends string>(value: unknown, known: (id: unknown) => id is T): readonly T[] => Array.isArray(value) ? [...new Set(value.filter(known))].slice(0, MAX_SECTIONS) : [];
function readLayout(stored: unknown): SectionLayout {
  const { order, hidden, off } = (stored && typeof stored === "object" ? stored : {}) as Record<string, unknown>;
  return { order: ids(order, isMovable), hidden: ids(hidden, isHideable), off: off === true };
}

const store = createOwnerSetting<SectionLayout>("sidebar-section-layout-v1", {
  empty: SECTION_LAYOUT_DEFAULT, read: readLayout, isEmpty: ({ order, hidden, off }) => !order.length && !hidden.length && !off,
});
export const { get: sectionLayout, use: useSectionLayout, prune: pruneSectionLayouts, adoptLocal: adoptLocalSectionLayout, resetForTests: resetSectionLayoutForTests } = store;

/** False when it could not be saved. */
export const setSectionLayout = (owner: string, patch: Partial<SectionLayout>): boolean =>
  store.set(owner, readLayout({ ...sectionLayout(owner), ...patch }));

/** Every section but My workspaces, in painted order. It starts as Pinned, own
 * sections, Following; a new own section goes after the last one. */
export function arrangeSections(own: readonly { id: OwnSectionId }[], order: readonly MovableSectionId[]): MovableSectionId[] {
  const known = new Set<MovableSectionId>(["pinned", "following", ...own.map(section => section.id)]);
  const arranged = order.filter(id => known.has(id));
  if (!arranged.includes("pinned")) arranged.unshift("pinned");
  for (const { id } of own) {
    if (arranged.includes(id)) continue;
    const last = arranged.map(isOwnSectionId).lastIndexOf(true);
    arranged.splice((last < 0 ? arranged.indexOf("pinned") : last) + 1, 0, id);
  }
  if (!arranged.includes("following")) arranged.push("following");
  return arranged;
}

/** The person's sections in the order the sidebar shows them, for the menus that list them. */
export function useArrangedOwnSections(owner: string): readonly OwnSection[] {
  const own = useOwnSections(owner), { order } = useSectionLayout(owner);
  return useMemo(() => arrangeSections(own, order).flatMap(id => own.find(section => section.id === id) ?? []), [order, own]);
}

/** Whether View > Sections has something to reset. `automations`: it lists From automations. */
export function sectionLayoutChanged(own: readonly { id: OwnSectionId }[], { order, hidden, off }: SectionLayout, automations = false): boolean {
  return off || hidden.some(id => automations || id !== "automations") || arrangeSections(own, order).join() !== arrangeSections(own, []).join();
}
