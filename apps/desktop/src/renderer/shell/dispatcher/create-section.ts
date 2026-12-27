// ──────────────────────────────────────────────────────────
// Create's Section: which own sidebar section the new workspace goes to
// ──────────────────────────────────────────────────────────
//
// The + on a section, or on a repository in the list, says where the new
// workspace goes. Every other way to Create names nothing: a prompt that
// waits there comes back with the section it was written for, and an empty
// Create starts at None. Pressing Create ends the choice; a workspace that
// can't be made gives it back to its prompt.

import { useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import { createComposerDrafts } from "../../state/create-composer-drafts";
import { useShownSections } from "../../state/sidebar-section-actions";
import { useArrangedOwnSections } from "../../state/sidebar-section-layout";
import type { OwnSection, OwnSectionId, SectionPlace } from "../../state/sidebar-sections";

/** What was asked for the prompt on screen. Null is None, undefined asks for nothing. */
let chosen: OwnSectionId | null | undefined;
/** Counts the ways into Create, and whether the last one still waits for its page. */
let requests = 0;
let opening = false;
/** The draft key of the prompt on screen. */
let shown: string | null = null;
/** Its box had words and is empty now. */
let emptied = false;
/** Words that moved while Create was opening, before their prompt could show: from where, and to where. */
let movedEarly: readonly [from: string, to: string] | null = null;
/** The sections of the prompts that wait in Create, by draft key. */
const waiting = new Map<string, OwnSectionId>();
const listeners = new Set<() => void>();
const publish = () => { for (const listener of listeners) listener(); };
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
const sectionFor = (prompt: string | null) =>
  chosen === undefined ? (prompt === null ? null : waiting.get(prompt) ?? null) : chosen;
const setWaiting = (prompt: string, id: OwnSectionId | null) => {
  if (id === null) waiting.delete(prompt);
  else waiting.set(prompt, id);
};

/** The prompt on screen goes away. If it is unsent, its section waits with it. What was just asked for isn't its own. */
function keepShown(): void {
  if (shown !== null && !opening) setWaiting(shown, createComposerDrafts.get(shown) ? sectionFor(shown) : null);
}

function show(prompt: string): void {
  if (movedEarly?.[0] === prompt) prompt = movedEarly[1];
  movedEarly = null;
  const opened = opening, unsent = Boolean(createComposerDrafts.get(prompt));
  opening = false;
  if (opened || prompt !== shown) emptied = false;
  if (!opened && prompt !== shown) {
    keepShown();
    // A project picked in Create, or a step back: the prompt that waits there has its own.
    if (unsent) chosen = undefined;
  }
  if (!unsent) waiting.delete(prompt);
  shown = prompt;
  publish();
}

/** Create is about to open. Null asks for None; leave `id` out where nothing names a section. */
export function openCreateSection(id?: OwnSectionId | null): void {
  keepShown();
  chosen = id;
  opening = true;
  requests += 1;
  publish();
}

/** The person picks one in Create. Null is None. */
export function chooseCreateSection(id: OwnSectionId | null): void {
  chosen = id;
  publish();
}

// Words that move to another project, or to the cloud, take their section along.
createComposerDrafts.onMove((from, to) => {
  const id = from === shown ? sectionFor(from) : waiting.get(from) ?? null;
  waiting.delete(from);
  if (to === shown && emptied) {
    // The section on screen was for the words that stood here before.
    chosen = undefined;
    setWaiting(to, id);
  } else if (id !== null) waiting.set(to, id);
  if (shown === null) movedEarly = [from, to];
  publish();
});
createComposerDrafts.subscribe(prompt => { if (prompt === shown) emptied = !createComposerDrafts.get(prompt); });

/** The prompt's workspace is made. `ended`: Create isn't on screen for the next one yet. */
export function settleCreateSection(prompt: string | null, ended = true): void {
  if (prompt !== null) waiting.delete(prompt);
  if (ended) chosen = undefined;
  publish();
}

/** The workspace couldn't be made, and its prompt waits in Create again. A section chosen for it since stays. */
export function restoreCreateSection(prompt: string | null, id: OwnSectionId | null): void {
  if (prompt === null || id === null || waiting.has(prompt)) return;
  waiting.set(prompt, id);
  publish();
}

export interface CreateSectionChoice {
  /** The person's sections, in the sidebar's order. */
  sections: readonly OwnSection[];
  /** Null for None, and for a section that is gone or another owner's. */
  value: OwnSection | null;
  /** The same as a place, to keep from the moment Create is pressed. */
  place: SectionPlace | null;
}

/** `prompt` is the draft key of the prompt on screen, null while that isn't known. */
export function useCreateSection(prompt: string | null): CreateSectionChoice {
  const request = useSyncExternalStore(subscribe, () => requests, () => requests);
  useLayoutEffect(() => { if (prompt !== null) show(prompt); }, [prompt, request]);
  useLayoutEffect(() => () => {
    keepShown();
    shown = null;
  }, []);
  const read = () => sectionFor(prompt);
  const id = useSyncExternalStore(subscribe, read, read);
  const { owner } = useShownSections();
  const sections = useArrangedOwnSections(owner);
  return useMemo(() => {
    const value = sections.find(section => section.id === id) ?? null;
    return { sections, value, place: value && { owner, sectionId: value.id } };
  }, [id, owner, sections]);
}

/** Test-only reset for the module singleton. */
export function resetCreateSectionForTests(): void {
  chosen = undefined;
  opening = false;
  shown = null;
  emptied = false;
  movedEarly = null;
  waiting.clear();
  publish();
}
