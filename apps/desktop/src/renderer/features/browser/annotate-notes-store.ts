// Saved Annotate notes and drafts, per workspace (A4: they survive closing
// the tab and restarting Zeros), plus the Multi-edit choice.
//
// Storage is local to this Mac and bounded: a workspace keeps at most
// ANNOTATE_NOTES_MAX notes and ANNOTATE_DRAFTS_MAX page drafts, and only the
// most recently used ANNOTATE_SCOPES_MAX workspaces are kept. Screenshots
// stay in memory only (ANNOTATE_SCREENSHOTS_MAX), so a note sent after a
// restart goes without its pictures, as a pick that was off screen does.
// Stored data is re-validated on load like any other untrusted input.

import { create, type StoreApi, type UseBoundStore } from "zustand";

import {
  ANNOTATE_NOTE_ITEMS_MAX,
  ANNOTATE_NOTE_TEXT_MAX,
  annotateColorIndex,
  annotateItemsAt,
  WEB_PAGES,
  compactNote,
  type AnnotateDraft,
  type AnnotateItem,
  type AnnotateNote,
  type AnnotatePages,
  type AnnotatePlaces,
  type AnnotateRect,
  type AnnotateRegionElement,
  type AnnotateSegment,
} from "./annotate-model";
import { PICKER_REGION_ELEMENTS_MAX as REGION_ELEMENTS_MAX } from "./picker-message-guard";

export const ANNOTATE_STORAGE_KEY = "zeros:browser-annotate:v1";
export const ANNOTATE_NOTES_MAX = 100;
export const ANNOTATE_DRAFTS_MAX = 20;
export const ANNOTATE_SCOPES_MAX = 50;
export const ANNOTATE_SCREENSHOTS_MAX = 64;

interface ScopeNotes {
  notes: AnnotateNote[];
  drafts: Record<string, AnnotateDraft>;
  usedAt: number;
}

interface AnnotateNotesState {
  byScope: Record<string, ScopeNotes>;
  /** Off by default (A7): ↵ adds the note to the chat at once. */
  multiEdit: boolean;
}

const EMPTY_NOTES: AnnotateNote[] = [];

function emptyScope(): ScopeNotes {
  return { notes: [], drafts: {}, usedAt: Date.now() };
}

// ── Validation ─────────────────────────────────────────────

const STRING_MAX = 8192;
/** As long as a page address may be (annotatePageKey): a pick's href is the
 * page's own address, normalised, so it can outgrow STRING_MAX. */
const URL_MAX = 32_768;
/** A note can hold every pick the page allows (200), each pill with the words
 * after it. */
const SEGMENTS_MAX = 1024;

function str(value: unknown, max = STRING_MAX): value is string {
  return typeof value === "string" && value.length <= max;
}

function num(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function rect(value: unknown): AnnotateRect | null {
  if (!value || typeof value !== "object") return null;
  const r = value as Record<string, unknown>;
  if (!num(r.x) || !num(r.y) || !num(r.width) || !num(r.height)) return null;
  if (r.width < 0 || r.height < 0) return null;
  return { x: r.x, y: r.y, width: r.width, height: r.height };
}

/** A region's elements; malformed entries are dropped, the list is bounded. */
function regionElements(value: unknown): AnnotateRegionElement[] {
  if (!Array.isArray(value)) return [];
  const out: AnnotateRegionElement[] = [];
  for (const raw of value.slice(0, REGION_ELEMENTS_MAX)) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as Record<string, unknown>;
    if (!str(entry.selector) || !entry.selector || !str(entry.tag, 128) || !entry.tag) continue;
    out.push({
      selector: entry.selector,
      tag: entry.tag,
      componentName: str(entry.componentName, 512) && entry.componentName ? entry.componentName : null,
      text: str(entry.text, 512) ? entry.text : "",
      hasShadowRoot: entry.hasShadowRoot === true,
    });
  }
  return out;
}

