import { readFileSync } from "node:fs";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
vi.mock("../markdown", () => ({ Markdown: ({ children }: { children: string }) => children }));
import { TurnPromptHeader } from "../turn-container";
import { TooltipProvider } from "../../../shared/ui/primitives";

const bubble = (pending?: boolean) => renderToStaticMarkup(h(TooltipProvider, {
  children: h(TurnPromptHeader, { originalText: "Also keep the old adapter", pending, children: "Also keep the old adapter" }),
}));

describe("a message sent now into a running turn", () => {
  it("stays dimmed, with no extra caption, until the agent reads it", () => {
    const html = bubble(true);
    expect(html).toMatch(/data-user-bubble=""[^>]*data-prompt-pending="true"[^>]*class="[^"]*opacity-50/);
    expect(html).not.toMatch(/waiting for agent/i);
  });
  it("is fully visible once delivered", () => {
    const html = bubble(false);
    expect(html).not.toContain("data-prompt-pending");
    expect(html).not.toMatch(/data-user-bubble=""[^>]*opacity-50/);
  });
  it("is pending exactly while its steering receipt is outstanding", () => {
    const turn = readFileSync(new URL("../transcript-turn.tsx", import.meta.url), "utf8");
    expect(turn).toContain('pending={prompt.queued === true && prompt.queuedDelivery === "sending"}');
  });
});
