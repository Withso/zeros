import { expect, it } from "vitest";
import {
  DESIGN_TOOL_DEFINITIONS,
  DESIGN_TOOL_INPUTS,
  DESIGN_TOOL_LIMITS,
  designLayerKeys,
  formatDesignAddress,
  formatDesignLook,
  parseDesignAddress,
  type DesignLookRow,
} from "@zeros/design-runtime/agent-tools";
import { designCodeToolDefinitions } from "../code-tools";

const accepts = (name: keyof typeof DESIGN_TOOL_INPUTS, input: unknown) => DESIGN_TOOL_INPUTS[name].safeParse(input).success;

it("offers four tools beside today's names, in a fraction of their size", () => {
  const today = designCodeToolDefinitions(true);
  const names: string[] = DESIGN_TOOL_DEFINITIONS.map(tool => tool.name);
  expect(names).toEqual(["design_look", "design_picture", "design_check", "design_change"]);
  expect(today.filter(tool => names.includes(tool.name))).toEqual([]);
  expect(JSON.stringify(DESIGN_TOOL_DEFINITIONS).length).toBeLessThan(7_000);
  expect(DESIGN_TOOL_DEFINITIONS.filter(tool => !tool.annotations.readOnlyHint).map(tool => tool.name)).toEqual(["design_change"]);
});

it("reads one address for folders, frames, layers and canvas items", () => {
  for (const [value, address] of [
    ["Zeros - Design/landing/", { path: "Zeros - Design/landing/" }],
    ["web/Zeros - Design/landing/home.html", { path: "web/Zeros - Design/landing/home.html" }],
    ["Design/home.html#title~2", { path: "Design/home.html", id: "title~2" }],
    ["Design/home.html#a.html#b", { path: "Design/home.html", id: "a.html#b" }],
    ["my#project/Design/home.html#title", { path: "my#project/Design/home.html", id: "title" }],
    ["Design/landing/#note-1", { path: "Design/landing/", id: "note-1" }],
  ] as const) {
    expect(parseDesignAddress(value)).toEqual(address);
    expect(formatDesignAddress(address)).toBe(value);
  }
  expect(parseDesignAddress("Design/landing")).toEqual({ path: "Design/landing/" });
  for (const value of ["", "/", "/etc/home.html", "../home.html", "Design/./home.html", "Design//home.html", "Design\\home.html",
    "Design/landing#title", "Design/landing/#1", "Design/.home.html", "Design/home.html#a\nb"])
    expect(parseDesignAddress(value), value).toBeNull();
});

it("gives every layer its own key when ids repeat", () => {
  expect(designLayerKeys(["title", "o-1", "title", "title~2", "title"])).toEqual(["title", "o-1", "title~3", "title~2", "title~4"]);
  const repeated = designLayerKeys(Array.from({ length: 5_000 }, () => "row"));
  expect(new Set(repeated).size).toBe(5_000);
});

it("shows a frame's layers with their real sizes, one line each", () => {
  const rows: DesignLookRow[] = [
    { depth: 1, label: "#hero", tag: "section", box: { x: 0, y: 0, width: 1280, height: 420.4 }, name: "Hero" },
    { depth: 2, label: "#title", tag: "h1", box: { x: 96, y: 120, width: 560, height: 64 }, text: "Build\n  \"faster\"", line: 42 },
    { depth: 2, label: "#send", tag: "zd-button", box: { x: 96, y: 220, width: 148, height: 40 }, component: "Design/ui/button.html", selected: true, folded: 4, line: 57 },
  ];
  expect(formatDesignLook("Design/landing/home.html", rows)).toBe([
    "Design/landing/home.html",
    " #hero section 0,0 1280x420 name=\"Hero\"",
    "  #title h1 96,120 560x64 \"Build \\\"faster\\\"\" L42",
    "  #send zd-button 96,220 148x40 component=Design/ui/button.html selected +4 L57",
  ].join("\n"));
});

it("lists folders and frames by the rest of their address, and in full without a target", () => {
  const rows: DesignLookRow[] = [
    { depth: 1, label: "landing/", name: "Landing", folded: 1 },
    { depth: 2, label: "landing/home.html", box: { x: 0, y: 0, width: 1280, height: 900 } },
  ];
  expect(formatDesignLook("Design/", rows)).toBe("Design/\n landing/ name=\"Landing\" +1\n  landing/home.html 0,0 1280x900");
  expect(formatDesignLook("", [{ depth: 0, label: "Design/landing/home.html#title", tag: "h1", selected: true }]))
    .toBe("Design/landing/home.html#title h1 selected");
  expect(formatDesignLook("Design/home.html#title", [{ depth: 0, label: "#title", tag: "h1", styles: { "font-size": "40px", "font-weight": "700" } }]))
    .toBe("Design/home.html#title\n#title h1 {font-size: 40px; font-weight: 700}");
});

it("ends a long look with where to read on", () => {
  const rows = Array.from({ length: 1_000 }, (_, index): DesignLookRow => ({ depth: 1, label: `#row-${index}`, tag: "li", text: "x".repeat(500) }));
  const lines = formatDesignLook("Design/home.html", rows).split("\n");
  const listed = lines.length - 2;
  expect(listed).toBeLessThanOrEqual(DESIGN_TOOL_LIMITS.lookRows);
  expect(lines.slice(0, -1).join("\n").length).toBeLessThanOrEqual(DESIGN_TOOL_LIMITS.lookBytes);
  expect(lines.at(-1)).toBe(`${1_000 - listed} more: pass after="Design/home.html#row-${listed - 1}"`);
  expect(accepts("design_look", { target: "Design/home.html", after: `Design/home.html#row-${listed - 1}` })).toBe(true);
});

it("takes a frame, a component and a frame that uses it in one change", () => {
  expect(DESIGN_TOOL_INPUTS.design_change.parse({
    create: [
      { target: "Design/ui/banner.html", html: "<!doctype html>…", component: "banner" },
      { target: "Design/landing/home.html", html: "<!doctype html>… <zd-banner></zd-banner>", box: { width: 1280, height: 900 } },
    ],
    edits: [
      { target: "Design/landing/home.html#title", text: "Hello", styles: { "font-size": "40px", color: null } },
      { target: "Design/landing/home.html#hero", insert: { html: "<p>New</p>" } },
    ],
  })).toMatchObject({ picture: true, edits: [{}, { insert: { at: "end" } }] });
  expect(accepts("design_change", { undo: "change-1" })).toBe(true);
});

it("refuses a change that says nothing, or two things at once", () => {
  const target = "Design/home.html#title";
  for (const input of [
    {},
    { edits: [] },
    { edits: [{ target }] },
    { edits: [{ target, remove: true, text: "Hello" }] },
    { edits: [{ target, text: "Hello", html: "<b>Hello</b>" }] },
    { edits: [{ target, styles: { "Font Size": "40px" } }] },
    { edits: [{ target, text: "Hello" }], undo: "change-1" },
    { create: [{ target: "Design/new.html" }] },
    { create: [{ target: "Design/new.html", html: "<p></p>", from: "Design/home.html" }] },
  ]) expect(accepts("design_change", input), JSON.stringify(input)).toBe(false);
});
