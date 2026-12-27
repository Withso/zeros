// ──────────────────────────────────────────────────────────
// The person's own sidebar sections
// ──────────────────────────────────────────────────────────
//
// Named places a person fills by hand. They sit above any Group choice, as
// Pinned does. Kept on this Mac, one list per owner (the device's Local work,
// or one account in one organization), so one organization's client names never
// show in another. Rows are kept by workspace id, which rename, restart,
// archive and restore all keep; an id that names no listed workspace draws
// nothing. A pin wins over a section while it lasts, and unpinning brings the
// row back to the section it kept.

import { useSyncExternalStore } from "react";
import { getSetting, setSetting } from "../platform/settings";
import { cloudWorkspaceKey, parseCloudWorkspaceKey } from "../platform/bridge/cloud-workspace-key";
import type { Workspace } from "../platform/git";
import { hasUnsupportedWorkspaceNameCharacters, UNSUPPORTED_WORKSPACE_NAME } from "@zeros/protocol/workspace-display-name";
import { isLocalMainWorkspace } from "./local-main-workspace";
import { OWN_SECTION_VIEW_DEFAULTS, readOwnSectionView, type OwnSectionView } from "./sidebar-section-view";

export type OwnSectionId = `own-${string}`;
export interface OwnSection {
  id: OwnSectionId;
  name: string;
  workspaceIds: readonly string[];
  collapsed: boolean;
  /** Its own Group, Sort and Filter; absent while all three follow the list. */
  view?: OwnSectionView;
}
/** One section, named apart from the list on screen: a workspace that is still being made keeps it. */
export interface SectionPlace { owner: string; sectionId: OwnSectionId }
/** Why a change was refused, in the words the person reads. */
export type SectionResult<T = OwnSection> = { ok: true; value: T } | { ok: false; reason: string };

export const SECTION_NAME_LIMIT = 60;
export const SECTION_LIMIT = 50;
export const SECTION_LIMIT_REASON = `${SECTION_LIMIT} sections is the limit`;

const KEY = "sidebar-own-sections-v1";
const MAX_OWNERS = 32;
const MAX_ROWS = 2_000;
const MAX_ID_LENGTH = 512;
const NONE: readonly OwnSection[] = Object.freeze([]);
const RESERVED_NAMES = new Set(["pinned", "my workspaces", "following", "archived"]);
const NOT_SAVED = "Try again.";

type Sections = Readonly<Record<string, readonly OwnSection[]>>;
const listeners = new Set<() => void>();
let snapshot: Sections | null = null;

const validId = (id: unknown): id is string => typeof id === "string" && id.length > 0 && id.length <= MAX_ID_LENGTH;
export const isOwnSectionId = (id: unknown): id is OwnSectionId => validId(id) && id.startsWith("own-");
const tidyName = (name: string) => name.normalize("NFC").trim();
const nameKey = (name: string) => tidyName(name).toLowerCase();

function readSections(value: unknown): readonly OwnSection[] {
  if (!Array.isArray(value)) return NONE;
  const seen = new Set<string>(), placed = new Set<string>();
  return value.flatMap((entry): OwnSection[] => {
    const { id, name, workspaceIds, collapsed, view: storedView } = (entry && typeof entry === "object" ? entry : {}) as Record<string, unknown>;
    if (!isOwnSectionId(id) || seen.has(id) || typeof name !== "string" || !tidyName(name)) return [];
    seen.add(id);
    const rows = (Array.isArray(workspaceIds) ? workspaceIds : []).filter((row): row is string => validId(row) && !placed.has(row) && !!placed.add(row));
    const view = readOwnSectionView(storedView);
    return [{ id, name: [...tidyName(name)].slice(0, SECTION_NAME_LIMIT).join(""), workspaceIds: rows.slice(-MAX_ROWS), collapsed: collapsed === true, ...(view && { view }) }];
  }).slice(0, SECTION_LIMIT);
}

function current(): Sections {
  if (snapshot) return snapshot;
  const stored = getSetting<unknown>(KEY, null);
  return (snapshot = stored && typeof stored === "object" && !Array.isArray(stored)
    ? Object.fromEntries(Object.entries(stored).filter(([owner]) => validId(owner)).slice(-MAX_OWNERS)
      .map(([owner, sections]) => [owner, readSections(sections)]))
    : {});
}

