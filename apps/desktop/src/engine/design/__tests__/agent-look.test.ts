import { expect, it } from "vitest";
import { designFrameLayers, designFrameLookRows, type DesignFrameLookOptions } from "@zeros/design-runtime/agent-look";
import { DESIGN_TOOL_LIMITS, formatDesignLook } from "@zeros/design-runtime/agent-tools";
import { designNodeRecords, healDesignOids } from "@zeros/design-runtime/node-identities";
import { parse } from "parse5";

const FILE = "Design/landing/home.html";
const page = (body: string) => `<!doctype html>
<html><head><style>h1 { color: red }</style></head>
<body>${body}</body></html>`;

const look = (source: string, { depth = 3, ...options }: Partial<DesignFrameLookOptions> = {}) => {
  const rows = designFrameLookRows(designFrameLayers(source), { depth, ...options });
  return rows && formatDesignLook(options.target ? `${FILE}#${options.target}` : FILE, rows);
};

const HOME = page(`
<main data-oid="root" data-name="Page">
  <section data-oid="hero" data-name="Hero">
    <h1 data-oid="title">Build <b data-oid="fast">faster</b> today</h1>
    <zd-button data-oid="send" primary><span data-oid="label">Send</span></zd-button>
  </section>
  <nav data-oid="menu" aria-label="Menu"><a data-oid="docs">Docs</a><a data-oid="prices">Prices</a></nav>
</main>`);

it("lists a frame's layers with their address, name, own text and line in the file", () => {
  expect(look(HOME, { components: new Map([["button", "Design/ui/button.html"]]) })).toBe([
    FILE,
    ' #root main name="Page" L4',
    '  #hero section name="Hero" L5',
    '   #title h1 "Build today" +1 L6',
    "   #send zd-button component=Design/ui/button.html +1 L7",
    '  #menu nav name="Menu" L9',
    '   #docs a "Docs" L9',
    '   #prices a "Prices" L9',
  ].join("\n"));
});

it("folds what lies deeper and counts all of it", () => {
  expect(look(HOME, { depth: 1 })).toBe(`${FILE}\n #root main name="Page" +8 L4`);
  expect(look(HOME, { depth: 2 })).toBe([
    FILE, ' #root main name="Page" L4', '  #hero section name="Hero" +4 L5', '  #menu nav name="Menu" +2 L9',
  ].join("\n"));
});

it("opens one layer, with its own styles", () => {
  expect(look('<main data-oid="root"><p data-oid="text">Text</p></main>', { styles: { gap: "8px" } })!.split("\n")[1]).toBe(" #root main L1 {gap: 8px}");
  expect(look(HOME, { target: "hero", depth: 1, styles: { display: "flex" } })).toBe([
    `${FILE}#hero`, '#hero section name="Hero" L5 {display: flex}', ' #title h1 "Build today" +1 L6', " #send zd-button +1 L7",
  ].join("\n"));
  expect(look(HOME, { target: "gone" })).toBeNull();
});

it("finds layers by name, text, tag or component at any depth", () => {
  expect(look(HOME, { depth: 1, find: "SEND" })).toBe(`${FILE}\n #label span "Send" L7`);
  expect(look(HOME, { depth: 1, find: "menu" })).toBe(`${FILE}\n #menu nav name="Menu" +2 L9`);
  expect(look(HOME, { find: "ui/button", components: new Map([["button", "Design/ui/button.html"]]) }))
    .toBe(`${FILE}\n #send zd-button component=Design/ui/button.html +1 L7`);
  // A match inside another match is listed below it, with what lies between folded.
  expect(look(HOME, { find: "er" })).toBe([FILE, ' #hero section name="Hero" +3 L5', '  #fast b "faster" L6'].join("\n"));
  expect(look(HOME, { target: "menu", find: "send" })).toBe(`${FILE}#menu`);
  expect(look('<p data-oid="a">Build\n      it <b data-oid="b">now</b>\n    today</p>', { find: "it  today" })).toBe(`${FILE}\n #a p "Build it today" +1 L1`);
});

it("says where each layer is drawn and which ones are not", () => {
  const boxes = new Map([
    ["root", { x: 0, y: 0, width: 1280, height: 900 }],
    ["hero", null],
    ["title", { x: 96, y: 120.4, width: 560, height: 64 }],
  ]);
  expect(look(HOME, { boxes })?.split("\n").slice(1, 6)).toEqual([
    ' #root main 0,0 1280x900 name="Page" L4',
    '  #hero section name="Hero" L5',
    '   #title h1 96,120 560x64 "Build today" +1 L6',
    "   #send zd-button hidden +1 L7",
    '  #menu nav name="Menu" hidden L9',
  ]);
});

