import { describe, expect, it } from "vitest";

import {
  DESIGN_STYLE_FIELD_PROPERTIES,
  designAdvancedPropertyName,
  designAdvancedStyleRows,
} from "../design-style-advanced";

describe("More styles rows", () => {
  it("lists authored declarations no dedicated control shows, as written", () => {
    const rows = designAdvancedStyleRows({
      authoredStyleProperties: [
        "background-color",
        "cursor",
        "padding",
        "z-index",
        "--card-gap",
        "margin-top",
        "--zeros-layout-origin-flow",
        "pointer-events",
        "margin",
        "box-sizing-reset-only",
        "--tw-leading",
        "user-select",
        "clip-path",
        "-webkit-font-smoothing",
      ],
      baseStyleProperties: ["box-sizing-reset-only"],
      authoredStyles: {
        "background-color": { origin: "source", sourceId: "app", value: "var(--bg2)" },
        cursor: { origin: "source", sourceId: "app", value: "pointer" },
        "z-index": { origin: "inline", value: "var(--z-panel)", tokens: [{ name: "--z-panel", value: "40" }] },
        "--card-gap": { origin: "linked", file: "tokens.css", value: "12px" },
        // Imported preflight reaches every element; it is not this layer's design.
        margin: { origin: "source", sourceId: "app", selector: "*, ::before, ::after", scope: "base", value: "0" },
        "--tw-leading": { origin: "source", sourceId: "app", selector: ".leading-4", scope: "element", value: "1rem" },
        "user-select": { origin: "source", sourceId: "app", selector: ".select-none", scope: "element", value: "none" },
      },
      styles: {
        cursor: "pointer",
        zIndex: "40",
        marginTop: "8px",
        pointerEvents: "none",
        clipPath: "circle(50%)",
        webkitFontSmoothing: "antialiased",
      },
    });
    expect(rows).toEqual([
      // Stacking order (z-index) and a non-zero Margin have their own controls.
      { property: "cursor", value: "pointer", authored: { origin: "source", sourceId: "app", value: "pointer" } },
      { property: "--card-gap", value: "12px", authored: { origin: "linked", file: "tokens.css", value: "12px" } },
      // Provenance is optional evidence: an unresolved winner shows computed.
      { property: "pointer-events", value: "none" },
      {
        property: "user-select",
        value: "none",
        authored: { origin: "source", sourceId: "app", selector: ".select-none", scope: "element", value: "none" },
      },
      // No Style control covers clip-path; font smoothing is in Type settings.
      { property: "clip-path", value: "circle(50%)" },
    ]);
  });

  it("keeps covered shorthands with their sections and runtime markers out", () => {
    for (const property of ["border", "flex", "font", "background", "transition", "inset",
      "z-index", "-webkit-font-smoothing"])
      expect(DESIGN_STYLE_FIELD_PROPERTIES.has(property)).toBe(true);
    expect(DESIGN_STYLE_FIELD_PROPERTIES.has("clip-path")).toBe(false);
  });

  it("also lists what a control can't show, once the panel has no code", () => {
    const listed = (styles: Record<string, string>, written: Record<string, string>, layer: object = {}) => {
      const details = {
        ...layer,
        authoredStyleProperties: Object.keys(written),
        authoredStyles: Object.fromEntries(Object.entries(written).map(([name, value]) => [name, { origin: "inline" as const, value }])),
        styles,
      };
      expect(designAdvancedStyleRows(details)).toEqual([]);
      return designAdvancedStyleRows(details, true).map((row) => `${row.property}: ${row.value}`);
    };
    expect(listed({ width: "300px", height: "20px" }, { width: "calc(100% - 48px)", height: "20px" })).toEqual(["width: calc(100% - 48px)"]);
    expect(listed({ position: "sticky", top: "0px" }, { position: "sticky", top: "0px" })).toEqual(["position: sticky", "top: 0px"]);
    expect(listed({ position: "relative" }, { position: "relative" })).toEqual(["position: relative"]);
    const inFrame = { layout: { parentId: "home", parentDisplay: "block" } };
    expect(listed({ position: "sticky", top: "0px" }, { position: "sticky", top: "0px" }, inFrame)).toEqual(["position: sticky", "top: 0px"]);
    expect(listed({ position: "absolute", top: "4px", left: "50%" }, { position: "absolute", top: "4px", left: "50%", "z-index": "2" }, inFrame)).toEqual(["left: 50%"]);
    expect(listed({ display: "inline-block" }, { display: "inline-block" })).toEqual(["display: inline-block"]);
    expect(listed({ display: "flex", alignSelf: "center" }, { display: "flex", "align-self": "center" })).toEqual(["align-self: center"]);
    expect(listed({ alignSelf: "stretch" }, { "align-self": "stretch" })).toEqual([]);
    // Each kind of layer has its own controls.
    const button = { padding: "16px 24px", "border-radius": "999px", "background-image": "linear-gradient(red, blue)", color: "red" };
    const look = { backgroundImage: "linear-gradient(red, blue)", display: "block" };
    expect(listed(look, button, { tag: "button", text: "Save", textEditable: true })).toEqual([
      "padding: 16px 24px", "border-radius: 999px", "background-image: linear-gradient(red, blue)"]);
    expect(listed({ ...look, display: "flex" }, button, { tag: "div" })).toEqual([]);
    expect(listed({ display: "flex", rowGap: "4px", columnGap: "9px" }, { gap: "4px 9px", "white-space": "nowrap" })).toEqual(["gap: 4px 9px", "white-space: nowrap"]);
    // Spread evenly, a gap is only the least there is, and no control says it.
    const spread = { display: "flex", justifyContent: "space-between", rowGap: "16px", columnGap: "16px" };
    expect(listed(spread, { "justify-content": "space-between", gap: "16px" })).toEqual(["gap: 16px"]);
    expect(listed({ ...spread, flexWrap: "wrap" }, { "column-gap": "16px", "row-gap": "16px" })).toEqual(["column-gap: 16px"]);
    expect(listed({ ...spread, flexDirection: "column" }, { "row-gap": "16px" })).toEqual(["row-gap: 16px"]);
    expect(listed({ ...spread, justifyContent: "center" }, { gap: "16px" })).toEqual([]);
    expect(listed({ display: "grid" }, { gap: "4px", "grid-template-columns": "1fr 2fr" })).toEqual(["grid-template-columns: 1fr 2fr"]);
    expect(listed({ display: "grid" }, { "grid-template-columns": "repeat(3, minmax(0, 1fr))" })).toEqual([]);
    expect(listed({ overflowX: "auto", overflowY: "auto" }, { overflow: "auto" })).toEqual(["overflow: auto"]);
    expect(listed({ overflowX: "hidden", overflowY: "hidden" }, { overflow: "hidden" })).toEqual([]);
    expect(listed({}, { "object-fit": "cover" }, { tag: "div" })).toEqual(["object-fit: cover"]);
    expect(listed({}, { "object-fit": "cover" }, { tag: "img" })).toEqual([]);
    const words = { tag: "p", text: "Plans", textEditable: true };
    expect(listed({ textDecoration: "underline wavy", fontStyle: "italic" }, { "text-decoration": "underline wavy", "font-style": "italic" }, words)).toEqual(["text-decoration: underline wavy"]);
    expect(listed({ textDecoration: "underline line-through", verticalAlign: "4px" }, { "text-decoration": "underline line-through", "vertical-align": "4px" }, words)).toEqual(["vertical-align: 4px"]);
  });

  it("counts a rule this frame wrote for a tag as design, not as a reset", () => {
    const rows = (origin: "frame" | "source", selector: string) => designAdvancedStyleRows({
      authoredStyleProperties: ["cursor", "margin"], baseStyleProperties: ["cursor", "margin"], styles: {},
      authoredStyles: { cursor: { origin, selector, scope: "base", value: "help" }, margin: { origin, selector, scope: "base", value: "0" } },
    }, true).map(({ property }) => property);
    expect(rows("frame", "section")).toEqual(["cursor"]);
    expect(rows("frame", "*, ::before")).toEqual([]);
    expect(rows("source", "section")).toEqual([]);
  });

  it("leaves Fill and a fixed size to the size control, and lists any other flex", () => {
    const flex = (grow: string, shrink: string, basis: string, names = ["flex-grow", "flex-shrink", "flex-basis"]) => designAdvancedStyleRows({
      authoredStyleProperties: names, styles: { flexGrow: grow, flexShrink: shrink, flexBasis: basis },
    }, true).map(({ property }) => property);
    expect(flex("1", "1", "0px")).toEqual([]);
    expect(flex("1", "1", "0%", ["flex"])).toEqual([]);
    expect(flex("0", "0", "auto")).toEqual([]);
    expect(flex("0", "0", "auto", ["flex-shrink"])).toEqual(["flex-shrink"]);
    expect(flex("2", "1", "0px")).toEqual(["flex-grow", "flex-shrink", "flex-basis"]);
  });

  it("lists an authored animation, which no Style section shows", () => {
    const rows = designAdvancedStyleRows({
      authoredStyleProperties: ["animation-name", "animation-duration"],
      styles: { animationName: "wash", animationDuration: "18s" },
    });
    expect(rows.map((row) => row.property)).toEqual(["animation-name", "animation-duration"]);
  });

  it("lists an animation this directory wrote on a type selector, not an imported reset's", () => {
    const own = designAdvancedStyleRows({
      authoredStyleProperties: ["animation", "color"],
      baseStyleProperties: ["animation", "color"],
      authoredStyles: {
        animation: { origin: "frame", selector: "main", scope: "base", value: "wash 18s linear infinite" },
        color: { origin: "frame", selector: "main", scope: "base", value: "red" },
      },
      styles: {},
    });
    expect(own.map((row) => [row.property, row.value])).toEqual([["animation", "wash 18s linear infinite"]]);
    const imported = designAdvancedStyleRows({
      authoredStyleProperties: ["animation-name"],
      baseStyleProperties: ["animation-name"],
      authoredStyles: { "animation-name": { origin: "source", sourceId: "app", selector: "*", scope: "base", value: "none" } },
      styles: { animationName: "none" },
    });
    expect(imported).toEqual([]);
  });

  it("lists a zero margin, which Layout's Margin group does not show", () => {
    const zero = designAdvancedStyleRows({
      authoredStyleProperties: ["margin-top"],
      authoredStyles: { "margin-top": { origin: "source", sourceId: "app", selector: "[data-oid]", scope: "element", value: "0" } },
      styles: { marginTop: "0px" },
    });
    expect(zero.map((row) => row.property)).toEqual(["margin-top"]);
    const shown = designAdvancedStyleRows({ authoredStyleProperties: ["margin-top"], styles: { marginTop: "8px" } });
    expect(shown).toEqual([]);
    expect(designAdvancedStyleRows({ authoredStyleProperties: undefined, styles: {} })).toEqual([]);
  });

  it("accepts property names a person types, including custom properties", () => {
    expect(designAdvancedPropertyName("  Cursor ")).toBe("cursor");
    expect(designAdvancedPropertyName("--Brand-Gap")).toBe("--Brand-Gap");
    expect(designAdvancedPropertyName("-webkit-line-clamp")).toBe("-webkit-line-clamp");
    expect(designAdvancedPropertyName("color: red")).toBeNull();
    expect(designAdvancedPropertyName("")).toBeNull();
    expect(designAdvancedPropertyName("zIndex")).toBe("z-index");
    expect(designAdvancedPropertyName("Z-Index")).toBe("z-index");
    expect(designAdvancedPropertyName("WebkitLineClamp")).toBe("-webkit-line-clamp");
  });
});