function item(value: unknown): AnnotateItem | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (!str(raw.id, 128) || !raw.id || !str(raw.href, URL_MAX)) return null;
  const box = rect(raw.rect);
  if (!box) return null;
  const colorIndex = annotateColorIndex(num(raw.colorIndex) ? raw.colorIndex : 0);
  if (raw.kind === "region") {
    const elements = regionElements(raw.elements);
    return {
      kind: "region",
      id: raw.id,
      colorIndex,
      rect: box,
      href: raw.href,
      ...(elements.length > 0 ? { elements } : {}),
    };
  }
  if (raw.kind !== "element") return null;
  if (!str(raw.selector) || !raw.selector || !str(raw.tag, 128) || !raw.tag) return null;
  if (typeof raw.hasShadowRoot !== "boolean") return null;
  let styles: Record<string, string> | undefined;
  if (raw.styles && typeof raw.styles === "object" && !Array.isArray(raw.styles)) {
    styles = {};
    for (const [key, styleValue] of Object.entries(raw.styles).slice(0, 100)) {
      if (str(key, 64) && str(styleValue)) styles[key] = styleValue;
    }
  }
  return {
    kind: "element",
    id: raw.id,
    colorIndex,
    selector: raw.selector,
    tag: raw.tag,
    componentName: str(raw.componentName, 512) ? raw.componentName : null,
    text: str(raw.text, 512) ? raw.text : "",
    ...(str(raw.around, 512) ? { around: raw.around } : {}),
    ...(styles ? { styles } : {}),
    hasShadowRoot: raw.hasShadowRoot,
    href: raw.href,
    rect: box,
    ...(raw.missing === true ? { missing: true } : {}),
  };
}

function segments(value: unknown): AnnotateSegment[] | null {
  if (!Array.isArray(value) || value.length > SEGMENTS_MAX) return null;
  const out: AnnotateSegment[] = [];
  let textLength = 0;
  for (const raw of value) {
    if (!raw || typeof raw !== "object") return null;
    const segment = raw as Record<string, unknown>;
    if (segment.type === "text" && typeof segment.text === "string") {
      textLength += segment.text.length;
      if (textLength > ANNOTATE_NOTE_TEXT_MAX) return null;
      out.push({ type: "text", text: segment.text });
    } else if (segment.type === "item" && str(segment.itemId, 128)) {
      out.push({ type: "item", itemId: segment.itemId });
    } else {
      return null;
    }
  }
  return out;
}

function items(value: unknown): AnnotateItem[] | null {
  if (!Array.isArray(value) || value.length > ANNOTATE_NOTE_ITEMS_MAX) return null;
  const out: AnnotateItem[] = [];
  for (const raw of value) {
    const parsed = item(raw);
    if (!parsed) return null;
    out.push(parsed);
  }
  return out;
}

function note(value: unknown, pages: AnnotatePages): AnnotateNote | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (!str(raw.id, 128) || !raw.id) return null;
  if (!num(raw.number) || !Number.isInteger(raw.number) || raw.number < 1 || raw.number > 9999)
    return null;
  const pageUrl = str(raw.pageUrl, URL_MAX) ? pages.key(raw.pageUrl) : null;
  const parsedSegments = segments(raw.segments);
  const parsedItems = items(raw.items);
  if (!pageUrl || !parsedSegments || !parsedItems) return null;
  return compactNote({
    id: raw.id,
    number: raw.number,
    pageUrl,
    segments: parsedSegments,
    items: parsedItems,
    createdAt: num(raw.createdAt) ? raw.createdAt : 0,
    updatedAt: num(raw.updatedAt) ? raw.updatedAt : 0,
  });
}

function draft(value: unknown, pages: AnnotatePages): AnnotateDraft | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const pageUrl = str(raw.pageUrl, URL_MAX) ? pages.key(raw.pageUrl) : null;
  const parsedSegments = segments(raw.segments);
  const parsedItems = items(raw.items);
  if (!pageUrl || !parsedSegments || !parsedItems) return null;
  return compactNote({
    pageUrl,
    segments: parsedSegments,
    items: parsedItems,
    updatedAt: num(raw.updatedAt) ? raw.updatedAt : 0,
  });
}

