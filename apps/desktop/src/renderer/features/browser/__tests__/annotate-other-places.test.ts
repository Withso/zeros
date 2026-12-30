// @vitest-environment jsdom
// Annotate over something that isn't a page of the Browser: whoever shows it says what it is, which chat gets the notes, what is
// in the menu, where the cards are, and where the notes are kept.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { DropdownMenuItem } from "../../../shared/ui/primitives/dropdown-menu";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import { useWorkspaceStore } from "../../../state/workspace-store";
import { registerLiveChatFileStager } from "../../agent/composer-file-attachment-delivery";
import type { AnnotatePages, AnnotateSegment } from "../annotate-model";
import { ANNOTATE_STORAGE_KEY, addAnnotateNote, annotateDraftFor, annotateNotesFor, keepAnnotateNotes, resetAnnotateNotesForTesting, setAnnotateDraft, type AnnotateNotesPlace } from "../annotate-notes-store";
import { AnnotateBar, AnnotateToggleButton, useAnnotateCards } from "../annotate-ui";
import { browserNotices, resetBrowserNoticesForTests } from "../browser-notice-store";
import { useAnnotateSession, type AnnotateSession, type AnnotateWebview } from "../use-annotate-session";

const FILES: AnnotatePages = {
  key: page => /\.html?$/.test(page) ? page : null,
  label: page => page.split("/").at(-1)!,
  from: "your files",
};
const KEY = "zeros:test-files:v1", SCOPE = "/Users/dev/app", PAGE = "docs/intro.html";
const words = (segments: readonly AnnotateSegment[]) => segments.map(part => part.type === "text" ? part.text : "").join("").trim();
const noted = (text: string, pageUrl = PAGE) => ({ pageUrl, segments: [{ type: "text" as const, text }], items: [] });

let root: Root, host: HTMLDivElement, session: AnnotateSession, kept: AnnotateNotesPlace, page: string, chat: string | null;
const opened: string[] = [], sent: Array<[string, string]> = [], done: string[] = [];
let webview = { selectedElements: [], picksMeta: { reason: "reset", activeIndex: -1 }, pageSpaceHeld: false, designModeActive: true, state: { isLoading: false },
  ...Object.fromEntries(["setDesignMode", "clearSelectedElements", "removeSelectedElementAt", "findPicks", "pageHasKeys", "movePick", "holdSpace", "lightPick", "setPins", "highlightPin", "setRegions", "captureRegion"].map(name => [name, vi.fn()])) } as unknown as AnnotateWebview;

function Probe() {
  session = useAnnotateSession({ scope: SCOPE, active: true, annotating: true, pageUrl: page, webview, tabFrame: () => host, dispatch: () => {}, onNavigate: to => opened.push(to), place: kept, chat: () => chat, onSent: to => done.push(to) });
  useAnnotateCards(session, "files:cards");
  return createElement(TooltipProvider, null, createElement(AnnotateBar, {
    session, pageUrl: page, onLeave: () => {}, menuLabel: "More file actions", menu: createElement(DropdownMenuItem, null, "Open in Files"),
  }));
}
const draw = () => act(async () => root.render(createElement(Probe)));
const cards = () => browserNotices("files:cards");
const stager = (id: string) => registerLiveChatFileStager(id, ({ files }) => { for (const file of files) { const reader = new FileReader(); reader.onload = () => sent.push([id, String(reader.result)]); reader.readAsText(file); } return true; });

beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  localStorage.clear();
  resetAnnotateNotesForTesting();
  resetBrowserNoticesForTests();
  opened.length = sent.length = done.length = 0;
  [page, chat] = [PAGE, "chat-of-the-card"];
  kept = keepAnnotateNotes(KEY, FILES);
  useWorkspaceStore.setState({ activeChatId: "chat-in-front" } as never);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); document.body.innerHTML = ""; });

