import { describe, expect, it } from "vitest";

import {
  annotatePageKey,
  annotatePageLabel,
  annotatePinSpec,
  annotatePromptText,
  compactNote,
  elementItemFromPick,
  reconcilePickIds,
  segmentsHaveText,
  type AnnotateElementItem,
  type AnnotateNote,
  type AnnotateRegionItem,
} from "../annotate-model";

const element = (id: string, extra: Partial<AnnotateElementItem> = {}): AnnotateElementItem => ({
  kind: "element",
  id,
  colorIndex: 0,
  selector: `#${id}`,
  tag: "button",
  componentName: null,
  text: "Continue",
  hasShadowRoot: false,
  href: "http://localhost:3000/login",
  rect: { x: 10, y: 20, width: 100, height: 30 },
  ...extra,
});

describe("annotate pages", () => {
  it("keys a note by its page without fragment or credentials, http(s) only", () => {
    expect(annotatePageKey("http://user:pw@localhost:3000/login?next=1#form")).toBe(
      "http://localhost:3000/login?next=1",
    );
    expect(annotatePageKey("file:///Users/dev/index.html")).toBeNull();
    expect(annotatePageKey("about:blank")).toBeNull();
    expect(annotatePageKey("not a url")).toBeNull();
  });

  it("labels a page by its path, with the host for another site", () => {
    expect(annotatePageLabel("http://localhost:3000/pricing", "http://localhost:3000/login")).toBe("/pricing");
    expect(annotatePageLabel("https://example.com/docs", "http://localhost:3000/")).toBe("example.com/docs");
  });
});

describe("annotate note text", () => {
  it("writes pills as numbered labels in pill order", () => {
    const items = [element("a", { tag: "h2" }), element("b", { tag: "p" })];
    const segments = [
      { type: "text" as const, text: "Make " },
      { type: "item" as const, itemId: "b" },
      { type: "text" as const, text: " and " },
      { type: "item" as const, itemId: "a" },
      { type: "text" as const, text: "  match" },
    ];
    expect(annotatePromptText(segments, items)).toBe("Make [1: p] and [2: h2] match");
  });

  it("needs words, not just pills or spaces", () => {
    expect(segmentsHaveText([{ type: "item", itemId: "a" }, { type: "text", text: "  " }])).toBe(false);
    expect(segmentsHaveText([{ type: "text", text: "Fix" }])).toBe(true);
  });

  it("drops items without a pill and merges neighbouring text", () => {
    const compacted = compactNote({
      segments: [
        { type: "text", text: "a" },
        { type: "text", text: "" },
        { type: "text", text: "b" },
        { type: "item", itemId: "x" },
      ],
      items: [element("x"), element("unused")],
    });
    expect(compacted.segments).toEqual([
      { type: "text", text: "ab" },
      { type: "item", itemId: "x" },
    ]);
    expect(compacted.items.map((item) => item.id)).toEqual(["x"]);
  });

  it("keeps a missing pick's flag and wraps its colour", () => {
    const item = elementItemFromPick(
      {
        selector: "#gone",
        tag: "div",
        componentName: null,
        rect: { x: 0, y: 0, width: 1, height: 1 },
        click: { x: 0, y: 0 },
        altKey: false,
        hasShadowRoot: true,
        href: "http://localhost:3000/",
        colorIndex: 9,
        around: "",
        missing: true,
      },
      "id-1",
    );
    expect(item.around).toBe("");
    expect(item.missing).toBe(true);
    expect(item.colorIndex).toBe(1);
    expect(item.hasShadowRoot).toBe(true);
  });
});

