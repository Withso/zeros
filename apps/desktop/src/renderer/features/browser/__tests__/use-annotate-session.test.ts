// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TooltipProvider } from "../../../shared/ui/primitives";
import { useWorkspaceStore } from "../../../state/workspace-store";
import {
  clearPendingFileDeliveriesForTesting,
  hasPendingFileDelivery,
} from "../../agent/composer-file-attachment-delivery";
import {
  ANNOTATE_NOTES_MAX,
  addAnnotateNote,
  annotateDraftFor,
  annotateNotesFor,
  resetAnnotateNotesForTesting,
  setAnnotateMultiEdit,
} from "../annotate-notes-store";
import { ANNOTATE_NOTE_TEXT_MAX } from "../annotate-model";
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
import { useAnnotateSession, type AnnotateSession, type AnnotateWebview } from "../use-annotate-session";
import type { PicksChangeReason, SelectedElement } from "../use-iframe-webview";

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
    movePick: vi.fn(),
    holdSpace: vi.fn(),
    lightPick: vi.fn(),
    setPins: vi.fn(),
    highlightPin: vi.fn(),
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
  resetAnnotateNotesForTesting();
  resetBrowserNoticesForTests();
  clearPendingFileDeliveriesForTesting();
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
    picksNow([], "reset");
    expect(session.note).toBeNull();
    expect(annotateDraftFor(SCOPE, PAGE)?.segments[0]).toEqual({ type: "text", text: "Half a thought " });
    picksNow([pick("#p", 1)], "click");
    const text = session.editorRef.current!.getSegments().find((segment) => segment.type === "text");
    expect(text).toEqual({ type: "text", text: "Half a thought " });
    expect(annotateDraftFor(SCOPE, PAGE)).toBeNull();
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
    expect(annotateDraftFor(SCOPE, PAGE)).not.toBeNull();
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
    picksNow([], "reset");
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
