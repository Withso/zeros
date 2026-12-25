import { describe, expect, it } from "vitest";

import {
  clampDesignStyleFieldValue,
  designStyleUnitOptions,
  designStylePropertyAffectsLayout,
  designStyleFieldValue,
  isDesignRuntimeStylePropertyAuthored,
  normalizeDesignStyleFieldInput,
  parseDesignStyleNumericParts,
  replaceDesignStyleNumericUnit,
  resolveDesignNumericExpression,
  designScrubStep,
  designStyleCommitCoalesceKey,
  scrubDesignNumericValue,
  scrubDesignSteppedValue,
  snapDesignNumberToStep,
  parseDesignCssDeclarations,
  readDesignComputedStyle,
  serializeDesignCssDeclarations,
  withDesignPositionContext,
} from "../design-style-values";
import { designPortableIdSchema } from "@zeros/design-core";

describe("design style values", () => {
  it("reads kebab-case properties from the runtime's camel-case snapshot", () => {
    expect(
      readDesignComputedStyle(
        { backgroundColor: "rgb(1, 2, 3)", "--Accent": "red" }, // check:ui ignore-line (CSSOM fixture)
        "background-color",
      ),
    ).toBe("rgb(1, 2, 3)"); // check:ui ignore-line (CSSOM fixture)
    expect(readDesignComputedStyle({ "--Accent": "red" }, "--Accent")).toBe(
      "red",
    );
  });

  it("matches authored runtime keys to kebab-case inspector properties", () => {
    expect(
      isDesignRuntimeStylePropertyAuthored(
        ["marginRight", "backgroundColor"],
        "margin-right",
      ),
    ).toBe(true);
    expect(
      isDesignRuntimeStylePropertyAuthored(["marginRight"], "margin-left"),
    ).toBe(false);
  });

  it("expands authored shorthands and logical declarations into inspector fields", () => {
    expect(
      isDesignRuntimeStylePropertyAuthored(["padding"], "padding-top"),
    ).toBe(true);
    expect(
      isDesignRuntimeStylePropertyAuthored(["margin"], "margin-left"),
    ).toBe(true);
    expect(
      isDesignRuntimeStylePropertyAuthored(["padding-inline"], "padding-right"),
    ).toBe(true);
    expect(
      isDesignRuntimeStylePropertyAuthored(["border"], "border-width"),
    ).toBe(true);
    for (const corner of ["top-left", "top-right", "bottom-right", "bottom-left"]) {
      expect(
        isDesignRuntimeStylePropertyAuthored(["border-radius"], `border-${corner}-radius`),
      ).toBe(true);
    }
    expect(isDesignRuntimeStylePropertyAuthored(["all"], "margin-bottom")).toBe(
      true,
    );
    for (const [authored, inspected] of [
      ["inset", "left"],
      ["background", "background-image"],
      ["font", "line-height"],
      ["flex", "flex-basis"],
      ["gap", "row-gap"],
      ["place-items", "justify-items"],
      ["transition", "transition-duration"],
      ["animation", "animation-name"],
      ["border-top-width", "border-width"],
    ] as const) {
      expect(
        isDesignRuntimeStylePropertyAuthored([authored], inspected),
        `${authored} should affect ${inspected}`,
      ).toBe(true);
    }
    expect(
      isDesignRuntimeStylePropertyAuthored(["background"], "mix-blend-mode"),
    ).toBe(false);
    expect(
      isDesignRuntimeStylePropertyAuthored(["font"], "letter-spacing"),
    ).toBe(false);
    expect(isDesignRuntimeStylePropertyAuthored(["all"], "direction")).toBe(
      false,
    );
    expect(
      isDesignRuntimeStylePropertyAuthored(["all"], "--component-accent"),
    ).toBe(false);
  });

  it("shows only authored values and leaves untouched fields neutral", () => {
    expect(
      designStyleFieldValue(["margin-right"], "margin-right", "50px"),
    ).toBe("50px");
    expect(designStyleFieldValue(["padding"], "padding-top", "10px")).toBe(
      "10px",
    );
    expect(designStyleFieldValue([], "padding-left", "0px")).toBe("");
    expect(designStyleFieldValue(undefined, "z-index", "auto")).toBe("");
    expect(designStyleFieldValue(undefined, "padding-top", "10px")).toBe(
      "10px",
    );
    expect(designStyleFieldValue(undefined, "margin-right", "0px")).toBe("");
  });

  it("parses a bounded declaration paste without splitting functions", () => {
    expect(
      parseDesignCssDeclarations(`
        color: color-mix(in srgb, var(--accent) 80%, white);
        transform: translate(12px, 4px) scale(1.05);
        background-image: linear-gradient(90deg, red 0%, blue 100%);
      `),
    ).toEqual({
      color: "color-mix(in srgb, var(--accent) 80%, white)",
      transform: "translate(12px, 4px) scale(1.05)",
      "background-image": "linear-gradient(90deg, red 0%, blue 100%)",
    });
  });

  it("round-trips declarations and rejects nested rules", () => {
    const declarations = { color: "red", "padding-inline": "8px 12px" };
    expect(
      parseDesignCssDeclarations(serializeDesignCssDeclarations(declarations)),
    ).toEqual(declarations);
    expect(() =>
      parseDesignCssDeclarations("color:red; &:hover { color: blue; }"),
    ).toThrow("Nested CSS");
  });

  it("scrubs numeric CSS values while preserving units", () => {
    expect(scrubDesignNumericValue("12px", 3.5)).toBe("15.5px");
    expect(scrubDesignNumericValue("0.75", -0.25)).toBe("0.5");
    expect(scrubDesignNumericValue("auto", 10)).toBeNull();
  });

  it("separates simple numeric values from their editable CSS units", () => {
    expect(parseDesignStyleNumericParts("32px")).toEqual({
      number: 32,
      text: "32",
      unit: "px",
    });
    expect(parseDesignStyleNumericParts(".5REM")).toEqual({
      number: 0.5,
      text: "0.5",
      unit: "rem",
    });
    expect(parseDesignStyleNumericParts("calc(100% - 8px)")).toBeNull();
    expect(parseDesignStyleNumericParts("auto")).toBeNull();
  });

  it("offers property-aware unit changes without corrupting complex CSS", () => {
    expect(designStyleUnitOptions("width")).toEqual([
      "px",
      "%",
      "em",
      "rem",
      "vw",
      "vh",
    ]);
    expect(designStyleUnitOptions("grid-auto-columns")).toContain("fr");
    expect(designStyleUnitOptions("border-width")).not.toContain("%");
    expect(designStyleUnitOptions("transition-duration")).toEqual(["ms", "s"]);
    expect(designStyleUnitOptions("opacity")).toEqual([]);
    expect(replaceDesignStyleNumericUnit("32px", "%")).toBe("32%");
    expect(replaceDesignStyleNumericUnit("0", "px")).toBe("0px");
    expect(replaceDesignStyleNumericUnit("auto", "%")).toBeNull();
  });

  it("resolves field equations against the focused baseline", () => {
    expect(resolveDesignNumericExpression("+10", "24px")).toBe("34px");
    expect(resolveDesignNumericExpression("-5", "24px")).toBe("-5px");
    expect(resolveDesignNumericExpression("x-5", "24px")).toBe("19px");
    expect(resolveDesignNumericExpression("*2", "24px")).toBe("48px");
    expect(resolveDesignNumericExpression("(x / 2) + 6", "24px")).toBe("18px");
    expect(resolveDesignNumericExpression("18px", "24px")).toBe("18px");
  });

  it("keeps a typed negative for the field to refuse, and settles a scrub on zero", () => {
    // A typed negative is refused with a message (designStyleFieldRefusal);
    // the engine writes declarations verbatim, so it must never be saved.
    for (const property of [
      "padding-top",
      "padding-left",
      "row-gap",
      "column-gap",
      "gap",
      "width",
      "min-height",
      "border-top-width",
      "border-radius",
      "font-size",
      "flex-grow",
      "transition-duration",
    ])
      expect(normalizeDesignStyleFieldInput(property, "-10", "8px")).toMatch(
        /^-10(px|ms)?$/,
      );
    expect(normalizeDesignStyleFieldInput("padding-top", "x-30", "20px")).toBe(
      "-10px",
    );
    expect(normalizeDesignStyleFieldInput("width", "-4%", "50%")).toBe("-4%");
    // Negative values stay meaningful where CSS allows them.
    for (const property of [
      "margin-top",
      "left",
      "letter-spacing",
      "outline-offset",
      "text-indent",
      "transition-delay",
      "z-index",
      "rotate",
    ])
      expect(
        normalizeDesignStyleFieldInput(property, "-10", "0px"),
      ).toMatch(/^-10/);
    // A scrub or arrow key stops at zero instead.
    expect(clampDesignStyleFieldValue("padding-left", "-3px")).toBe("0px");
    expect(clampDesignStyleFieldValue("margin-left", "-3px")).toBe("-3px");
    expect(clampDesignStyleFieldValue("gap", "12px 8px")).toBe("12px 8px");
    // Each numeric component of a shorthand settles on zero on its own.
    expect(clampDesignStyleFieldValue("border-radius", "-5px 10px")).toBe(
      "0px 10px",
    );
    expect(
      clampDesignStyleFieldValue("border-radius", "4px -2px / -1px 3px"),
    ).toBe("4px 0px / 0px 3px");
    expect(clampDesignStyleFieldValue("border-radius", "-5px/10px")).toBe(
      "0px / 10px",
    );
    expect(clampDesignStyleFieldValue("border-radius", "5px/10px")).toBe(
      "5px/10px",
    );
    expect(normalizeDesignStyleFieldInput("padding", "-4px 8px", "0px")).toBe(
      "-4px 8px",
    );
    // Anything that is not plain numbers is left for CSS to judge.
    expect(
      clampDesignStyleFieldValue("width", "calc(100% - 20px)"),
    ).toBe("calc(100% - 20px)");
    expect(clampDesignStyleFieldValue("padding", "-4px auto")).toBe(
      "-4px auto",
    );
    expect(clampDesignStyleFieldValue("margin", "-4px 8px")).toBe("-4px 8px");
  });

  it("normalizes design-tool numeric input with property-aware CSS units", () => {
    expect(normalizeDesignStyleFieldInput("width", "320", "240px")).toBe(
      "320px",
    );
    expect(normalizeDesignStyleFieldInput("width", "+16", "240px")).toBe(
      "256px",
    );
    expect(
      normalizeDesignStyleFieldInput("transition-duration", "180", "0s"),
    ).toBe("180ms");
    expect(normalizeDesignStyleFieldInput("opacity", "0.5", "1")).toBe("0.5");
    expect(normalizeDesignStyleFieldInput("outline-offset", "-2", "0px")).toBe(
      "-2px",
    );
    expect(normalizeDesignStyleFieldInput("text-indent", "+8", "16px")).toBe(
      "24px",
    );
    expect(
      normalizeDesignStyleFieldInput(
        "grid-template-columns",
        "1fr minmax(0, 2fr)",
        "none",
      ),
    ).toBe("1fr minmax(0, 2fr)");
  });

  it("classifies every geometry-producing property for live canvas readback", () => {
    for (const property of [
      "width",
      "padding-left",
      "gap",
      "font-size",
      "font-style",
      "word-break",
      "writing-mode",
      "grid-template-columns",
      "grid-column",
      "float",
      "transform",
    ]) {
      expect(designStylePropertyAffectsLayout(property), property).toBe(true);
    }
    expect(designStylePropertyAffectsLayout("background-color")).toBe(false);
    expect(designStylePropertyAffectsLayout("opacity")).toBe(false);
  });

  it("makes authored offsets effective for statically positioned elements", () => {
    expect(withDesignPositionContext({ left: "12px" }, "static")).toEqual({
      position: "relative",
      left: "12px",
    });
    expect(withDesignPositionContext({ top: null }, "static")).toEqual({
      position: "relative",
      top: null,
    });
    expect(withDesignPositionContext({ width: "12px" }, "static")).toEqual({
      width: "12px",
    });
    expect(withDesignPositionContext({ left: "12px" }, "absolute")).toEqual({
      left: "12px",
    });
    expect(
      withDesignPositionContext({ position: "fixed", left: "12px" }, "static"),
    ).toEqual({ position: "fixed", left: "12px" });
  });
});

