// Annotate mode's app side: the note being written, saved notes and their
// pins, Send, and the keys the tab chrome hands to the page. The page's
// picker owns picking (picks, colours, ↑/↓, Space); this hook mirrors its
// picks into the note's pills and answers its pin messages.
//
// The note follows the user, not the page: picks cleared on the page, a
// navigation, leaving Annotate or closing the tab keep its words as the page's
// draft (A2), and the draft comes back on that page. An open note stays while
// its page loads again, and its picks are looked for there.
//
// A drag on the page makes a region (A1): this hook keeps the regions drawn on
// the current document ("live"), screenshots them, and puts each in the note
// as a Region pill. A region leaves the page (but stays in its note as its
// screenshot) when the page changes, the note is saved, sent or set aside, or
// Annotate ends.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "zustand";
import { MessageSquare } from "lucide-react";

import { useWorkspaceStore, type Action } from "../../state/workspace-store";
import { annotateKeyDownAction, annotateKeyUpAction } from "./annotate-keys";
import { browserChatTitle, openChatFromBrowserCard } from "./browser-element-chat-notice";
import { CHAT_UNAVAILABLE_COPY } from "./browser-notice-copy";
import {
  ANNOTATE_NOTE_ITEMS_MAX,
  annotateElementsOfPage,
  annotateId,
  annotateItemsAt,
  annotatePinSpec,
  annotatePinTargets,
  elementItemFromPick,
  noteItemsInOrder,
  ofItsPage,
  reconcilePickIds,
  segmentItemIds,
  segmentsHaveText,
  type AnnotateElementItem,
  type AnnotateItem,
  type AnnotateNote,
  type AnnotateRect,
  type AnnotateRegionItem,
  type AnnotateSegment,
} from "./annotate-model";
import {
  createAnnotateValueStore,
  nextAnnotateColorIndex,
  regionDocumentRect,
  regionViewportRect,
  type AnnotateMark,
  type AnnotatePoint,
  type AnnotateTool,
} from "./annotate-region";
import {
  addRegionMark,
  annotateRegionPicture,
  forgetRegionMedia,
  regionMedia,
  setRegionCapturing,
  setRegionSnapshot,
  undoRegionMark,
  useRegionMediaStore,
} from "./annotate-region-media";
import type { AnnotateNoteEditorHandle } from "./annotate-note-editor";
import {
  BROWSER_NOTES,
  addAnnotateNote,
  annotateDraftFor,
  annotateEditOf,
  annotateNotesSeen,
  openAnnotateEdit,
  annotateNotesFor,
  annotateScreenshot,
  keepAnnotatePlaces,
  deleteAnnotateNote,
  rememberAnnotateScreenshot,
  restoreAnnotateNotes,
  setAnnotateDraft,
  setAnnotateEdit,
  setAnnotateMultiEdit,
  setOpenAnnotateDraft,
  takeAnnotateNotes,
  updateAnnotateNote,
  useAnnotateMultiEdit,
  useAnnotateNotes,
  type AnnotateNotesPlace,
} from "./annotate-notes-store";
import {
  stageAnnotateNotesInComposer,
  type AnnotateNoteForChat,
  type AnnotateRegionPicture,
} from "./annotate-composer-staging";
import type { PickerPinStatus, PickerRegionDrag, PickerRegionKey } from "./picker-message-guard";
import type {
  AnnotatePinEvent,
  AnnotatePinSpec,
  PickerPicksMeta,
  RegionCaptureResult,
  SelectedElement,
} from "./use-iframe-webview";
import type { BrowserBottomCardProps } from "./browser-bottom-card";

/** Asks the page where the parts of the open note are that aren't picked in it. */
const openNotePin = (key: number) => `open-${key}`, isOpenNotePin = (id: string) => /^open-\d+$/.test(id);
/** The items whose place each open page has said, as that page is now. Any other place may be another part's by now. */
const placesSaid = new Set<ReadonlySet<string>>();
/** What of Annotate can have the keyboard. */
const ANNOTATE_PARTS = "[data-annotate-layer], [data-annotate-toolbar]";

/** Grace before a pin's preview closes, so the pointer can reach it. */
export const ANNOTATE_PIN_PREVIEW_CLOSE_MS = 200;

export interface AnnotateWebview {
  selectedElements: SelectedElement[];
  picksMeta: PickerPicksMeta;
  pageSpaceHeld: boolean;
  designModeActive: boolean;
  setDesignMode: (active: boolean) => void;
  clearSelectedElements: () => void;
  removeSelectedElementAt: (index: number) => void;
  findPicks: (picks: readonly SelectedElement[]) => void;
  pageHasKeys: () => boolean;
  movePick: (direction: "up" | "down", add: boolean) => void;
  holdSpace: (held: boolean) => void;
  lightPick: (index: number | null) => void;
  setPins: (pins: readonly AnnotatePinSpec[], told?: boolean) => void;
  highlightPin: (id: string | null) => void;
  /** `document`: counts its loads, where one can be over before it was seen. */
  state: { isLoading: boolean; document?: number };
  setRegions: (live: number, colors: readonly number[]) => void;
  captureRegion: (rect: AnnotateRect) => Promise<RegionCaptureResult | null>;
  /** Where a picture stands in the page's place: what is in a part of it. Null while the page itself is in sight. */
  sees?: (rect: AnnotateRect) => (() => Promise<RegionCaptureResult | null>) | null;
}

/** A region drawn on the current document. Its note item holds the same box. */
export interface AnnotateLiveRegion {
  id: string;
  colorIndex: number;
  /** Page document CSS px. */
  rect: AnnotateRect;
}

/** The box of a drag in progress, in iframe-viewport CSS px. */
export interface AnnotateRegionDraft {
  rect: AnnotateRect;
  colorIndex: number;
}

export interface AnnotateNoteDraftState {
  /** Changes remount the editor with `segments`. */
  key: number;
  mode: "new" | "edit";
  open: boolean;
  noteId: string | null;
  number: number | null;
  pageUrl: string;
  /** Items whose pills stay without a live pick on the page. */
  baseItems: AnnotateItem[];
  segments: AnnotateSegment[];
  /** The words of a saved note as it was opened, as JSON. */
  from?: string;
  /** Where the note opened, when no pick places it. */
  anchor: AnnotateRect | null;
  /** The page opened it while the person wrote elsewhere: the keyboard stays there. */
  quiet?: boolean;
}

export type AnnotateCard = Omit<BrowserBottomCardProps, "onClose" | "className"> & {
  id: number;
};

export interface AnnotatePinPreview {
  note: AnnotateNote;
  rect: AnnotateRect | null;
}

interface Options {
  scope: string;
  /** The tab is the active, docked one. */
  active: boolean;
  /** Annotate is on (not Canvas mode). */
  annotating: boolean;
  pageUrl: string;
  webview: AnnotateWebview;
  tabFrame: () => Element | null;
  dispatch: (action: Action) => void;
  onNavigate: (url: string) => void;
  /** Where its notes are kept, and what a page is there. */
  place?: AnnotateNotesPlace;
  /** The chat that gets them. */
  chat?: () => string | null;
  /** Annotate can end here without the person, so what they changed in a saved note is kept as well. */
  keepsEdits?: boolean;
  /** Notes are in that chat's message box now. */
  onSent?: (chatId: string) => void;
}