describe("More styles presentation", () => {
  it("shows every uncovered declaration, removal only for inline values, and never the classes", async () => {
    const React = await import("react");
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { DesignAdvancedStyleSection } = await import("../design-advanced-style-section");
    const details = {
      sourceVersion: "a".repeat(24),
      oid: "card",
      tag: "div",
      name: "Card",
      text: null,
      selector: '[data-oid="card"]',
      visible: true,
      breadcrumb: [],
      rect: { x: 0, y: 0, width: 10, height: 10 },
      classes: "card  card--raised",
      authoredStyleProperties: ["cursor", "user-select", "padding"],
      authoredStyles: {
        cursor: { origin: "source" as const, sourceId: "app", value: "pointer" },
        "user-select": { origin: "inline" as const, value: "none" },
      },
      styles: { cursor: "pointer", userSelect: "none", padding: "8px" },
    };
    const markup = renderToStaticMarkup(
      React.createElement(DesignAdvancedStyleSection, {
        details,
        renderField: (_label: string, property: string, value: string) =>
          React.createElement("output", { "data-field": property }, value),
        onCommit: () => {},
      }),
    );
    expect(markup).toContain(">More styles</h3>");
    expect(markup).toContain('aria-label="Add style"');
    // The markup owns its classes; More styles lists declarations only.
    expect(markup).not.toContain("data-design-advanced-classes");
    expect(markup).not.toContain("card--raised");
    expect(markup).not.toContain("font-mono");
    expect(markup).toContain('<output data-field="cursor">pointer</output>');
    expect(markup).toContain('<output data-field="user-select">none</output>');
    expect(markup).not.toContain('data-field="padding"');
    expect(markup).toContain('aria-label="Remove user-select"');
    expect(markup).not.toContain('aria-label="Remove cursor"');
  });
});
