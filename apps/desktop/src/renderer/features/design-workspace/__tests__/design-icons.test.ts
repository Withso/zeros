import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createElement, type ComponentType, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const internal = vi.hoisted(() => ({ on: false }));
vi.mock("../../settings/internal-features", () => ({
  useInternalFeatureActive: (feature: string) => feature === "newDesignTab" && internal.on,
}));

import { ControlIcon, type ControlIcons } from "../../../shared/ui/control-icons";
import { DesignIconSet } from "../design-icon-set";
import * as icons from "../design-icons";
import { InspectorGlyph } from "../design-inspector-kit";
import type { InspectorGlyphName } from "../design-layout-values";

const { NewDesignIconsContext: _context, DesignGlyph: _glyph, ...drawn } = icons;
const inTab = (child: ReactNode) => renderToStaticMarkup(createElement(DesignIconSet, null, child));
const draw = (Icon: unknown, props = {}) => inTab(createElement(Icon as ComponentType<object>, props));
const NEW_TAB_ONLY = new Set(["Adjust", "Agent", "Layers", "BringToFront", "SendToBack", "Duplicate", "Italic"]);

describe("the Design tab's icons", () => {
  beforeEach(() => { internal.on = false; });

  it("stay as they are without the staff switch", () => {
    for (const [name, Icon] of Object.entries(drawn)) {
      if (!NEW_TAB_ONLY.has(name)) expect(draw(Icon, { className: "size-3" }), name).toMatch(/^<svg [^>]*class="lucide [^"]*size-3"/);
    }
    expect(inTab(createElement(InspectorGlyph, { name: "gap" }))).toContain('stroke-width="1.25"');
  });

  it("all come from the new set with it, on whole pixels", () => {
    internal.on = true;
    for (const [name, Icon] of Object.entries(drawn)) {
      const svg = draw(Icon, { className: "size-3" });
      expect(svg, name).not.toContain("lucide");
      expect(svg, name).toContain('viewBox="1 1 14 14"');
      expect(svg, name).toMatch(/class="[^"]*size-3"/);
    }
    // An empty state's thin glyph is the set's large drawing, uncropped.
    expect(draw(icons.FileImage, { strokeWidth: 1.25 })).toContain('viewBox="0 0 24 24"');
  });

  it("keep our own label only where the set has none", () => {
    internal.on = true;
    const own = (["opacity", "radius", "corners", "padding-x", "padding-y", "padding-top", "padding-right", "padding-bottom", "padding-left",
      "gap", "gap-y", "rotation", "line-height", "letter-spacing", "stroke-weight", "radius-tl", "radius-tr", "radius-br", "radius-bl",
      "font-size", "text-indent", "word-spacing", "font-stretch"] satisfies InspectorGlyphName[])
      .filter((name) => inTab(createElement(InspectorGlyph, { name })).includes('stroke-width="1.25"'));
    expect(own).toEqual(["text-indent", "word-spacing", "font-stretch"]);
  });

  it("reach into the shared controls of the tab, and only there", () => {
    const names = ["check", "minus", "chevron-down", "chevron-right", "chevron-up", "search", "close", "alert"] satisfies (keyof ControlIcons)[];
    for (const name of names) {
      const mark = createElement(ControlIcon, { name, className: "size-3.5" });
      internal.on = false;
      const today = renderToStaticMarkup(mark);
      expect(inTab(mark), name).toBe(today);
      internal.on = true;
      expect(inTab(mark), name).not.toContain("lucide");
      expect(renderToStaticMarkup(mark), name).toBe(today);
    }
  });

  it("have one source", () => {
    const folder = join(__dirname, "..");
    const direct = readdirSync(folder, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".tsx") && !file.includes("__tests__") && /from "(lucide-react|@wonder-design\/icons-react)"/.test(readFileSync(join(folder, file), "utf8")));
    expect(direct).toEqual(["design-icons.tsx"]);
  });
});