describe("scrubbing lands on the field's step", () => {
  it("moves ordinary values in whole numbers and offers no finer step", () => {
    expect(designScrubStep("width", "px")).toEqual({ step: 1, fine: null });
    expect(designScrubStep("opacity", "")).toEqual({ step: 1, fine: null });
    expect(designScrubStep(undefined, "px")).toEqual({ step: 1, fine: null });
    expect(designScrubStep("width", "%")).toEqual({ step: 1, fine: null });
    expect(designScrubStep("padding-top", "rem")).toEqual({ step: 0.1, fine: 0.01 });
    expect(designScrubStep("font-size", "em")).toEqual({ step: 0.1, fine: 0.01 });
    expect(scrubDesignSteppedValue("5.5rem", 0.1, 0.1)).toBe("5.6rem");
    expect(designScrubStep("border-radius", "rem", true)).toEqual({ step: 0.1, fine: 0.01 });
    expect(designScrubStep("border-radius", "px", true)).toEqual({ step: 1, fine: null });
  });

  it("keeps decimals for line height and letter spacing only", () => {
    expect(designScrubStep("line-height", "px")).toEqual({ step: 1, fine: 0.1 });
    expect(designScrubStep("line-height", "")).toEqual({ step: 0.1, fine: 0.01 });
    expect(designScrubStep("letter-spacing", "px")).toEqual({ step: 1, fine: 0.1 });
    expect(designScrubStep("letter-spacing", "em")).toEqual({ step: 0.01, fine: 0.001 });
  });

  it("snaps a fractional pointer distance and a fractional start to the step", () => {
    // A zoomed window reports fractional pointer positions; a computed size
    // such as 19.25px is a fractional start. Neither may leak into the value.
    expect(scrubDesignSteppedValue("12px", 3.4, 1)).toBe("15px");
    expect(scrubDesignSteppedValue("12px", 3.5, 1)).toBe("16px");
    expect(scrubDesignSteppedValue("19.25px", 3, 1)).toBe("22px");
    expect(scrubDesignSteppedValue("19.25px", -0.2, 1)).toBe("19px");
    expect(scrubDesignSteppedValue("-0px", 0.2, 1)).toBe("0px");
  });

  it("snaps finer steps without floating point noise", () => {
    expect(scrubDesignSteppedValue("1.35", 0.1, 0.1)).toBe("1.5");
    expect(scrubDesignSteppedValue("-0.01em", 0.03, 0.01)).toBe("0.02em");
    expect(scrubDesignSteppedValue("0.3", 0.3, 0.1)).toBe("0.6");
    expect(scrubDesignSteppedValue("auto", 10, 1)).toBeNull();
  });

  it("snaps an effect's number the same way, half pixels included", () => {
    // An effect field moves half a step per pointer pixel before snapping.
    expect(snapDesignNumberToStep(4.5, 1)).toBe(5);
    expect(snapDesignNumberToStep(-0.4, 1)).toBe(0);
    expect(Object.is(snapDesignNumberToStep(-0.4, 1), -0)).toBe(false);
    expect(snapDesignNumberToStep(1.02, 0.05)).toBe(1);
    expect(snapDesignNumberToStep(1.03, 0.05)).toBe(1.05);
  });
});

