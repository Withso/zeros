// Saved Annotate notes and drafts, per workspace (A4: they survive closing
// the tab and restarting Zeros), plus the Multi-edit choice.
//
// The notes on HTML files and artifacts live in the same store under scopes
// and a storage key of their own, so an older Zeros, which would drop their
// pages, never reads them, and neither kind takes the other's room.
//
// Storage is local to this Mac and bounded: a workspace keeps at most
// ANNOTATE_NOTES_MAX notes and ANNOTATE_DRAFTS_MAX page drafts, and only the
// most recently used ANNOTATE_SCOPES_MAX workspaces are kept. Screenshots
// stay in memory only (ANNOTATE_SCREENSHOTS_MAX), so a note sent after a
// restart goes without its pictures, as a pick that was off screen does.
// Stored data is re-validated on load like any other untrusted input.

import { create } from "zustand";

import { isHtmlNotesScope, parseHtmlPage } from "./annotate-html-page";
import {
  ANNOTATE_NOTE_ITEMS_MAX,
  ANNOTATE_NOTE_TEXT_MAX,
  annotateColorIndex,
  annotatePageKey,
  compactNote,
  type AnnotateDraft,
  type AnnotateItem,
  type AnnotateNote,
  type AnnotateRect,
  type AnnotateRegionElement,
  type AnnotateSegment,
} from "./annotate-model";
import { PICKER_REGION_ELEMENTS_MAX as REGION_ELEMENTS_MAX } from "./picker-message-guard";

export const ANNOTATE_STORAGE_KEY = "zeros:browser-annotate:v1";
export const HTML_ANNOTATE_STORAGE_KEY = "zeros:html-annotate:v1";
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

function note(value: unknown): AnnotateNote | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (!str(raw.id, 128) || !raw.id) return null;
  if (!num(raw.number) || !Number.isInteger(raw.number) || raw.number < 1 || raw.number > 9999)
    return null;
  const pageUrl = str(raw.pageUrl, URL_MAX) ? annotatePageKey(raw.pageUrl) : null;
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

function draft(value: unknown): AnnotateDraft | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const pageUrl = str(raw.pageUrl, URL_MAX) ? annotatePageKey(raw.pageUrl) : null;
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
 * applied again. `html` reads the notes on HTML files and artifacts. */