describe("reconcilePickIds", () => {
  let n = 0;
  const fresh = () => `new-${++n}`;

  it("keeps every id when a pick moves or is found again", () => {
    const prev = [{ selector: "#a", colorIndex: 0 }, { selector: "#b", colorIndex: 1 }];
    const next = [{ selector: "#a-parent", colorIndex: 0 }, { selector: "#b", colorIndex: 1 }];
    expect(reconcilePickIds(["1", "2"], prev, next, "move", fresh)).toEqual(["1", "2"]);
  });

  it("matches by selector and colour when picks are added or removed", () => {
    const prev = [{ selector: "#a", colorIndex: 0 }, { selector: "#b", colorIndex: 1 }];
    const next = [{ selector: "#b", colorIndex: 1 }, { selector: "#c", colorIndex: 2 }];
    const ids = reconcilePickIds(["1", "2"], prev, next, "toggle", fresh);
    expect(ids[0]).toBe("2");
    expect(ids[1]).toMatch(/^new-/);
  });

  it("gives a plain click new ids unless the same element is picked again", () => {
    const prev = [{ selector: "#a", colorIndex: 0 }];
    expect(reconcilePickIds(["1"], prev, [{ selector: "#a", colorIndex: 0 }], "click", fresh)).toEqual(["1"]);
    expect(reconcilePickIds(["1"], prev, [{ selector: "#z", colorIndex: 0 }], "click", fresh)[0]).toMatch(/^new-/);
  });

  it("gives a click a new id where a part that is gone used to be", () => {
    const gone = [{ selector: "tr > td", colorIndex: 0, missing: true }];
    expect(reconcilePickIds(["1"], gone, [{ selector: "tr > td", colorIndex: 0 }], "click", fresh)[0]).toMatch(/^new-/);
    expect(reconcilePickIds(["1"], gone, [{ selector: "tr > td", colorIndex: 0 }], "resolved", fresh)).toEqual(["1"]);
  });
});

describe("reconcilePickIds with numbered marks", () => {
  const PAGE = "https://a.test/orders", at = (selector: string, mark: number, href = PAGE) => ({ selector, colorIndex: 0, mark, href });
  const ids = (reason: string, ...next: Array<ReturnType<typeof at>>) => { let n = 0; return reconcilePickIds(["1"], [at("#a", 1)], next, reason, () => `new-${++n}`); };

  it("goes by the number, wherever the part stands now", () => {
    expect(ids("resolved", at("#b", 1))).toEqual(["1"]);
    expect(ids("toggle", at("#a", 2), at("#b", 1))).toEqual(["new-1", "1"]);
    expect(ids("resolved", at("#b", 2))).toEqual(["new-1"]);
  });

  it("knows a part that is clicked again, and not one of another page", () => {
    expect(ids("click", at("#a", 2, `${PAGE}#top`))).toEqual(["1"]);
    expect(ids("click", at("#a", 2, "https://a.test/stock"))).toEqual(["new-1"]);
  });
});

describe("annotatePinSpec", () => {
  const note = (items: AnnotateNote["items"]): AnnotateNote => ({
    id: "n1",
    number: 3,
    pageUrl: "http://localhost:3000/login",
    segments: [{ type: "text", text: "x" }, ...items.map((item) => ({ type: "item" as const, itemId: item.id }))],
    items,
    createdAt: 0,
    updatedAt: 0,
  });

  it("pins a note on its elements", () => {
    expect(annotatePinSpec(note([element("a")]))).toEqual({
      id: "n1",
      number: 3,
      targets: [{ selector: "#a", tag: "button", text: "Continue" }],
    });
    for (const around of ["", "|li Bread Buy"]) {
      expect(annotatePinSpec(note([{ ...element("a"), around }]))?.targets).toEqual([{ selector: "#a", tag: "button", text: "Continue", around }]);
    }
  });

  it("asks the note's page about nothing that was picked on another one", () => {
    const own = (href: string, pageUrl = "http://localhost:3000/login?a") => (annotatePinSpec({ ...note([{ ...element("a"), href }]), pageUrl })?.targets.length ?? 0) === 1;
    expect(annotatePinSpec(note([element("a"), { ...element("b"), href: "http://localhost:3000/stock" }]))?.targets.map(({ selector }) => selector)).toEqual(["#a"]);
    // A preview says its own origin, which changes, and sometimes its capability.
    for (const href of ["http://localhost:3000/login?a", "http://localhost:3000/login?a=#top", "https://preview.example.test/login?a&__zsr_cap=word"]) expect(own(href), href).toBe(true);
    for (const href of ["http://localhost:3000/login", "http://localhost:3000/login?a=1", "https://preview.example.test/?a"]) expect(own(href), href).toBe(false);
    expect([own("https://a.test/", "https://a.test/"), own("https://b.test/", "https://a.test/"), own("", "note.html")]).toEqual([true, false, true]);
  });

  it("pins a region note on its region, and nothing for a note without items", () => {
    const region: AnnotateRegionItem = {
      kind: "region",
      id: "r",
      colorIndex: 0,
      rect: { x: 1, y: 2, width: 3, height: 4 },
      href: "http://localhost:3000/",
    };
    expect(annotatePinSpec(note([region]))?.rect).toEqual({ x: 1, y: 2, width: 3, height: 4 });
    expect(annotatePinSpec(note([]))).toBeNull();
  });
});
