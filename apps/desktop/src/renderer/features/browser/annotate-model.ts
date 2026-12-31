// Annotate notes: what a note holds and the pure rules around it.
//
// A note is text with pills between the words, like the chat composer. Each
// pill names an item: an element picked on the page, or (later) a captured
// region of it. Notes belong to one page of one workspace and are numbered
// in save order; the page draws a numbered pin on each saved note.

import { ANNOTATE_PICK_COLOR_COUNT } from "../../../../shared/annotate-colors";
import { isLoopbackHost } from "../../../../shared/loopback-url";
import type { PickerRegionElement } from "./picker-message-guard";
import type { AnnotatePinSpec, SelectedElement } from "./use-iframe-webview";

export interface AnnotateRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** An element picked on the page, kept as the page described it so a note
 * can be sent after the element is gone. */
export interface AnnotateElementItem {
  kind: "element";
  id: string;
  /** Index into the pick colours; the pill wears the same colour. */
  colorIndex: number;
  selector: string;
  tag: string;
  componentName: string | null;
  /** Leading text, used to find the element again. */
  text: string;
  /** What tells it from parts that read the same. For the picker only. */
  around?: string;
  styles?: Record<string, string>;
  hasShadowRoot: boolean;
  href: string;
  /** Viewport box when it was picked; places the note next to it. */
  rect: AnnotateRect;
  /** The page no longer had it when last seen. */
  missing?: boolean;
  /** Only in what is sent: its page isn't open to be asked where it stands now. */
  unchecked?: boolean;
}

/** A captured area of the page. Its screenshot and the user's drawings stay
 * in memory (annotate-region-media.ts); the note keeps where it was and what
 * was under it. */
export interface AnnotateRegionItem {
  kind: "region";
  id: string;
  colorIndex: number;
  /** In page document CSS px, as the page draws region pins. */
  rect: AnnotateRect;
  href: string;
  /** The elements under it when it was last captured (A14). */
  elements?: AnnotateRegionElement[];
}

export type AnnotateRegionElement = PickerRegionElement;

export type AnnotateItem = AnnotateElementItem | AnnotateRegionItem;

export type AnnotateSegment =
  | { type: "text"; text: string }
  | { type: "item"; itemId: string };

export interface AnnotateNote {
  id: string;
  /** Pin number, in save order within the workspace. */
  number: number;
  pageUrl: string;
  segments: AnnotateSegment[];
  items: AnnotateItem[];
  createdAt: number;
  updatedAt: number;
}

/** A half-written note kept for its page (A2): it comes back there. */
export interface AnnotateDraft {
  pageUrl: string;
  segments: AnnotateSegment[];
  items: AnnotateItem[];
  updatedAt: number;
}

export const ANNOTATE_NOTE_TEXT_MAX = 4000;
export const ANNOTATE_NOTE_ITEMS_MAX = 50;

let idCounter = 0;
export function annotateId(prefix: string): string {
  idCounter = (idCounter + 1) % 1_000_000;
  return `${prefix}-${Date.now().toString(36)}-${idCounter.toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 6)}`;
}

function parsedPage(url: string): URL | null {
  if (typeof url !== "string" || url.length > 32_768) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:"
      ? parsed
      : null;
  } catch {
    return null;
  }
}

/** The page a note belongs to: the address without its fragment or
 * credentials. Null for anything that is not an http(s) page. */
export function annotatePageKey(url: string): string | null {
  const parsed = parsedPage(url);
  if (!parsed) return null;
  parsed.hash = "";
  parsed.username = "";
  parsed.password = "";
  return parsed.href;
}

/** How the notes list names a page: its path, with the host when the page is
 * on another site than the current one. */
export function annotatePageLabel(url: string, currentUrl?: string): string {
  const parsed = parsedPage(url);
  if (!parsed) return url;
  const path = `${parsed.pathname}${parsed.search}` || "/";
  const current = currentUrl ? parsedPage(currentUrl) : null;
  return current && current.origin === parsed.origin ? path : `${parsed.host}${path}`;
}

/** Whether something in a note was picked on the note's own page. A note can hold what was picked after its page went on to another.
 * A preview has an origin of its own, which changes, while its notes say `localhost`. */
export function ofItsPage(item: AnnotateItem, pageUrl: string): boolean {
  const at = parsedPage(item.href), page = parsedPage(pageUrl);
  if (!at || !page) return true;
  for (const url of [at, page]) url.searchParams.delete("__zsr_cap");
  return at.pathname === page.pathname && at.search === page.search && (at.origin === page.origin || isLoopbackHost(page.hostname));
}

/** What Annotate asks whoever shows it a page. */
export interface AnnotatePages {
  /** The same words for the same page, which its notes keep and which open it again. Null: there is nothing to annotate. */
  key: (page: string) => string | null;
  /** How the list of notes names a page, seen from `current`. */
  label: (page: string, current?: string) => string;
  /** Where these pages are, for the agent that reads their notes. */
  from: string;
}

