import { DesignFrameDraft, type DesignFrameEdit } from "@zeros/design-runtime/agent-change";
import { DesignFrameSight } from "@zeros/design-runtime/agent-seen";
import { expect, it } from "vitest";

const FILE = "home.html";
const HOME = `<!doctype html>
<html><head><title>Home</title></head>
<body>
<main data-oid="root">
  <h1 data-oid="title" style="color: red; padding-left: 4px" class="big">Build</h1>
  <ul data-oid="list"><li data-oid="one">One</li><li data-oid="two">Two</li><li data-oid="three">Three</li></ul>
</main>
</body></html>
`;

const edited = (source: string, ...edits: [layer: string | undefined, edit: DesignFrameEdit][]) => {
  const draft = new DesignFrameDraft(new Map([[FILE, source]]));
  for (const [layer, edit] of edits) draft.edit({ file: FILE, layer }, edit);
  return draft.source(FILE);
};
const to = (layer: string, at: "before" | "after" | "end") => ({ to: { file: FILE, layer }, at });
/** What stands in the way after a person made `theirs`. */
const conflicts = (theirs: [string | undefined, DesignFrameEdit][], layer: string | undefined, edit: DesignFrameEdit) =>
  new DesignFrameSight(HOME).conflicts(edited(HOME, ...theirs), layer, edit).map(({ layer, property, current }) => [layer, property, current]);

it("lets an edit pass that someone else's changes do not touch", () => {
  const theirs: [string, DesignFrameEdit][] = [["title", { styles: { color: "blue" }, text: "Later" }], ["one", { text: "1" }]];
  expect(conflicts(theirs, "title", { styles: { margin: "0", "padding-right": "2px" }, attributes: { class: "small" }, name: "Title" })).toEqual([]);
  expect(conflicts(theirs, "two", { remove: true })).toEqual([]);
  expect(conflicts(theirs, "list", { insert: { html: "<li>4</li>", at: "end" } })).toEqual([]);
  expect(conflicts([], "title", { styles: { color: "blue" }, remove: true })).toEqual([]);
});

it("names what an edit would write over, with its value now", () => {
  expect(conflicts([["title", { styles: { color: "blue" } }]], "title", { styles: { color: "green", margin: "0" } })).toEqual([["title", "color", "blue"]]);
  expect(conflicts([["title", { styles: { "padding-left": "8px" } }]], "title", { styles: { padding: "0" } })).toEqual([["title", "padding-left", "8px"]]);
  expect(conflicts([["title", { styles: { padding: "9px" } }]], "title", { styles: { "padding-top": "0" } }).map(([, property]) => property)).toContain("padding");
  expect(conflicts([["title", { styles: { color: null } }]], "title", { styles: { color: "green" } })).toEqual([["title", "color", null]]);
  expect(conflicts([["title", { text: "Now", attributes: { class: "x" }, name: "T" }]], "title", { text: "Then", attributes: { class: "y" }, name: "U" }))
    .toEqual([["title", "@class", "x"], ["title", "name", "T"], ["title", "text", "Now"]]);
  expect(conflicts([[undefined, { styles: { background: "black" } }]], undefined, { styles: { background: "white" } })).toEqual([[undefined, "background", "black"]]);
  // Both wanted the same.
  expect(conflicts([["title", { styles: { color: "blue" }, text: "Now" }]], "title", { styles: { color: "blue" }, text: "Now" })).toEqual([]);
});

it("reads the rule that is a layer's own", () => {
  const rule = HOME.replace("</head>", '<style>[data-oid="one"] { gap: 1px } .x [data-oid="one"], [data-oid="one"]:hover { gap: 7px }</style></head>');
  const sight = new DesignFrameSight(rule);
  expect(sight.conflicts(rule.replace("gap: 1px", "gap: 2px"), "one", { styles: { gap: "3px" } })).toEqual([{ layer: "one", property: "gap", current: "2px" }]);
  expect(sight.conflicts(rule.replace("gap: 7px", "gap: 8px"), "one", { styles: { gap: "3px" } })).toEqual([]);
});

it("does not replace, remove or move what someone else worked on", () => {
  const edits: DesignFrameEdit[] = [{ html: "<li>x</li>" }, { remove: true }];
  for (const edit of edits) {
    expect(conflicts([["two", { text: "2" }]], "list", edit)).toEqual([["two", "text", "2"]]);
    expect(conflicts([["two", { remove: true }]], "list", edit)).toEqual([["two", "layer", null]]);
    expect(conflicts([["list", { insert: { html: '<li data-oid="four">4</li>', at: "end" } }]], "list", edit)).toEqual([["four", "layer", '<li data-oid="four">4</li>']]);
    expect(conflicts([["three", { move: to("one", "before") }]], "list", edit)).toEqual([["list", "layers", "three one two"]]);
  }
  expect(conflicts([["list", { styles: { gap: "4px" } }]], "list", { remove: true })).toEqual([["list", "gap", "4px"]]);
  expect(conflicts([["list", { styles: { gap: "4px" } }]], "list", { html: "<li>x</li>" })).toEqual([]);
  expect(conflicts([["two", { move: to("root", "end") }]], "two", { move: to("one", "before") })).toEqual([["two", "place", "root"]]);
  expect(conflicts([["list", { insert: { html: "<li>0</li>", at: "start" } }]], "two", { move: to("one", "before") })).toEqual([]);
  const whole = HOME.replace("Home", "Start");
  expect(new DesignFrameSight(HOME).conflicts(whole, undefined, { html: HOME }).map(({ property }) => property)).toEqual(["head"]);
  expect(new DesignFrameSight(HOME).conflicts(whole, undefined, { html: "<p>x</p>" })).toEqual([]);
});

