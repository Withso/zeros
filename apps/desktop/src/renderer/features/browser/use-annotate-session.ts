// Annotate mode's app side: the note being written, saved notes and their
// pins, Send, and the keys the tab chrome hands to the page. The page's
// picker owns picking (picks, colours, ↑/↓, Space); this hook mirrors its
// picks into the note's pills and answers its pin messages.
//
// The note follows the user, not the page: picks cleared on the page, a
// reload, a navigation, leaving Annotate or closing the tab keep its words as
// the page's draft (A2), and the draft comes back on that page.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { openSession } from "../../state/open-session";
import { useWorkspaceStore, type Action } from "../../state/workspace-store";
import { focusLiveChatComposer } from "../agent/composer-file-attachment-delivery";
import { annotateKeyDownAction, annotateKeyUpAction } from "./annotate-keys";
import {
  annotateId,
  annotatePageKey,
  annotatePageLabel,
  annotatePinSpec,
  elementItemFromPick,
  noteItemsInOrder,
  reconcilePickIds,
  segmentItemIds,
  segmentsHaveText,
  type AnnotateItem,
  type AnnotateNote,
  type AnnotateRect,
  type AnnotateSegment,
} from "./annotate-model";
import type { AnnotateNoteEditorHandle } from "./annotate-note-editor";
import {
  addAnnotateNote,
  annotateDraftFor,
  annotateNotesFor,
  annotateScreenshot,
  deleteAnnotateNote,
  rememberAnnotateScreenshot,
  restoreAnnotateNotes,
  setAnnotateDraft,
  takeAnnotateNotes,
  updateAnnotateNote,
  useAnnotateMultiEdit,
  useAnnotateNotes,
} from "./annotate-notes-store";
import { stageAnnotateNotesInComposer, type AnnotateNoteForChat } from "./annotate-composer-staging";
import type {
  AnnotatePinEvent,
  AnnotatePinSpec,
  PickerPicksMeta,
  SelectedElement,
} from "./use-iframe-webview";
import type { BrowserBottomCardProps } from "./browser-bottom-card";

/** How long a confirmation card stays before it goes by itself. */
export const ANNOTATE_CARD_DISMISS_MS = 8000;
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
  movePick: (direction: "up" | "down", add: boolean) => void;
  holdSpace: (held: boolean) => void;
  lightPick: (index: number | null) => void;
  setPins: (pins: readonly AnnotatePinSpec[]) => void;
  highlightPin: (id: string | null) => void;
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
  /** Where the note opened, when no pick places it. */
  anchor: AnnotateRect | null;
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
}

function chatTitle(chatId: string): string | null {
  const chat = useWorkspaceStore.getState().chats.find((row) => row.id === chatId) as
    | { title?: unknown }
    | undefined;
  return typeof chat?.title === "string" && chat.title.trim() ? chat.title.trim() : null;
}