/** The Browser's. */
export const WEB_PAGES: AnnotatePages = { key: annotatePageKey, label: annotatePageLabel, from: "the Browser" };

export function annotateItemLabel(item: AnnotateItem): string {
  if (item.kind === "region") {
    return `Region ${Math.round(item.rect.width)} × ${Math.round(item.rect.height)}`;
  }
  return item.tag;
}

/** Tooltip for a pill: the component when the page names one, and the
 * selector. */
export function annotateItemDetail(item: AnnotateItem): string {
  if (item.kind === "region") {
    const count = item.elements?.length ?? 0;
    return count === 0
      ? annotateItemLabel(item)
      : `${annotateItemLabel(item)} · ${count === 1 ? "1 element" : `${count} elements`}`;
  }
  return item.componentName ? `${item.componentName} · ${item.selector}` : item.selector;
}

export function annotateColorIndex(value: number | undefined): number {
  return typeof value === "number" && Number.isInteger(value)
    ? ((value % ANNOTATE_PICK_COLOR_COUNT) + ANNOTATE_PICK_COLOR_COUNT) %
        ANNOTATE_PICK_COLOR_COUNT
    : 0;
}

export function elementItemFromPick(
  pick: Omit<SelectedElement, "screenshot"> & { screenshot?: string },
  id: string,
): AnnotateElementItem {
  return {
    kind: "element",
    id,
    colorIndex: annotateColorIndex(pick.colorIndex),
    selector: pick.selector,
    tag: pick.tag,
    componentName: pick.componentName ?? null,
    text: pick.text ?? "",
    ...(pick.around !== undefined ? { around: pick.around } : {}),
    ...(pick.styles ? { styles: pick.styles } : {}),
    hasShadowRoot: pick.hasShadowRoot,
    href: pick.href,
    rect: { ...pick.rect },
    ...(pick.missing ? { missing: true } : {}),
  };
}

/** The selection shape the chat payload already uses for one element. */
export function elementItemAsSelection(
  item: AnnotateElementItem,
  screenshot?: string,
): SelectedElement {
  return {
    selector: item.selector,
    tag: item.tag,
    componentName: item.componentName,
    rect: { ...item.rect },
    click: { x: item.rect.x, y: item.rect.y },
    ...(item.styles ? { styles: item.styles } : {}),
    altKey: false,
    hasShadowRoot: item.hasShadowRoot,
    href: item.href,
    ...(item.text ? { text: item.text } : {}),
    ...(screenshot ? { screenshot } : {}),
    ...(item.missing ? { missing: true } : {}),
    ...(item.unchecked ? { unchecked: true } : {}),
  };
}

interface PickIdentity {
  selector: string;
  colorIndex?: number;
  mark?: number;
  missing?: boolean;
  href?: string;
}

/** The picker numbers its marks. One without a number can be any. */
export function maybeSameMark(a: Pick<PickIdentity, "mark">, b: Pick<PickIdentity, "mark">): boolean {
  return a.mark === undefined || b.mark === undefined || a.mark === b.mark;
}

/** Give each page pick a stable id across a pick-list change. A pick keeps
 * its id with its number. Without numbers, one moved to its parent or child,
 * or found again after a re-render, keeps its id in place. Otherwise picks
 * match by page, colour and selector and the rest are new, so a plain click
 * starts over except for an element that is picked again.
 * What stands where a gone element was is another one. */
export function reconcilePickIds(
  previousIds: readonly string[],
  previous: readonly PickIdentity[],
  next: readonly PickIdentity[],
  reason: string,
  newId: () => string,
): string[] {
  if (
    (reason === "move" || reason === "resolved" || reason === "sought") &&
    previous.length === next.length &&
    previousIds.length === previous.length &&
    next.every((pick, index) => maybeSameMark(previous[index], pick))
  ) {
    return [...previousIds];
  }
  const used = new Set<number>(), numbers = new Set(next.map(({ mark }) => mark));
  const first = (is: (prior: PickIdentity) => boolean) => previous.findIndex((prior, i) => !used.has(i) && i < previousIds.length && is(prior));
  return next.map((pick) => {
    const marked = pick.mark === undefined ? -1 : first((prior) => prior.mark === pick.mark);
    const index = marked !== -1 ? marked : first(
      (prior) =>
        (prior.mark === undefined || !numbers.has(prior.mark)) &&
        (!prior.missing || pick.missing === true) &&
        prior.selector === pick.selector &&
        annotatePageKey(prior.href ?? "") === annotatePageKey(pick.href ?? "") &&
        annotateColorIndex(prior.colorIndex) === annotateColorIndex(pick.colorIndex),
    );
    if (index === -1) return newId();
    used.add(index);
    return previousIds[index];
  });
}