it("keeps its notes and drafts apart from the Browser's, also after a restart", () => {
  addAnnotateNote(SCOPE, noted("a page", "http://localhost:3000/"));
  addAnnotateNote(SCOPE, noted("a file"), kept);
  setAnnotateDraft(SCOPE, PAGE, noted("half a note"), kept);
  expect([annotateNotesFor(SCOPE).map(({ pageUrl }) => pageUrl), annotateNotesFor(SCOPE, kept).map(({ pageUrl, number }) => [pageUrl, number])]).toEqual([["http://localhost:3000/"], [[PAGE, 1]]]);
  expect(localStorage.getItem(ANNOTATE_STORAGE_KEY)).not.toContain("intro.html");
  const again = keepAnnotateNotes(KEY, FILES);
  expect([annotateNotesFor(SCOPE, again).length, annotateDraftFor(SCOPE, PAGE, again)?.segments, annotateDraftFor(SCOPE, PAGE)]).toEqual([1, noted("half a note").segments, null]);
  expect([addAnnotateNote(SCOPE, noted("no page of it", "http://localhost:3000/"), kept).ok, addAnnotateNote(SCOPE, noted("no page"), undefined).ok]).toEqual([false, false]);
});

it("sends to the chat it was given, by the names it was given, and says so where it was told to", async () => {
  const stop = [stager("chat-of-the-card"), stager("chat-in-front")];
  for (const text of ["First", "Second"]) addAnnotateNote(SCOPE, noted(text), kept);
  await draw();
  expect(session.pageNotes).toHaveLength(2);
  await act(async () => session.sendNotes());
  await vi.waitFor(() => expect(sent.map(([to]) => to)).toEqual(["chat-of-the-card"]));
  expect(sent[0]![1]).toMatch(/^2 notes from your files\n\nNote 1 · docs\/intro\.html\n/);
  expect(cards().map(({ title }) => title)).toEqual(["Added 2 notes to the chat"]);
  await act(async () => cards()[0]!.actions!.find(({ label }) => label === "Undo")!.onClick());
  expect(annotateNotesFor(SCOPE, kept)).toHaveLength(2);
  await act(async () => session.sendNotes());
  chat = null;
  addAnnotateNote(SCOPE, noted("Third"), kept);
  await act(async () => session.sendNotes());
  expect(cards().map(({ title }) => title)).toEqual(["Open a chat to send these notes"]);
  for (const over of stop) over();
});

it("says when notes have left for the chat, and only then", async () => {
  const stop = stager("chat-of-the-card");
  const writes = async (text: string) => { await act(async () => session.onNoteChange([{ type: "text", text }])); await act(async () => session.submitNote()); };
  const pick = async (selector: string) => {
    webview = { ...webview, selectedElements: [{ selector, tag: "h1", componentName: null, rect: { x: 1, y: 1, width: 9, height: 9 }, click: { x: 1, y: 1 }, altKey: false, hasShadowRoot: false, href: PAGE, colorIndex: 0 }] };
    await draw();
  };
  await pick("#kept");
  await act(async () => session.setMultiEdit(true));
  await writes("Kept for later");
  expect([session.notes.length, done]).toEqual([1, []]);
  await act(async () => session.setMultiEdit(false));
  chat = null;
  await act(async () => session.sendNotes());
  expect(done).toEqual([]);
  chat = "chat-of-the-card";
  await act(async () => session.sendNotes());
  expect(done).toEqual(["chat-of-the-card"]);
  await pick("#one");
  await writes("One at once");
  expect(done).toEqual(["chat-of-the-card", "chat-of-the-card"]);
  stop();
});

it("has a smaller button for a row of smaller ones", async () => {
  for (const [size, cls] of [[undefined, "size-7"], ["dense", "size-6"], ["compact", "size-6"]] as const) {
    await act(async () => root.render(createElement(TooltipProvider, null, createElement(AnnotateToggleButton, { active: false, available: true, disabled: false, noteCount: 0, onToggle: () => {}, ...(size && { size }) }))));
    expect(host.querySelector('[aria-label="Toggle Annotate Mode"]')!.className.split(" ")).toContain(cls);
  }
});