/** Parse stored notes; anything malformed is dropped, and every bound is
 * applied again. */
export function parseAnnotateStorage(raw: string | null, pages = WEB_PAGES): AnnotateNotesState {
  const state: AnnotateNotesState = { byScope: {}, multiEdit: false };
  if (!raw) return state;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return state;
  }
  if (!parsed || typeof parsed !== "object") return state;
  const root = parsed as Record<string, unknown>;
  state.multiEdit = root.multiEdit === true;
  const scopes = root.scopes;
  if (!scopes || typeof scopes !== "object" || Array.isArray(scopes)) return state;
  const entries = Object.entries(scopes as Record<string, unknown>)
    .filter(([scope]) => str(scope, 4096) && scope.length > 0)
    .map(([scope, value]) => {
      const record = (value ?? {}) as Record<string, unknown>;
      const notes = Array.isArray(record.notes)
        ? record.notes
            .slice(-ANNOTATE_NOTES_MAX)
            .map((entry) => note(entry, pages))
            .filter((entry): entry is AnnotateNote => entry !== null)
        : [];
      const unique = new Map<string, AnnotateNote>();
      for (const entry of notes) unique.set(entry.id, entry);
      const drafts: Record<string, AnnotateDraft> = {};
      if (record.drafts && typeof record.drafts === "object" && !Array.isArray(record.drafts)) {
        for (const value of Object.values(record.drafts).slice(-ANNOTATE_DRAFTS_MAX)) {
          const entry = draft(value, pages);
          if (entry) drafts[entry.pageUrl] = entry;
        }
      }
      const entryValue: ScopeNotes = {
        notes: [...unique.values()],
        drafts,
        usedAt: num(record.usedAt) ? record.usedAt : 0,
      };
      return [scope, entryValue] as [string, ScopeNotes];
    })
    .filter(([, value]) => value.notes.length > 0 || Object.keys(value.drafts).length > 0)
    .sort((a, b) => a[1].usedAt - b[1].usedAt)
    .slice(-ANNOTATE_SCOPES_MAX);
  state.byScope = Object.fromEntries(entries);
  return state;
}

export function serializeAnnotateStorage(state: AnnotateNotesState): string {
  return JSON.stringify({ v: 1, multiEdit: state.multiEdit, scopes: state.byScope });
}

function load(key: string, pages: AnnotatePages): AnnotateNotesState {
  if (typeof window === "undefined") return { byScope: {}, multiEdit: false };
  try {
    return parseAnnotateStorage(window.localStorage.getItem(key), pages);
  } catch {
    return { byScope: {}, multiEdit: false };
  }
}

function persist(key: string, state: AnnotateNotesState): void {
  try {
    window.localStorage.setItem(key, serializeAnnotateStorage(state));
  } catch {
    /* Quota or unavailable storage: notes stay usable for this session. */
  }
}

/** Where notes are kept, and what the pages are that they belong to. */
export interface AnnotateNotesPlace {
  use: UseBoundStore<StoreApi<AnnotateNotesState>>;
  pages: AnnotatePages;
}

/** A place of its own under `key`, whose notes no other place sees. It persists every change and is the only writer there. */
export function keepAnnotateNotes(key: string, pages: AnnotatePages): AnnotateNotesPlace {
  const use = create<AnnotateNotesState>(() => load(key, pages));
  use.subscribe((state) => persist(key, state));
  return { use, pages };
}

export const BROWSER_NOTES = keepAnnotateNotes(ANNOTATE_STORAGE_KEY, WEB_PAGES);
export const useAnnotateNotesStore = BROWSER_NOTES.use;

