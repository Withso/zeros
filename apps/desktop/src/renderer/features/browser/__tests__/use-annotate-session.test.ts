// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TooltipProvider } from "../../../shared/ui/primitives";
import { useWorkspaceStore } from "../../../state/workspace-store";
import {
  clearPendingFileDeliveriesForTesting,
  hasPendingFileDelivery,
  registerLiveChatFileStager,
} from "../../agent/composer-file-attachment-delivery";
import {
  ANNOTATE_NOTES_MAX,
  ANNOTATE_STORAGE_KEY,
  addAnnotateNote,
  annotateDraftFor,
  annotateNotesFor,
  parseAnnotateStorage,
  resetAnnotateNotesForTesting,
  setAnnotateDraft,
  setAnnotateMultiEdit,
} from "../annotate-notes-store";
import { ANNOTATE_NOTE_ITEMS_MAX, ANNOTATE_NOTE_TEXT_MAX } from "../annotate-model";
import { AnnotateFrameLayer, useAnnotateCardNotice } from "../annotate-ui";
import { BrowserNoticeHostContext } from "../browser-frame-notices";
import {
  BROWSER_FEEDBACK_MS,
  browserNoticeTabHost,
  browserNotices,
  closeBrowserNotice,
  resetBrowserNoticesForTests,
  runBrowserNoticeAction,
} from "../browser-notice-store";
import {
  annotateRegionPictureOf,
  useAnnotateSession,
  type AnnotateSession,
  type AnnotateWebview,
} from "../use-annotate-session";
import type { PicksChangeReason, RegionCaptureResult, SelectedElement } from "../use-iframe-webview";
import { addRegionMark, regionMedia, resetRegionMediaForTesting } from "../annotate-region-media";

const SCOPE = "/Users/dev/app";
const PAGE = "http://localhost:3000/login";
const TAB_HOST = browserNoticeTabHost(SCOPE, "tab-1");

const pick = (selector: string, colorIndex: number): SelectedElement => ({
  selector,
  tag: selector.slice(1),
  componentName: null,
  rect: { x: 10, y: 10, width: 50, height: 20 },
  click: { x: 10, y: 10 },
  altKey: false,
  hasShadowRoot: false,
  href: PAGE,
  colorIndex,
});

let host: HTMLDivElement;
let root: Root;
let session: AnnotateSession;
let webview: AnnotateWebview;
let pageUrl = PAGE;
let annotating = true;
let pageLoading = false;
/** What the person types goes to the page. */
let pageHasKeys = () => false;
const SHOT = "data:image/png;base64,AAAA";
let capture: () => Promise<RegionCaptureResult | null>;

function makeWebview(selectedElements: SelectedElement[], reason: PicksChangeReason): AnnotateWebview {
  return {
    selectedElements,
    picksMeta: { reason, activeIndex: selectedElements.length - 1 },
    pageSpaceHeld: false,
    designModeActive: annotating,
    setDesignMode: vi.fn((on: boolean) => {
      annotating = on;
    }),
    clearSelectedElements: vi.fn(() => setPicks([], "clear")),
    removeSelectedElementAt: vi.fn(),
    findPicks: vi.fn(),
    pageHasKeys: () => pageHasKeys(),
    movePick: vi.fn(),
    holdSpace: vi.fn(),
    lightPick: vi.fn(),
    setPins: vi.fn(),
    highlightPin: vi.fn(),
    state: { isLoading: pageLoading },
    setRegions: vi.fn(),
    captureRegion: vi.fn(() => capture()),
  };
}

function Harness() {
  session = useAnnotateSession({
    scope: SCOPE,
    active: true,
    annotating,
    pageUrl,
    webview,
    tabFrame: () => host,
    dispatch: () => {},
    onNavigate: () => {},
  });
  useAnnotateCardNotice(session);
  return createElement(TooltipProvider, null, annotating ? createElement(AnnotateFrameLayer, { session }) : null);
}

function draw() {
  act(() =>
    root.render(
      createElement(
        BrowserNoticeHostContext.Provider,
        { value: { scope: SCOPE, tabId: "tab-1" } },
        createElement(Harness),
      ),
    ),
  );
}

function annotateCards() {
  return browserNotices(TAB_HOST).filter((notice) => notice.id.startsWith("annotate:"));
}

function setPicks(picks: SelectedElement[], reason: PicksChangeReason) {
  webview = makeWebview(picks, reason);
  queueMicrotask(() => draw());
}

function picksNow(picks: SelectedElement[], reason: PicksChangeReason) {
  webview = makeWebview(picks, reason);
  draw();
}

function type(text: string) {
  const current = session.editorRef.current!;
  act(() => {
    current.setSegments([{ type: "text", text }, ...current.getSegments()]);
    session.onNoteChange(current.getSegments());
  });
  draw();
}

function field(): HTMLElement {
  return host.querySelector<HTMLElement>("[data-annotate-note] [contenteditable]")!;
}

function paste(data: Record<string, string>) {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: { getData: (type: string) => data[type] ?? "", types: Object.keys(data), files: [] },
  });
  act(() => {
    field().dispatchEvent(event);
  });
}

function noteText(): string {
  return session.editorRef.current!
    .getSegments()
    .map((segment) => (segment.type === "text" ? segment.text : ""))
    .join("");
}