it("lets the next try land once the agent was told", () => {
  const source = edited(HOME, ["title", { styles: { color: "blue" }, text: "Theirs" }], ["two", { remove: true }], ["three", { move: to("one", "before") }], ["list", { insert: { html: '<li data-oid="four">4</li>', at: "end" } }]);
  const sight = new DesignFrameSight(HOME);
  const tries: [string, DesignFrameEdit][] = [["title", { styles: { color: "green" } }], ["list", { remove: true }], ["three", { move: to("one", "after") }]];
  for (const [layer, edit] of tries) {
    const found = sight.conflicts(source, layer, edit);
    if (layer !== "three") expect(found).not.toEqual([]);
    sight.told(source, found);
    expect(sight.conflicts(source, layer, edit)).toEqual([]);
  }
  // It was not told of the words.
  expect(sight.conflicts(source, "title", { text: "Mine" })).toEqual([{ layer: "title", property: "text", current: "Theirs" }]);
});

it("knows its own changes, also while someone else's are still news", () => {
  const sight = new DesignFrameSight(HOME);
  const first = edited(HOME, ["title", { styles: { color: "blue" } }]);
  sight.landed(HOME, first);
  expect(sight.conflicts(first, "title", { styles: { color: "green" } })).toEqual([]);
  const theirs = edited(first, ["one", { text: "Theirs" }]);
  const own = edited(theirs, ["two", { text: "Mine" }], ["title", { styles: { color: "green" } }], ["three", { remove: true }], ["list", { insert: { html: '<li data-oid="four"><b data-oid="bold">4</b></li>', at: "start" } }]);
  sight.landed(theirs, own);
  expect(sight.conflicts(own, "title", { styles: { color: "red" }, text: "x" })).toEqual([]);
  expect(sight.conflicts(own, "two", { text: "x" })).toEqual([]);
  expect(sight.conflicts(own, "four", { remove: true })).toEqual([]);
  expect(sight.conflicts(own, "list", { remove: true })).toEqual([{ layer: "one", property: "text", current: "Theirs" }]);
  const again = edited(own, ["bold", { text: "5" }], ["title", { styles: { color: "pink" } }]);
  expect(sight.conflicts(again, "four", { html: "x" })).toEqual([{ layer: "bold", property: "text", current: "5" }]);
  expect(sight.conflicts(again, "title", { styles: { color: "red" } })).toEqual([{ layer: "title", property: "color", current: "pink" }]);
  const moved = edited(again, ["two", { move: to("root", "end") }]);
  sight.landed(again, moved, ["two"]);
  sight.told(moved, [{ layer: "one", property: "text", current: "Theirs" }, { layer: "bold", property: "text", current: "5" }]);
  expect(sight.conflicts(moved, "list", { remove: true })).toEqual([]);
});

it("takes a look for what it showed", () => {
  const source = edited(HOME, ["title", { styles: { color: "blue" }, text: "Theirs" }], ["one", { styles: { color: "blue" }, text: "1" }], ["two", { text: "2" }], ["three", { text: "3".repeat(61) }]);
  const sight = new DesignFrameSight(HOME);
  sight.looked(source, ["title", "one", "three"], "title");
  expect(sight.conflicts(source, "title", { styles: { color: "green" }, text: "x" })).toEqual([]);
  expect(sight.conflicts(source, "one", { styles: { color: "green" }, text: "x" })).toEqual([{ layer: "one", property: "color", current: "blue" }]);
  expect(sight.conflicts(source, "two", { text: "x" })).toEqual([{ layer: "two", property: "text", current: "2" }]);
  expect(sight.conflicts(source, "three", { text: "x" })).toHaveLength(1);
});

it("still has news of a layer that went to another frame", () => {
  const theirs = edited(HOME, ["two", { text: "Theirs", styles: { color: "blue" } }], ["list", { insert: { html: '<li data-oid="four">4</li>', at: "end" } }], ["one", { remove: true }]);
  const sight = new DesignFrameSight(HOME);
  sight.landed(theirs, edited(theirs, ["three", { text: "Mine" }]));
  const from = edited(theirs, ["three", { text: "Mine" }]);
  const news = sight.newsOf(from, "list")!;
  expect(sight.newsOf(from, "title")).toBeUndefined();
  // There `two` is taken, so it has another id here.
  const list = '<ul data-oid="list"><li data-oid="twelve" style="color: blue">Theirs</li><li data-oid="three">Mine</li><li data-oid="four">4</li></ul>';
  const before = '<body><main data-oid="far"><p data-oid="two">x</p></main></body>', after = before.replace("</main>", `${list}</main>`);
  const there = new DesignFrameSight(before);
  there.landed(before, after);
  there.took(after, "list", news);
  expect(there.conflicts(after, "twelve", { text: "x", styles: { color: "red" } })).toEqual([{ layer: "twelve", property: "color", current: "blue" }, { layer: "twelve", property: "text", current: "Theirs" }]);
  expect(there.conflicts(after, "three", { text: "x" })).toEqual([]);
  const found = there.conflicts(after, "far", { html: "x" });
  expect(found.map(({ layer, property }) => [layer, property])).toEqual([["four", "layer"], ["twelve", "color"], ["twelve", "text"]]);
  there.told(after, found);
  expect(there.conflicts(after, "far", { html: "x" })).toEqual([]);
});
