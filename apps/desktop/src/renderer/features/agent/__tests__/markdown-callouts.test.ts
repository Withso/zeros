// @vitest-environment jsdom

import { describe, expect, it } from "vitest";
import { renderMarkdown, renderMarkdownSegments } from "../markdown";

const parse = (html: string) => new DOMParser().parseFromString(html, "text/html");

describe("GitHub callouts", () => {
  it.each([
    ["NOTE", "note", "Note"],
    ["TIP", "tip", "Tip"],
    ["IMPORTANT", "important", "Important"],
    ["WARNING", "warning", "Warning"],
    ["CAUTION", "caution", "Caution"],
  ])("renders > [!%s] as a %s callout with a title", (marker, kind, title) => {
    const doc = parse(renderMarkdown(`> [!${marker}]\n> Check the **base** branch.`));
    const callout = doc.querySelector("blockquote");
    expect(callout?.className).toBe("zeros-md-callout");
    expect(callout?.getAttribute("data-callout")).toBe(kind);
    expect(callout?.querySelector(".zeros-md-callout-title")?.textContent).toBe(title);
    expect(callout?.textContent).not.toContain(`[!${marker}]`);
    expect(callout?.querySelector("strong")?.textContent).toBe("base");
  });

  it("accepts a lowercase marker, chat line breaks and a block after the marker", () => {
    const [segment] = renderMarkdownSegments("> [!warning]\n> Run migrations first.", { breaks: true });
    const chat = parse(segment.type === "html" ? segment.html : "");
    expect(chat.querySelector("blockquote")?.getAttribute("data-callout")).toBe("warning");
    expect(chat.querySelector("blockquote")?.textContent).toContain("Run migrations first.");
    expect(chat.querySelector("blockquote br")).toBeNull();

    const list = parse(renderMarkdown("> [!TIP]\n> - one\n> - two"));
    const callout = list.querySelector("blockquote");
    expect(callout?.getAttribute("data-callout")).toBe("tip");
    expect(callout?.querySelectorAll("li")).toHaveLength(2);
    expect([...(callout?.querySelectorAll("p") ?? [])].map((p) => p.textContent)).toEqual(["Tip"]);
  });

  it("keeps plain quotes, unknown markers and inline markers as quotes", () => {
    for (const text of ["> Just a quote.", "> [!NOTE] inline text", "> [!DANGER]\n> Not a type.", "`> [!NOTE]`"]) {
      const doc = parse(renderMarkdown(text));
      expect(doc.querySelector(".zeros-md-callout")).toBeNull();
      expect(doc.querySelector("[data-callout]")).toBeNull();
    }
  });

  it("never lets authored markup claim the callout marker", () => {
    const doc = parse(renderMarkdown('<blockquote class="zeros-md-callout" data-callout="caution"><p>Fake</p></blockquote>'));
    const quote = doc.querySelector("blockquote");
    expect(quote?.getAttribute("class")).toBeNull();
    expect(quote?.getAttribute("data-callout")).toBeNull();
  });
});