function itemIds(): string[] {
  return session.editorRef.current!
    .getSegments()
    .flatMap((segment) => (segment.type === "item" ? [segment.itemId] : []));
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  // The note's editor scrolls its caret into view when a region opens it.
  for (const proto of [Range.prototype, Text.prototype] as unknown as Array<Record<string, unknown>>) {
    proto.getClientRects ??= () => [];
    proto.getBoundingClientRect ??= () => new DOMRect();
  }
  resetAnnotateNotesForTesting();
  resetRegionMediaForTesting();
  resetBrowserNoticesForTests();
  clearPendingFileDeliveriesForTesting();
  pageLoading = false;
  pageHasKeys = () => false;
  capture = async () => ({
    screenshot: SHOT,
    box: { x: 20, y: 30, width: 100, height: 60 },
    elements: [{ selector: "#card", tag: "div", componentName: null, text: "Card", hasShadowRoot: false }],
  });
  useWorkspaceStore.setState({ activeChatId: "chat-1" } as never);
  pageUrl = PAGE;
  annotating = true;
  webview = makeWebview([], "reset");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  draw();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("Annotate session", () => {
  it("opens the note on the first pick with its pill", () => {
    picksNow([pick("#h2", 0)], "click");
    expect(session.note?.open).toBe(true);
    expect(host.querySelector("[data-annotate-note]")).not.toBeNull();
    const segments = session.editorRef.current!.getSegments();
    expect(segments.filter((segment) => segment.type === "item")).toHaveLength(1);
  });

  it("keeps an empty note from being sent", () => {
    picksNow([pick("#h2", 0)], "click");
    act(() => session.submitNote());
    expect(hasPendingFileDelivery("chat-1")).toBe(false);
    expect(session.note).not.toBeNull();
  });

  it("adds the note to the chat at once with Multi-edit off", () => {
    picksNow([pick("#h2", 0)], "click");
    type("Make this bigger ");
    const clear = webview.clearSelectedElements;
    act(() => session.submitNote());
    expect(hasPendingFileDelivery("chat-1")).toBe(true);
    expect(session.card?.title).toBe("Added to the chat");
    expect(clear).toHaveBeenCalled();
  });

  it("says the chat is gone when it was deleted before Open chat", () => {
    useWorkspaceStore.setState({ chats: [] } as never);
    picksNow([pick("#h2", 0)], "click");
    type("Make this bigger ");
    act(() => session.submitNote());
    draw();
    const card = annotateCards()[0]!;
    act(() => runBrowserNoticeAction(TAB_HOST, card.id, 0));
    draw();
    expect(session.card?.title).toBe("This chat isn’t available");
  });

  it("keeps the note and says so when no chat is open", () => {
    useWorkspaceStore.setState({ activeChatId: null } as never);
    picksNow([pick("#h2", 0)], "click");
    type("Make this bigger ");
    act(() => session.submitNote());
    expect(session.card?.title).toBe("Open a chat to send this note");
    expect(session.note).not.toBeNull();
  });

  it("saves numbered notes with Multi-edit on, and Send takes them all", () => {
    act(() => setAnnotateMultiEdit(true));
    picksNow([pick("#h2", 0)], "click");
    type("First ");
    act(() => session.submitNote());
    expect(annotateNotesFor(SCOPE).map((note) => note.number)).toEqual([1]);
    act(() => session.sendNotes());
    expect(annotateNotesFor(SCOPE)).toEqual([]);
    expect(session.card?.title).toBe("Added 1 note to the chat");
    const undo = session.card?.actions?.[0];
    act(() => undo?.onClick());
    expect(annotateNotesFor(SCOPE)).toHaveLength(1);
  });

  /** A saved note about "First", open again with more words in front. */
  const change = (words: string) => {
    act(() => setAnnotateMultiEdit(true));
    picksNow([pick("#h2", 0)], "click");
    type("First ");
    act(() => session.submitNote());
    picksNow([], "clear");
    act(() => session.openListedNote(annotateNotesFor(SCOPE)[0]!));
    draw();
    if (words) type(words);
  };
  const sent = async () => {
    const files: File[] = [];
    registerLiveChatFileStager("chat-1", (delivery) => { files.push(...delivery.files); return true; })();
    return new Promise<string>((done) => {
      const reader = new FileReader();
      reader.onload = () => done(String(reader.result));
      reader.readAsText(files.find((file) => file.type.startsWith("text/"))!);
    });
  };
  const words = () => annotateNotesFor(SCOPE).map((note) => note.segments.map((part) => part.type === "text" ? part.text : "").join("").trim());

  it("sends a saved note as it stands while it is changed, and Undo brings those words back", async () => {
    change("Twice as large. ");
    expect(words()).toEqual(["First"]);
    act(() => session.sendNotes());
    expect(await sent()).toContain("Twice as large. First");
    expect([words(), session.note]).toEqual([[], null]);
    act(() => session.card?.actions?.[0]?.onClick());
    expect(words()).toEqual(["Twice as large. First"]);
  });

  describe("whose page changed since", () => {
    const part = (id: string, selector: string, text: string) => ({ kind: "element" as const, id, colorIndex: 0, selector, tag: "button", componentName: null, text, hasShadowRoot: false, href: PAGE, rect: { x: 0, y: 0, width: 9, height: 9 } });
    const save = (...items: ReturnType<typeof part>[]) => {
      const saved = addAnnotateNote(SCOPE, { pageUrl: PAGE, segments: [{ type: "text", text: "Red " }, ...items.map(({ id }) => ({ type: "item" as const, itemId: id }))], items });
      draw();
      return saved.ok ? saved.note : null!;
    };
    const says = (id: string, places: Array<string | null>) => { act(() => session.onPinsStatus([{ id, found: places.some(Boolean), places }])); draw(); };
    const lines = (text: string) => text.split("\n").filter((line) => /selector|text:|note:/.test(line)).map((line) => line.trim());
    /** What the open note asks under. */
    const open = () => vi.mocked(webview.setPins).mock.calls.at(-1)![0].at(-1)!.id;

    it("sends each part's place as it was found last, and no place for one that is gone", async () => {
      const note = save(part("a", "li:nth-of-type(2) > button", "Buy"), part("b", "h2", "Cakes"));
      says(note.id, ["li:nth-of-type(3) > button", null]);
      act(() => session.sendNotes());
      expect(lines(await sent())).toEqual(["selector: li:nth-of-type(3) > button", "text: Buy", "text: Cakes", "note: no longer on the page"]);
    });

    it("names the place again once the part is back, and keeps what it knows for the next window", async () => {
      const note = save(part("a", "h2", "Cakes"));
      says(note.id, [null]);
      expect(annotateNotesFor(SCOPE)[0].items[0]).toMatchObject({ selector: "h2", text: "Cakes", missing: true });
      says(note.id, ["main > h2"]);
      expect(annotateNotesFor(SCOPE)[0].items[0]).toEqual(part("a", "main > h2", "Cakes"));
      const before = annotateNotesFor(SCOPE);
      says(note.id, ["main > h2"]);
      says(note.id, ["h1", "h2"]);
      expect(annotateNotesFor(SCOPE)).toBe(before);
    });

    it("asks the page only when there is something new to ask", () => {
      const news = () => vi.mocked(webview.setPins).mock.calls.filter(([, told]) => !told).length;
      const note = save(part("a", "li:nth-of-type(2) > button", "Buy"));
      const asked = news();
      // It said this itself, and would answer for ever if two tabs with the page don't agree.
      says(note.id, ["li:nth-of-type(3) > button"]);
      expect([news(), vi.mocked(webview.setPins).mock.calls.at(-1)![0][0].targets[0].selector]).toEqual([asked, "li:nth-of-type(3) > button"]);
      picksNow([{ ...pick("#h2", 0), text: "Cakes" }], "click");
      type("Red ");
      picksNow([{ ...pick("#h2", 0), text: "Cakes" }, { ...pick("#p", 1), text: "Fresh" }], "toggle");
      // Each pick brings a webview of its own here.
      expect(news()).toBe(0);
      save(part("b", "li:nth-of-type(3) > button", "Buy"));
      expect(news()).toBe(1);
    });

    it("does the same for a saved note that is open, whose words changed", async () => {
      const note = save(part("a", "li:nth-of-type(2) > button", "Buy"));
      act(() => session.startEdit(note, null));
      type("Dark ");
      expect(vi.mocked(webview.setPins).mock.calls.at(-1)![0]).toEqual([{ id: open(), number: 1, quiet: true, targets: [{ selector: "li:nth-of-type(2) > button", tag: "button", text: "Buy" }] }]);
      says(open(), [null]);
      await act(async () => { await Promise.resolve(); });
      expect([noteText().trim(), session.missingNoteIds.size > 0, host.querySelectorAll("[data-annotate-pill] svg").length]).toEqual(["Dark Red", false, 1]);
      act(() => session.sendNotes());
      expect(lines(await sent())).toEqual(["text: Buy", "note: no longer on the page"]);
    });

    it("does the same for a part of a new note that is no longer picked", async () => {
      picksNow([{ ...pick("#h2", 0), text: "Cakes" }], "click");
      type("Red ");
      picksNow([{ ...pick("#p", 0), text: "Fresh" }], "click");
      expect(vi.mocked(webview.setPins).mock.calls.at(-1)![0]).toMatchObject([{ id: open(), quiet: true, targets: [{ selector: "#h2", text: "Cakes" }] }]);
      says(open(), [null]);
      act(() => session.submitNote());
      expect(lines(await sent()).sort()).toEqual(["note: no longer on the page", "selector: #p", "text: Cakes", "text: Fresh"]);
    });

    it("takes no late answer about the last open note for the next one", async () => {
      const [first, second] = [save(part("a", "#one", "Buy")), save(part("b", "#two", "Sell"))];
      says(first.id, ["#one"]);
      says(second.id, ["#two"]);
      act(() => session.startEdit(first, null));
      const asked = open();
      act(() => session.startEdit(second, null));
      expect(open()).not.toBe(asked);
      says(asked, [null]);
      says(asked, ["#three"]);
      act(() => session.sendNotes());
      expect(lines(await sent())).toEqual(["selector: #one", "text: Buy", "selector: #two", "text: Sell"]);
    });

    it("asks only its own page about a note that stays open, and hears no other page's answer", async () => {
      const note = save(part("a", "#one", "Buy"));
      act(() => session.startEdit(note, null));
      const asked = open(), goes = (url: string) => { pageUrl = url; draw(); }, asks = () => vi.mocked(webview.setPins).mock.calls.at(-1)![0].map(({ id }) => id);
      says(asked, ["#one"]);
      const settings = "http://localhost:3000/settings";
      goes(settings);
      expect([session.note?.noteId, asks()]).toEqual([note.id, []]);
      says(asked, [null]);
      says(asked, ["#other"]);
      const [saved] = annotateNotesFor(SCOPE);
      for (const items of [saved!.items, session.note!.baseItems]) expect(items).toEqual([expect.objectContaining({ selector: "#one" })]);
      expect(saved!.items[0]).not.toHaveProperty("missing");
      goes(PAGE);
      expect(asks()).toEqual([asked]);
      says(asked, ["#two"]);
      goes(settings);
      act(() => session.sendNotes());
      expect(lines(await sent())).toEqual(["selector: #two", "text: Buy", "note: place noted earlier, not checked again"]);
    });

    it("takes no answer about another page, which can come before the new address does", async () => {
      const note = save(part("a", "#one", "Buy"));
      const from = (page: string | undefined, place: string | null) => act(() => session.onPinsStatus([{ id: note.id, found: place !== null, places: [place] }], page));
      from("http://localhost:3000/settings", null);
      from("http://localhost:3000/settings", "#other");
      from("not a page", null);
      expect([annotateNotesFor(SCOPE)[0]!.items[0], session.missingNoteIds.size]).toEqual([expect.objectContaining({ selector: "#one" }), 0]);
      expect(annotateNotesFor(SCOPE)[0]!.items[0]).not.toHaveProperty("missing");
      // The same page at another place of it. A page of Zeros' own has no address.
      from(`${PAGE}#menu`, "#two");
      expect(annotateNotesFor(SCOPE)[0]!.items[0]).toMatchObject({ selector: "#two" });
      from(undefined, "#three");
      expect(annotateNotesFor(SCOPE)[0]!.items[0]).toMatchObject({ selector: "#three" });
    });

    it("names no place that the page, loaded again, hasn't said yet", async () => {
      const [first, second] = [save(part("a", "#one", "Buy")), save(part("b", "#two", "Sell"))];
      const turns = (loading: boolean) => { pageLoading = loading; picksNow([], "reset"); };
      turns(true);
      turns(false);
      says(second.id, ["#three"]);
      act(() => session.sendNotes());
      expect(lines(await sent())).toEqual(["text: Buy", "selector: #three", "text: Sell"]);
      // They go back as they were, and the page may still answer.
      act(() => session.card?.actions?.[0]?.onClick());
      draw();
      says(first.id, ["#one"]);
      act(() => session.sendNotes());
      expect(lines(await sent())).toEqual(["selector: #one", "text: Buy", "selector: #three", "text: Sell"]);
    });

    it("says of a part on a page that isn't open that nobody looked for it again", async () => {
      const elsewhere = PAGE.replace(/[^/]*$/, "menu"), item = part("c", "#three", "Edit");
      const [note] = [save(part("a", "#one", "Buy"))];
      says(note.id, ["#one"]);
      addAnnotateNote(SCOPE, { pageUrl: elsewhere, segments: [{ type: "text", text: "Red " }, { type: "item", itemId: "c" }], items: [item] });
      draw();
      act(() => session.sendNotes());
      expect(lines(await sent())).toEqual(["selector: #one", "text: Buy", "selector: #three", "text: Edit", "note: place noted earlier, not checked again"]);
    });

    it("does the same for what is picked, until the page has looked for it", async () => {
      const again = async (...answers: Array<[Parameters<typeof picksNow>[0], PicksChangeReason]>) => {
        picksNow([{ ...pick("#h2", 0), text: "Cakes" }], "click");
        type("Red ");
        pageLoading = true;
        picksNow([], "reset");
        if (answers.length > 0) {
          pageLoading = false;
          picksNow([], "reset");
        }
        for (const [now, reason] of answers) picksNow(now, reason);
        act(() => session.submitNote());
        const words = lines(await sent());
        pageLoading = false;
        picksNow([], "reset");
        return words;
      };
      const cakes = (selector: string) => [{ ...pick(selector, 0), text: "Cakes" }];
      expect(await again()).toEqual(["text: Cakes"]);
      expect(await again([cakes("#h2"), "sought"])).toEqual(["text: Cakes"]);
      expect(await again([cakes("#h2"), "sought"], [cakes("#h3"), "resolved"])).toEqual(["selector: #h3", "text: Cakes"]);
    });
  });

  it("leaves the change open when no chat takes it", () => {
    change("Twice as large. ");
    useWorkspaceStore.setState({ activeChatId: null } as never);
    act(() => session.sendNotes());
    expect([words(), noteText().trim()]).toEqual([["First"], "Twice as large. First"]);
    act(() => session.submitNote());
    expect(words()).toEqual(["Twice as large. First"]);
  });

  it("sends the words that were saved when everything is deleted in the note", async () => {
    change("");
    act(() => {
      session.editorRef.current!.setSegments([]);
      session.onNoteChange([]);
    });
    act(() => session.sendNotes());
    expect(await sent()).toContain("First");
  });

  it("closes a note that is cleared while it is changed, and Undo brings the change back", () => {
    change("Twice as large. ");
    act(() => session.clearNotes());
    expect([words(), session.note]).toEqual([[], null]);
    act(() => session.card?.actions?.[0]?.onClick());
    expect(words()).toEqual(["Twice as large. First"]);
  });

  it("steps back with Esc: note, then picks, then the mode", () => {
    picksNow([pick("#h2", 0)], "click");
    act(() => session.escape());
    expect(session.note?.open).toBe(false);
    const clear = webview.clearSelectedElements;
    act(() => session.escape());
    expect(clear).toHaveBeenCalledTimes(1);
    draw();
    expect(session.note).toBeNull();
    const leave = webview.setDesignMode;
    act(() => session.escape());
    expect(leave).toHaveBeenCalledWith(false);
  });

  it("keeps the words as the page's draft when the picks go, and brings them back", () => {
    picksNow([pick("#h2", 0)], "click");
    type("Half a thought ");
    picksNow([], "escape");
    expect(session.note).toBeNull();
    expect(annotateDraftFor(SCOPE, PAGE)?.segments[0]).toEqual({ type: "text", text: "Half a thought " });
    picksNow([pick("#p", 1)], "click");
    const text = session.editorRef.current!.getSegments().find((segment) => segment.type === "text");
    expect(text).toEqual({ type: "text", text: "Half a thought " });
    expect(annotateDraftFor(SCOPE, PAGE)).toBeNull();
  });

  const frame = () => act(() => new Promise<void>((done) => { requestAnimationFrame(() => done()); }));

  // A page can say at any time that it was clicked.
  describe("while the person writes in another field of the app", () => {
    let field2: HTMLTextAreaElement;
    const h2 = pick("#h2", 0);
    beforeEach(() => { field2 = document.body.appendChild(document.createElement("textarea")); });
    afterEach(() => field2.remove());

    it.each(["click", "single"] as const)("leaves the keyboard there when the page says that the note's part was clicked: %s", async (reason) => {
      picksNow([h2], "click");
      type("Bigger ");
      await frame();
      field2.focus();
      picksNow([{ ...h2 }], reason);
      await frame();
      expect([document.activeElement, session.note?.open]).toEqual([field2, true]);
      act(() => session.escape());
      picksNow([{ ...h2 }], reason);
      await frame();
      expect([document.activeElement, session.note?.open]).toEqual([field2, false]);
    });

    it("leaves the keyboard there when the page brings a part, another one, or a note", async () => {
      const saved = addAnnotateNote(SCOPE, { pageUrl: PAGE, segments: [{ type: "text", text: "First" }], items: [] });
      field2.focus();
      picksNow([h2], "click");
      await frame();
      expect([document.activeElement, itemIds().length]).toEqual([field2, 1]);
      picksNow([h2, pick("#p", 1)], "toggle");
      await frame();
      expect([document.activeElement, itemIds().length]).toEqual([field2, 2]);
      act(() => session.onPinEvent({ type: "click", id: saved.ok ? saved.note.id : "", rect: null }));
      draw();
      await frame();
      expect([document.activeElement, session.note?.mode]).toEqual([field2, "edit"]);
    });

    it.each([
      // Another process has the page, so this window still names the field.
      ["in the page", () => { field2.focus(); pageHasKeys = () => true; }],
      ["in Annotate's own bar", () => { host.querySelector<HTMLElement>("[data-annotate-toolbar] button")!.focus(); }],
      ["nowhere", () => { field2.focus(); field2.blur(); }],
    ])("takes the keyboard when it is %s", async (_where, put) => {
      const bar = host.appendChild(document.createElement("div"));
      bar.dataset.annotateToolbar = "";
      bar.append(document.createElement("button"));
      picksNow([h2], "click");
      type("Bigger ");
      await frame();
      act(() => session.escape());
      put();
      picksNow([{ ...h2 }], "click");
      await frame();
      expect([document.activeElement === field(), session.note?.open]).toEqual([true, true]);
      bar.remove();
    });
  });

  // The page says both after a click, and only the last one is seen when they come together.
  it.each(["click", "single"] as const)("gives the keyboard back to the note after a click on the part it has already, and not when its picture comes: %s", async (reason) => {
    const h2 = pick("#h2", 0);
    picksNow([h2], reason);
    type("Bigger");
    await frame();
    const inPage = document.body.appendChild(document.createElement("button"));
    inPage.focus();
    pageHasKeys = () => document.activeElement === inPage;
    webview = { ...webview, selectedElements: [{ ...h2, screenshot: SHOT }] };
    draw();
    await frame();
    expect(document.activeElement).toBe(inPage);
    picksNow([{ ...h2 }], reason);
    await frame();
    expect([document.activeElement === field(), itemIds().length, noteText().includes("Bigger")]).toEqual([true, 1, true]);
    inPage.remove();
  });

  it("opens the note that Esc closed when its part is clicked again, and not when its picture comes", () => {
    const h2 = pick("#h2", 0);
    picksNow([h2, pick("#p", 1)], "toggle");
    type("Bigger ");
    act(() => session.escape());
    webview = { ...webview, picksMeta: { reason: "single", activeIndex: 0 }, selectedElements: [h2] };
    draw();
    expect([session.note?.open, noteText().trim(), itemIds().length, session.noteItems.length]).toEqual([true, "Bigger", 2, 2]);
    act(() => session.escape());
    webview = { ...webview, selectedElements: [{ ...h2, screenshot: SHOT }] };
    draw();
    expect(session.note?.open).toBe(false);
  });

  describe("when the window goes without a word", () => {
    /** What the next window finds. */
    const kept = () => {
      const draft = parseAnnotateStorage(localStorage.getItem(ANNOTATE_STORAGE_KEY)).byScope[SCOPE]?.drafts[PAGE];
      return draft ? { text: draft.segments.map((segment) => (segment.type === "text" ? segment.text : "")).join("").trim(), items: draft.items.length } : null;
    };
    const waits = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
    const empties = () => { act(() => { session.editorRef.current!.setSegments([]); session.onNoteChange([]); }); };
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it("has the words of the open note, also while the person goes on typing", () => {
      picksNow([pick("#h2", 0)], "click");
      type("thought");
      expect(kept()).toBeNull();
      for (const word of ["a ", "half ", "than ", "more "]) { waits(150); type(word); }
      expect(kept()).toEqual({ text: "than half a thought", items: 1 });
      waits(500);
      expect(kept()).toEqual({ text: "more than half a thought", items: 1 });
      act(() => session.escape());
      expect([session.note?.open, kept()?.text]).toEqual([false, "more than half a thought"]);
    });

    it("has nothing of a note that was emptied, saved or sent", () => {
      const starts = (text: string) => { picksNow([pick("#h2", 0)], "click"); type(text); waits(500); if (!kept()) throw new Error("not kept"); };
      starts("Emptied");
      empties();
      waits(500);
      expect(kept()).toBeNull();
      type("Emptied again");
      waits(500);
      empties();
      // It closes before the pause is over.
      picksNow([], "escape");
      expect([session.note, kept()]).toEqual([null, null]);
      for (const multiEdit of [true, false]) {
        act(() => setAnnotateMultiEdit(multiEdit));
        starts("Done ");
        type("Well ");
        // The page tells that its picks are gone only after the note has closed.
        webview.clearSelectedElements = vi.fn();
        act(() => session.submitNote());
        picksNow([], "clear");
        waits(1000);
        expect([session.note, kept()]).toEqual([null, null]);
      }
    });

    it("gives the words to no other tab while the note is open, and leaves another tab's draft alone", () => {
      picksNow([pick("#h2", 0)], "click");
      type("Mine ");
      waits(500);
      expect([kept()?.text, annotateDraftFor(SCOPE, PAGE)]).toEqual(["Mine", null]);
      // Another tab on this page was closed with words in it.
      setAnnotateDraft(SCOPE, PAGE, { segments: [{ type: "text", text: "Of another tab" }], items: [] });
      type("Still ");
      waits(500);
      empties();
      waits(500);
      expect([kept()?.text, annotateDraftFor(SCOPE, PAGE)?.segments]).toEqual(["Of another tab", [{ type: "text", text: "Of another tab" }]]);
    });

    it("has them as the page's draft once the tab is closed, and nothing is written after that", () => {
      picksNow([pick("#h2", 0)], "click");
      type("Closed ");
      act(() => root.unmount());
      expect(annotateDraftFor(SCOPE, PAGE)?.segments[0]).toEqual({ type: "text", text: "Closed " });
      setAnnotateDraft(SCOPE, PAGE, null);
      waits(1000);
      expect(kept()).toBeNull();
      root = createRoot(host);
      draw();
      picksNow([pick("#h2", 0)], "click");
      type("Emptied ");
      waits(500);
      empties();
      act(() => root.unmount());
      expect(kept()).toBeNull();
      root = createRoot(host);
    });
  });

  describe("while its page loads again", () => {
    const loads = () => { pageLoading = true; picksNow([], "reset"); };
    const loaded = () => { pageLoading = false; picksNow([], "reset"); };

    it("leaves the note and the caret where they are, and looks for what was picked", async () => {
      picksNow([pick("#h2", 0), pick("#p", 1)], "toggle");
      type("Half a ");
      field().focus();
      const [before, ids] = [field(), itemIds()];
      loads();
      type("thought: ");
      expect([field() === before, document.activeElement === before, noteText().includes("thought: Half a"), itemIds()]).toEqual([true, true, true, ids]);
      expect([webview.findPicks, annotateDraftFor(SCOPE, PAGE)].map((each) => each && vi.mocked(each as never as () => void).mock.calls)).toEqual([[], null]);
      loaded();
      const [asked] = vi.mocked(webview.findPicks).mock.calls[0]!;
      expect(asked.map(({ selector }) => selector)).toEqual(["#h2", "#p"]);
      // The page has one of them, somewhere else.
      picksNow([{ ...pick("#h2", 0), missing: true }, { ...pick("#p", 1), rect: { x: 10, y: 300, width: 50, height: 20 } }], "resolved");
      expect([field() === before, itemIds(), session.noteAnchor?.y]).toEqual([true, ids, 300]);
      expect(session.noteItems.map((item) => item.kind === "element" && item.missing === true)).toEqual([true, false]);
      await settle();
      expect(host.querySelectorAll("[data-annotate-pill] svg")).toHaveLength(1);
    });

    it("keeps a note without words as well, and looks for no pick whose pill went meanwhile", () => {
      picksNow([pick("#h2", 0), pick("#p", 1)], "toggle");
      loads();
      const [first, second] = itemIds();
      act(() => session.editorRef.current!.removeItem(first));
      act(() => session.onItemsRemoved([first]));
      // It loads twice in a row.
      loaded();
      loads();
      loaded();
      expect(vi.mocked(webview.findPicks).mock.calls.at(-1)![0].map(({ selector }) => selector)).toEqual(["#p"]);
      expect([session.note?.open, itemIds()]).toEqual([true, [second]]);
    });

    it("keeps what was picked when Annotate ends before, while and after the page looks for it", () => {
      for (const until of [0, 1, 2]) {
        annotating = true;
        picksNow([], "clear");
        picksNow([pick("#h2", 0), pick("#p", 1)], "toggle");
        type(`Words ${until} `);
        const ids = itemIds();
        loads();
        if (until > 0) loaded();
        const [asked = []] = vi.mocked(webview.findPicks).mock.calls.at(-1) ?? [];
        if (until > 0) picksNow([...asked], "sought");
        if (until > 1) picksNow([{ ...pick("#h2", 0), selector: "#h2-new" }, pick("#p", 1)], "resolved");
        annotating = false;
        pageLoading = false;
        picksNow([], "reset");
        expect([until, annotateDraftFor(SCOPE, PAGE)?.items.map((item) => [item.id, item.kind === "element" && item.selector])]).toEqual([until, [[ids[0], until > 1 ? "#h2-new" : "#h2"], [ids[1], "#p"]]]);
        setAnnotateDraft(SCOPE, PAGE, null);
      }
    });

    it("sends what was picked although the page isn't back", () => {
      picksNow([pick("#h2", 0)], "click");
      type("Make this bigger ");
      loads();
      act(() => session.submitNote());
      expect([hasPendingFileDelivery("chat-1"), session.note]).toEqual([true, null]);
      loaded();
      expect(webview.findPicks).not.toHaveBeenCalled();
    });

    it("sets it aside for its page when another page comes, or when Esc had closed it", () => {
      picksNow([pick("#h2", 0)], "click");
      type("For the login ");
      loads();
      pageUrl = "http://localhost:3000/settings";
      loaded();
      expect([session.note, webview.findPicks]).toEqual([null, expect.objectContaining({ mock: expect.objectContaining({ calls: [] }) })]);
      expect(annotateDraftFor(SCOPE, PAGE)?.items.map((item) => item.kind)).toEqual(["element"]);
      pageUrl = PAGE;
      draw();
      act(() => session.escape());
      picksNow([pick("#h2", 0)], "click");
      act(() => session.escape());
      loads();
      expect([session.note, annotateDraftFor(SCOPE, PAGE) !== null]).toEqual([null, true]);
    });
  });

  it("adds a pick to a note hidden with Esc and shows it again", () => {
    picksNow([pick("#h2", 0)], "click");
    act(() => session.escape());
    picksNow([pick("#h2", 0), pick("#p", 1)], "toggle");
    expect(session.note?.open).toBe(true);
    const items = session.editorRef.current!.getSegments().filter((segment) => segment.type === "item");
    expect(items).toHaveLength(2);
  });

  it("drops a pill when its element is unpicked on the page", () => {
    picksNow([pick("#h2", 0), pick("#p", 1)], "toggle");
    type("Both ");
    picksNow([pick("#h2", 0)], "toggle");
    const items = session.editorRef.current!.getSegments().filter((segment) => segment.type === "item");
    expect(items).toHaveLength(1);
  });

  it("removes the page's pick when its pill is deleted", () => {
    picksNow([pick("#h2", 0), pick("#p", 1)], "toggle");
    const itemId = session.editorRef.current!.getSegments().filter((segment) => segment.type === "item")[1];
    act(() => session.onItemsRemoved([itemId.type === "item" ? itemId.itemId : ""]));
    expect(webview.removeSelectedElementAt).toHaveBeenCalledWith(1);
  });

  it("keeps the draft when Annotate turns off mid-note", () => {
    picksNow([pick("#h2", 0)], "click");
    type("Unsaved ");
    annotating = false;
    picksNow([], "reset");
    expect(annotateDraftFor(SCOPE, PAGE)?.items).toMatchObject([{ selector: "#h2" }]);
  });

  it("pastes the words of a copy that also carries HTML", () => {
    picksNow([pick("#h2", 0)], "click");
    paste({ "text/plain": "Make it red\nand bold", "text/html": "<b>Make it red</b><br>and bold" });
    expect(noteText()).toContain("Make it red\nand bold");
  });

  it("refuses a paste whose lines take the note over its length", () => {
    picksNow([pick("#h2", 0)], "click");
    const lines = Array.from({ length: 20 }, () => "x".repeat(ANNOTATE_NOTE_TEXT_MAX / 20 - 1));
    paste({ "text/plain": lines.join("\n") + "\n" });
    expect(noteText().length).toBeLessThanOrEqual(ANNOTATE_NOTE_TEXT_MAX);
  });

  it("does not bring back with undo a pill whose pick the page dropped", () => {
    picksNow([pick("#h2", 0), pick("#p", 1)], "toggle");
    picksNow([pick("#h2", 0)], "toggle");
    expect(itemIds()).toHaveLength(1);
    const mac = /Mac|iP(hone|[oa]d)/.test(navigator.platform);
    act(() => {
      field().dispatchEvent(
        new KeyboardEvent("keydown", { key: "z", [mac ? "metaKey" : "ctrlKey"]: true, bubbles: true, cancelable: true }),
      );
    });
    expect(itemIds()).toHaveLength(1);
  });

  it("unpicks several deleted pills last first, so each index still names its pick", () => {
    picksNow([pick("#h2", 0), pick("#p", 1), pick("#a", 2)], "toggle");
    const [first, , third] = itemIds();
    act(() => session.onItemsRemoved([first, third]));
    const calls = vi.mocked(webview.removeSelectedElementAt).mock.calls.map(([index]) => index);
    expect(calls).toEqual([2, 0]);
  });

  it("says nothing about a draft that was reopened and sent before leaving the page", () => {
    picksNow([pick("#h2", 0)], "click");
    type("Half a thought ");
    picksNow([], "escape");
    expect(annotateDraftFor(SCOPE, PAGE)).not.toBeNull();
    picksNow([pick("#h2", 0)], "click");
    act(() => session.submitNote());
    expect(annotateDraftFor(SCOPE, PAGE)).toBeNull();
    pageUrl = "http://localhost:3000/settings";
    draw();
    expect(session.card?.title ?? "").not.toContain("Draft note kept");
  });

  it("shows its card in the tab's card stack, timed by the stack", () => {
    act(() => setAnnotateMultiEdit(true));
    picksNow([pick("#h2", 0)], "click");
    type("First ");
    act(() => session.submitNote());
    act(() => session.sendNotes());
    const [card] = annotateCards();
    expect(card?.title).toBe("Added 1 note to the chat");
    expect(card?.tone).toBe("ok");
    expect(card?.autoDismissMs).toBe(BROWSER_FEEDBACK_MS);
    expect(card?.actions?.map((action) => action.label)).toEqual(["Undo", "Open chat"]);
    act(() => runBrowserNoticeAction(TAB_HOST, card!.id, 0));
    draw();
    expect(annotateNotesFor(SCOPE)).toHaveLength(1);
    expect(session.card).toBeNull();
    expect(annotateCards()).toEqual([]);
  });

  it("clears the session's card when the person closes it, or the stack times it out", () => {
    useWorkspaceStore.setState({ activeChatId: null } as never);
    picksNow([pick("#h2", 0)], "click");
    type("Make this bigger ");
    act(() => session.submitNote());
    const [card] = annotateCards();
    expect(card?.title).toBe("Open a chat to send this note");
    expect(card?.autoDismissMs).toBe(BROWSER_FEEDBACK_MS);
    act(() => closeBrowserNotice(TAB_HOST, card!.id));
    draw();
    expect(session.card).toBeNull();
    expect(annotateCards()).toEqual([]);
  });

  it("keeps a warning card until it is closed", () => {
    act(() => setAnnotateMultiEdit(true));
    for (let index = 0; index < ANNOTATE_NOTES_MAX; index += 1) {
      addAnnotateNote(SCOPE, {
        pageUrl: PAGE,
        segments: [{ type: "text", text: `Note ${index}` }],
        items: [],
      });
    }
    picksNow([pick("#h2", 0)], "click");
    type("One more ");
    act(() => session.submitNote());
    const [card] = annotateCards();
    expect(card?.title).toBe("This workspace has 100 notes");
    expect(card?.tone).toBe("warn");
    expect(card?.autoDismissMs).toBeUndefined();
  });

  it("replaces its card with the next one instead of stacking them", () => {
    useWorkspaceStore.setState({ activeChatId: null } as never);
    picksNow([pick("#h2", 0)], "click");
    type("Make this bigger ");
    act(() => session.submitNote());
    act(() => session.submitNote());
    expect(annotateCards()).toHaveLength(1);
  });
});

const BOX = { x: 20, y: 30, width: 100, height: 60 };

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  draw();
}