it("marks what the person has selected", () => {
  expect(look(HOME, { depth: 2, selected: new Set(["menu"]) })).toContain('#menu nav name="Menu" selected +2');
});

it("reads on after the last line, also when that layer is folded by now", () => {
  const source = page(Array.from({ length: 450 }, (_, index) => `<p data-oid="row-${index}">Row ${index}</p>`).join("\n"));
  const seen: string[] = [];
  let after: string | undefined;
  for (let call = 0; call < 10; call++) {
    const lines = look(source, { after })!.split("\n").slice(1);
    const more = /^\d+ more: pass after="(.*)"$/.exec(lines.at(-1)!);
    seen.push(...lines.slice(0, more ? -1 : undefined).map(line => /#(\S+)/.exec(line)![1]!));
    if (!more) break;
    after = more[1]!.split("#")[1];
  }
  expect(seen).toEqual(Array.from({ length: 450 }, (_, index) => `row-${index}`));
  expect(look(HOME, { depth: 2, after: "title" })).toBe(`${FILE}\n  #menu nav name="Menu" +2 L9`);
  expect(look(HOME, { after: "gone" })).toBeNull();
});

it("keeps a drawing on one line until it is the target", () => {
  const source = page('<svg data-oid="icon" aria-label="Search"><g data-oid="lens"><path data-oid="ring" d="M0 0"/><path data-oid="grip" d="M1 1"/></g></svg>');
  expect(look(source)).toBe(`${FILE}\n #icon svg name="Search" +3 L3`);
  expect(look(source, { find: "path" })).toBe(FILE);
  expect(look(source, { target: "icon", depth: 1 })?.split("\n").slice(1)).toEqual(['#icon svg name="Search" L3', " #lens g +2 L3"]);
  expect(look(source, { target: "lens" })?.split("\n")).toHaveLength(4);
});

it("gives layers without an id, or with a repeated one, the id their rendered layer carries", () => {
  const source = page('<div><p data-oid="row">One</p><p data-oid="row">Two</p><p>Three</p></div>');
  const layers = designFrameLayers(source);
  expect(layers.map(layer => layer.key)).toEqual([expect.stringMatching(/^o-/), "row", "row~2", expect.stringMatching(/^o-/)]);
  expect(layers.map(layer => layer.renderId)).toEqual(designNodeRecords(parse(healDesignOids(source).html)).map(record => record.oid));
  expect(new Set(layers.map(layer => layer.renderId)).size).toBe(4);
  expect(layers[0]!.key).toBe(layers[0]!.renderId);
});

it("lists only what the file writes, in place", () => {
  // The parser adds a table's body; an author's own shadow root is part of the file.
  expect(look(page('<table data-oid="prices"><tr data-oid="row"><td data-oid="cell">1</td></tr></table>'))).toBe([
    FILE, " #prices table L3", "  #row tr L3", '   #cell td "1" L3',
  ].join("\n"));
  const shadow = page('<div data-oid="host"><template shadowrootmode="open"><p data-oid="inner">In</p></template><i data-oid="light">Out</i></div>');
  expect(look(shadow, { boxes: new Map([["host", { x: 0, y: 0, width: 10, height: 10 }]]) })).toBe([
    FILE, " #host div 0,0 10x10 L3", '  #inner p "In" L3', '  #light i "Out" hidden L3',
  ].join("\n"));
  expect(look(page(""))).toBe(FILE);
});

it("answers for a large frame in a fraction of its layer list", () => {
  const card = (index: number) => `<article data-oid="card-${index}" data-name="Card ${index}"><h2 data-oid="h-${index}">Title</h2><p data-oid="p-${index}">Text</p><svg data-oid="s-${index}"><path data-oid="d-${index}"/></svg></article>`;
  const source = page(`<main data-oid="root">${Array.from({ length: 2_000 }, (_, index) => card(index)).join("")}</main>`);
  const answer = look(source, { depth: 2 })!;
  expect(answer.length).toBeLessThanOrEqual(DESIGN_TOOL_LIMITS.lookBytes + 100);
  expect(answer).toContain(' #card-0 article name="Card 0" +4 L3');
});
