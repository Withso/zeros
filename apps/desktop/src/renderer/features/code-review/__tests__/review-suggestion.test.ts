// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ReviewMarkdown, splitReviewSuggestions } from "../review-suggestion";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("splitReviewSuggestions", () => {
  it("separates suggestion fences from the surrounding Markdown", () => {
    expect(splitReviewSuggestions("Trim it:\n\n```suggestion\n  a.trim();\n  b();\n```\nThanks")).toEqual([
      { kind: "markdown", text: "Trim it:\n" },
      { kind: "suggestion", lines: ["  a.trim();", "  b();"] },
      { kind: "markdown", text: "Thanks" },
    ]);
  });

  it("keeps an empty suggestion, which deletes the lines", () => {
    expect(splitReviewSuggestions("```suggestion\n```")).toEqual([{ kind: "suggestion", lines: [] }]);
  });

  it("closes only on a fence at least as long and of the same character", () => {
    expect(splitReviewSuggestions("````suggestion\n```\ncode\n```\n~~~\n````")).toEqual([
      { kind: "suggestion", lines: ["```", "code", "```", "~~~"] },
    ]);
  });

  it("leaves an unclosed fence and other languages as Markdown", () => {
    expect(splitReviewSuggestions("```suggestion\nx")).toEqual([{ kind: "markdown", text: "```suggestion\nx" }]);
    expect(splitReviewSuggestions("```ts\nx\n```")).toEqual([{ kind: "markdown", text: "```ts\nx\n```" }]);
  });
});

describe("ReviewMarkdown", () => {
  let root: Root | null = null;
  let host: HTMLElement | null = null;
  afterEach(() => {
    act(() => root?.unmount());
    host?.remove();
  });
  const render = (body: string, replaces?: string) => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => root!.render(createElement(ReviewMarkdown, { body, replaces })));
    return host;
  };

  it("shows the anchored lines a suggestion replaces, then the suggestion", () => {
    const el = render("Trim:\n\n```suggestion\n  set(value.trim());\n```", "  set(value);");
    const removed = [...el.querySelectorAll('[data-suggestion-line="removed"]')].map((row) => row.textContent);
    const added = [...el.querySelectorAll('[data-suggestion-line="added"]')].map((row) => row.textContent);
    expect(removed).toEqual(["−  set(value);"]);
    expect(added).toEqual(["+  set(value.trim());"]);
    expect(el.querySelector("[data-review-suggestion]")?.getAttribute("aria-label")).toBe("Suggested change");
    expect(el.textContent).toContain("Trim:");
  });

  it("keeps the plain code block when the replaced lines are unknown", () => {
    const el = render("```suggestion\n  set(value.trim());\n```");
    expect(el.querySelector("[data-review-suggestion]")).toBeNull();
    expect(el.querySelector("pre")?.textContent).toContain("set(value.trim());");
  });
});
