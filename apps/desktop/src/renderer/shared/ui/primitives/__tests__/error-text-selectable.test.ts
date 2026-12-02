// @vitest-environment jsdom
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AgentNotice } from "../../../../features/agent/agent-notice";
import { EmptyStateError } from "../../layout/empty-state";
import { ToastCard } from "../elements/toast";

// The page sets user-select: none on body; error text must opt back in so it
// can be copied into a search or a bug report.
function selectable(html: string, text: string): boolean {
  const host = document.createElement("div");
  host.innerHTML = html;
  const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.textContent?.includes(text)) continue;
    for (let el = node.parentElement; el && el !== host; el = el.parentElement)
      if (el.classList.contains("select-text")) return true;
    return false;
  }
  throw new Error(`text not rendered: ${text}`);
}

describe("error text can be selected", () => {
  it("toast title and description", () => {
    const html = renderToStaticMarkup(createElement(ToastCard, {
      id: "t", variant: "error", message: "Couldn't clone repository", description: "fatal: repository not found",
    }));
    expect(selectable(html, "Couldn't clone repository")).toBe(true);
    expect(selectable(html, "fatal: repository not found")).toBe(true);
  });

  it("chat notices and failure cards", () => {
    const html = renderToStaticMarkup(createElement(AgentNotice, { heading: "Agent failed", message: "Rate limit reached" }));
    expect(selectable(html, "Agent failed")).toBe(true);
    expect(selectable(html, "Rate limit reached")).toBe(true);
  });

  it("inline error states", () => {
    const html = renderToStaticMarkup(createElement(EmptyStateError, null, "Couldn’t initialize Git: not a repository"));
    expect(selectable(html, "not a repository")).toBe(true);
  });
});
