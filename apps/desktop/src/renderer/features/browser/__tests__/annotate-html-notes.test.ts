// @vitest-environment jsdom
import { beforeEach, expect, it } from "vitest";

import { HTML_NOTES } from "../annotate-html-notes";
import { HTML_PAGES, htmlCardNotesScope, htmlFileNotesScope, htmlPageUrl } from "../annotate-html-page";
import { ANNOTATE_STORAGE_KEY, addAnnotateNote, annotateDraftFor, annotateNotesFor, keepAnnotateNotes, parseAnnotateStorage, setAnnotateDraft } from "../annotate-notes-store";

const KEY = "zeros:html-annotate:v1", WORKSPACE = "/Users/dev/app";
const page = { kind: "file" as const, path: "site/index.html" }, PAGE = htmlPageUrl(page);
const FILES = htmlFileNotesScope(WORKSPACE), CARD = htmlCardNotesScope("chat-1", page);
const noted = (text: string, pageUrl = PAGE) => ({ pageUrl, segments: [{ type: "text" as const, text }], items: [] });

beforeEach(() => { HTML_NOTES.use.setState({ byScope: {}, multiEdit: false }); });

it("keeps the notes on HTML pages in a place of their own, one list for Files and one for each card", () => {
  addAnnotateNote(WORKSPACE, noted("in the Browser", "http://localhost:3000/"));
  const browser = localStorage.getItem(ANNOTATE_STORAGE_KEY);
  addAnnotateNote(FILES, noted("in Files"), HTML_NOTES);
  addAnnotateNote(CARD, noted("in the card"), HTML_NOTES);
  setAnnotateDraft(FILES, PAGE, noted("half written"), HTML_NOTES);
  // An older Zeros reads the Browser's key and finds exactly what it wrote.
  expect(localStorage.getItem(ANNOTATE_STORAGE_KEY)).toBe(browser);
  const again = keepAnnotateNotes(KEY, HTML_PAGES);
  expect(annotateNotesFor(FILES, again)).toMatchObject([{ number: 1, pageUrl: PAGE }]);
  expect(annotateNotesFor(CARD, again)).toHaveLength(1);
  expect(annotateDraftFor(FILES, PAGE, again)?.segments).toEqual([{ type: "text", text: "half written" }]);
});

it("takes no web page, and the Browser no HTML page", () => {
  expect(addAnnotateNote(FILES, noted("x", "http://localhost:3000/"), HTML_NOTES).ok).toBe(false);
  expect(addAnnotateNote(WORKSPACE, noted("x")).ok).toBe(false);
  addAnnotateNote(FILES, noted("in Files"), HTML_NOTES);
  expect(parseAnnotateStorage(localStorage.getItem(KEY)).byScope).toEqual({});
});