describe("Style commit history keys", () => {
  it("folds continuous edits and keeps Reset, a token and Detach as steps of their own", () => {
    const edit = designStyleCommitCoalesceKey(["send"], ["border-radius"]);
    expect(designStyleCommitCoalesceKey(["send"], ["border-radius"])).toBe(edit);
    for (const intent of ["reset", "token", "detach"] as const) {
      const key = designStyleCommitCoalesceKey(["send"], ["border-radius"], intent);
      expect(key, intent).not.toBe(edit);
      expect(designStyleCommitCoalesceKey(["send"], ["border-radius"], intent), intent).not.toBe(key);
    }
  });

  it("stays a valid transaction key for deeply copied layers", () => {
    const deep = (n: number) => `card-copy-${n}${".title-copy-copy".repeat(8)}-${"x".repeat(80)}`;
    const layers = [deep(1), deep(2)];
    const edit = designStyleCommitCoalesceKey(layers, ["opacity"]);
    expect(designPortableIdSchema.safeParse(edit).success).toBe(true);
    expect(designStyleCommitCoalesceKey(layers, ["opacity"])).toBe(edit);
    expect(designStyleCommitCoalesceKey([deep(1), deep(3)], ["opacity"])).not.toBe(edit);
    expect(designStyleCommitCoalesceKey(layers, ["opacity", "filter"])).not.toBe(edit);
    expect(designPortableIdSchema.safeParse(designStyleCommitCoalesceKey([deep(1).repeat(2)], ["opacity"])).success).toBe(true);
    for (const intent of ["reset", "token", "detach"] as const) {
      const key = designStyleCommitCoalesceKey(layers, ["opacity"], intent);
      expect(designPortableIdSchema.safeParse(key).success, intent).toBe(true);
      expect(key, intent).not.toBe(edit);
    }
  });
});