async function dragRegion(rect = BOX, scroll = { x: 0, y: 40 }) {
  act(() => session.onRegionDrag({ phase: "end", rect, scroll }));
  await settle();
}

function regionItemIds(): string[] {
  return itemIds().filter((id) => id.startsWith("region"));
}

function deferredCapture() {
  let release: () => void = () => {};
  capture = () =>
    new Promise((resolve) => {
      release = () =>
        resolve({ screenshot: SHOT, box: BOX, elements: [] });
    });
  return () => release();
}

describe("Annotate session regions", () => {
  it("draws a region on drop and opens its note once the screenshot is in", async () => {
    const release = deferredCapture();
    act(() => session.onRegionDrag({ phase: "move", rect: BOX, scroll: { x: 0, y: 40 } }));
    act(() => session.onRegionDrag({ phase: "end", rect: BOX, scroll: { x: 0, y: 40 } }));
    draw();
    expect(session.regions).toHaveLength(1);
    expect(session.note?.open).toBe(false);
    expect(webview.captureRegion).toHaveBeenCalledWith(BOX);
    release();
    await settle();
    expect(session.note?.open).toBe(true);
    const [id] = regionItemIds();
    const item = session.note?.baseItems.find((entry) => entry.id === id);
    expect(item).toMatchObject({ kind: "region", rect: { x: 20, y: 70, width: 100, height: 60 } });
    expect(regionMedia(id)).toMatchObject({ snapshot: SHOT, capturing: false, box: { x: 0, y: 0 } });
    expect(webview.setRegions).toHaveBeenLastCalledWith(1, [item!.colorIndex]);
  });

  it("leaves the keyboard in another field of the app, however the page brings the region", async () => {
    const other = document.body.appendChild(document.createElement("textarea"));
    other.focus();
    for (const count of [1, 2]) {
      await dragRegion();
      await act(() => new Promise<void>((done) => { requestAnimationFrame(() => done()); }));
      expect([document.activeElement, session.note?.open, regionItemIds().length]).toEqual([other, true, count]);
    }
    other.remove();
  });

  it("keeps what is under the region on its item", async () => {
    await dragRegion();
    const item = session.note?.baseItems[0];
    expect(item?.kind === "region" ? item.elements?.[0]?.selector : null).toBe("#card");
  });

  it("gives a region a colour no pick holds", async () => {
    picksNow([pick("#h2", 0)], "click");
    await dragRegion();
    const region = session.regions[0];
    expect(region.colorIndex).toBe(1);
  });

  it("puts several regions in one note", async () => {
    await dragRegion();
    await dragRegion({ x: 200, y: 30, width: 40, height: 40 });
    expect(regionItemIds()).toHaveLength(2);
    expect(new Set(session.regions.map((region) => region.colorIndex)).size).toBe(2);
  });

  it("makes no region from a cancelled drag", () => {
    act(() => session.onRegionDrag({ phase: "move", rect: BOX, scroll: { x: 0, y: 0 } }));
    act(() => session.onRegionDrag({ phase: "cancel", rect: BOX, scroll: { x: 0, y: 0 } }));
    draw();
    expect(session.regions).toHaveLength(0);
    expect(session.regionDrag.get()).toBeNull();
    expect(session.note).toBeNull();
  });

  it("steps back with Esc: note, then regions, then the mode", async () => {
    await dragRegion();
    type("Tighten this ");
    act(() => session.escape());
    expect(session.note?.open).toBe(false);
    act(() => session.escape());
    draw();
    expect(session.regions).toHaveLength(0);
    expect(session.note).toBeNull();
    // The words use the region, so it stays in the draft as its screenshot.
    expect(annotateDraftFor(SCOPE, PAGE)?.items.map((item) => item.kind)).toEqual(["region"]);
    act(() => session.escape());
    expect(webview.setDesignMode).toHaveBeenCalledWith(false);
  });

  it("lets a region no words use go with Esc", async () => {
    await dragRegion();
    const [id] = regionItemIds();
    act(() => session.escape());
    act(() => session.escape());
    draw();
    expect(session.regions).toHaveLength(0);
    expect(annotateDraftFor(SCOPE, PAGE)).toBeNull();
    expect(regionMedia(id)).toBeUndefined();
  });

  it("clears the regions with the page's Esc", async () => {
    await dragRegion();
    act(() => session.onRegionsEscape());
    draw();
    expect(session.regions).toHaveLength(0);
    expect(session.note).toBeNull();
  });

  it("takes the box and drawings away when the Region pill is deleted", async () => {
    await dragRegion();
    const [id] = regionItemIds();
    act(() => session.onItemsRemoved([id]));
    draw();
    expect(session.regions).toHaveLength(0);
    expect(regionMedia(id)).toBeUndefined();
    expect(session.note?.baseItems).toHaveLength(0);
  });

  it("keeps a region in the note as a screenshot when the page reloads", async () => {
    await dragRegion();
    const [id] = regionItemIds();
    type("Spacing ");
    pageLoading = true;
    picksNow([], "reset");
    expect(session.regions).toHaveLength(0);
    expect(webview.setRegions).toHaveBeenLastCalledWith(0, [0]);
    expect([session.note?.open, noteText().trim()]).toEqual([true, "Spacing"]);
    expect(regionMedia(id)?.snapshot).toBe(SHOT);
    pageLoading = false;
    picksNow([], "reset");
    // A region has no element that could be found again. Its picture is what the note says.
    expect(webview.findPicks).not.toHaveBeenCalled();
    picksNow([pick("#h2", 0)], "click");
    expect(regionItemIds()).toEqual([id]);
    expect(session.regions).toHaveLength(0);
  });

  it("toggles tools with their keys while a region is drawn", async () => {
    act(() => session.onRegionKey("pen"));
    draw();
    expect(session.tool).toBeNull();
    await dragRegion();
    act(() => session.onRegionKey("pen"));
    draw();
    expect(session.tool).toBe("pen");
    act(() => session.toggleTool("rect"));
    draw();
    expect(session.tool).toBe("rect");
    act(() => session.onRegionKey("rect"));
    draw();
    expect(session.tool).toBeNull();
  });

  it("undoes the last mark of the region drawn on", async () => {
    await dragRegion();
    await dragRegion({ x: 200, y: 30, width: 40, height: 40 });
    const [first, second] = session.regions.map((region) => region.id);
    act(() => session.addMark(first, { kind: "rect", x: 1, y: 1, width: 5, height: 5 }));
    act(() => session.addMark(second, { kind: "rect", x: 2, y: 2, width: 5, height: 5 }));
    act(() => session.addMark(first, { kind: "ellipse", x: 1, y: 1, width: 5, height: 5 }));
    draw();
    expect(session.canUndo).toBe(true);
    act(() => session.onRegionKey("undo"));
    draw();
    expect(regionMedia(first)?.marks.map((mark) => mark.kind)).toEqual(["rect"]);
    expect(regionMedia(second)?.marks).toHaveLength(1);
    act(() => {
      session.undoMark();
    });
    draw();
    expect(regionMedia(first)?.marks).toHaveLength(0);
    expect(session.canUndo).toBe(false);
  });

  it("retakes the screenshot where a moved region lands", async () => {
    await dragRegion();
    const [id] = regionItemIds();
    act(() => session.moveRegion(id, { x: 60, y: 30, width: 100, height: 60 }));
    await settle();
    expect(webview.captureRegion).toHaveBeenLastCalledWith({ x: 60, y: 30, width: 100, height: 60 });
    const item = session.note?.baseItems.find((entry) => entry.id === id);
    expect(item?.rect).toEqual({ x: 60, y: 70, width: 100, height: 60 });
  });

  it("sends a note right after a move once the new screenshot is in", async () => {
    await dragRegion();
    const [id] = regionItemIds();
    type("Here ");
    const release = deferredCapture();
    act(() => session.moveRegion(id, { x: 60, y: 30, width: 100, height: 60 }));
    act(() => session.submitNote());
    expect(hasPendingFileDelivery("chat-1")).toBe(false);
    release();
    await settle();
    expect(hasPendingFileDelivery("chat-1")).toBe(true);
    expect(session.note).toBeNull();
  });

  it("sends the notes right after a move in one of them once the new screenshot is in", async () => {
    act(() => setAnnotateMultiEdit(true));
    await dragRegion();
    type("Here ");
    act(() => session.submitNote());
    act(() => session.openListedNote(annotateNotesFor(SCOPE)[0]!));
    draw();
    await dragRegion({ x: 200, y: 30, width: 40, height: 40 });
    const [, id] = regionItemIds();
    const release = deferredCapture();
    act(() => session.moveRegion(id, { x: 60, y: 30, width: 100, height: 60 }));
    act(() => session.sendNotes());
    expect(hasPendingFileDelivery("chat-1")).toBe(false);
    release();
    await settle();
    expect([hasPendingFileDelivery("chat-1"), session.note, annotateNotesFor(SCOPE)]).toEqual([true, null, []]);
  });

  it("takes one screenshot at a time, so a second region keeps its picture", async () => {
    // Main refuses a capture while another is in flight.
    let busy = false;
    const releases: Array<() => void> = [];
    capture = () => {
      if (busy) return Promise.resolve({ screenshot: undefined, box: undefined, elements: [] });
      busy = true;
      return new Promise((resolve) => {
        releases.push(() => {
          busy = false;
          resolve({ screenshot: SHOT, box: BOX, elements: [] });
        });
      });
    };
    act(() => session.onRegionDrag({ phase: "end", rect: BOX, scroll: { x: 0, y: 0 } }));
    act(() => session.onRegionDrag({ phase: "end", rect: { x: 200, y: 30, width: 40, height: 40 }, scroll: { x: 0, y: 0 } }));
    draw();
    expect(webview.captureRegion).toHaveBeenCalledTimes(1);
    releases.shift()?.();
    await settle();
    expect(webview.captureRegion).toHaveBeenCalledTimes(2);
    releases.shift()?.();
    await settle();
    const [first, second] = session.regions.map((region) => region.id);
    expect(regionMedia(first)?.snapshot).toBe(SHOT);
    expect(regionMedia(second)?.snapshot).toBe(SHOT);
  });

  it("keeps the picture of every region a full note holds, and refuses one more", async () => {
    for (let index = 0; index < ANNOTATE_NOTE_ITEMS_MAX; index += 1) {
      await dragRegion({ x: index, y: 30, width: 40, height: 40 });
    }
    const ids = regionItemIds();
    expect(ids).toHaveLength(ANNOTATE_NOTE_ITEMS_MAX);
    expect(ids.every((id) => regionMedia(id)?.snapshot === SHOT)).toBe(true);
    await dragRegion({ x: 500, y: 30, width: 40, height: 40 });
    expect(regionItemIds()).toEqual(ids);
    expect(session.regions).toHaveLength(ANNOTATE_NOTE_ITEMS_MAX);
    expect(ids.every((id) => regionMedia(id)?.snapshot === SHOT)).toBe(true);
  });

  it("brings the page back and opens the note when main gives up on a screenshot", async () => {
    capture = async () => ({ screenshot: undefined, box: undefined, elements: [] });
    await dragRegion();
    const [id] = regionItemIds();
    expect(regionMedia(id)).toMatchObject({ capturing: false });
    expect(regionMedia(id)?.snapshot).toBeUndefined();
    expect(session.capturing).toBe(false);
    expect(session.note?.open).toBe(true);
    capture = async () => ({ screenshot: SHOT, box: BOX, elements: [] });
    await dragRegion({ x: 200, y: 30, width: 40, height: 40 });
    expect(regionMedia(regionItemIds()[1])?.snapshot).toBe(SHOT);
  });

  it("drops a screenshot that lands after Annotate turned off", async () => {
    const release = deferredCapture();
    act(() => session.onRegionDrag({ phase: "end", rect: BOX, scroll: { x: 0, y: 0 } }));
    draw();
    const [id] = session.regions.map((region) => region.id);
    annotating = false;
    picksNow([], "reset");
    release();
    await settle();
    expect(session.capturing).toBe(false);
    expect(regionMedia(id)?.capturing ?? false).toBe(false);
  });

  it("settles a queued screenshot whose region left the page", async () => {
    const release = deferredCapture();
    act(() => session.onRegionDrag({ phase: "end", rect: BOX, scroll: { x: 0, y: 0 } }));
    type("Gap ");
    const [first] = regionItemIds();
    act(() => session.moveRegion(first, { x: 60, y: 30, width: 100, height: 60 }));
    const captureBefore = webview.captureRegion;
    // The page reloads while the move's screenshot waits for the first.
    pageLoading = true;
    picksNow([], "reset");
    release();
    await settle();
    expect(captureBefore).toHaveBeenCalledTimes(1);
    expect(webview.captureRegion).not.toHaveBeenCalled();
    expect(regionMedia(first)?.capturing).toBe(false);
  });

  it("does not claim red marks on a picture they could not be drawn on", async () => {
    await dragRegion();
    const [id] = regionItemIds();
    addRegionMark(id, { kind: "rect", x: 1, y: 1, width: 5, height: 5 });
    // No decoded image here, so the screenshot goes alone.
    expect(annotateRegionPictureOf(id)).toEqual({ dataUrl: SHOT, drawn: false });
  });

  it("draws a mark with the lit tool, kept inside the region", async () => {
    await dragRegion();
    act(() => session.toggleTool("rect"));
    draw();
    const box = host.querySelector<HTMLElement>("[data-annotate-region]")!;
    expect(box.className).toContain("cursor-crosshair");
    pointer("pointerdown", box, 10, 10);
    pointer("pointermove", box, 70, 500);
    pointer("pointerup", box, 70, 500);
    draw();
    expect(regionMedia(session.regions[0].id)?.marks).toEqual([
      { kind: "rect", x: 10, y: 10, width: 60, height: 50 },
    ]);
  });

  it("moves a region by hand when no tool is lit, and Esc drops the move", async () => {
    await dragRegion();
    const box = () => host.querySelector<HTMLElement>("[data-annotate-region]")!;
    expect(box().className).toContain("cursor-grab");
    pointer("pointerdown", box(), 30, 40);
    pointer("pointermove", box(), 60, 40);
    expect(session.regionMoving).toBe(true);
    expect(box().className).toContain("cursor-grabbing");
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    draw();
    expect(session.regionMoving).toBe(false);
    expect(session.note?.open).toBe(true);
    pointer("pointerdown", box(), 30, 40);
    pointer("pointermove", box(), 60, 40);
    pointer("pointerup", box(), 60, 40);
    await settle();
    expect(webview.captureRegion).toHaveBeenLastCalledWith({ x: 50, y: 30, width: 100, height: 60 });
  });
});

function pointer(type: string, target: Element, x: number, y: number) {
  act(() => {
    target.dispatchEvent(
      new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, buttons: 1 }),
    );
  });
}

