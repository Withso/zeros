import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, expectTypeOf, it } from "vitest";

import { IconButton, type IconButtonProps } from "../icon-button";

function classes(markup: string) {
  const attribute = markup.match(/class="([^"]*)"/)![1]!.replaceAll("&amp;", "&");
  return new Set(attribute.split(/\s+/));
}

function render(props: Omit<IconButtonProps, "label">) {
  return renderToStaticMarkup(
    createElement(IconButton, { ...props, label: "Action" }, "icon"),
  );
}

describe("IconButton sizes", () => {
  it.each([
    ["inline", "size-5", "rounded-sm", "[&_svg]:size-3"],
    ["compact", "size-6", "rounded-md", "[&_svg]:size-3"],
    ["dense", "size-6", "rounded-md", "[&_svg]:size-3.5"],
    ["standard", "size-7", "rounded-md", "[&_svg]:size-3.5"],
  ] as const)("draws %s at %s with its own glyph size", (size, box, radius, glyph) => {
    const set = classes(render({ size }));
    for (const cls of [box, radius, glyph]) expect(set, cls).toContain(cls);
  });

  it("defaults to the inline 20px action", () => {
    expect(classes(render({}))).toContain("size-5");
  });
});

describe("IconButton states", () => {
  it("opts into reduced-motion-aware, keyboard-safe press feedback", () => {
    const base = classes(render({}));
    const feedback = classes(render({ pressFeedback: true }));

    expect(base).not.toContain("motion-safe:active:not-focus-visible:scale-[0.97]");
    expect(feedback).toContain("motion-safe:active:not-focus-visible:scale-[0.97]");
    expect(feedback).toContain("duration-fast");
  });

  it("uses one hover on every surface and every size", () => {
    for (const size of ["inline", "compact", "dense", "standard"] as const) {
      const set = classes(render({ size }));
      expect(set, size).toContain("hover:bg-selected-bg");
      expect(set, size).toContain("hover:text-fg1");
      expect([...set].some((cls) => cls.startsWith("hover:bg-bg2-hover")), size).toBe(false);
    }
  });

  it("shows the accent keyboard border at every size, including inline", () => {
    for (const size of ["inline", "compact", "dense", "standard"] as const) {
      const set = classes(render({ size }));
      expect(set, size).toContain("focus-visible:border-accent");
      expect(set, size).not.toContain("focus-visible:ring-[3px]");
    }
  });

  it("presses as the selected fill with no edge, held under the pointer", () => {
    const toggle = classes(render({}));
    expect(toggle).toContain("aria-pressed:bg-selected-bg");
    expect(toggle).toContain("aria-pressed:hover:bg-selected-bg");
    expect(toggle).toContain("aria-pressed:text-fg1");
    expect([...toggle].some((cls) => /^aria-pressed:(?:hover:)?(?:border|ring|shadow|outline)/.test(cls))).toBe(false);
  });

  it("presses a toolbar's active tool in the selection blue", () => {
    const tool = classes(render({ pressedTone: "tool" }));
    expect(tool).toContain("aria-pressed:bg-(--design-selection-label-bg)");
    expect(tool).toContain("aria-pressed:text-(--design-selection-label-fg)");
    expect(tool).not.toContain("aria-pressed:bg-selected-bg");
  });

  it("presses quietly as the emphasised glyph with no fill, keeping its hover", () => {
    const quiet = classes(render({ pressedTone: "quiet" }));
    expect(quiet).toContain("aria-pressed:text-fg1");
    expect(quiet).toContain("hover:bg-selected-bg");
    expect([...quiet].some((cls) => /^aria-pressed:(?:hover:)?(?:bg|border|ring|shadow|outline)/.test(cls))).toBe(false);
  });

  it("holds the hover look while its menu is open", () => {
    expect(classes(render({}))).toContain("data-[state=open]:bg-selected-bg");
  });

  it("dims aria-disabled without dropping hover", () => {
    const set = classes(render({}));
    expect(set).toContain("aria-disabled:opacity-50");
    expect(set).toContain("aria-disabled:cursor-not-allowed");
  });
});

describe("IconButton semantics", () => {
  it("is a button with its accessible name and a default type", () => {
    const markup = render({});
    expect(markup).toMatch(/^<button\b/);
    expect(markup).toContain('type="button"');
    expect(markup).toContain('aria-label="Action"');
  });

  it("preserves a link's native semantics and attributes", () => {
    const markup = renderToStaticMarkup(
      createElement(
        IconButton,
        { asChild: true, label: "Open logs", className: "flex shrink-0" },
        createElement("a", { href: "/logs", target: "_blank", rel: "noreferrer" }, "icon"),
      ),
    );
    expect(markup).toMatch(/^<a\b/);
    expect(markup).toContain('href="/logs"');
    expect(markup).toContain('target="_blank"');
    expect(markup).toContain('rel="noreferrer"');
    expect(markup).toContain('aria-label="Open logs"');
    expect(markup).not.toContain('type="button"');
  });

  it("forwards caller state, focus hooks, and explicit button type", () => {
    const markup = renderToStaticMarkup(
      createElement(IconButton, {
        label: "Save",
        type: "submit",
        disabled: true,
        "aria-expanded": true,
        "aria-controls": "actions",
        "data-state": "open",
        tabIndex: -1,
      } as IconButtonProps),
    );
    for (const attribute of [
      'type="submit"',
      'disabled=""',
      'aria-expanded="true"',
      'aria-controls="actions"',
      'data-state="open"',
      'tabindex="-1"',
    ])
      expect(markup).toContain(attribute);
    expectTypeOf<IconButtonProps>()
      .toHaveProperty("label")
      .toEqualTypeOf<string>();
  });

  it("takes its name only from label, so wrappers cannot pass an aria-label it would replace", () => {
    // JSX accepts any undeclared dashed attribute, so without this an
    // aria-label reaching IconButton through a wrapper's props typechecks and
    // is silently renamed to the wrapper's default label.
    expectTypeOf<IconButtonProps["aria-label"]>().toEqualTypeOf<undefined>();
  });

describe("IconButton accent tone", () => {
  it("draws accent words and the accent hover on an accent row", () => {
    const set = classes(render({ tone: "accent" }));
    for (const cls of ["text-accent-on-bg", "hover:bg-accent-bg-hover", "hover:text-accent-on-bg"]) {
      expect(set, cls).toContain(cls);
    }
    expect(set).not.toContain("text-fg2");
    expect(set).not.toContain("hover:bg-selected-bg");
  });

  it("fills a pressed tool with the accent button on an accent row", () => {
    const set = classes(render({ tone: "accent", "aria-pressed": true }));
    for (const cls of [
      "aria-pressed:bg-accent-button-bg",
      "aria-pressed:text-accent-fg",
      "aria-pressed:hover:bg-accent-button-hover",
    ]) {
      expect(set, cls).toContain(cls);
    }
    expect(set).not.toContain("aria-pressed:bg-selected-bg");
  });
});
});