function mergeItems(...lists: ReadonlyArray<readonly AnnotateItem[]>): AnnotateItem[] {
  const byId = new Map<string, AnnotateItem>();
  for (const list of lists) for (const item of list) byId.set(item.id, item);
  return [...byId.values()];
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
}: Options) {
  const pageKey = annotatePageKey(pageUrl);
  const notes = useAnnotateNotes(scope);
  const multiEdit = useAnnotateMultiEdit();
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
  const segmentsOf = useCallback(
    (current: AnnotateNoteDraftState) =>
      editorRef.current?.getSegments() ?? liveSegmentsRef.current ?? current.segments,
    [],
  );

  const webviewRef = useRef(webview);
  webviewRef.current = webview;
  const optionsRef = useRef({ scope, pageUrl, onNavigate, dispatch, tabFrame });
  optionsRef.current = { scope, pageUrl, onNavigate, dispatch, tabFrame };

  // ── Cards ────────────────────────────────────────────────
  const showCard = useCallback((next: Omit<AnnotateCard, "id">) => {
    cardIdRef.current += 1;
    setCard({ ...next, id: cardIdRef.current });
  }, []);
  const closeCard = useCallback(() => setCard(null), []);
  useEffect(() => {
    if (!card || card.tone === "error" || card.tone === "warn") return;
    const timer = window.setTimeout(() => {
      setCard((current) => (current?.id === card.id ? null : current));
    }, ANNOTATE_CARD_DISMISS_MS);
    return () => window.clearTimeout(timer);
  }, [card]);

  const openChat = useCallback((chatId: string) => {
    openSession(optionsRef.current.dispatch, chatId);
    requestAnimationFrame(() => focusLiveChatComposer(chatId));
  }, []);

  // ── Picks → pills ────────────────────────────────────────
  const pickIdsRef = useRef<string[]>([]);
  const prevPicksRef = useRef<SelectedElement[]>([]);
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
  pickItemsRef.current = pickItems;

  /** Keep a note's words for its page and close it. */
  const stashNote = useCallback((current: AnnotateNoteDraftState, frozen: AnnotateItem[]) => {
    const segments = segmentsOf(current);
    if (current.mode === "new" && segmentsHaveText(segments)) {
      setAnnotateDraft(optionsRef.current.scope, current.pageUrl, {
        segments,
        items: mergeItems(current.baseItems, frozen),
      });
      stashedFromRef.current = current.pageUrl;
    }
    setNote(null);
    setNoteHasText(false);
    liveSegmentsRef.current = null;
  }, [segmentsOf]);

  const openNewNote = useCallback(
    (initialPills: AnnotateItem[], anchor: AnnotateRect | null) => {
      const { scope: currentScope, pageUrl: currentPage } = optionsRef.current;
      const draft = annotateDraftFor(currentScope, currentPage);
      if (draft) setAnnotateDraft(currentScope, currentPage, null);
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
      setNote({
        key: keyRef.current,
        mode: "new",
        open: true,
        noteId: null,
        number: null,
        pageUrl: currentPage,
        baseItems: draft?.items ?? [],
        segments,
        anchor: anchor ?? draft?.items[0]?.rect ?? null,
      });
    },
    [],
  );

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
    if (current) {
      const segments = segmentsOf(current);
      const hasText = segmentsHaveText(segments);
      const pilled = new Set(segmentItemIds(segments));
      const frozen = explicit || !hasText ? [] : removed.filter((item) => pilled.has(item.id));
      if (picks.length === 0 && current.mode === "new" && !explicit) {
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
          baseItems: mergeItems(current.baseItems, frozen),
        });
      }
      for (const item of added) editor?.insertItem(item.id);
      return;
    }
    if (added.length > 0) {
      const active = picks[webview.picksMeta.activeIndex] ?? picks[picks.length - 1];
      openNewNote(
        nextIds.map((id, index) => elementItemFromPick(picks[index], id)),
        active?.rect ?? null,
      );
    }
    // picksMeta changes with every picks change; the picks are the trigger.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [annotating, picks, openNewNote, stashNote]);

  // ── Drafts follow their page ─────────────────────────────
  useEffect(() => {
    if (!annotating || !pageKey) return;
    const stashedFrom = stashedFromRef.current;
    stashedFromRef.current = null;
    // Only while that draft is still there: one reopened and sent since has
    // nothing to go back to.
    if (
      stashedFrom &&
      annotatePageKey(stashedFrom) !== pageKey &&
      annotateDraftFor(scope, stashedFrom)
    ) {
      showCard({
        tone: "neutral",
        title: `Draft note kept on ${annotatePageLabel(stashedFrom, pageUrl)}`,
        actions: [{ label: "Go back", onClick: () => {
          setCard(null);
          optionsRef.current.onNavigate(stashedFrom);
        } }],
      });
    }
    if (!noteRef.current && annotateDraftFor(scope, pageUrl)) openNewNote([], null);
    // Runs when the page or the mode changes, not on every URL echo.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [annotating, pageKey, scope]);

  // Leaving Annotate, or the tab going away, keeps the note as a draft.
  useEffect(() => {
    if (annotating) return;
    const current = noteRef.current;
    if (current) stashNote(current, pickItemsRef.current);
    setPinPreview(null);
    setChromeSpaceHeld(false);
    chromeSpaceRef.current = false;
  }, [annotating, stashNote]);
  useEffect(
    () => () => {
      const current = noteRef.current;
      if (!current || current.mode !== "new") return;
      const segments = segmentsOf(current);
      if (!segmentsHaveText(segments)) return;
      setAnnotateDraft(optionsRef.current.scope, current.pageUrl, {
        segments,
        items: mergeItems(current.baseItems, pickItemsRef.current),
      });
    },
    [segmentsOf],
  );

  // ── Pins ─────────────────────────────────────────────────
  const pageNotes = useMemo(
    () => (pageKey ? notes.filter((entry) => entry.pageUrl === pageKey) : []),
    [notes, pageKey],
  );
  const setPins = webview.setPins;
  useEffect(() => {
    const specs = annotating
      ? pageNotes
          .filter((entry) => entry.id !== noteRef.current?.noteId)
          .map(annotatePinSpec)
          .filter((spec): spec is AnnotatePinSpec => spec !== null)
      : [];
    setPins(specs);
  }, [annotating, pageNotes, setPins, note?.noteId]);

  const onPinsStatus = useCallback((pins: Array<{ id: string; found: boolean }>) => {
    setMissingNoteIds((previous) => {
      const next = new Set(previous);
      for (const pin of pins) {
        if (pin.found) next.delete(pin.id);
        else next.add(pin.id);
      }
      return next;
    });
  }, []);

  const startEdit = useCallback(
    (target: AnnotateNote, rect: AnnotateRect | null) => {
      const current = noteRef.current;
      if (current) stashNote(current, pickItemsRef.current);
      webviewRef.current.clearSelectedElements();
      keyRef.current += 1;
      liveSegmentsRef.current = null;
      setPinPreview(null);
      setNoteHasText(segmentsHaveText(target.segments));
      setNote({
        key: keyRef.current,
        mode: "edit",
        open: true,
        noteId: target.id,
        number: target.number,
        pageUrl: target.pageUrl,
        baseItems: target.items,
        segments: target.segments,
        anchor: rect ?? noteItemsInOrder(target.segments, target.items)[0]?.rect ?? null,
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
        ? annotateNotesFor(optionsRef.current.scope).find((entry) => entry.id === event.id)
        : undefined;
      if (event.type === "click") {
        if (target) startEdit(target, event.rect);
        return;
      }
      if (!target) {
        closePinPreviewSoon();
        return;
      }
      cancelPinClose();
      setPinPreview({ note: target, rect: event.rect });
    },
    [startEdit, cancelPinClose, closePinPreviewSoon],
  );

  // ── The note's actions ───────────────────────────────────
  const finishNote = useCallback(() => {
    setNote(null);
    setNoteHasText(false);
    webviewRef.current.clearSelectedElements();
  }, []);

  const noteItems = useMemo(
    () => mergeItems(note?.baseItems ?? [], pickItems),
    [note?.baseItems, pickItems],
  );

  const submitNote = useCallback(() => {
    const current = noteRef.current;
    if (!current) return;
    const segments = segmentsOf(current);
    if (!segmentsHaveText(segments)) return;
    const { scope: currentScope } = optionsRef.current;
    const items = mergeItems(current.baseItems, pickItemsRef.current);
    if (current.mode === "edit" && current.noteId) {
      updateAnnotateNote(currentScope, current.noteId, { segments, items });
      finishNote();
      return;
    }
    if (multiEdit) {
      const saved = addAnnotateNote(currentScope, { pageUrl: current.pageUrl, segments, items });
      if (!saved.ok) {
        showCard({
          tone: "warn",
          title: saved.reason === "full" ? "This workspace has 100 notes" : "Notes need a web page",
          description: saved.reason === "full" ? "Send or clear notes to add more." : undefined,
        });
        return;
      }
      setAnnotateDraft(currentScope, current.pageUrl, null);
      finishNote();
      return;
    }
    const activeChatId = useWorkspaceStore.getState().activeChatId;
    const staged = stageAnnotateNotesInComposer({
      notes: [{ pageUrl: current.pageUrl, segments, items }],
      activeChatId,
      screenshotOf: annotateScreenshot,
    });
    if (!staged.ok) {
      showCard(
        staged.reason === "invalid-file"
          ? { tone: "error", title: "Couldn’t add this note", description: staged.detail }
          : { tone: "neutral", title: "Open a chat to send this note" },
      );
      return;
    }
    setAnnotateDraft(currentScope, current.pageUrl, null);
    finishNote();
    const title = chatTitle(staged.chatId);
    showCard({
      tone: "ok",
      title: title ? `Added to ${title}` : "Added to the chat",
      actions: [{ label: "Open chat", onClick: () => {
        setCard(null);
        openChat(staged.chatId);
      } }],
    });
  }, [segmentsOf, multiEdit, finishNote, showCard, openChat]);

  const deleteNote = useCallback(() => {
    const current = noteRef.current;
    if (!current?.noteId) return;
    deleteAnnotateNote(optionsRef.current.scope, current.noteId);
    finishNote();
  }, [finishNote]);

  const deleteNoteById = useCallback((id: string) => {
    deleteAnnotateNote(optionsRef.current.scope, id);
    setPinPreview(null);
  }, []);

  const onNoteChange = useCallback((segments: AnnotateSegment[]) => {
    liveSegmentsRef.current = segments;
    setNoteHasText(segmentsHaveText(segments));
  }, []);

  const onItemsRemoved = useCallback((itemIds: string[]) => {
    const current = noteRef.current;
    // Last first: each removal shifts the picks after it, on the page and here.
    const indexes = itemIds
      .map((id) => pickIdsRef.current.indexOf(id))
      .filter((index) => index !== -1)
      .sort((a, b) => b - a);
    for (const index of indexes) webviewRef.current.removeSelectedElementAt(index);
    if (current && current.baseItems.some((item) => itemIds.includes(item.id))) {
      setNote({
        ...current,
        baseItems: current.baseItems.filter((item) => !itemIds.includes(item.id)),
      });
    }
  }, []);

  const onLightItem = useCallback((itemId: string | null) => {
    const index = itemId ? pickIdsRef.current.indexOf(itemId) : -1;
    webviewRef.current.lightPick(index === -1 ? null : index);
  }, []);

  // ── Esc: note, then picks, then the mode ─────────────────
  const escape = useCallback(() => {
    const current = noteRef.current;
    if (current?.open) {
      if (current.mode === "edit") finishNote();
      else setNote({ ...current, open: false, segments: segmentsOf(current) });
      return;
    }
    if (webviewRef.current.selectedElements.length > 0) {
      webviewRef.current.clearSelectedElements();
      return;
    }
    if (current) {
      stashNote(current, []);
      return;
    }
    webviewRef.current.setDesignMode(false);
  }, [finishNote, stashNote, segmentsOf]);

  // ── Send and clear ───────────────────────────────────────
  const sendNotes = useCallback(() => {
    const { scope: currentScope } = optionsRef.current;
    const saved = annotateNotesFor(currentScope);
    if (saved.length === 0) return;
    const activeChatId = useWorkspaceStore.getState().activeChatId;
    if (!activeChatId) {
      showCard({ tone: "neutral", title: "Open a chat to send these notes" });
      return;
    }
    const forChat: AnnotateNoteForChat[] = saved.map((entry) => ({
      pageUrl: entry.pageUrl,
      segments: entry.segments,
      items: entry.items,
      number: entry.number,
    }));
    const staged = stageAnnotateNotesInComposer({
      notes: forChat,
      activeChatId,
      screenshotOf: annotateScreenshot,
    });
    if (!staged.ok) {
      showCard(
        staged.reason === "invalid-file"
          ? { tone: "error", title: "Couldn’t add these notes", description: staged.detail }
          : { tone: "neutral", title: "Open a chat to send these notes" },
      );
      return;
    }
    const taken = takeAnnotateNotes(currentScope);
    const title = chatTitle(staged.chatId);
    const count = taken.length === 1 ? "1 note" : `${taken.length} notes`;
    showCard({
      tone: "ok",
      title: title ? `Added ${count} to ${title}` : `Added ${count} to the chat`,
      actions: [
        { label: "Undo", onClick: () => {
          restoreAnnotateNotes(currentScope, taken);
          setCard(null);
        } },
        { label: "Open chat", onClick: () => {
          setCard(null);
          openChat(staged.chatId);
        } },
      ],
    });
  }, [showCard, openChat]);

  const clearNotes = useCallback(() => {
    const { scope: currentScope } = optionsRef.current;
    const taken = takeAnnotateNotes(currentScope);
    if (taken.length === 0) return;
    showCard({
      tone: "neutral",
      title: taken.length === 1 ? "Cleared 1 note" : `Cleared ${taken.length} notes`,
      actions: [{ label: "Undo", onClick: () => {
        restoreAnnotateNotes(currentScope, taken);
        setCard(null);
      } }],
    });
  }, [showCard]);

  /** A notes-list row: a note on this page opens for editing; one on another
   * page opens that page. */
  const openListedNote = useCallback(
    (target: AnnotateNote) => {
      if (target.pageUrl === annotatePageKey(optionsRef.current.pageUrl)) {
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
      const action = annotateKeyDownAction(event, optionsRef.current.tabFrame());
      if (!action) return;
      event.preventDefault();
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
  }, [active, annotating, releaseChromeSpace]);

  const anchor = useMemo<AnnotateRect | null>(() => {
    if (!note) return null;
    const activePick = picks[webview.picksMeta.activeIndex] ?? picks[picks.length - 1];
    return activePick?.rect ?? note.anchor;
  }, [note, picks, webview.picksMeta.activeIndex]);

  return {
    notes,
    pageNotes,
    multiEdit,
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
  };
}

export type AnnotateSession = ReturnType<typeof useAnnotateSession>;
