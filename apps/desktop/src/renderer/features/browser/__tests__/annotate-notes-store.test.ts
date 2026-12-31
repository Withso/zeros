// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AnnotateElementItem } from "../annotate-model";
import {
  ANNOTATE_NOTES_MAX,
  ANNOTATE_SCREENSHOTS_MAX,
  ANNOTATE_STORAGE_KEY,
  addAnnotateNote,
  annotateDraftFor,
  annotateEditOf,
  annotateNotesFor,
  annotateNotesSeen,
  annotateScreenshot,
  deleteAnnotateNote,
  openAnnotateEdit,
  parseAnnotateStorage,
  rememberAnnotateScreenshot,
  resetAnnotateNotesForTesting,
  restoreAnnotateNotes,
  serializeAnnotateStorage,
  setAnnotateDraft,
  setAnnotateEdit,
  takeAnnotateNotes,
  updateAnnotateNote,
  useAnnotateNotesStore,
} from "../annotate-notes-store";

const A = "/Users/dev/app";
const B = "/Users/dev/other";
const PAGE = "http://localhost:3000/login";

const item: AnnotateElementItem = {
  kind: "element",
  id: "i1",
  colorIndex: 0,
  selector: "#go",
  tag: "button",
  componentName: "LoginForm",
  text: "Continue",
  around: "|form Email Continue",
  hasShadowRoot: false,
  href: PAGE,
  rect: { x: 1, y: 2, width: 3, height: 4 },
};
const input = (text = "Fix this") => ({
  pageUrl: `${PAGE}#top`,
  segments: [{ type: "text" as const, text }, { type: "item" as const, itemId: "i1" }],
  items: [item],
});

beforeEach(() => {
  window.localStorage.clear();
  resetAnnotateNotesForTesting();
});

