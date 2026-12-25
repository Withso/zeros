import { DesignFrameDraft, type DesignFrameEdit } from "@zeros/design-runtime/agent-change";
import { designFrameLayers } from "@zeros/design-runtime/agent-look";
import { expect, it } from "vitest";
import { takeBackDesignFrameChange } from "../agent-undo-frame";

const FILE = "home.html";
const page = (body: string, head = "") => `<!doctype html>\n<html><head>${head}</head>\n<body>${body}</body></html>\n`;
const HOME = page(`
<main data-oid="root">
  <section data-oid="hero" data-name="Hero">
    <h1 data-oid="title" style="color: red; margin: 0">Build today</h1>
    <p data-oid="lead">Fast.</p>
  </section>
  <ul data-oid="list">
    <li data-oid="one">One</li>
    <li data-oid="two">Two</li>
    <li data-oid="three">Three</li>
  </ul>
</main>
`);
type Edits = [layer: string | undefined, edit: Omit<DesignFrameEdit, "move"> & { move?: [to: string | undefined, at: "start" | "end" | "before" | "after"] }][];

const edited = (source: string, edits: Edits) => {
  const draft = new DesignFrameDraft(new Map([[FILE, source]]));
  for (const [layer, { move, ...edit }] of edits) draft.edit({ file: FILE, layer }, { ...edit, ...(move ? { move: { to: { file: FILE, layer: move[0] }, at: move[1] } } : {}) });
  return draft.source(FILE);
};
/** An agent changes the frame, then a person, and then the agent takes its change back. */
const takenBack = (agent: Edits, person: Edits | ((source: string) => string), source = HOME) => {
  const after = edited(source, agent);
  const now = typeof person === "function" ? person(after) : edited(after, person);
  const result = takeBackDesignFrameChange(source, after, now);
  return "source" in result ? result.source : result.conflicts;
};

it("gives a frame back byte for byte when nobody else changed it", () => {
  const source = HOME.replaceAll(/ data-oid="(?:lead|two)"/g, "");
  const after = edited(source, [["one", { insert: { html: "<li>New</li>", at: "before" } }], ["title", { styles: { color: null } }]]);
  expect(after).not.toBe(source);
  expect(takeBackDesignFrameChange(source, after, after)).toEqual({ source });
  expect(takeBackDesignFrameChange(source, after, source)).toEqual({ source });
});

const mine = '<li data-oid="mine">Mine</li>', fresh = '<li data-oid="new">New</li>';