export function parseAnnotateStorage(raw: string | null, html = false): AnnotateNotesState {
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
    .filter(([scope]) => str(scope, 4096) && scope.length > 0 && isHtmlNotesScope(scope) === html)
    .map(([scope, value]) => {
      const record = (value ?? {}) as Record<string, unknown>;
      const notes = Array.isArray(record.notes)
        ? record.notes
            .slice(-ANNOTATE_NOTES_MAX)
            .map(note)
            .filter((entry): entry is AnnotateNote => entry !== null && (parseHtmlPage(entry.pageUrl) !== null) === html)
        : [];
      const unique = new Map<string, AnnotateNote>();
      for (const entry of notes) unique.set(entry.id, entry);
      const drafts: Record<string, AnnotateDraft> = {};
      if (record.drafts && typeof record.drafts === "object" && !Array.isArray(record.drafts)) {
        for (const value of Object.values(record.drafts).slice(-ANNOTATE_DRAFTS_MAX)) {
          const entry = draft(value);
          if (entry && (parseHtmlPage(entry.pageUrl) !== null) === html) drafts[entry.pageUrl] = entry;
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

function load(): AnnotateNotesState {
  if (typeof window === "undefined") return { byScope: {}, multiEdit: false };
  try {
    const browser = parseAnnotateStorage(window.localStorage.getItem(ANNOTATE_STORAGE_KEY));
    const html = parseAnnotateStorage(window.localStorage.getItem(HTML_ANNOTATE_STORAGE_KEY), true);
    return { ...browser, byScope: { ...browser.byScope, ...html.byScope } };
  } catch {
    return { byScope: {}, multiEdit: false };
  }
}

const scopesOf = (byScope: Record<string, ScopeNotes>, html: boolean) =>
  Object.entries(byScope).filter(([scope]) => isHtmlNotesScope(scope) === html);

function write(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    /* Quota or unavailable storage: notes stay usable for this session. */
  }
}

export const useAnnotateNotesStore = create<AnnotateNotesState>(() => load());

/** Persist every change; the store is the only writer of its keys. */
useAnnotateNotesStore.subscribe((state, before) => {
  const changed = (html: boolean) => {
    const now = scopesOf(state.byScope, html);
    return now.length !== scopesOf(before.byScope, html).length || now.some(([scope, value]) => before.byScope[scope] !== value);
  };
  if (changed(false) || state.multiEdit !== before.multiEdit)
    write(ANNOTATE_STORAGE_KEY, serializeAnnotateStorage({ ...state, byScope: Object.fromEntries(scopesOf(state.byScope, false)) }));
  if (changed(true))
    write(HTML_ANNOTATE_STORAGE_KEY, JSON.stringify({ v: 1, scopes: Object.fromEntries(scopesOf(state.byScope, true)) }));
});

function bounded(byScope: Record<string, ScopeNotes>): Record<string, ScopeNotes> {
  return Object.fromEntries([false, true].flatMap((html) => {
    const entries = scopesOf(byScope, html).filter(
      ([, value]) => value.notes.length > 0 || Object.keys(value.drafts).length > 0,
    );
    return entries.length <= ANNOTATE_SCOPES_MAX
      ? entries
      : entries.sort((a, b) => a[1].usedAt - b[1].usedAt).slice(-ANNOTATE_SCOPES_MAX);
  }));
}

function updateScope(scope: string, update: (current: ScopeNotes) => ScopeNotes): void {
  useAnnotateNotesStore.setState((state) => {
    const current = state.byScope[scope] ?? emptyScope();
    const next = update(current);
    if (next === current) return state;
    return {
      byScope: bounded({ ...state.byScope, [scope]: { ...next, usedAt: Date.now() } }),
    };
  });
}

export function annotateNotesFor(scope: string): AnnotateNote[] {
  return useAnnotateNotesStore.getState().byScope[scope]?.notes ?? EMPTY_NOTES;
}

export function useAnnotateNotes(scope: string): AnnotateNote[] {
  return useAnnotateNotesStore((state) => state.byScope[scope]?.notes ?? EMPTY_NOTES);
}

export function useAnnotateMultiEdit(): boolean {
  return useAnnotateNotesStore((state) => state.multiEdit);
}

export function setAnnotateMultiEdit(multiEdit: boolean): void {
  useAnnotateNotesStore.setState({ multiEdit });
}

export type AddAnnotateNoteResult =
  | { ok: true; note: AnnotateNote }
  | { ok: false; reason: "full" | "invalid" };

/** Save a new note; it takes the next number after the workspace's last. */
export function addAnnotateNote(
  scope: string,
  input: Pick<AnnotateNote, "pageUrl" | "segments" | "items">,
): AddAnnotateNoteResult {
  const pageUrl = annotatePageKey(input.pageUrl);
  if (!pageUrl) return { ok: false, reason: "invalid" };
  const current = annotateNotesFor(scope);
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
  updateScope(scope, (value) => ({ ...value, notes: [...value.notes, saved] }));
  return { ok: true, note: saved };
}

export function updateAnnotateNote(
  scope: string,
  id: string,
  patch: Pick<AnnotateNote, "segments" | "items">,
): void {
  updateScope(scope, (value) => {
    if (!value.notes.some((entry) => entry.id === id)) return value;
    return {
      ...value,
      notes: value.notes.map((entry) =>
        entry.id === id
          ? compactNote({ ...entry, ...patch, updatedAt: Date.now() })
          : entry,
      ),
    };
  });
}

export function deleteAnnotateNote(scope: string, id: string): void {
  updateScope(scope, (value) =>
    value.notes.some((entry) => entry.id === id)
      ? { ...value, notes: value.notes.filter((entry) => entry.id !== id) }
      : value,
  );
}

/** Remove every note of the workspace and return them, for Undo. */
export function takeAnnotateNotes(scope: string): AnnotateNote[] {
  const taken = annotateNotesFor(scope);
  if (taken.length === 0) return [];
  updateScope(scope, (value) => ({ ...value, notes: [] }));
  return taken;
}

/** Undo puts notes back. One whose number a newer note took gets the next
 * free number, so pins never share a number. */
export function restoreAnnotateNotes(scope: string, notes: readonly AnnotateNote[]): void {
  if (notes.length === 0) return;
  updateScope(scope, (value) => {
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

export function annotateDraftFor(scope: string, pageUrl: string): AnnotateDraft | null {
  const key = annotatePageKey(pageUrl);
  return key ? (useAnnotateNotesStore.getState().byScope[scope]?.drafts[key] ?? null) : null;
}

/** Keep (or with null, forget) the half-written note of a page. */
export function setAnnotateDraft(
  scope: string,
  pageUrl: string,
  value: Pick<AnnotateDraft, "segments" | "items"> | null,
): void {
  const key = annotatePageKey(pageUrl);
  if (!key) return;
  updateScope(scope, (current) => {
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
  useAnnotateNotesStore.setState({ byScope: {}, multiEdit: false, ...state }, true);
}