/** While a person types, their words are kept this often. */
const KEEP_WORDS_MS = 500;
const chatInFront = () => useWorkspaceStore.getState().activeChatId;

function mergeItems(...lists: ReadonlyArray<readonly AnnotateItem[]>): AnnotateItem[] {
  const byId = new Map<string, AnnotateItem>();
  for (const list of lists) for (const item of list) byId.set(item.id, item);
  return [...byId.values()];
}

/** A region of these was just drawn or moved, and its screenshot isn't in yet. */
const picturesPending = (items: readonly AnnotateItem[]) => items.some((item) => isRegion(item) && regionMedia(item.id)?.capturing);

function isRegion(item: AnnotateItem): item is AnnotateRegionItem {
  return item.kind === "region";
}

/** A note is worth keeping as a draft for its words, or for a region it
 * shows: a screenshot the user took (and maybe drew on) can't be retaken. */
function keepsDraft(segments: readonly AnnotateSegment[], items: readonly AnnotateItem[]): boolean {
  if (segmentsHaveText(segments)) return true;
  const pilled = new Set(segmentItemIds(segments));
  return items.some((item) => isRegion(item) && pilled.has(item.id));
}

/** What staging sends for a region: its picture with the drawings on it. */
export function annotateRegionPictureOf(itemId: string): AnnotateRegionPicture | undefined {
  const media = regionMedia(itemId);
  if (!media) return undefined;
  const dataUrl = annotateRegionPicture(itemId);
  // Where the drawings could not be put on it, the screenshot goes alone and
  // the text must not point at red marks.
  return { dataUrl, drawn: media.marks.length > 0 && !!dataUrl && dataUrl !== media.snapshot };
}