it.each<[string, Edits, Edits, Edits?]>([
  ["another value of the same layer", [["lead", { styles: { color: "blue" } }]], [["lead", { styles: { padding: "4px" } }]]],
  ["the words of a restyled layer", [["title", { styles: { color: "blue", gap: "4px" } }]], [["title", { text: "Mine" }]]],
  ["the style of a reworded layer", [["title", { text: "Agent", attributes: { class: "big" }, name: "Agent" }]], [["title", { styles: { color: "green" } }]]],
  ["a neighbour of a new layer", [["one", { insert: { html: fresh, at: "after" } }]], [["one", { text: "Mine" }], ["two", { remove: true }]]],
  ["the list after a new layer", [["one", { insert: { html: fresh, at: "after" } }]], [["new", { insert: { html: mine, at: "after" } }]], [["one", { insert: { html: mine, at: "after" } }]]],
  ["the list before a new layer", [["list", { insert: { html: fresh, at: "end" } }]], [["new", { insert: { html: mine, at: "before" } }]], [["list", { insert: { html: mine, at: "end" } }]]],
  ["what stands where a layer was", [["two", { remove: true }]], [["one", { styles: { color: "blue" } }], ["three", { text: "Mine" }]]],
  ["the words of a moved layer", [["lead", { move: ["list", "after"] }]], [["lead", { text: "Mine", styles: { color: "blue" } }]]],
  ["the order of another layer", [["one", { move: ["three", "after"] }]], [["lead", { move: ["title", "before"] }]]],
  ["a layer whose insides are replaced", [["hero", { html: '<h2 data-oid="new">Other</h2>' }]], [["one", { text: "Mine" }], ["hero", { attributes: { class: "mine" } }]]],
  ["the page itself", [[undefined, { styles: { background: "black" } }]], [[undefined, { styles: { padding: "8px" } }], ["one", { text: "Mine" }]]],
])("keeps what a person did to %s", (_, agent, person, alone = person) => {
  const plain = (source: unknown) => (typeof source === "string" ? source.replaceAll(/ style=""|(?<=style=") /g, "") : source);
  expect(plain(takenBack(agent, person))).toBe(plain(edited(HOME, alone)));
});

it("reads a tag to its end when a value holds the sign that ends one", () => {
  const source = HOME.replace('data-oid="title"', 'class="[&>svg]:w-4" data-oid="title"');
  expect(takenBack([["title", { styles: { color: "blue", gap: "4px" } }]], [["title", { text: "Mine" }]], source)).toBe(edited(source, [["title", { text: "Mine" }]]));
});

it("keeps what a person did to the other layers of a frame that has no ids", () => {
  const source = HOME.replaceAll(/ data-oid="[^"]*"/g, "");
  const [one] = designFrameLayers(source).filter(({ element }) => element.tagName === "li");
  const [title] = designFrameLayers(source).filter(({ element }) => element.tagName === "h1");
  const person: Edits = [[title!.key, { insert: { html: "<h2>Mine</h2>", at: "before" } }]];
  const withoutIds = (text: unknown) => String(text).replaceAll(/ data-oid="[^"]*"/g, "");
  expect(withoutIds(takenBack([[one!.key, { insert: { html: fresh, at: "before" } }]], person, source))).toBe(withoutIds(edited(source, person)));
});

it("keeps rules and links that a person wrote in the page's head", () => {
  const source = HOME.replace("<head>", '<head>\n<title>Home</title>\n<style>\n.card { color: red; }\n[data-oid="lead"] { gap: 1px; }\n</style>\n');
  const mine = (text: string) => text.replace(".card {", ".mine { margin: 0; }\n.card {").replace("</title>", '</title>\n<link rel="stylesheet" href="mine.css">');
  const after = edited(source, [["lead", { styles: { gap: "8px" } }]]).replace("Home</title>", "Start</title>");
  expect(after).toContain("gap: 8px");
  expect(takeBackDesignFrameChange(source, after, mine(after))).toEqual({ source: mine(source) });
});

it.each<[string, Edits, Edits, unknown[]]>([
  ["the same value", [["lead", { styles: { color: "blue" } }]], [["lead", { styles: { color: "green" } }]], [{ layer: "lead", property: "color", current: "green" }]],
  ["a side of a value that sets all of them", [["lead", { styles: { padding: "8px" } }]], [["lead", { styles: { "padding-left": "1px" } }]], [{ layer: "lead", property: "padding-left", current: "1px" }]],
  ["the same words", [["lead", { text: "Agent" }]], [["lead", { text: "Mine" }]], [{ layer: "lead", property: "text", current: "Mine" }]],
  ["a layer that is gone", [["lead", { styles: { color: "blue" } }]], [["lead", { remove: true }]], [{ layer: "lead", property: "layer", current: null }]],
  ["something in a new layer", [["list", { insert: { html: fresh, at: "end" } }]], [["new", { attributes: { class: "mine" } }]], [{ layer: "new", property: "@class", current: "mine" }]],
  ["what a new layer holds", [["list", { insert: { html: fresh, at: "end" } }]], [["new", { insert: { html: '<b data-oid="mine">Mine</b>', at: "end" } }]], [{ layer: "mine", property: "layer", current: '<b data-oid="mine">Mine</b>' }]],
  ["where a removed layer was", [["one", { remove: true }]], [["list", { remove: true }]], [{ layer: "list", property: "layer", current: null }]],
  ["the place of the same layer", [["lead", { move: ["list", "after"] }]], [["lead", { move: ["one", "after"] }]], [{ layer: "lead", property: "place", current: "list" }]],
  ["the same order", [["one", { move: ["three", "after"] }]], [["two", { move: ["one", "after"] }]], [{ layer: "list", property: "layers", current: "three one two" }]],
  ["the insides of the same layer", [["lead", { html: "<b>Agent</b>" }]], [["lead", { html: "<i>Mine</i>" }]], []],
])("changes nothing when a person changed %s", (_, agent, person, conflicts) => {
  expect(takenBack(agent, person)).toEqual(conflicts);
});

it("finishes what a person took back in part", () => {
  const back = takenBack([["lead", { styles: { color: "blue" } }], ["one", { text: "Agent" }], ["two", { remove: true }]], [["lead", { styles: { color: null } }], ["three", { text: "Mine" }]]);
  expect(back).toBe(edited(edited(HOME, [["lead", { styles: { color: "blue" } }]]), [["lead", { styles: { color: null } }], ["three", { text: "Mine" }]]));
});