function bounded(byScope: Record<string, ScopeNotes>): Record<string, ScopeNotes> {
  const entries = Object.entries(byScope).filter(
    ([, value]) => value.notes.length > 0 || Object.keys(value.drafts).length > 0,
  );
  if (entries.length <= ANNOTATE_SCOPES_MAX) return Object.fromEntries(entries);
  return Object.fromEntries(
    entries.sort((a, b) => a[1].usedAt - b[1].usedAt).slice(-ANNOTATE_SCOPES_MAX),
  );
}

function updateScope(place: AnnotateNotesPlace, scope: string, update: (current: ScopeNotes) => ScopeNotes): void {
  place.use.setState((state) => {
    const current = state.byScope[scope] ?? emptyScope();
    const next = update(current);
    if (next === current) return state;
    return {
      byScope: bounded({ ...state.byScope, [scope]: { ...next, usedAt: Date.now() } }),
    };
  });
}

export function annotateNotesFor(scope: string, place = BROWSER_NOTES): AnnotateNote[] {
  return place.use.getState().byScope[scope]?.notes ?? EMPTY_NOTES;
}

export function useAnnotateNotes(scope: string, place = BROWSER_NOTES): AnnotateNote[] {
  return place.use((state) => state.byScope[scope]?.notes ?? EMPTY_NOTES);
}

export function useAnnotateMultiEdit(place = BROWSER_NOTES): boolean {
  return place.use((state) => state.multiEdit);
}

export function setAnnotateMultiEdit(multiEdit: boolean, place = BROWSER_NOTES): void {
  place.use.setState({ multiEdit });
}

export type AddAnnotateNoteResult =
  | { ok: true; note: AnnotateNote }
  | { ok: false; reason: "full" | "invalid" };