describe("annotate notes store", () => {
  it("numbers notes per workspace and keeps workspaces apart", () => {
    const first = addAnnotateNote(A, input());
    const second = addAnnotateNote(A, input("Second"));
    const other = addAnnotateNote(B, input());
    expect(first.ok && first.note.number).toBe(1);
    expect(second.ok && second.note.number).toBe(2);
    expect(other.ok && other.note.number).toBe(1);
    expect(annotateNotesFor(A)).toHaveLength(2);
    expect(annotateNotesFor(A)[0].pageUrl).toBe(PAGE);
  });

  it("refuses a page that is not http(s) and a full workspace", () => {
    expect(addAnnotateNote(A, { ...input(), pageUrl: "about:blank" })).toEqual({ ok: false, reason: "invalid" });
    for (let i = 0; i < ANNOTATE_NOTES_MAX; i += 1) addAnnotateNote(A, input(`n${i}`));
    expect(addAnnotateNote(A, input())).toEqual({ ok: false, reason: "full" });
  });

  it("edits and deletes one note", () => {
    const added = addAnnotateNote(A, input());
    if (!added.ok) throw new Error("not added");
    updateAnnotateNote(A, added.note.id, { segments: [{ type: "text", text: "Edited" }], items: [item] });
    expect(annotateNotesFor(A)[0].segments).toEqual([{ type: "text", text: "Edited" }]);
    expect(annotateNotesFor(A)[0].items).toEqual([]);
    deleteAnnotateNote(A, added.note.id);
    expect(annotateNotesFor(A)).toEqual([]);
  });

  it("takes every note for Send and puts them back on Undo without sharing numbers", () => {
    addAnnotateNote(A, input("one"));
    addAnnotateNote(A, input("two"));
    const taken = takeAnnotateNotes(A);
    expect(annotateNotesFor(A)).toEqual([]);
    const newer = addAnnotateNote(A, input("new"));
    expect(newer.ok && newer.note.number).toBe(1);
    restoreAnnotateNotes(A, taken);
    const numbers = annotateNotesFor(A).map((note) => note.number);
    expect(new Set(numbers).size).toBe(3);
    expect(numbers).toEqual([...numbers].sort((a, b) => a - b));
  });

  it("takes what was written last in a note, and first what is changed in front", () => {
    const words = (text: string) => [{ type: "text" as const, text }], edit = (text: string, at: number) => ({ segments: words(text), items: [], at });
    const saved = addAnnotateNote(A, { pageUrl: PAGE, segments: words("saved"), items: [] });
    if (!saved.ok) throw new Error("not saved");
    const { id, updatedAt } = saved.note, from = JSON.stringify(words("saved"));
    const seen = (tabs: Array<{ text: string; at?: number; front?: true; from?: string }>, kept?: [string, number]) => {
      setAnnotateEdit(id, kept ? edit(kept[0], updatedAt + kept[1]) : null);
      const closes = tabs.map((tab) => openAnnotateEdit(id, { front: !!tab.front, read: () => ({ edit: edit(tab.text, tab.at === undefined ? 0 : updatedAt + tab.at), from: tab.from ?? from }) }));
      const [note] = annotateNotesSeen(A);
      for (const close of closes) close();
      return note!.segments.map((part) => (part.type === "text" ? part.text : "")).join("");
    };
    expect(seen([{ text: "a", at: 1 }, { text: "b", at: 2 }])).toBe("b");
    expect(seen([{ text: "b", at: 2 }, { text: "a", at: 1 }])).toBe("b");
    expect(seen([{ text: "a", at: 1, front: true }, { text: "b", at: 2 }])).toBe("a");
    expect(seen([{ text: "a", at: 1 }], ["kept", 2])).toBe("kept");
    expect(seen([{ text: "a", at: 3 }], ["kept", 2])).toBe("a");
    // Saved since: older words count only while they are in front.
    expect(seen([{ text: "a", at: -1 }], ["kept", -2])).toBe("saved");
    expect(seen([{ text: "a", at: -1, front: true }])).toBe("a");
    // Open without a change says nothing.
    expect(seen([{ text: "older", from: JSON.stringify(words("older")), front: true }])).toBe("saved");
    expect(seen([{ text: "saved", front: true }, { text: "a", at: 1 }])).toBe("a");
    setAnnotateEdit(id, edit("kept", updatedAt));
    expect(annotateNotesSeen(A)[0]).not.toHaveProperty("at");
  });

  it("forgets what was kept of a note once newer words are saved, and only then", () => {
    const words = (text: string) => ({ segments: [{ type: "text" as const, text }], items: [] });
    const saved = addAnnotateNote(A, { pageUrl: PAGE, ...words("saved") });
    if (!saved.ok) throw new Error("not saved");
    const { id, updatedAt } = saved.note;
    setAnnotateEdit(id, { ...words("kept"), at: updatedAt });
    vi.spyOn(Date, "now").mockReturnValue(updatedAt + 5);
    updateAnnotateNote(A, id, words("saved"));
    expect([annotateNotesFor(A)[0]!.updatedAt, annotateEditOf(id)?.at]).toEqual([updatedAt, updatedAt]);
    updateAnnotateNote(A, id, words("newer"));
    vi.restoreAllMocks();
    expect([annotateNotesFor(A)[0]!.updatedAt, annotateEditOf(id)]).toEqual([updatedAt + 5, null]);
  });

  it("keeps one draft per page and forgets it on null", () => {
    setAnnotateDraft(A, PAGE, input("half"));
    expect(annotateDraftFor(A, `${PAGE}#x`)?.segments[0]).toEqual({ type: "text", text: "half" });
    expect(annotateDraftFor(B, PAGE)).toBeNull();
    setAnnotateDraft(A, PAGE, null);
    expect(annotateDraftFor(A, PAGE)).toBeNull();
  });

  it("persists notes and Multi-edit, and reads them back", () => {
    addAnnotateNote(A, input());
    useAnnotateNotesStore.setState({ multiEdit: true });
    const raw = window.localStorage.getItem(ANNOTATE_STORAGE_KEY);
    const parsed = parseAnnotateStorage(raw);
    expect(parsed.multiEdit).toBe(true);
    expect(parsed.byScope[A].notes).toHaveLength(1);
    expect(serializeAnnotateStorage(parsed)).toBe(raw);
  });

  it("drops malformed stored notes instead of trusting them", () => {
    const raw = JSON.stringify({
      v: 1,
      multiEdit: "yes",
      scopes: {
        [A]: {
          usedAt: 1,
          notes: [
            { id: "ok", number: 1, pageUrl: PAGE, segments: [{ type: "text", text: "x" }], items: [] },
            { id: "bad-url", number: 2, pageUrl: "javascript:alert(1)", segments: [], items: [] },
            { id: "bad-number", number: -1, pageUrl: PAGE, segments: [], items: [] },
            { id: "bad-item", number: 3, pageUrl: PAGE, segments: [], items: [{ kind: "element" }] },
            { id: "bad-segment", number: 4, pageUrl: PAGE, segments: [{ type: "html", text: "<b>" }], items: [] },
          ],
          drafts: { x: { pageUrl: "file:///etc/passwd", segments: [], items: [] } },
        },
        [B]: "nonsense",
      },
    });
    const parsed = parseAnnotateStorage(raw);
    expect(parsed.multiEdit).toBe(false);
    expect(parsed.byScope[A].notes.map((note) => note.id)).toEqual(["ok"]);
    expect(parsed.byScope[A].drafts).toEqual({});
    expect(parsed.byScope[B]).toBeUndefined();
    expect(parseAnnotateStorage("{not json")).toEqual({ byScope: {}, multiEdit: false });
  });

  it("keeps a bounded number of screenshots in memory only", () => {
    for (let i = 0; i <= ANNOTATE_SCREENSHOTS_MAX; i += 1) rememberAnnotateScreenshot(`s${i}`, "data:image/png;base64,AA==");
    expect(annotateScreenshot("s0")).toBeUndefined();
    expect(annotateScreenshot(`s${ANNOTATE_SCREENSHOTS_MAX}`)).toBeDefined();
    expect(window.localStorage.getItem(ANNOTATE_STORAGE_KEY) ?? "").not.toContain("data:image");
  });

  it("keeps a note it saved after a restart: long addresses and every pill", () => {
    const longPage = `${PAGE}?q=${"x".repeat(9000)}`;
    const long = addAnnotateNote(A, {
      pageUrl: longPage,
      segments: [{ type: "text", text: "Long address" }, { type: "item", itemId: "i1" }],
      items: [{ ...item, href: longPage }],
    });
    expect(long.ok).toBe(true);
    const pills = Array.from({ length: 200 }, (_, index) => `p${index}`);
    const many = addAnnotateNote(A, {
      pageUrl: PAGE,
      segments: [
        { type: "text", text: "All of these" },
        ...pills.flatMap((id) => [
          { type: "item" as const, itemId: id },
          { type: "text" as const, text: " " },
        ]),
      ],
      items: pills.slice(0, 50).map((id) => ({ ...item, id })),
    });
    expect(many.ok).toBe(true);
    const saved = annotateNotesFor(A);
    const reloaded = parseAnnotateStorage(
      serializeAnnotateStorage(useAnnotateNotesStore.getState()),
    );
    expect(reloaded.byScope[A]?.notes).toEqual(saved);
  });
});
