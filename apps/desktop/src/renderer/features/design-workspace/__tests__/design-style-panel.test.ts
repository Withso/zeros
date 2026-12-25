import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { TooltipProvider } from "../../../shared/ui/primitives";
import { DesignPanelAddRow, DesignPanelRare, DesignPanelSwitch } from "../design-style-panel";
import { designTextCutStyles } from "../design-typography-editor";

const draw = (element: React.ReactElement) => renderToStaticMarkup(createElement(TooltipProvider, null, element));

describe("the full panel", () => {
  it("keeps the place of a property a layer doesn't have, with a plus that names it", () => {
    const row = draw(createElement(DesignPanelAddRow, { label: "Drop shadow", onAdd: () => {} }));
    expect(row).toContain('data-design-card-row="Drop shadow"');
    expect(row).toContain('aria-label="Add drop shadow"');
  });

  it("says so where layers differ in a switch", () => {
    const at = (mixed: boolean) => draw(createElement(DesignPanelSwitch, { label: "Wrap", checked: true, mixed, onChange: () => {} }));
    expect(at(false)).toContain('aria-checked="true"');
    expect(at(true)).toContain('aria-checked="false"');
    expect(at(true)).toContain("Mixed");
  });

  it("starts with what is seldom used folded", () => {
    const rare = draw(createElement(DesignPanelRare, { of: "Text", children: createElement("i") }));
    expect(rare).toContain('aria-expanded="false"');
    expect(rare).not.toContain("<i>");
  });
});

describe("a text cut with “…”", () => {
  const read = (styles: Record<string, string>) => (property: string) => styles[property] ?? "";
  it("needs three styles", () => {
    expect(designTextCutStyles(true, read({}))).toEqual({ "text-overflow": "ellipsis", overflow: "hidden", "white-space": "nowrap" });
  });
  it("gives back only what the cut needed", () => {
    expect(designTextCutStyles(false, read({ overflow: "hidden", "white-space": "nowrap" }))).toEqual({ "text-overflow": "clip", overflow: null, "white-space": null });
    expect(designTextCutStyles(false, read({ overflow: "auto", "white-space": "pre" }))).toEqual({ "text-overflow": "clip" });
  });
});
