import { describe, expect, it } from "vitest";

import { applyDesignSystemTokenEdit, designSystemTokenEntry, designSystemTokenNameProblem } from "../design-system-edit";

const source = `${JSON.stringify({
  name: "Acme",
  color: {
    themes: [{ id: "dark", name: "Dark" }, { id: "light", name: "Light" }],
    tokens: [
      { name: "bg1", value: { dark: "gray", light: "silver" }, usage: "Backdrop." },
      { name: "scrim", value: "black" },
      { name: "ok", value: { dark: "lime" }, group: "Status" },
    ],
  },
  radius: { tokens: [{ name: "radius-sm", value: "4px" }] },
}, null, 2)}\n`;

const apply = (edit: Parameters<typeof applyDesignSystemTokenEdit>[1]) => {
  const result = applyDesignSystemTokenEdit(source, edit);
  if (!result.ok) throw new Error(result.message);
  return { text: result.source, json: JSON.parse(result.source) };
};

describe("applyDesignSystemTokenEdit", () => {
  it("changes one theme's value and keeps the file's indent and newline", () => {
    const { text, json } = apply({ kind: "value", section: "color", token: "bg1", theme: "light", value: "ivory" });
    expect(json.color.tokens[0].value).toEqual({ dark: "gray", light: "ivory" });
    expect(text.endsWith("}\n")).toBe(true);
    expect(text.split("\n")[1]).toBe('  "name": "Acme",');
    // Only the edited line differs.
    const before = source.split("\n");
    expect(text.split("\n").filter((line, index) => line !== before[index])).toEqual(['          "light": "ivory"']);
  });

  it("splits a single value when another theme gets its own", () => {
    const { json } = apply({ kind: "value", section: "color", token: "scrim", theme: "light", value: "white" });
    expect(json.color.tokens[1].value).toEqual({ dark: "black", light: "white" });
    // The first theme of a single value stays a single value.
    expect(apply({ kind: "value", section: "color", token: "scrim", theme: "dark", value: "navy" }).json.color.tokens[1].value).toBe("navy");
  });

  it("clears a theme back to inheriting, but never the first theme", () => {
    expect(apply({ kind: "value", section: "color", token: "bg1", theme: "light", value: "" }).json.color.tokens[0].value).toEqual({ dark: "gray" });
    expect(applyDesignSystemTokenEdit(source, { kind: "value", section: "color", token: "bg1", theme: "dark", value: " " }))
      .toEqual({ ok: false, message: "The first theme needs a value." });
    expect(applyDesignSystemTokenEdit(source, { kind: "value", section: "radius", token: "radius-sm", theme: null, value: "" }))
      .toEqual({ ok: false, message: "A token needs a value." });
  });

  it("writes and clears a usage note", () => {
    expect(apply({ kind: "usage", section: "radius", token: "radius-sm", usage: " Chips  and\nbadges. " }).json.radius.tokens[0].usage).toBe("Chips and badges.");
    expect(apply({ kind: "usage", section: "color", token: "bg1", usage: "" }).json.color.tokens[0]).not.toHaveProperty("usage");
  });

  it("adds a token after its group, or at the end, and refuses duplicates and bad names", () => {
    expect(apply({ kind: "add", section: "radius", name: "radius-md" }).json.radius.tokens.at(-1)).toEqual({ name: "radius-md", value: "4px" });
    const grouped = apply({ kind: "add", section: "color", name: "warn", group: "Status" }).json.color.tokens;
    expect(grouped.map((token: { name: string }) => token.name)).toEqual(["bg1", "scrim", "ok", "warn"]);
    // A section the file doesn't have has nothing to start from.
    expect(applyDesignSystemTokenEdit(source, { kind: "add", section: "shadow", name: "shadow-1" }).ok).toBe(false);
    expect(applyDesignSystemTokenEdit(source, { kind: "add", section: "radius", name: "radius-sm" }).ok).toBe(false);
    expect(designSystemTokenNameProblem("two words")).toBe("Use letters, digits, dashes and dots.");
    expect(designSystemTokenNameProblem(" ")).toBe("Give the token a name.");
  });

  it("deletes a token and reports one that is gone", () => {
    expect(apply({ kind: "delete", section: "color", token: "scrim" }).json.color.tokens).toHaveLength(2);
    expect(applyDesignSystemTokenEdit(source, { kind: "delete", section: "color", token: "nope" }))
      .toEqual({ ok: false, message: "nope isn’t in tokens.json any more." });
  });

  it("puts a deleted token back where it was", () => {
    const removed = designSystemTokenEntry(source, "color", "scrim")!;
    expect(removed.index).toBe(1);
    const deleted = applyDesignSystemTokenEdit(source, { kind: "delete", section: "color", token: "scrim" });
    if (!deleted.ok) throw new Error(deleted.message);
    expect(applyDesignSystemTokenEdit(deleted.source, { kind: "restore", section: "color", ...removed })).toEqual({ ok: true, source });
  });

  it("edits sections written as a bare list, with themes read from the values", () => {
    const bare = `${JSON.stringify({ spacing: [{ name: " space-1 ", value: "4px" }], color: { tokens: [
      { name: "bg1", value: { dark: "black", light: "white" } },
      { name: "scrim", value: "black" },
    ] } }, null, 2)}\n`;
    const spaced = applyDesignSystemTokenEdit(bare, { kind: "value", section: "spacing", token: "space-1", theme: null, value: "6px" });
    if (!spaced.ok) throw new Error(spaced.message);
    expect(JSON.parse(spaced.source).spacing).toEqual([{ name: " space-1 ", value: "6px" }]);
    // No declared themes: dark and light come from bg1, so scrim keeps black for dark.
    const themed = applyDesignSystemTokenEdit(bare, { kind: "value", section: "color", token: "scrim", theme: "light", value: "white" });
    if (!themed.ok) throw new Error(themed.message);
    expect(JSON.parse(themed.source).color.tokens[1].value).toEqual({ dark: "black", light: "white" });
  });

  it("keeps a one-line file on one line and CRLF endings as CRLF", () => {
    const minified = JSON.stringify({ radius: { tokens: [{ name: "r", value: "4px" }] } });
    const one = applyDesignSystemTokenEdit(minified, { kind: "value", section: "radius", token: "r", theme: null, value: "6px" });
    expect(one).toEqual({ ok: true, source: minified.replace("4px", "6px") });
    const crlf = source.replace(/\n/g, "\r\n");
    const edited = applyDesignSystemTokenEdit(crlf, { kind: "usage", section: "radius", token: "radius-sm", usage: "Chips." });
    if (!edited.ok) throw new Error(edited.message);
    expect(edited.source.endsWith("}\r\n")).toBe(true);
    expect(edited.source.replace(/\r\n/g, "").includes("\n")).toBe(false);
  });

  it("refuses a file that is no longer JSON", () => {
    expect(applyDesignSystemTokenEdit("{", { kind: "delete", section: "color", token: "bg1" }).ok).toBe(false);
  });
});
