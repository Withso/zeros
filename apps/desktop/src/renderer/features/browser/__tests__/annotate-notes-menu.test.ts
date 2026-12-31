// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DropdownMenu } from "@/renderer/shared/ui/primitives/dropdown-menu";
import { TooltipProvider } from "@/renderer/shared/ui/primitives/tooltip";
import { WEB_PAGES, type AnnotateElementItem, type AnnotateNote } from "../annotate-model";
import { AnnotateNotesMenu, annotateNoteListText } from "../annotate-ui";
import type { AnnotateSession } from "../use-annotate-session";

// Frame 08b: "4 notes" with Clear all beside it, rows without tags, and a
// row's edit and delete on hover.

const PAGE = "http://localhost:3000/login";
const heading: AnnotateElementItem = {
  kind: "element",
  id: "h",
  colorIndex: 0,
  selector: "h2",
  tag: "h2",
  componentName: null,
  text: "Welcome back",
  hasShadowRoot: false,
  href: PAGE,
  rect: { x: 0, y: 0, width: 10, height: 10 },
};
const note = (id: string, number: number, segments: AnnotateNote["segments"]): AnnotateNote =>
  ({ id, number, pageUrl: PAGE, items: [heading], segments, createdAt: number }) as AnnotateNote;

const notes = [
  note("n1", 1, [
    { type: "item", itemId: "h" },
    { type: "text", text: " Match the brand voice" },
  ]),
  note("n2", 2, [{ type: "item", itemId: "h" }]),
];

let root: Root | null = null;
let host: HTMLDivElement;

function session() {
  return {
    pages: WEB_PAGES,
    notes,
    pageNotes: notes,
    missingNoteIds: new Set(["n2"]),
    openListedNote: vi.fn(),
    highlightPin: vi.fn(),
    deleteNoteById: vi.fn(),
    clearNotes: vi.fn(),
  } as unknown as AnnotateSession & {
    openListedNote: ReturnType<typeof vi.fn>;
    deleteNoteById: ReturnType<typeof vi.fn>;
    clearNotes: ReturnType<typeof vi.fn>;
  };
}

function render(s: AnnotateSession) {
  act(() => {
    root = createRoot(host);
    root.render(
      createElement(
        TooltipProvider,
        null,
        createElement(DropdownMenu, { open: true }, createElement(AnnotateNotesMenu, { session: s, pageUrl: PAGE })),
      ),
    );
  });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.appendChild(host);
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

describe("Annotate notes menu", () => {
  it("lists a note's own words, and its tags only when it has no words", () => {
    expect(annotateNoteListText(notes[0]!)).toBe("Match the brand voice");
    expect(annotateNoteListText(notes[1]!)).not.toBe("");
  });

  it("puts Clear all beside the count and edits or deletes a row", () => {
    const s = session();
    render(s);
    const clear = document.querySelector<HTMLElement>("[data-annotate-clear-all]");
    expect(clear?.parentElement?.textContent).toContain("2 notes");
    expect(clear?.textContent).toBe("Clear all");

    const row = document.querySelector<HTMLElement>('[data-annotate-note-row="n1"]')!;
    expect(row.textContent).toContain("Match the brand voice");
    expect(row.textContent).not.toContain("h2");

    act(() => row.querySelector<HTMLButtonElement>('button[aria-label="Delete note"]')!.click());
    expect(s.deleteNoteById).toHaveBeenCalledWith("n1");
    expect(s.openListedNote).not.toHaveBeenCalled();

    act(() => row.querySelector<HTMLButtonElement>('button[aria-label="Edit note"]')!.click());
    expect(s.openListedNote).toHaveBeenCalledWith(notes[0]);

    const missing = document.querySelector<HTMLElement>('[data-annotate-note-row="n2"]')!;
    expect(missing.querySelector('[aria-label="Not found on this page"]')).not.toBeNull();
  });

  it("deletes the focused row from the keyboard", () => {
    const s = session();
    render(s);
    const row = document.querySelector<HTMLElement>('[data-annotate-note-row="n1"]')!;
    act(() => {
      row.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true }));
    });
    expect(s.deleteNoteById).toHaveBeenCalledWith("n1");
  });
});