/** Save a new note; it takes the next number after the workspace's last. */
export function addAnnotateNote(
  scope: string,
  input: Pick<AnnotateNote, "pageUrl" | "segments" | "items">,
  place = BROWSER_NOTES,
): AddAnnotateNoteResult {
  const pageUrl = place.pages.key(input.pageUrl);
  if (!pageUrl) return { ok: false, reason: "invalid" };
  const current = annotateNotesFor(scope, place);
  if (current.length >= ANNOTATE_NOTES_MAX) return { ok: false, reason: "full" };
  const now = Date.now();
  const saved = compactNote({
    id: `note-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    number: current.reduce((max, entry) => Math.max(max, entry.number), 0) + 1,
    pageUrl,
    segments: input.segments,
    items: input.items.slice(0, ANNOTATE_NOTE_ITEMS_MAX),
    createdAt: now,
    updatedAt: now,
  });
  updateScope(place, scope, (value) => ({ ...value, notes: [...value.notes, saved] }));
  return { ok: true, note: saved };
}

export function updateAnnotateNote(
  scope: string,
  id: string,
  patch: Pick<AnnotateNote, "segments" | "items">,
  place = BROWSER_NOTES,
): void {
  updateScope(place, scope, (value) => {
    if (!value.notes.some((entry) => entry.id === id)) return value;
    // Saved again with the same words, it isn't newer than what another tab has of it.
    const updatedAt = (entry: AnnotateNote) => JSON.stringify(entry.segments) === JSON.stringify(patch.segments) ? entry.updatedAt : Date.now();
    return {
      ...value,
      notes: value.notes.map((entry) =>
        entry.id === id
          ? compactNote({ ...entry, ...patch, updatedAt: updatedAt(entry) })
          : entry,
      ),
    };
  });
  const saved = annotateNotesFor(scope, place).find((entry) => entry.id === id);
  if (saved && (edits.get(id)?.at ?? 0) < saved.updatedAt) edits.delete(id);
}

export function deleteAnnotateNote(scope: string, id: string, place = BROWSER_NOTES): void {
  updateScope(place, scope, (value) =>
    value.notes.some((entry) => entry.id === id)
      ? { ...value, notes: value.notes.filter((entry) => entry.id !== id) }
      : value,
  );
}

/** Notes learn where the page found their elements last, so that what is sent names no place where another one stands now. */
export function keepAnnotatePlaces(scope: string, places: AnnotatePlaces, place = BROWSER_NOTES): void {
  updateScope(place, scope, (value) => {
    let moved = false;
    const notes = value.notes.map((entry) => {
      const change = edits.get(entry.id);
      if (change) edits.set(entry.id, { ...change, items: annotateItemsAt(change.items, places) });
      const items = annotateItemsAt(entry.items, places);
      if (items === entry.items) return entry;
      moved = true;
      return { ...entry, items };
    });
    return moved ? { ...value, notes } : value;
  });
}

/** The notes as the person sees them: one that is being changed counts as it stands in its note, in any tab. One with nothing
 * left in it counts as it was saved. In more than one tab, what is changed in the one in front counts, and else what was written
 * last, saved or not. */
export function annotateNotesSeen(scope: string, place = BROWSER_NOTES): AnnotateNote[] {
  return annotateNotesFor(scope, place).map((entry) => {
    const open = [...(openEdits.get(entry.id) ?? [])].sort((a, b) => Number(b.front) - Number(a.front))
      .flatMap(({ read, front }) => { const seen = read(); return seen ? [{ ...seen, front }] : []; });
    const saved = JSON.stringify(entry.segments);
    const changed = open.filter(({ edit, from }) => JSON.stringify(edit.segments) !== from), kept = edits.get(entry.id);
    const [last] = [...changed.map(({ edit }) => edit), ...(kept ? [kept] : [])].sort((a, b) => b.at - a.at);
    const change = changed.find(({ front }) => front)?.edit
      ?? (last && last.at >= entry.updatedAt ? last : open.find((one) => one.from === saved && !changed.includes(one))?.edit);
    if (!change) return entry;
    const seen = compactNote({ ...entry, segments: change.segments, items: change.items });
    return seen.segments.some((part) => part.type === "item" || part.text.trim()) ? seen : entry;
  });
}

/** Remove every note of the workspace and return them as they were seen, for Undo. */
export function takeAnnotateNotes(scope: string, place = BROWSER_NOTES): AnnotateNote[] {
  const taken = annotateNotesSeen(scope, place);
  if (taken.length === 0) return [];
  for (const { id } of taken) edits.delete(id);
  updateScope(place, scope, (value) => ({ ...value, notes: [] }));
  return taken;
}

/** Undo puts notes back. One whose number a newer note took gets the next
 * free number, so pins never share a number. */
export function restoreAnnotateNotes(scope: string, notes: readonly AnnotateNote[], place = BROWSER_NOTES): void {
  if (notes.length === 0) return;
  updateScope(place, scope, (value) => {
    const ids = new Set(value.notes.map((entry) => entry.id));
    const numbers = new Set(value.notes.map((entry) => entry.number));
    let next = Math.max(0, ...value.notes.map((entry) => entry.number), ...notes.map((entry) => entry.number));
    const restored = notes
      .filter((entry) => !ids.has(entry.id))
      .map((entry) => {
        if (!numbers.has(entry.number)) {
          numbers.add(entry.number);
          return entry;
        }
        next += 1;
        numbers.add(next);
        return { ...entry, number: next };
      });
    const merged = [...restored, ...value.notes]
      .sort((a, b) => a.number - b.number)
      .slice(-ANNOTATE_NOTES_MAX);
    return { ...value, notes: merged };
  });
}

/** Drafts of notes that are still open: only the next window may bring them back. */
const openDrafts = new WeakSet<AnnotateDraft>();

function storedDraft(scope: string, pageUrl: string, place: AnnotateNotesPlace): AnnotateDraft | null {
  const key = place.pages.key(pageUrl);
  return key ? (place.use.getState().byScope[scope]?.drafts[key] ?? null) : null;
}

export function annotateDraftFor(scope: string, pageUrl: string, place = BROWSER_NOTES): AnnotateDraft | null {
  const kept = storedDraft(scope, pageUrl, place);
  return kept && openDrafts.has(kept) ? null : kept;
}

/** Keep (or with null, forget) the words of a note that is still open. A draft that waits on that page stays. */
export function setOpenAnnotateDraft(
  scope: string,
  pageUrl: string,
  value: Pick<AnnotateDraft, "segments" | "items"> | null,
  place = BROWSER_NOTES,
): void {
  if (annotateDraftFor(scope, pageUrl, place)) return;
  setAnnotateDraft(scope, pageUrl, value, place);
  const kept = storedDraft(scope, pageUrl, place);
  if (kept) openDrafts.add(kept);
}

/** Keep (or with null, forget) the half-written note of a page. */
export function setAnnotateDraft(
  scope: string,
  pageUrl: string,
  value: Pick<AnnotateDraft, "segments" | "items"> | null,
  place = BROWSER_NOTES,
): void {
  const key = place.pages.key(pageUrl);
  if (!key) return;
  updateScope(place, scope, (current) => {
    if (!value) {
      if (!current.drafts[key]) return current;
      const { [key]: _removed, ...rest } = current.drafts;
      return { ...current, drafts: rest };
    }
    const drafts = { ...current.drafts };
    delete drafts[key];
    drafts[key] = compactNote({
      pageUrl: key,
      segments: value.segments,
      items: value.items.slice(0, ANNOTATE_NOTE_ITEMS_MAX),
      updatedAt: Date.now(),
    });
    const keys = Object.keys(drafts);
    for (const stale of keys.slice(0, Math.max(0, keys.length - ANNOTATE_DRAFTS_MAX))) {
      delete drafts[stale];
    }
    return { ...current, drafts };
  });
}

// ── Changes to a saved note that wait to go on (memory only) ──

/** `at`: when it was written. */
type AnnotateEdit = Pick<AnnotateNote, "segments" | "items"> & { at: number };
const edits = new Map<string, AnnotateEdit>();
/** One for each tab that has the note open, the last one in front first. */
interface OpenAnnotateEdit {
  /** What stands in it, and the words it was opened from, as JSON. */
  read: () => { edit: AnnotateEdit; from: string | undefined } | null;
  front: boolean;
}
const openEdits = new Map<string, OpenAnnotateEdit[]>();

/** A saved note is open to be changed. Returns what to call once it is closed. */
export function openAnnotateEdit(noteId: string, open: OpenAnnotateEdit): () => void {
  openEdits.set(noteId, [open, ...(openEdits.get(noteId) ?? [])]);
  return () => {
    const others = (openEdits.get(noteId) ?? []).filter((entry) => entry !== open);
    if (others.length > 0) openEdits.set(noteId, others);
    else openEdits.delete(noteId);
  };
}

/** Keep what was changed in a saved note, or with null forget it. */
export function setAnnotateEdit(noteId: string, value: AnnotateEdit | null): void {
  edits.delete(noteId);
  if (!value) return;
  edits.set(noteId, value);
  for (const stale of [...edits.keys()].slice(0, -ANNOTATE_DRAFTS_MAX)) edits.delete(stale);
}

export function annotateEditOf(noteId: string): AnnotateEdit | null {
  return edits.get(noteId) ?? null;
}

// ── Screenshots (memory only) ──────────────────────────────

const screenshots = new Map<string, string>();

export function rememberAnnotateScreenshot(itemId: string, dataUrl: string | undefined): void {
  if (!dataUrl) return;
  screenshots.delete(itemId);
  screenshots.set(itemId, dataUrl);
  while (screenshots.size > ANNOTATE_SCREENSHOTS_MAX) {
    const oldest = screenshots.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    screenshots.delete(oldest);
  }
}

export function annotateScreenshot(itemId: string): string | undefined {
  return screenshots.get(itemId);
}

/** Test reset. */
export function resetAnnotateNotesForTesting(state?: Partial<AnnotateNotesState>): void {
  screenshots.clear();
  edits.clear();
  openEdits.clear();
  useAnnotateNotesStore.setState({ byScope: {}, multiEdit: false, ...state }, true);
}
