import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { Tabs, TabsList, TabsTrigger } from "../tabs";

describe("Tabs chrome variant", () => {
  it("renders panel tabs without a segmented-control container", () => {
    const markup = renderToStaticMarkup(
      createElement(
        Tabs,
        { defaultValue: "layers" },
        createElement(
          TabsList,
          { variant: "chrome", "aria-label": "Design panels" },
          createElement(
            TabsTrigger,
            { variant: "chrome", value: "layers" },
            "Layers",
          ),
          createElement(
            TabsTrigger,
            { variant: "chrome", value: "assets" },
            "Assets",
          ),
        ),
      ),
    );

    expect(markup).toContain("bg-transparent");
    expect(markup).toContain("data-[state=active]:bg-selected-bg");
    expect(markup).not.toContain("rounded-lg bg-bg2 p-1");
    expect(markup).not.toContain('variant="chrome"');
  });
});

describe("Tabs pill variant", () => {
  it("renders separate 28px pills whose edge stays the same and whose active pill only fills", () => {
    const markup = renderToStaticMarkup(
      createElement(
        Tabs,
        { defaultValue: "mcp" },
        createElement(
          TabsList,
          { variant: "pill", "aria-label": "Customize" },
          createElement(TabsTrigger, { variant: "pill", value: "mcp" }, "MCP servers"),
          createElement(TabsTrigger, { variant: "pill", value: "skills" }, "Skills"),
        ),
      ),
    );

    expect(markup).toContain("gap-2 bg-transparent p-0");
    expect(markup).toContain("rounded-full");
    expect(markup).toContain("h-7");
    expect(markup).toContain("border-border2");
    expect(markup).toContain("data-[state=active]:bg-selected-bg");
    expect(markup).not.toContain("data-[state=active]:border");
    expect(markup).not.toContain("bg-bg2 justify-center");
  });
});