it("changes nothing in the Browser's notes, whatever is done with its own", async () => {
  addAnnotateNote(SCOPE, noted("a page", "http://localhost:3000/"));
  const browsers = localStorage.getItem(ANNOTATE_STORAGE_KEY);
  const texts = () => annotateNotesFor(SCOPE, kept).map(({ segments }) => words(segments));
  const does = async (what: () => void) => { await act(async () => what()); };
  const writes = async (text: string) => {
    webview = { ...webview, selectedElements: [{ selector: `#${text.length}`, tag: "h1", componentName: null, rect: { x: 1, y: 1, width: 9, height: 9 }, click: { x: 1, y: 1 }, altKey: false, hasShadowRoot: false, href: PAGE, colorIndex: 0 }] };
    await draw();
    await does(() => session.onNoteChange([{ type: "text", text }]));
  };
  addAnnotateNote(SCOPE, noted("First"), kept);
  setAnnotateDraft(SCOPE, PAGE, noted("Second"), kept);
  await draw();
  await does(() => session.setMultiEdit(true));
  // Another tab with the same page left one meanwhile.
  expect(annotateDraftFor(SCOPE, PAGE, kept)).toBeNull();
  setAnnotateDraft(SCOPE, PAGE, noted("Elsewhere"), kept);
  await does(() => session.submitNote());
  expect([texts(), annotateDraftFor(SCOPE, PAGE, kept)]).toEqual([["First", "Second"], null]);
  await does(() => session.startEdit(session.notes[0]!, null));
  await does(() => session.onNoteChange([{ type: "text", text: "First, better" }]));
  await does(() => session.submitNote());
  expect(texts()).toEqual(["First, better", "Second"]);
  await does(() => session.onPinEvent({ type: "hover", id: session.notes[1]!.id, rect: null }));
  expect(session.pinPreview?.note.number).toBe(2);
  await does(() => session.deleteNoteById(session.notes[1]!.id));
  await does(() => session.clearNotes());
  expect(texts()).toEqual([]);
  await does(() => cards()[0]!.actions![0]!.onClick());
  expect(texts()).toEqual(["First, better"]);
  await does(() => session.startEdit(session.notes[0]!, null));
  await does(() => session.deleteNote());
  expect(texts()).toEqual([]);
  await does(() => session.setMultiEdit(false));
  await writes("To the chat");
  setAnnotateDraft(SCOPE, PAGE, noted("Elsewhere"), kept);
  await does(() => session.submitNote());
  expect(annotateDraftFor(SCOPE, PAGE, kept)).toBeNull();
  await writes("Not done yet");
  await does(() => root.unmount());
  root = createRoot(host);
  expect(words(annotateDraftFor(SCOPE, PAGE, kept)!.segments)).toBe("Not done yet");
  expect(localStorage.getItem(ANNOTATE_STORAGE_KEY)).toBe(browsers);
});

it("goes back to a page of its own, and shows only its rows in the menu", async () => {
  setAnnotateDraft(SCOPE, PAGE, noted("half a note"), kept);
  await draw();
  expect(words(session.note!.segments)).toBe("half a note");
  // Its page goes, and the next one comes.
  webview = { ...webview, selectedElements: [], state: { isLoading: true } };
  await draw();
  page = "docs/end.html";
  webview = { ...webview, state: { isLoading: false } };
  await draw();
  expect(cards().map(({ title }) => title)).toEqual(["Draft note kept on intro.html"]);
  await act(async () => session.openListedNote({ ...noted("x"), id: "n", number: 1, createdAt: 0, updatedAt: 0 }));
  expect(opened).toEqual([PAGE]);
  const more = host.querySelector<HTMLElement>('[aria-label="More file actions"]')!;
  await act(async () => { more.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  expect([...document.querySelectorAll('[role^="menuitem"]')].map(row => row.textContent)).toEqual(["Open in Files", expect.stringMatching(/^Leave Annotate mode/)]);
});