/** Item ids in the order their pills appear, each once. */
export function segmentItemIds(segments: readonly AnnotateSegment[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const segment of segments) {
    if (segment.type === "item" && !seen.has(segment.itemId)) {
      seen.add(segment.itemId);
      out.push(segment.itemId);
    }
  }
  return out;
}

export function segmentsText(segments: readonly AnnotateSegment[]): string {
  return segments
    .map((segment) => (segment.type === "text" ? segment.text : ""))
    .join("");
}

/** A note can be sent or saved once it has words. */
export function segmentsHaveText(segments: readonly AnnotateSegment[]): boolean {
  return segmentsText(segments).trim().length > 0;
}

/** The note's items in pill order; an item without a pill is not part of the
 * note. */
export function noteItemsInOrder(
  segments: readonly AnnotateSegment[],
  items: readonly AnnotateItem[],
): AnnotateItem[] {
  const byId = new Map(items.map((item) => [item.id, item]));
  return segmentItemIds(segments)
    .map((id) => byId.get(id))
    .filter((item): item is AnnotateItem => item !== undefined);
}

/** Drop items no pill uses and empty text, and merge neighbouring text, so a
 * stored note carries only what it shows. */
export function compactNote<T extends { segments: AnnotateSegment[]; items: AnnotateItem[] }>(
  note: T,
): T {
  const segments: AnnotateSegment[] = [];
  for (const segment of note.segments) {
    if (segment.type === "text") {
      if (!segment.text) continue;
      const last = segments[segments.length - 1];
      if (last?.type === "text") {
        segments[segments.length - 1] = { type: "text", text: last.text + segment.text };
        continue;
      }
    }
    segments.push(segment);
  }
  return { ...note, segments, items: noteItemsInOrder(segments, note.items) };
}

/** The note's words with each pill written as `[n: label]`, where n numbers
 * the note's items in the details that follow. */
export function annotatePromptText(
  segments: readonly AnnotateSegment[],
  items: readonly AnnotateItem[],
): string {
  const ordered = noteItemsInOrder(segments, items);
  const numberOf = new Map(ordered.map((item, index) => [item.id, index + 1]));
  const byId = new Map(items.map((item) => [item.id, item]));
  return segments
    .map((segment) => {
      if (segment.type === "text") return segment.text;
      const item = byId.get(segment.itemId);
      const n = numberOf.get(segment.itemId);
      return item && n ? `[${n}: ${annotateItemLabel(item)}]` : "";
    })
    .join("")
    .replace(/[ \t]+/g, " ")
    .trim();
}

/** Where the page says that elements stand now, by item id. Null: gone. */
export type AnnotatePlaces = ReadonlyMap<string, string | null>;

/** The items at those places. One that is gone keeps what was clicked. The same list when nothing moved. */
export function annotateItemsAt<T extends readonly AnnotateItem[]>(items: T, places: AnnotatePlaces): T {
  let moved = false;
  const next = items.map((item) => {
    const place = item.kind === "element" ? places.get(item.id) : undefined;
    if (item.kind !== "element" || place === undefined) return item;
    if (place === null ? item.missing : !item.missing && place === item.selector) return item;
    moved = true;
    const { missing: _was, ...rest } = item;
    return place === null ? { ...rest, missing: true } : { ...rest, selector: place };
  });
  return moved ? (next as unknown as T) : items;
}

export function annotateElementsOf(items: readonly AnnotateItem[]): AnnotateElementItem[] {
  return items.filter((item): item is AnnotateElementItem => item.kind === "element");
}

/** Those that the note's own page can be asked about. Another page would answer about parts of its own. */
export function annotateElementsOfPage(items: readonly AnnotateItem[], pageUrl: string): AnnotateElementItem[] {
  return annotateElementsOf(items).filter((item) => ofItsPage(item, pageUrl));
}

export function annotatePinTargets(elements: readonly AnnotateElementItem[]): AnnotatePinSpec["targets"] {
  return elements.map(({ selector, tag, text, around }) => ({ selector, tag, text, ...(around !== undefined ? { around } : {}) }));
}

/** What the page draws for a saved note: a pin on its elements, or for a
 * region note on the region. */
export function annotatePinSpec(note: AnnotateNote): AnnotatePinSpec | null {
  const items = noteItemsInOrder(note.segments, note.items);
  const targets = annotatePinTargets(annotateElementsOfPage(items, note.pageUrl));
  if (targets.length > 0) return { id: note.id, number: note.number, targets };
  const region = items.find((item): item is AnnotateRegionItem => item.kind === "region");
  return region
    ? { id: note.id, number: note.number, targets: [], rect: { ...region.rect } }
    : null;
}
