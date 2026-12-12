import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { PanelHeader, type PanelHeaderProps } from "../panel-header";

describe("PanelHeader markup equivalence", () => {
  const cases: Array<{
    site: string;
    tag: string;
    original: string;
    props: PanelHeaderProps;
  }> = [
    // Every migrated header on the shared 40px geometry (P7): 12px in, a 6px
    // right inset (the browser chrome keeps 6px on both sides).
    {
      site: "design-inspector window header",
      tag: "div",
      original:
        "border-border1 bg-bg1 flex h-10 shrink-0 items-center gap-1 border-b pr-1.5 pl-3",
      props: { size: "window" },
    },
    {
      site: "design-inspector error section",
      tag: "section",
      original:
        "text-red-text border-border1 flex h-10 shrink-0 items-center gap-2 border-b pr-1.5 pl-3",
      props: { size: "panel", as: "section", className: "text-red-text" },
    },
    {
      site: "pr-status-row window row",
      tag: "div",
      original:
        "border-border1 bg-bg1 flex h-10 shrink-0 items-center gap-2 border-b pr-1.5 pl-3",
      props: { size: "window", className: "gap-2" },
    },
    ...["browser-tab native Browser", "browser-tab fallback Browser"].map(
      (site) => ({
        site,
        tag: "div",
        original:
          "border-border1 bg-bg1 flex h-10 shrink-0 items-center gap-1 border-b px-1.5",
        props: { size: "window" as const, className: "px-1.5" },
      }),
    ),
    {
      site: "files-search-sidebar search",
      tag: "div",
      original:
        "border-border1 flex h-10 shrink-0 items-center gap-2 border-b pr-1.5 pl-3",
      props: { size: "panel", className: "shrink-0" },
    },
    {
      site: "review-checks summary",
      tag: "div",
      original: "border-border1 flex h-10 shrink-0 items-center gap-2 border-b pr-1.5 pl-3",
      props: { size: "panel" },
    },
  ];

  it.each(cases)("preserves $site", ({ tag, original, props }) => {
    const markup = renderToStaticMarkup(
      createElement(PanelHeader, props, "heading"),
    );
    expect(markup).toMatch(new RegExp(`^<${tag}\\b`));
    expect(new Set(markup.match(/class="([^"]*)"/)![1]!.split(/\s+/))).toEqual(
      new Set(original.split(/\s+/)),
    );
  });

  it("drops only the divider when divider is false", () => {
    // The workspace header row (2026-11-06): its fill and the chat strip below
    // already separate the rows, so it draws no bottom border.
    const markup = renderToStaticMarkup(
      createElement(PanelHeader, { size: "window", divider: false }, "heading"),
    );
    expect(new Set(markup.match(/class="([^"]*)"/)![1]!.split(/\s+/))).toEqual(
      new Set("bg-bg1 flex h-10 shrink-0 items-center gap-1 pr-1.5 pl-3".split(" ")),
    );
    const panel = renderToStaticMarkup(
      createElement(PanelHeader, { size: "panel", divider: false }, "heading"),
    );
    expect(panel).not.toContain("border-b");
    expect(panel).not.toContain("border-border1");
  });

  it("retains the inspector header's DOM hook", () => {
    const markup = renderToStaticMarkup(
      createElement(PanelHeader, {
        size: "window",
        "data-design-style-panel-header": "",
      } as PanelHeaderProps),
    );
    expect(markup).toContain('data-design-style-panel-header=""');
  });

describe("PanelHeader tones", () => {
  it("turns the whole row accent or muted for a mode", () => {
    const accent = renderToStaticMarkup(createElement(PanelHeader, { size: "window", tone: "accent" }));
    expect(accent).toContain("bg-accent-bg");
    expect(accent).toContain("border-accent/40");
    expect(accent).not.toContain("bg-bg1");
    const muted = renderToStaticMarkup(createElement(PanelHeader, { size: "window", tone: "muted" }));
    expect(muted).toContain("bg-bg2");
    expect(muted).not.toContain("border-border1");
  });
});
});
