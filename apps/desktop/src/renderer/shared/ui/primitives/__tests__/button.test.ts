import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { cn } from "../../cn";
import { Button, buttonVariants } from "../button";

// Same merge the Button component applies to its recipe.
const classesFor = (props: Parameters<typeof buttonVariants>[0]) =>
  cn(buttonVariants(props)).split(/\s+/);

describe("Button control sizes", () => {
  it("has one standard 28px control by default, with no size aliases", () => {
    const standard = classesFor({ size: "standard" });
    expect(classesFor({})).toEqual(standard);
    // 13px text on an 18px line + 4px vertical padding + 1px border = 28px.
    expect(standard).toEqual(expect.arrayContaining(["text-xs", "leading-4.5", "py-1"]));
  });

  it("offers a real 24px compact control on the same line box", () => {
    const compact = classesFor({ size: "compact" });
    expect(compact).toEqual(expect.arrayContaining(["py-0.5", "leading-4.5"]));
    expect(compact).not.toContain("py-1");
    // Unsized icons in a compact TEXT button drop to 12px too.
    expect(compact).toContain("[&_:where(svg:not([class*='size-']))]:size-3");
    expect(compact).not.toContain("[&_:where(svg:not([class*='size-']))]:size-3.5");
  });

  it("pairs each icon square with its glyph size", () => {
    const standardIcon = classesFor({ size: "icon" });
    expect(standardIcon).toEqual(expect.arrayContaining(["size-7", "p-0"]));
    expect(standardIcon).toContain("[&_:where(svg:not([class*='size-']))]:size-3.5");

    const compactIcon = classesFor({ size: "icon-compact" });
    expect(compactIcon).toEqual(expect.arrayContaining(["size-6", "p-0"]));
    expect(compactIcon).toContain("[&_:where(svg:not([class*='size-']))]:size-3");
    expect(compactIcon).not.toContain("[&_:where(svg:not([class*='size-']))]:size-3.5");
  });

  it("hovers destructive fills by 90% opacity, never an alpha wash of the fill", () => {
    const destructive = classesFor({ variant: "destructive" }).join(" ");
    expect(destructive).toContain("hover:opacity-90");
    expect(destructive).not.toMatch(/bg-red-solid\/\d+/);
  });
});

describe("Button states", () => {
  it("opts into pointer-only press feedback without animating keyboard activation", () => {
    const base = classesFor({});
    const feedback = classesFor({ pressFeedback: true });

    expect(base).not.toContain("motion-safe:active:not-focus-visible:scale-[0.97]");
    expect(feedback).toEqual(
      expect.arrayContaining([
        "transition-[background-color,border-color,color,opacity,transform,scale]",
        "motion-safe:active:not-focus-visible:scale-[0.97]",
      ]),
    );
    expect(feedback).toContain("duration-fast");
  });

  it("draws Primary and Destructive flat, without a stock shadow", () => {
    for (const variant of ["primary", "destructive"] as const) {
      const classes = classesFor({ variant });
      expect(classes.some((cls) => /^shadow(-|$)/.test(cls)), variant).toBe(false);
    }
  });

  it("names Primary for what it is", () => {
    expect(classesFor({ variant: "primary" })).toContain("bg-primary-button-bg");
    // `default` was Primary's pre-rename name; one name per look now.
    expect(classesFor({ variant: "default" as never }).join(" ")).not.toContain("bg-primary-button-bg");
  });

  it("holds the hover look while a Ghost button's menu is open", () => {
    const ghost = classesFor({ variant: "ghost" });
    expect(ghost).toEqual(
      expect.arrayContaining(["data-[state=open]:bg-selected-bg", "data-[state=open]:text-fg1"]),
    );
  });

  it("presses Secondary and Ghost through aria-pressed as the selected fill, never an edge", () => {
    for (const variant of ["secondary", "ghost"] as const) {
      const set = classesFor({ variant });
      expect(set, variant).toEqual(
        expect.arrayContaining(["aria-pressed:bg-selected-bg", "aria-pressed:hover:bg-selected-bg"]),
      );
      expect(set.some((cls) => /^aria-pressed:(?:hover:)?(?:border|ring|shadow|outline)/.test(cls)), variant).toBe(false);
    }
  });

  it("dims aria-disabled without dropping hover, so a reason tooltip can show", () => {
    const base = classesFor({});
    expect(base).toEqual(expect.arrayContaining(["aria-disabled:opacity-50", "aria-disabled:cursor-not-allowed"]));
    expect(base.some((cls) => cls.startsWith("aria-disabled:pointer-events"))).toBe(false);
  });

  it("lets a loading spinner take the leading icon's place", () => {
    expect(classesFor({})).toContain("[&>[data-zeros-loader]+svg]:hidden");
  });

  it("disables and reports busy while loading, whatever the caller passed", () => {
    const markup = renderToStaticMarkup(
      createElement(Button, { variant: "primary", loading: true, "aria-busy": false }, "Save"),
    );
    expect(markup).toContain('disabled=""');
    expect(markup).toContain('aria-busy="true"');
    expect(markup).toMatch(/<button[^>]*><span[^>]*data-zeros-loader="stream"/);
    expect(markup).toContain("Save</button>");
  });
});

describe("Button asChild", () => {
  it("keeps opt-in press feedback on a composed link", () => {
    const html = renderToStaticMarkup(
      createElement(
        Button,
        { asChild: true, pressFeedback: true },
        createElement("a", { href: "#send" }, "Send"),
      ),
    );
    expect(html).toContain("motion-safe:active:not-focus-visible:scale-[0.97]");
  });

  // Regression: the loading slot rendered `null` beside the child, so Slot
  // received two children and threw (Design layer rows, the API key link).
  it("renders its one child as the button with the recipe classes", () => {
    const html = renderToStaticMarkup(
      createElement(
        Button,
        { asChild: true, variant: "secondary" },
        createElement("a", { href: "#console" }, "Open console"),
      ),
    );
    expect(html).toMatch(/^<a [^>]*href="#console"/);
    expect(html).toContain("rounded-md");
    expect(html).toContain("Open console");
  });
});

describe("Button inline size", () => {
  it("is a 20px item with 12/16 text and 4px corners for inline floating groups", () => {
    const inline = classesFor({ size: "inline", variant: "ghost" });
    for (const cls of ["h-5", "rounded-sm", "text-3xxs", "leading-4", "px-1.5", "py-0"]) expect(inline, cls).toContain(cls);
  });

  it("gives every filled button one hover rule: 90% opacity", () => {
    expect(classesFor({ variant: "primary" })).toContain("hover:opacity-90");
    expect(classesFor({ variant: "destructive" })).toContain("hover:opacity-90");
  });
});

describe("Button accent title trigger", () => {
  it("sets accent words in a 16/24 heading line with 16px glyphs and no resting edge or fill", () => {
    const classes = classesFor({ variant: "accent", size: "title" });
    expect(classes).toEqual(expect.arrayContaining(["text-accent-text", "bg-transparent", "text-base", "leading-6", "py-0",
      "hover:bg-bg1-hover", "data-[state=open]:bg-selected-bg", "[&_:where(svg:not([class*='size-']))]:size-4"]));
    expect(classes).not.toContain("text-xs");
    expect(classes).not.toContain("py-1");
    expect(classes.filter((name) => /^border-(?!transparent)/.test(name))).toEqual([]);
  });
});
