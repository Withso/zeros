// @vitest-environment jsdom
import type { DesignOperation } from "@zeros/design-core";
import type { DesignRuntimeNodeDetails } from "@zeros/protocol/design-runtime";
import { beforeAll, expect, it, vi } from "vitest";
import { designKeepLookOperations } from "../design-wrap-look";

type Authored = NonNullable<DesignRuntimeNodeDetails["authoredStyles"]>;
const node = (oid: string, authoredStyles: Record<string, string | { value: string; selector?: string }> = {}, styles: Record<string, string> = {}, authoredStyleProperties = Object.keys(authoredStyles)) => ({
  oid, styles, authoredStyleProperties, authoredStyles: Object.fromEntries(Object.entries(authoredStyles).map(([name, value]) => [name, typeof value === "string" ? { value } : value])) as Authored,
}) as DesignRuntimeNodeDetails;

const at = { operationId: "operation" };
const wrap = (parent: string, ids: readonly string[]): DesignOperation[] => [
  { ...at, type: "node.set-html", nodeId: parent, mode: "append", html: '<div data-oid="wrapper" style="display:flex;background-color:transparent"></div>' },
  { ...at, type: "node.move", nodeId: "wrapper", parentId: parent, beforeId: ids[0]! },
  ...ids.map((nodeId): DesignOperation => ({ ...at, type: "node.move", nodeId, parentId: "wrapper", beforeId: null })),
];
const page = (css: string, items: string) => `<!doctype html><html><head><style>${css}</style></head><body><div data-oid="row" class="row">${items}</div></body></html>`;
const items = ["a", "b", "c"].map((id) => `<p data-oid="${id}" class="item"><b data-oid="${id}-word">${id}</b></p>`).join("");
const kept = async (css: string, ids: readonly string[], known: DesignRuntimeNodeDetails[], read: (id: string) => DesignRuntimeNodeDetails | null = () => null) =>
  Object.fromEntries((await designKeepLookOperations(page(css, items), wrap("row", ids), "wrapper", known, async (id) => read(id)))
    .flatMap((operation) => operation.type === "node.set-styles" ? [[operation.nodeId, operation.styles]] : []));

/** jsdom keeps these whole, a browser doesn't. */
const SHORTHANDS: Record<string, string[]> = {
  gap: ["row-gap", "column-gap"], inset: ["top", "right", "bottom", "left"], font: ["font-style", "font-weight", "font-size", "line-height", "font-family"],
};

// jsdom has neither.
beforeAll(() => {
  const setProperty = CSSStyleDeclaration.prototype.setProperty;
  vi.spyOn(CSSStyleDeclaration.prototype, "setProperty").mockImplementation(function (this: CSSStyleDeclaration, name, value, priority) {
    for (const part of SHORTHANDS[name] ?? [name]) setProperty.call(this, part, name === "font" && value !== "inherit" ? "inherit" : value, priority);
  });
  vi.stubGlobal("CSS", { escape: (value: string) => value });
  vi.stubGlobal("CSSStyleSheet", class {
    cssRules!: CSSRuleList;
    replaceSync(css: string) {
      const style = document.head.appendChild(document.createElement("style"));
      style.textContent = css;
      this.cssRules = style.sheet!.cssRules;
    }
  });
});

it("writes what a rule for direct children gave a layer, and nothing another rule still gives", async () => {
  const child = ".row > .item", known = ["a", "b", "c"].map((id) => node(id, { padding: { value: "12px", selector: child }, color: { value: "red", selector: ".item" } }));
  expect(await kept(`${child}{padding:12px;color:blue}.item{color:red}`, ["a", "b"], known)).toEqual({ a: { padding: "12px" }, b: { padding: "12px" } });
});

it("writes values the way they were written, and of two that overlap the one that shows", async () => {
  const child = ".row > .item", layer = node("a", {
    "background-color": { value: "var(--sea)", selector: child }, padding: { value: "4px", selector: ".item" }, "padding-left": { value: "20px", selector: child },
  }, { paddingLeft: "20px" });
  expect(await kept(`${child}{background-color:var(--sea);padding-left:20px}.item{padding:4px}`, ["a"], [layer])).toEqual({ a: { "background-color": "var(--sea)", "padding-left": "20px" } });
});