/** False when the change could not be saved: the list then stays as it was. */
function write(next: Sections): boolean {
  if (!setSetting(KEY, next)) return false;
  snapshot = next;
  for (const listener of listeners) listener();
  return true;
}

function writeOwner(owner: string, sections: readonly OwnSection[]): boolean {
  if (!validId(owner)) return false;
  const others = Object.entries(current()).filter(([key]) => key !== owner);
  return write(Object.fromEntries(sections.length ? [...others, [owner, sections] as const].slice(-MAX_OWNERS) : others));
}

/** Referentially stable until a write changes the owner's list. */
export function ownSections(owner: string): readonly OwnSection[] {
  const all = current();
  return Object.hasOwn(all, owner) ? all[owner] : NONE;
}

/** The id a workspace is kept by, or null where sections aren't offered: a
 * plain folder's row and a workspace on another computer. */
export function sectionWorkspaceId(workspace: Workspace): string | null {
  const cloud = parseCloudWorkspaceKey(workspace.id) ?? parseCloudWorkspaceKey(workspace.path);
  if (cloud) return cloudWorkspaceKey({ organizationId: cloud.organizationId, workspaceId: cloud.workspaceId });
  return workspace.placement === "remote" || isLocalMainWorkspace(workspace) ? null : workspace.id;
}

/** The own section each workspace is in. */
export function ownSectionLookup(sections: readonly OwnSection[]): (workspace: Workspace) => OwnSectionId | null {
  if (sections.length === 0) return () => null;
  const byWorkspace = new Map(sections.flatMap(section => section.workspaceIds.map(id => [id, section.id] as const)));
  return workspace => {
    const id = sectionWorkspaceId(workspace);
    return id === null ? null : byWorkspace.get(id) ?? null;
  };
}

function nameRefusal(sections: readonly OwnSection[], name: string): string | null {
  if (hasUnsupportedWorkspaceNameCharacters(name)) return UNSUPPORTED_WORKSPACE_NAME;
  if ([...name].length > SECTION_NAME_LIMIT) return `A section name is 1 to ${SECTION_NAME_LIMIT} characters.`;
  const key = nameKey(name);
  const same = sections.find(section => nameKey(section.name) === key);
  if (same) return `You already have a section called ${same.name}.`;
  return RESERVED_NAMES.has(key) ? `Zeros already has a section called ${name}.` : null;
}

const without = (sections: readonly OwnSection[], ids: ReadonlySet<string>): readonly OwnSection[] =>
  sections.map(section => section.workspaceIds.some(id => ids.has(id))
    ? { ...section, workspaceIds: section.workspaceIds.filter(id => !ids.has(id)) } : section);

/** A new section after the person's last one, with `workspaceId` moved into it. */
export function createOwnSection(owner: string, rawName: string, workspaceId?: string | null): SectionResult {
  const sections = ownSections(owner), name = tidyName(rawName);
  if (sections.length >= SECTION_LIMIT) return { ok: false, reason: `${SECTION_LIMIT_REASON}.` };
  const refusal = nameRefusal(sections, name);
  if (!name || refusal) return { ok: false, reason: refusal ?? NOT_SAVED };
  const rows = validId(workspaceId) ? [workspaceId] : [];
  const section: OwnSection = { id: `own-${crypto.randomUUID()}`, name, workspaceIds: rows, collapsed: false };
  return writeOwner(owner, [...without(sections, new Set(rows)), section]) ? { ok: true, value: section } : { ok: false, reason: NOT_SAVED };
}

export function renameOwnSection(owner: string, id: string, rawName: string): SectionResult {
  const sections = ownSections(owner), name = tidyName(rawName);
  const section = sections.find(entry => entry.id === id);
  if (!section || !name) return { ok: false, reason: NOT_SAVED };
  if (section.name === name) return { ok: true, value: section };
  const refusal = nameRefusal(sections.filter(entry => entry !== section), name);
  if (refusal) return { ok: false, reason: refusal };
  const renamed = { ...section, name };
  return writeOwner(owner, sections.map(entry => entry === section ? renamed : entry)) ? { ok: true, value: renamed } : { ok: false, reason: NOT_SAVED };
}

/** What Undo needs to bring a deleted section back. */
export interface DeletedOwnSection { section: OwnSection; index: number }