export function useAnnotateSession({
  scope,
  active,
  annotating,
  pageUrl,
  webview,
  tabFrame,
  dispatch,
  onNavigate,
  place = BROWSER_NOTES,
  chat = chatInFront,
  keepsEdits = false,
  onSent,
}: Options) {
  const { pages } = place;
  const pageKey = pages.key(pageUrl);
  const notes = useAnnotateNotes(scope, place);
  const multiEdit = useAnnotateMultiEdit(place);
  const setMultiEdit = useCallback((on: boolean) => setAnnotateMultiEdit(on, place), [place]);
  const editorRef = useRef<AnnotateNoteEditorHandle | null>(null);
  const [note, setNote] = useState<AnnotateNoteDraftState | null>(null);
  const noteRef = useRef(note);
  noteRef.current = note;
  const keyRef = useRef(0);
  const [card, setCard] = useState<AnnotateCard | null>(null);
  const cardIdRef = useRef(0);
  const [pinPreview, setPinPreview] = useState<AnnotatePinPreview | null>(null);
  const pinCloseRef = useRef<number | null>(null);
  const [missingNoteIds, setMissingNoteIds] = useState<ReadonlySet<string>>(new Set());
  const [chromeSpaceHeld, setChromeSpaceHeld] = useState(false);
  const chromeSpaceRef = useRef(false);
  const [noteHasText, setNoteHasText] = useState(false);
  const stashedFromRef = useRef<string | null>(null);
  // The note's latest words, for when its editor has already unmounted (the
  // layer goes in the same commit that leaves Annotate).
  const liveSegmentsRef = useRef<AnnotateSegment[] | null>(null);
  /** When the person last wrote in the saved note that is open. */
  const wroteRef = useRef(0);
  const segmentsOf = useCallback(
    (current: AnnotateNoteDraftState) =>
      editorRef.current?.getSegments() ?? liveSegmentsRef.current ?? current.segments,
    [],
  );

  const webviewRef = useRef(webview);
  webviewRef.current = webview;
  const optionsRef = useRef({ scope, pageUrl, onNavigate, dispatch, tabFrame, place, chat, onSent });
  optionsRef.current = { scope, pageUrl, onNavigate, dispatch, tabFrame, place, chat, onSent };
  const annotatingRef = useRef(annotating);
  annotatingRef.current = annotating;

  /** Set the note now, so code that runs before the next render sees it. */
  const commitNote = useCallback((next: AnnotateNoteDraftState | null) => {
    noteRef.current = next;
    setNote(next);
  }, []);
  const patchNoteItem = useCallback(
    (id: string, patch: (item: AnnotateRegionItem) => AnnotateRegionItem) => {
      const current = noteRef.current;
      if (!current || !current.baseItems.some((item) => item.id === id)) return;
      commitNote({
        ...current,
        baseItems: current.baseItems.map((item) =>
          item.id === id && isRegion(item) ? patch(item) : item,
        ),
      });
    },
    [commitNote],
  );

  // ── Regions on this page ─────────────────────────────────
  const [regions, setRegionsState] = useState<AnnotateLiveRegion[]>([]);
  const regionsRef = useRef(regions);
  const commitRegions = useCallback((next: AnnotateLiveRegion[]) => {
    regionsRef.current = next;
    setRegionsState(next);
  }, []);
  const [tool, setTool] = useState<AnnotateTool | null>(null);
  const [activeRegionId, setActiveRegionId] = useState<string | null>(null);
  const [regionMoving, setRegionMoving] = useState(false);
  const [litRegionId, setLitRegionId] = useState<string | null>(null);
  // Screenshots in flight: the layer over the page steps aside for them.
  const [capturing, setCapturing] = useState(0);
  const captureSeqRef = useRef(new Map<string, number>());
  // New regions whose note opens once their screenshot is in.
  const openAfterCaptureRef = useRef(new Set<string>());
  const regionDrag = useMemo(() => createAnnotateValueStore<AnnotateRegionDraft | null>(null), []);
  const pageScroll = useMemo(() => createAnnotateValueStore<AnnotatePoint>({ x: 0, y: 0 }), []);

  /** Regions leave the page; their note items and screenshots stay. */
  const detachRegions = useCallback(() => {
    regionDrag.set(null);
    openAfterCaptureRef.current.clear();
    if (regionsRef.current.length === 0) return;
    commitRegions([]);
    setTool(null);
    setRegionMoving(false);
    setActiveRegionId(null);
    setLitRegionId(null);
  }, [commitRegions, regionDrag]);

  // ── Cards ────────────────────────────────────────────────
  const showCard = useCallback((next: Omit<AnnotateCard, "id">) => {
    cardIdRef.current += 1;
    setCard({ ...next, id: cardIdRef.current });
  }, []);
  // The tab's card stack shows it (useAnnotateCardNotice) and runs the
  // timer for confirmations; closing it there, or its time running out,
  // clears it here.
  const closeCard = useCallback(() => setCard(null), []);

  const openChat = useCallback((chatId: string) => {
    if (!openChatFromBrowserCard(optionsRef.current.dispatch, chatId)) {
      showCard({ ...CHAT_UNAVAILABLE_COPY, icon: MessageSquare });
    }
  }, [showCard]);

  // ── Picks → pills ────────────────────────────────────────
  const pickIdsRef = useRef<string[]>([]);
  const prevPicksRef = useRef<SelectedElement[]>([]);
  // The picks of the open note `key`, while its page loads again.
  const awayRef = useRef<{ key: number; picks: SelectedElement[]; ids: string[] } | null>(null);
  const [pickIds, setPickIds] = useState<string[]>([]);
  const picks = webview.selectedElements;
  const pickItems = useMemo(
    () =>
      picks.map((pick, index) =>
        elementItemFromPick(pick, pickIds[index] ?? `pending-${index}`),
      ),
    [picks, pickIds],
  );
  const pickItemsRef = useRef(pickItems);
  // Leaving Annotate empties the picks at once, and the note is kept after that.
  if (annotating) pickItemsRef.current = pickItems;

  /** Keep the words of a note that stays open: the window may close before the note does. */
  const keepOpen = useCallback((current: AnnotateNoteDraftState) => {
    const segments = segmentsOf(current);
    setOpenAnnotateDraft(optionsRef.current.scope, current.pageUrl, segmentsHaveText(segments)
      ? { segments, items: mergeItems(current.baseItems, pickItemsRef.current) } : null, optionsRef.current.place);
  }, [segmentsOf]);
  const keepSoonRef = useRef<number | null>(null);

  /** Keep a note's words for its page and close it. */
  const stashNote = useCallback((current: AnnotateNoteDraftState, frozen: AnnotateItem[]) => {
    const segments = segmentsOf(current);
    const items = mergeItems(current.baseItems, frozen);
    if (current.mode === "new" && keepsDraft(segments, items)) {
      setAnnotateDraft(optionsRef.current.scope, current.pageUrl, { segments, items }, optionsRef.current.place);
      stashedFromRef.current = current.pageUrl;
    } else if (current.mode === "new") keepOpen(current);
    detachRegions();
    commitNote(null);
    setNoteHasText(false);
    liveSegmentsRef.current = null;
  }, [segmentsOf, keepOpen, detachRegions, commitNote]);

  const keepEdit = useCallback((current: AnnotateNoteDraftState) => {
    const { scope: currentScope, place: kept } = optionsRef.current;
    const saved = keepsEdits && annotateNotesFor(currentScope, kept).find((entry) => entry.id === current.noteId);
    const segments = segmentsOf(current);
    if (!saved || JSON.stringify(segments) === current.from) return;
    // Another tab has written it since.
    if (wroteRef.current < Math.max(saved.updatedAt, annotateEditOf(saved.id)?.at ?? 0)) return;
    setAnnotateEdit(saved.id, { segments, items: mergeItems(current.baseItems, pickItemsRef.current), at: wroteRef.current });
  }, [keepsEdits, segmentsOf]);

  // A page can say at any time that something was clicked in it. That must not take the keyboard out of another field of the app.
  const mayTakeKeys = useCallback(() => {
    const at = document.activeElement, part = at?.closest(ANNOTATE_PARTS);
    return !at || at === document.body || webviewRef.current.pageHasKeys() || (!!part && !!optionsRef.current.tabFrame()?.contains(part));
  }, []);

  const openNewNote = useCallback(
    (
      initialPills: AnnotateItem[],
      anchor: AnnotateRect | null,
      options: { ownItems?: AnnotateItem[]; open?: boolean; quiet?: boolean } = {},
    ) => {
      const { scope: currentScope, pageUrl: currentPage } = optionsRef.current;
      const draft = annotateDraftFor(currentScope, currentPage, optionsRef.current.place);
      if (draft) setAnnotateDraft(currentScope, currentPage, null, optionsRef.current.place);
      const segments: AnnotateSegment[] = [...(draft?.segments ?? [])];
      if (segments.length > 0) {
        const last = segments[segments.length - 1];
        if (last.type === "item" || !/\s$/.test(last.text)) segments.push({ type: "text", text: " " });
      }
      for (const item of initialPills) {
        segments.push({ type: "item", itemId: item.id }, { type: "text", text: " " });
      }
      keyRef.current += 1;
      liveSegmentsRef.current = null;
      setNoteHasText(segmentsHaveText(segments));
      commitNote({
        key: keyRef.current,
        mode: "new",
        open: options.open ?? true,
        noteId: null,
        number: null,
        pageUrl: currentPage,
        baseItems: mergeItems(draft?.items ?? [], options.ownItems ?? []),
        segments,
        anchor: anchor ?? draft?.items[0]?.rect ?? null,
        quiet: options.quiet,
      });
    },
    [commitNote],
  );

  // A region belongs to the document it was drawn on: a load, another page
  // or the end of Annotate takes it off the page. This runs before the picks
  // below, so a reload's empty pick list finds no region left on the page.
  const { isLoading: pageLoading, document: pageDocument } = webview.state;
  const [said] = useState(() => new Set<string>());
  useEffect(() => { placesSaid.add(said); return () => void placesSaid.delete(said); }, [said]);
  const lastPageRef = useRef(pageKey);
  useEffect(() => {
    const wentOn = lastPageRef.current !== pageKey;
    lastPageRef.current = pageKey;
    detachRegions();
    said.clear();
    if (!annotating) return;
    // Without a load the picks are still in the page, which may have taken other parts for them since. So it is asked for them anew.
    if (wentOn) {
      if (!pageLoading && prevPicksRef.current.length > 0) webviewRef.current.findPicks(prevPicksRef.current);
    } else if (webviewRef.current.picksMeta.reason !== "sought") for (const id of pickIdsRef.current) said.add(id);
  }, [annotating, pageLoading, pageDocument, pageKey, detachRegions, said]);

  useEffect(() => {
    if (!annotating) {
      pickIdsRef.current = [];
      prevPicksRef.current = [];
      setPickIds([]);
      return;
    }
    const previous = prevPicksRef.current;
    if (previous === picks) return;
    const reason = webview.picksMeta.reason;
    const previousIds = pickIdsRef.current;
    const nextIds = reconcilePickIds(previousIds, previous, picks, reason, () => annotateId("pick"));
    const previousItems = previous.map((pick, index) =>
      elementItemFromPick(pick, previousIds[index] ?? `pending-${index}`),
    );
    prevPicksRef.current = picks;
    pickIdsRef.current = nextIds;
    setPickIds(nextIds);
    picks.forEach((pick, index) => rememberAnnotateScreenshot(nextIds[index], pick.screenshot));
    if (reason === "reset") for (const id of previousIds) said.delete(id);
    else if (reason !== "sought" && reason !== "remove") picks.forEach((pick, index) => { if (!pick.unchecked) said.add(nextIds[index]); });

    const removed = previousItems.filter((item) => !nextIds.includes(item.id));
    const added = nextIds
      .map((id, index) => ({ id, index }))
      .filter(({ id }) => !previousIds.includes(id))
      .map(({ id, index }) => elementItemFromPick(picks[index], id));
    const current = noteRef.current;
    const editor = editorRef.current;
    // An explicit unpick of that element takes its pill; any other change
    // (a click starting over, Esc, a reload) keeps pills the words already
    // name, as items of the note.
    const explicit = reason === "toggle" || reason === "remove";
    if (current?.open && reason === "reset") {
      if (awayRef.current?.key !== current.key) awayRef.current = { key: current.key, picks: previous, ids: previousIds };
      commitNote({ ...current, baseItems: mergeItems(current.baseItems, removed) });
      return;
    }
    if (current) {
      const segments = segmentsOf(current);
      const hasText = segmentsHaveText(segments);
      const pilled = new Set(segmentItemIds(segments));
      const frozen = explicit || !hasText ? [] : removed.filter((item) => pilled.has(item.id));
      if (
        picks.length === 0 &&
        current.mode === "new" &&
        !explicit &&
        regionsRef.current.length === 0
      ) {
        stashNote(current, frozen);
        return;
      }
      for (const item of removed) {
        if (frozen.includes(item)) continue;
        editor?.removeItem(item.id);
      }
      if (frozen.length > 0 || added.length > 0 || !current.open) {
        setNote({
          ...current,
          open: current.open || added.length > 0,
          quiet: added.length > 0 ? !mayTakeKeys() : current.quiet,
          baseItems: mergeItems(current.baseItems, frozen),
        });
      }
      for (const item of added) editor?.insertItem(item.id, !mayTakeKeys());
      return;
    }
    if (added.length > 0) {
      const active = picks[webview.picksMeta.activeIndex] ?? picks[picks.length - 1];
      openNewNote(
        nextIds.map((id, index) => elementItemFromPick(picks[index], id)),
        active?.rect ?? null,
        { quiet: !mayTakeKeys() },
      );
    }
    // picksMeta changes with every picks change; the picks are the trigger.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [annotating, picks, openNewNote, stashNote, mayTakeKeys, said]);

  // A click on a part the note has already adds no pill. It opens a closed note, and gives an open one the keyboard back.
  useEffect(() => {
    if (!["click", "single"].includes(webview.picksMeta.reason) || !mayTakeKeys()) return;
    setNote((shown) => (shown && (!shown.open || shown.quiet) ? { ...shown, open: true, quiet: false } : shown));
    editorRef.current?.focus();
  }, [webview.picksMeta, mayTakeKeys]);

  useEffect(() => {
    const away = awayRef.current, current = noteRef.current;
    if (!away) return;
    const waits = annotating && current?.key === away.key, back = waits && pages.key(current.pageUrl) === pageKey;
    if (back && pageLoading) return;
    awayRef.current = null;
    if (!waits) return;
    if (!back) {
      if (current.mode === "new") stashNote(current, []);
      return;
    }
    const pilled = new Set(segmentItemIds(segmentsOf(current)));
    const ids = away.ids.filter((id) => pilled.has(id));
    if (ids.length === 0) return;
    prevPicksRef.current = away.picks.filter((_, index) => pilled.has(away.ids[index]));
    pickIdsRef.current = ids;
    setPickIds(ids);
    commitNote({ ...current, baseItems: current.baseItems.filter((item) => !ids.includes(item.id)) });
    webviewRef.current.findPicks(prevPicksRef.current);
  }, [annotating, picks, pageLoading, pageKey, pages, stashNote, segmentsOf, commitNote]);

  // ── Drafts follow their page ─────────────────────────────
  useEffect(() => {
    if (!annotating || !pageKey) return;
    const stashedFrom = stashedFromRef.current;
    stashedFromRef.current = null;
    // Only while that draft is still there: one reopened and sent since has
    // nothing to go back to.
    if (
      stashedFrom &&
      pages.key(stashedFrom) !== pageKey &&
      annotateDraftFor(scope, stashedFrom, place)
    ) {
      showCard({
        tone: "neutral",
        title: `Draft note kept on ${pages.label(stashedFrom, pageUrl)}`,
        actions: [{ label: "Go back", onClick: () => {
          setCard(null);
          optionsRef.current.onNavigate(stashedFrom);
        } }],
      });
    }
    if (noteRef.current) return;
    const changed = annotateNotesFor(scope, place).find((entry) => entry.pageUrl === pageKey && annotateEditOf(entry.id));
    if (changed) startEdit(changed, null);
    else if (annotateDraftFor(scope, pageUrl, place)) openNewNote([], null);
    // Runs when the page or the mode changes, not on every URL echo.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [annotating, pageKey, scope]);

  // Leaving Annotate, or the tab going away, keeps the note as a draft.
  useEffect(() => {
    if (annotating) return;
    const current = noteRef.current;
    if (current) {
      keepEdit(current);
      stashNote(current, pickItemsRef.current);
    }
    setPinPreview(null);
    setChromeSpaceHeld(false);
    chromeSpaceRef.current = false;
  }, [annotating, keepEdit, stashNote]);
  useEffect(
    () => () => {
      if (keepSoonRef.current !== null) window.clearTimeout(keepSoonRef.current);
      keepSoonRef.current = null;
      const current = noteRef.current;
      if (current) keepEdit(current);
      if (!current || current.mode !== "new") return;
      const segments = segmentsOf(current);
      if (!segmentsHaveText(segments)) return keepOpen(current);
      setAnnotateDraft(optionsRef.current.scope, current.pageUrl, {
        segments,
        items: mergeItems(current.baseItems, pickItemsRef.current),
      }, optionsRef.current.place);
    },
    [keepEdit, keepOpen, segmentsOf],
  );

  // ── Pins ─────────────────────────────────────────────────
  const pageNotes = useMemo(
    () => (pageKey ? notes.filter((entry) => entry.pageUrl === pageKey) : []),
    [notes, pageKey],
  );
  const setPins = webview.setPins;
  /** The items that each pin asked for, in the order of its targets. */
  const askedRef = useRef(new Map<string, string[]>());
  const questionRef = useRef("");
  // A saved note stays open when its page goes. Another page would answer about parts of its own.
  const openItems = note && pages.key(note.pageUrl) === pageKey ? note.baseItems : undefined, noteKey = note?.key ?? 0;
  useEffect(() => {
    const specs: AnnotatePinSpec[] = [];
    askedRef.current = new Map();
    const ask = (spec: AnnotatePinSpec | null, elements: AnnotateElementItem[]) => {
      if (!spec) return;
      specs.push(spec);
      askedRef.current.set(spec.id, elements.map((item) => item.id));
    };
    if (annotating) {
      for (const entry of pageNotes) {
        if (entry.id !== noteRef.current?.noteId) ask(annotatePinSpec(entry), annotateElementsOfPage(noteItemsInOrder(entry.segments, entry.items), entry.pageUrl));
      }
      // The open note names these without a live pick on the page.
      const open = annotateElementsOfPage(openItems ?? [], pageKey ?? "");
      if (open.length > 0) ask({ id: openNotePin(noteKey), number: 1, quiet: true, targets: annotatePinTargets(open) }, open);
    }
    const question = JSON.stringify([annotating, [...askedRef.current], specs.map(({ targets, ...spec }) => [spec, targets.map(({ selector: _place, ...part }) => part)])]);
    setPins(specs, question === questionRef.current);
    questionRef.current = question;
  }, [annotating, pageNotes, pageKey, setPins, note?.noteId, noteKey, openItems]);

  const onPinsStatus = useCallback((pins: PickerPinStatus[], page?: string) => {
    // A page can change its content before this window hears of its new address.
    const { place: { pages: ofPlace }, pageUrl: inFront } = optionsRef.current;
    if (page !== undefined && ofPlace.key(page) !== ofPlace.key(inFront)) return;
    const places = new Map<string, string | null>();
    for (const pin of pins) {
      const asked = askedRef.current.get(pin.id);
      if (asked?.length !== pin.places?.length) continue;
      asked?.forEach((itemId, index) => places.set(itemId, pin.places![index]));
    }
    for (const id of places.keys()) said.add(id);
    if (places.size > 0) {
      keepAnnotatePlaces(optionsRef.current.scope, places, optionsRef.current.place);
      const current = noteRef.current;
      const baseItems = current && annotateItemsAt(current.baseItems, places);
      if (current && baseItems && baseItems !== current.baseItems) commitNote({ ...current, baseItems });
    }
    setMissingNoteIds((previous) => {
      const next = new Set(previous);
      for (const pin of pins) {
        if (isOpenNotePin(pin.id)) continue;
        if (pin.found) next.delete(pin.id);
        else next.add(pin.id);
      }
      return next;
    });
  }, [commitNote, said]);

  const startEdit = useCallback(
    (target: AnnotateNote, rect: AnnotateRect | null, quiet = false) => {
      const current = noteRef.current;
      if (current) stashNote(current, pickItemsRef.current);
      webviewRef.current.clearSelectedElements();
      const { segments, items, at } = { at: 0, ...(annotateEditOf(target.id) ?? target) };
      wroteRef.current = at;
      setAnnotateEdit(target.id, null);
      keyRef.current += 1;
      liveSegmentsRef.current = null;
      setPinPreview(null);
      setNoteHasText(segmentsHaveText(segments));
      setNote({
        key: keyRef.current,
        mode: "edit",
        open: true,
        noteId: target.id,
        number: target.number,
        pageUrl: target.pageUrl,
        baseItems: items,
        segments,
        from: JSON.stringify(target.segments),
        anchor: rect ?? noteItemsInOrder(segments, items)[0]?.rect ?? null,
        quiet,
      });
    },
    [stashNote],
  );

  const cancelPinClose = useCallback(() => {
    if (pinCloseRef.current !== null) window.clearTimeout(pinCloseRef.current);
    pinCloseRef.current = null;
  }, []);
  const closePinPreviewSoon = useCallback(() => {
    cancelPinClose();
    pinCloseRef.current = window.setTimeout(() => {
      pinCloseRef.current = null;
      setPinPreview(null);
    }, ANNOTATE_PIN_PREVIEW_CLOSE_MS);
  }, [cancelPinClose]);
  useEffect(() => cancelPinClose, [cancelPinClose]);

  const onPinEvent = useCallback(
    (event: AnnotatePinEvent) => {
      const target = event.id
        ? annotateNotesFor(optionsRef.current.scope, optionsRef.current.place).find((entry) => entry.id === event.id)
        : undefined;
      if (event.type === "click") {
        if (target) startEdit(target, event.rect, !mayTakeKeys());
        return;
      }
      if (!target) {
        closePinPreviewSoon();
        return;
      }
      cancelPinClose();
      setPinPreview({ note: target, rect: event.rect });
    },
    [startEdit, cancelPinClose, closePinPreviewSoon, mayTakeKeys],
  );

  // ── Regions: drag, screenshot, move, draw ───────────────
  /** Colours the note's picks and regions hold, so a new region (and the
   * page's next pick) takes a free one. */
  const usedColors = useCallback((): number[] => {
    const picksNow = webviewRef.current.selectedElements.map((pick) => pick.colorIndex ?? 0);
    const regionColors = (noteRef.current?.baseItems ?? [])
      .filter(isRegion)
      .map((item) => item.colorIndex);
    return [...picksNow, ...regionColors, ...regionsRef.current.map((region) => region.colorIndex)];
  }, []);

  const openNoteAfterCapture = useCallback((id: string) => {
    if (!openAfterCaptureRef.current.delete(id)) return;
    const current = noteRef.current;
    if (current && !current.open && current.baseItems.some((item) => item.id === id)) {
      commitNote({ ...current, open: true, quiet: !mayTakeKeys(), segments: segmentsOf(current) });
    }
  }, [commitNote, segmentsOf, mayTakeKeys]);

  /** Take one queued screenshot of a live region, where it is now. */
  const shootLiveRegion = useCallback(
    async (id: string, seq: number, seen?: { rect: AnnotateRect; take: () => Promise<RegionCaptureResult | null> } | null) => {
      // A later screenshot of the same region was asked for meanwhile; that
      // one settles it.
      if (captureSeqRef.current.get(id) !== seq) return;
      const live = regionsRef.current.find((region) => region.id === id);
      if (!live) {
        // The region left the page (or its pill went) while it waited.
        captureSeqRef.current.delete(id);
        setRegionCapturing(id, false);
        openNoteAfterCapture(id);
        return;
      }
      const viewportRect = seen?.rect ?? regionViewportRect(live.rect, pageScroll.get());
      setCapturing((count) => count + 1);
      let result: RegionCaptureResult | null = null;
      try {
        result = await (seen ? seen.take() : webviewRef.current.captureRegion(viewportRect));
      } finally {
        setCapturing((count) => Math.max(0, count - 1));
      }
      if (captureSeqRef.current.get(id) !== seq) return;
      captureSeqRef.current.delete(id);
      if (!result || !regionMedia(id)) {
        setRegionCapturing(id, false);
        openNoteAfterCapture(id);
        return;
      }
      const box = result.box
        ? {
            x: result.box.x - viewportRect.x,
            y: result.box.y - viewportRect.y,
            width: result.box.width,
            height: result.box.height,
          }
        : undefined;
      const elements = result.elements;
      if (elements) {
        patchNoteItem(id, (item) => {
          const { elements: _previous, ...rest } = item;
          return elements.length > 0 ? { ...rest, elements } : rest;
        });
      }
      await setRegionSnapshot(id, result.screenshot, box);
      openNoteAfterCapture(id);
    },
    [pageScroll, patchNoteItem, openNoteAfterCapture],
  );

  /** Screenshot a live region (A1), and learn what is under it (A14). One
   * screenshot at a time: main takes one capture at once, and the page shows
   * its overlays again at the first one's done. A later screenshot of the
   * same region wins. */
  const captureChainRef = useRef<Promise<void> | null>(null);
  const captureLiveRegion = useCallback(
    (id: string) => {
      const live = regionsRef.current.find((region) => region.id === id);
      if (!live) return;
      const rect = regionViewportRect(live.rect, pageScroll.get()), take = webviewRef.current.sees?.(rect), seen = take && { rect, take };
      const seq = (captureSeqRef.current.get(id) ?? 0) + 1;
      captureSeqRef.current.set(id, seq);
      setRegionCapturing(id, true);
      const previous = captureChainRef.current;
      const run = previous
        ? previous.then(() => shootLiveRegion(id, seq, seen))
        : shootLiveRegion(id, seq, seen);
      const tail = run.catch(() => {});
      captureChainRef.current = tail;
      void tail.then(() => {
        if (captureChainRef.current === tail) captureChainRef.current = null;
      });
    },
    [shootLiveRegion, pageScroll],
  );

  /** A drag ended on the page: the region joins the note at the caret, or
   * opens a note, and is screenshotted. */
  const createRegion = useCallback(
    (viewportRect: AnnotateRect, scroll: AnnotatePoint, colorIndex: number) => {
      if (!annotatingRef.current) return;
      const pageKeyNow = optionsRef.current.place.pages.key(optionsRef.current.pageUrl);
      if (!pageKeyNow) return;
      // A full note takes no more; checked before anything is kept for the
      // region, so a region the note refuses never pushes out a picture.
      // Pictures are kept for as many regions as one full note holds, across
      // every note and tab, so regions added in other notes still can.
      const current = noteRef.current;
      if (
        current &&
        current.baseItems.length + pickItemsRef.current.length >= ANNOTATE_NOTE_ITEMS_MAX
      ) {
        return;
      }
      const item: AnnotateRegionItem = {
        kind: "region",
        id: annotateId("region"),
        colorIndex,
        rect: regionDocumentRect(viewportRect, scroll),
        href: pageKeyNow,
      };
      pageScroll.set(scroll);
      commitRegions([
        ...regionsRef.current,
        { id: item.id, colorIndex, rect: item.rect },
      ]);
      setActiveRegionId(item.id);
      setRegionCapturing(item.id, true);
      if (current) {
        if (!current.open) openAfterCaptureRef.current.add(item.id);
        commitNote({ ...current, baseItems: [...current.baseItems, item] });
        editorRef.current?.insertItem(item.id, !mayTakeKeys());
      } else {
        openAfterCaptureRef.current.add(item.id);
        openNewNote([item], viewportRect, { ownItems: [item], open: false, quiet: !mayTakeKeys() });
      }
      captureLiveRegion(item.id);
    },
    [pageScroll, commitRegions, commitNote, openNewNote, captureLiveRegion, mayTakeKeys],
  );

  const onRegionDrag = useCallback(
    (drag: PickerRegionDrag) => {
      if (!annotatingRef.current) return;
      if (drag.phase === "cancel") {
        regionDrag.set(null);
        return;
      }
      const colorIndex = regionDrag.get()?.colorIndex ?? nextAnnotateColorIndex(usedColors());
      if (drag.phase === "move") {
        regionDrag.set({ rect: drag.rect, colorIndex });
        return;
      }
      regionDrag.set(null);
      createRegion(drag.rect, drag.scroll, colorIndex);
    },
    [regionDrag, usedColors, createRegion],
  );

  const onPageScroll = useCallback(
    (scroll: AnnotatePoint) => pageScroll.set(scroll),
    [pageScroll],
  );

  const startRegionMove = useCallback((id: string) => {
    setActiveRegionId(id);
    setRegionMoving(true);
  }, []);
  const cancelRegionMove = useCallback(() => setRegionMoving(false), []);

  /** A region let go at a new spot (viewport px): its drawings came along;
   * the screenshot is retaken there and the note comes back under it. */
  const moveRegion = useCallback(
    (id: string, viewportRect: AnnotateRect) => {
      setRegionMoving(false);
      const live = regionsRef.current.find((region) => region.id === id);
      if (!live) return;
      const rect = regionDocumentRect(viewportRect, pageScroll.get());
      if (rect.x === live.rect.x && rect.y === live.rect.y) return;
      commitRegions(
        regionsRef.current.map((region) => (region.id === id ? { ...region, rect } : region)),
      );
      patchNoteItem(id, (item) => ({ ...item, rect }));
      const current = noteRef.current;
      if (current) commitNote({ ...current, anchor: viewportRect });
      captureLiveRegion(id);
    },
    [pageScroll, commitRegions, patchNoteItem, commitNote, captureLiveRegion],
  );

  const addMark = useCallback((id: string, mark: AnnotateMark) => {
    addRegionMark(id, mark);
    setActiveRegionId(id);
  }, []);

  /** The region undo acts on: the one last drawn on, moved or made. */
  const undoRegionId =
    activeRegionId && regions.some((region) => region.id === activeRegionId)
      ? activeRegionId
      : (regions[regions.length - 1]?.id ?? null);
  const undoRegionIdRef = useRef(undoRegionId);
  undoRegionIdRef.current = undoRegionId;
  const undoMark = useCallback((): boolean => {
    const id = undoRegionIdRef.current;
    return id ? undoRegionMark(id) : false;
  }, []);
  const canUndo = useStore(useRegionMediaStore, (state) =>
    undoRegionId ? (state.byId[undoRegionId]?.marks.length ?? 0) > 0 : false,
  );

  /** Tools toggle: the lit tool again gives the hand back. */
  const toggleTool = useCallback((next: AnnotateTool) => {
    setTool((current) => (current === next ? null : next));
  }, []);
  useEffect(() => {
    if (regions.length === 0) setTool(null);
  }, [regions.length]);

  const onRegionKey = useCallback(
    (key: PickerRegionKey) => {
      if (regionsRef.current.length === 0) return;
      if (key === "undo") undoMark();
      else toggleTool(key);
    },
    [undoMark, toggleTool],
  );

  /** Esc's second step for regions: they leave the page. One the note's
   * words already use stays in it as its screenshot; the rest go. */
  const clearRegions = useCallback((): boolean => {
    const live = regionsRef.current;
    if (live.length === 0) return false;
    detachRegions();
    const current = noteRef.current;
    if (!current) return true;
    const segments = segmentsOf(current);
    const hasText = segmentsHaveText(segments);
    const pilled = new Set(segmentItemIds(segments));
    const dropped = live
      .filter((region) => !hasText || !pilled.has(region.id))
      .map((region) => region.id);
    for (const id of dropped) {
      editorRef.current?.removeItem(id);
      forgetRegionMedia(id);
    }
    if (dropped.length > 0) {
      commitNote({
        ...current,
        segments: editorRef.current ? segmentsOf(current) : current.segments.filter(
          (segment) => segment.type !== "item" || !dropped.includes(segment.itemId),
        ),
        baseItems: current.baseItems.filter((item) => !dropped.includes(item.id)),
      });
    }
    return true;
  }, [detachRegions, segmentsOf, commitNote]);

  const onRegionsEscape = useCallback(() => {
    if (!clearRegions()) return;
    const current = noteRef.current;
    if (current?.mode === "new" && webviewRef.current.selectedElements.length === 0) {
      stashNote(current, []);
    }
  }, [clearRegions, stashNote]);

  // The page's picks skip the note's region colours; Esc and the tool keys
  // reach the regions while any is drawn.
  const setPageRegions = webview.setRegions;
  const noteRegionColors = useMemo(
    () => (note?.baseItems ?? []).filter(isRegion).map((item) => item.colorIndex),
    [note?.baseItems],
  );
  useEffect(() => {
    setPageRegions(annotating ? regions.length : 0, annotating ? noteRegionColors : []);
  }, [annotating, regions.length, noteRegionColors, setPageRegions]);

  // ── The note's actions ───────────────────────────────────
  const submitQueuedRef = useRef(false);
  const finishNote = useCallback(() => {
    submitQueuedRef.current = false;
    detachRegions();
    commitNote(null);
    setNoteHasText(false);
    webviewRef.current.clearSelectedElements();
  }, [detachRegions, commitNote]);

  // What stands in a saved note that is open is what Send and Clear take, from whichever tab. It closes once its note is gone.
  const editing = note?.mode === "edit" ? note.noteId : null;
  useEffect(() => editing === null ? undefined : openAnnotateEdit(editing, {
    front: active,
    read: () => {
      const current = noteRef.current;
      return current?.noteId === editing
        ? { edit: { segments: segmentsOf(current), items: mergeItems(current.baseItems, pickItemsRef.current), at: wroteRef.current }, from: current.from }
        : null;
    },
  }), [active, editing, segmentsOf]);
  useEffect(() => {
    if (editing !== null && !notes.some((entry) => entry.id === editing)) finishNote();
  }, [editing, notes, finishNote]);

  const noteItems = useMemo(
    () => mergeItems(note?.baseItems ?? [], pickItems),
    [note?.baseItems, pickItems],
  );

  /** The page in front hasn't found a part again yet: its place isn't sent. For one of a page that isn't open, nobody can look. */
  const toSend = useCallback((ofPage: string, items: AnnotateItem[]) => items.map((item) => {
    if (item.kind !== "element") return item;
    if (pages.key(ofPage) === pageKey && ofItsPage(item, ofPage)) return said.has(item.id) ? item : { ...item, selector: "" };
    return [...placesSaid].some((there) => there.has(item.id)) ? item : { ...item, unchecked: true };
  }), [pages, pageKey, said]);

  const submitNote = useCallback(() => {
    const current = noteRef.current;
    if (!current) return;
    const segments = segmentsOf(current);
    if (!segmentsHaveText(segments)) return;
    // ↵ right after a drag or a move: the note goes once its region's
    // screenshot is in, so the picture that is sent is the one shown.
    if (picturesPending(current.baseItems)) {
      submitQueuedRef.current = true;
      return;
    }
    submitQueuedRef.current = false;
    const { scope: currentScope, place: kept } = optionsRef.current;
    const items = mergeItems(current.baseItems, pickItemsRef.current);
    if (current.mode === "edit" && current.noteId) {
      updateAnnotateNote(currentScope, current.noteId, { segments, items }, kept);
      finishNote();
      return;
    }
    if (multiEdit) {
      const saved = addAnnotateNote(currentScope, { pageUrl: current.pageUrl, segments, items }, kept);
      if (!saved.ok) {
        showCard({
          tone: "warn",
          title: saved.reason === "full" ? "This workspace has 100 notes" : "Notes need a web page",
          description: saved.reason === "full" ? "Send or clear notes to add more." : undefined,
        });
        return;
      }
      setAnnotateDraft(currentScope, current.pageUrl, null, kept);
      finishNote();
      return;
    }
    const activeChatId = optionsRef.current.chat();
    const staged = stageAnnotateNotesInComposer({
      notes: [{ pageUrl: current.pageUrl, segments, items: toSend(current.pageUrl, items) }],
      activeChatId,
      screenshotOf: annotateScreenshot,
      regionPictureOf: annotateRegionPictureOf,
      from: kept.pages.from,
    });
    if (!staged.ok) {
      showCard(
        staged.reason === "invalid-file"
          ? { tone: "error", title: "Couldn’t add this note", description: staged.detail }
          : { tone: "neutral", title: "Open a chat to send this note" },
      );
      return;
    }
    setAnnotateDraft(currentScope, current.pageUrl, null, kept);
    finishNote();
    const title = browserChatTitle(staged.chatId);
    showCard({
      tone: "ok",
      title: title ? `Added to ${title}` : "Added to the chat",
      actions: [{ label: "Open chat", onClick: () => {
        setCard(null);
        openChat(staged.chatId);
      } }],
    });
    optionsRef.current.onSent?.(staged.chatId);
  }, [segmentsOf, multiEdit, finishNote, showCard, openChat, toSend]);
  const deleteNote = useCallback(() => {
    const current = noteRef.current;
    if (!current?.noteId) return;
    deleteAnnotateNote(optionsRef.current.scope, current.noteId, optionsRef.current.place);
    finishNote();
  }, [finishNote]);

  const deleteNoteById = useCallback((id: string) => {
    deleteAnnotateNote(optionsRef.current.scope, id, optionsRef.current.place);
    setPinPreview(null);
  }, []);

  const onNoteChange = useCallback((segments: AnnotateSegment[]) => {
    liveSegmentsRef.current = segments;
    wroteRef.current = Date.now();
    setNoteHasText(segmentsHaveText(segments));
    // Not put off by the next letter, or a person who types on has nothing kept.
    keepSoonRef.current ??= window.setTimeout(() => {
      keepSoonRef.current = null;
      if (noteRef.current?.mode === "new") keepOpen(noteRef.current);
    }, KEEP_WORDS_MS);
  }, [keepOpen]);

  const onItemsRemoved = useCallback((itemIds: string[]) => {
    const current = noteRef.current;
    // Last first: each removal shifts the picks after it, on the page and here.
    const indexes = itemIds
      .map((id) => pickIdsRef.current.indexOf(id))
      .filter((index) => index !== -1)
      .sort((a, b) => b - a);
    for (const index of indexes) webviewRef.current.removeSelectedElementAt(index);
    // A Region pill deleted takes its box and drawings with it.
    const regionIds = itemIds.filter((id) =>
      current?.baseItems.some((item) => item.id === id && isRegion(item)),
    );
    if (regionIds.length > 0) {
      if (regionsRef.current.some((region) => regionIds.includes(region.id))) {
        commitRegions(regionsRef.current.filter((region) => !regionIds.includes(region.id)));
      }
      for (const id of regionIds) {
        openAfterCaptureRef.current.delete(id);
        captureSeqRef.current.delete(id);
        forgetRegionMedia(id);
      }
    }
    if (current && current.baseItems.some((item) => itemIds.includes(item.id))) {
      commitNote({
        ...current,
        baseItems: current.baseItems.filter((item) => !itemIds.includes(item.id)),
      });
    }
  }, [commitRegions, commitNote]);

  const onLightItem = useCallback((itemId: string | null) => {
    const index = itemId ? pickIdsRef.current.indexOf(itemId) : -1;
    webviewRef.current.lightPick(index === -1 ? null : index);
    setLitRegionId(
      itemId && regionsRef.current.some((region) => region.id === itemId) ? itemId : null,
    );
  }, []);

  // ── Esc: note, then picks and regions, then the mode ─────
  const escape = useCallback(() => {
    const current = noteRef.current;
    if (current?.open) {
      if (current.mode === "edit") finishNote();
      else commitNote({ ...current, open: false, segments: segmentsOf(current) });
      return;
    }
    const hadPicks = webviewRef.current.selectedElements.length > 0;
    if (hadPicks || regionsRef.current.length > 0) {
      clearRegions();
      // Clearing picks sets the note aside once the page reports none.
      if (hadPicks) webviewRef.current.clearSelectedElements();
      else if (noteRef.current?.mode === "new") stashNote(noteRef.current, []);
      return;
    }
    if (current) {
      stashNote(current, []);
      return;
    }
    webviewRef.current.setDesignMode(false);
  }, [finishNote, stashNote, segmentsOf, commitNote, clearRegions]);

  // ── Send and clear ───────────────────────────────────────
  const sendQueuedRef = useRef(false);
  const sendNotes = useCallback(() => {
    const { scope: currentScope, place: kept } = optionsRef.current;
    const saved = annotateNotesSeen(currentScope, kept);
    if (saved.length === 0) return;
    const activeChatId = optionsRef.current.chat();
    if (!activeChatId) {
      showCard({ tone: "neutral", title: "Open a chat to send these notes" });
      return;
    }
    if (picturesPending(saved.flatMap((entry) => entry.items))) {
      sendQueuedRef.current = true;
      return;
    }
    const forChat: AnnotateNoteForChat[] = saved.map((entry) => ({
      pageUrl: entry.pageUrl,
      segments: entry.segments,
      items: toSend(entry.pageUrl, entry.items),
      number: entry.number,
    }));
    const staged = stageAnnotateNotesInComposer({
      notes: forChat,
      activeChatId,
      screenshotOf: annotateScreenshot,
      regionPictureOf: annotateRegionPictureOf,
      from: kept.pages.from,
    });
    if (!staged.ok) {
      showCard(
        staged.reason === "invalid-file"
          ? { tone: "error", title: "Couldn’t add these notes", description: staged.detail }
          : { tone: "neutral", title: "Open a chat to send these notes" },
      );
      return;
    }
    const taken = takeAnnotateNotes(currentScope, kept);
    const title = browserChatTitle(staged.chatId);
    const count = taken.length === 1 ? "1 note" : `${taken.length} notes`;
    showCard({
      tone: "ok",
      title: title ? `Added ${count} to ${title}` : `Added ${count} to the chat`,
      actions: [
        { label: "Undo", onClick: () => {
          restoreAnnotateNotes(currentScope, taken, kept);
          setCard(null);
        } },
        { label: "Open chat", onClick: () => {
          setCard(null);
          openChat(staged.chatId);
        } },
      ],
    });
    optionsRef.current.onSent?.(staged.chatId);
  }, [showCard, openChat, toSend]);

  const anyRegionCapturing = useStore(useRegionMediaStore, (state) =>
    Object.values(state.byId).some((media) => media.capturing),
  );
  useEffect(() => {
    if (anyRegionCapturing) return;
    const submits = submitQueuedRef.current, sends = sendQueuedRef.current;
    submitQueuedRef.current = sendQueuedRef.current = false;
    if (submits) submitNote();
    if (sends) sendNotes();
  }, [anyRegionCapturing, submitNote, sendNotes]);

  const clearNotes = useCallback(() => {
    const { scope: currentScope, place: kept } = optionsRef.current;
    const taken = takeAnnotateNotes(currentScope, kept);
    if (taken.length === 0) return;
    showCard({
      tone: "neutral",
      title: taken.length === 1 ? "Cleared 1 note" : `Cleared ${taken.length} notes`,
      actions: [{ label: "Undo", onClick: () => {
        restoreAnnotateNotes(currentScope, taken, kept);
        setCard(null);
      } }],
    });
  }, [showCard]);

  /** A notes-list row: a note on this page opens for editing; one on another
   * page opens that page. */
  const openListedNote = useCallback(
    (target: AnnotateNote) => {
      if (target.pageUrl === optionsRef.current.place.pages.key(optionsRef.current.pageUrl)) {
        startEdit(target, null);
        return;
      }
      optionsRef.current.onNavigate(target.pageUrl);
    },
    [startEdit],
  );

  // ── Keys from the tab chrome ─────────────────────────────
  const releaseChromeSpace = useCallback(() => {
    if (!chromeSpaceRef.current) return;
    chromeSpaceRef.current = false;
    setChromeSpaceHeld(false);
    webviewRef.current.holdSpace(false);
  }, []);
  useEffect(() => {
    if (!active || !annotating) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const action = annotateKeyDownAction(event, optionsRef.current.tabFrame(), {
        regions: regionsRef.current.length > 0,
      });
      if (!action) return;
      if (action.type === "undo") {
        // With nothing to take back, ⌘Z stays with the app.
        if (undoMark()) event.preventDefault();
        return;
      }
      event.preventDefault();
      if (action.type === "tool") {
        toggleTool(action.tool);
        return;
      }
      if (action.type === "move") {
        webviewRef.current.movePick(action.direction, action.add);
        return;
      }
      if (chromeSpaceRef.current) return;
      chromeSpaceRef.current = true;
      setChromeSpaceHeld(true);
      webviewRef.current.holdSpace(true);
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (annotateKeyUpAction(event)?.type === "space") releaseChromeSpace();
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", releaseChromeSpace);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", releaseChromeSpace);
      releaseChromeSpace();
    };
  }, [active, annotating, releaseChromeSpace, undoMark, toggleTool]);

  const anchor = useMemo<AnnotateRect | null>(() => {
    if (!note) return null;
    const activePick = picks[webview.picksMeta.activeIndex] ?? picks[picks.length - 1];
    return activePick?.rect ?? note.anchor;
  }, [note, picks, webview.picksMeta.activeIndex]);

  return {
    notes,
    pageNotes,
    pages,
    multiEdit,
    setMultiEdit,
    note,
    noteItems,
    noteHasText,
    noteAnchor: anchor,
    editorRef,
    card,
    closeCard,
    pinPreview,
    missingNoteIds,
    spaceHeld: webview.pageSpaceHeld || chromeSpaceHeld,
    onPinEvent,
    onPinsStatus,
    keepPinPreview: cancelPinClose,
    closePinPreviewSoon,
    startEdit,
    submitNote,
    deleteNote,
    deleteNoteById,
    onNoteChange,
    onItemsRemoved,
    onLightItem,
    moveFromNote: (direction: "up" | "down", add: boolean) =>
      webviewRef.current.movePick(direction, add),
    escape,
    sendNotes,
    clearNotes,
    openListedNote,
    highlightPin: webview.highlightPin,
    regions,
    regionDrag,
    pageScroll,
    tool,
    toggleTool,
    undoMark,
    canUndo,
    regionMoving,
    litRegionId,
    capturing: capturing > 0,
    startRegionMove,
    cancelRegionMove,
    moveRegion,
    addMark,
    onRegionDrag,
    onPageScroll,
    onRegionsEscape,
    onRegionKey,
  };
}

export type AnnotateSession = ReturnType<typeof useAnnotateSession>;

/** The page's region messages, which the Browser tab hands to the session. */
export type AnnotateRegionHandlers = Pick<
  AnnotateSession,
  "onRegionDrag" | "onPageScroll" | "onRegionsEscape" | "onRegionKey"
>;