it.each([["gap", "10px"], ["inset", "4px"], ["font", "600 13px/1.4 Arial"]])("keeps %s, whose parts have names of their own", async (name, value) => {
  const css = SHORTHANDS[name]!.map((part) => `${part}:${value}`).join(";");
  expect(await kept(`.row > .item{${css}}`, ["a"], [node("a", { [name]: { value, selector: ".row > .item" } })])).toEqual({ a: { [name]: value } });
});

it("keeps the rest of a shorthand when another rule wins one part of it", async () => {
  const layer = node("a", { "column-gap": { value: "9px", selector: ".item" } }, { rowGap: "4px", columnGap: "9px" }, ["gap", "column-gap"]);
  expect(await kept(".row > .item{row-gap:4px;column-gap:4px}", ["a"], [layer])).toEqual({ a: { "row-gap": "4px" } });
  expect(await kept(".row > .item{color:red}", ["a"], [layer])).toEqual({});
});

it("reads a word inside a layer only when its rule stops matching", async () => {
  const read = vi.fn((id: string) => node(id, { color: { value: "var(--gold)", selector: ".row > .item > b" } }));
  expect(await kept(".row > .item > b{color:var(--gold)}.item b{margin:0}", ["b"], ["a", "b", "c"].map((id) => node(id)), read)).toEqual({ "b-word": { color: "var(--gold)" } });
  expect(read).toHaveBeenCalledExactlyOnceWith("b-word");
});

it("keeps what stands by its place among the others, inside the wrapper and beside it", async () => {
  const last = { value: "0px", selector: ".item:last-child" };
  expect(await kept(".item{border-radius:4px}.item:last-child{border-radius:0px}", ["a", "b"], [
    node("a", { "border-radius": { value: "4px", selector: ".item" } }), node("b", { "border-radius": { value: "4px", selector: ".item" } }), node("c", { "border-radius": last }),
  ])).toEqual({ b: { "border-radius": "4px" } });
});

it("gives the wrapper nothing that is meant for the layers", async () => {
  expect((await kept(".row > *{padding:8px;border-top-left-radius:4px;color:red}", ["a"], [])).wrapper).toEqual({ padding: "0px", "border-top-left-radius": "0px", color: "revert" });
});

it("knows the rules of a linked stylesheet from the layers they style", async () => {
  const known = ["a", "b", "c"].map((id) => node(id, { color: { value: "red", selector: ".row > .item" } }));
  expect(await kept("", ["b"], known)).toEqual({ b: { color: "red" } });
});

it("leaves alone what the wrap itself sets on a layer, part by part", async () => {
  const child = ".row > .item", steps: DesignOperation[] = [...wrap("row", ["a"]),
    { ...at, type: "node.set-styles", nodeId: "a", styles: { gap: "0px" }, scope: "inline", responsiveContext: "base", stateContext: "default" }];
  const layer = node("a", { "column-gap": { value: "9px", selector: child }, color: { value: "red", selector: child } });
  expect(await designKeepLookOperations(page(`${child}{column-gap:9px;color:red}`, items), steps, "wrapper", [layer], async () => null))
    .toEqual([expect.objectContaining({ nodeId: "a", styles: { color: "red" } })]);
});

it("refuses more layers than one step can hold", async () => {
  const many = Array.from({ length: 300 }, (_, index) => `n${index}`);
  await expect(designKeepLookOperations(page(".row > .item{color:red}", many.map((id) => `<p data-oid="${id}" class="item"></p>`).join("")), wrap("row", ["n0"]).slice(0, 2).concat(wrap("row", many).slice(2)), "wrapper",
    many.map((id) => node(id, { color: { value: "red", selector: ".row > .item" } })), async () => null)).rejects.toThrow("Select fewer layers.");
});