export function deleteOwnSection(owner: string, id: string): DeletedOwnSection | null {
  const sections = ownSections(owner), index = sections.findIndex(section => section.id === id);
  if (index < 0 || !writeOwner(owner, sections.filter((_, at) => at !== index))) return null;
  return { section: sections[index]!, index };
}

/** Undo: the name, place and rows it had, except rows that were moved to
 * another section since. */
export function restoreOwnSection(owner: string, { section, index }: DeletedOwnSection): SectionResult {
  const sections = ownSections(owner);
  if (sections.some(entry => entry.id === section.id)) return { ok: true, value: section };
  if (sections.length >= SECTION_LIMIT) return { ok: false, reason: `${SECTION_LIMIT_REASON}.` };
  const refusal = nameRefusal(sections, section.name);
  if (refusal) return { ok: false, reason: refusal };
  const elsewhere = new Set(sections.flatMap(entry => entry.workspaceIds));
  const restored = { ...section, workspaceIds: section.workspaceIds.filter(row => !elsewhere.has(row)) };
  return writeOwner(owner, [...sections.slice(0, index), restored, ...sections.slice(index)]) ? { ok: true, value: restored } : { ok: false, reason: NOT_SAVED };
}

/** Put a workspace, or several at once, in a section, or in none with null. */
export function placeInOwnSection(owner: string, workspaceIds: string | readonly string[], id: OwnSectionId | null): boolean {
  const sections = ownSections(owner), ids = typeof workspaceIds === "string" ? [workspaceIds] : workspaceIds;
  if (!ids.every(validId) || (id !== null && !sections.some(section => section.id === id))) return false;
  const now = new Map(sections.flatMap(section => section.workspaceIds.map(row => [row, section.id] as const)));
  const moving = new Set(ids.filter(row => (now.get(row) ?? null) !== id));
  if (moving.size === 0) return true;
  return writeOwner(owner, without(sections, moving).map(section => section.id === id
    ? { ...section, workspaceIds: [...section.workspaceIds, ...moving].slice(-MAX_ROWS) } : section));
}

export function setOwnSectionCollapsed(owner: string, id: string, collapsed: boolean): void {
  const sections = ownSections(owner);
  if (sections.some(section => section.id === id && section.collapsed !== collapsed))
    writeOwner(owner, sections.map(section => section.id === id ? { ...section, collapsed } : section));
}

/** Change a section's own Group, Sort or Filter. False when it could not be saved. */
export function setOwnSectionView(owner: string, id: string, patch: Partial<OwnSectionView>): boolean {
  const sections = ownSections(owner), section = sections.find(entry => entry.id === id);
  if (!section) return false;
  const { view: previous, ...rest } = section;
  const view = readOwnSectionView({ ...(previous ?? OWN_SECTION_VIEW_DEFAULTS), ...patch });
  if (JSON.stringify(view) === JSON.stringify(previous)) return true;
  return writeOwner(owner, sections.map(entry => entry === section ? { ...rest, ...(view && { view }) } : entry));
}

/** Deleted workspaces, in every owner's sections. Archiving keeps the place for a later restore. */
export function forgetSectionWorkspaces(ids: Iterable<string>): void {
  const forgotten = new Set(ids);
  const next = Object.fromEntries(Object.entries(current()).map(([owner, sections]) => [owner, without(sections, forgotten)]));
  if (Object.values(current()).some(sections => sections.some(section => section.workspaceIds.some(id => forgotten.has(id))))) write(next);
}

/** The device owner's sections become `owner`'s, unless it has its own. */
export function adoptLocalOwnSections(owner: string): void {
  const local = ownSections("local");
  if (owner !== "local" && local.length && !Object.hasOwn(current(), owner)) writeOwner(owner, local);
}

export function pruneOwnSections(keep: (owner: string) => boolean): void {
  const entries = Object.entries(current()), kept = entries.filter(([owner]) => keep(owner));
  if (kept.length !== entries.length) write(Object.fromEntries(kept));
}

export function subscribeOwnSections(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export function useOwnSections(owner: string): readonly OwnSection[] {
  const read = () => ownSections(owner);
  return useSyncExternalStore(subscribeOwnSections, read, read);
}

/** Test-only reset for the module snapshot. */
export function resetOwnSectionsForTests(): void {
  snapshot = null;
  listeners.clear();
}
