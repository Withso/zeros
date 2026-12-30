// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { QuestionRequest } from "../../../platform/bridge/agent-events";
import { QuestionCard } from "../question-card";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const scrollIntoView = Element.prototype.scrollIntoView;
let cleanup: (() => void) | null = null;
afterEach(() => {
  cleanup?.(); cleanup = null; vi.restoreAllMocks();
  Element.prototype.scrollIntoView = scrollIntoView; document.body.innerHTML = "";
});

const longOption = (i: number) => ({
  id: `o${i}`,
  description: "https://example.org/" + "a".repeat(256),
  label: `Option ${i}: migrate the module to the new storage layer and keep the old adapter until every caller has moved`,
});

function request(count: number): QuestionRequest {
  return {
    sessionId: "session-a" as never,
    questionId: "q-long",
    nativeRequestId: "native-a",
    source: "native_rpc",
    blocking: true,
    allowDecline: false,
    questions: [{
      id: "which",
      prompt: "Which modules should I migrate first? The storage layer change touches every module.",
      multiSelect: true,
      options: Array.from({ length: count }, (_, i) => longOption(i + 1)),
      allowOther: true,
    }],
  } as QuestionRequest;
}

function render(count: number) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  act(() => root.render(createElement(TooltipProvider, null, createElement(QuestionCard, { request: request(count), onRespond: () => {} }))));
  cleanup = () => act(() => root.unmount());
  return host;
}

describe("a long agent question", () => {
  it("caps the card and scrolls only its options, keeping the question and Submit in place", () => {
    const host = render(14);
    const card = host.querySelector<HTMLElement>("[data-question-card]")!;
    const header = host.querySelector<HTMLElement>("[data-question-header]")!;
    const options = host.querySelector<HTMLElement>("[data-question-options]")!;
    const footer = host.querySelector<HTMLElement>("[data-question-footer]")!;
    expect(card.className).toMatch(/\bmax-h-\S+/);
    expect(card.className).toContain("flex-col");
    expect(options.className).toContain("overflow-y-auto");
    expect(options.className).toContain("min-h-0");
    expect(header.className).toContain("shrink-0");
    expect(footer.className).toContain("shrink-0");
    expect(options.contains(host.querySelector('[aria-label="Submit answer"]'))).toBe(false);
    expect(options.querySelectorAll("[data-question-option]")).toHaveLength(14);
  });

  it("wraps unbroken names and descriptions inside the option text column", () => {
    const option = render(1).querySelector("[data-question-option]")!;
    const { label, description } = longOption(1);
    for (const text of [label, description]) {
      const span = [...option.querySelectorAll("span")].find(node => node.textContent === text);
      expect(span?.classList.contains("wrap-anywhere")).toBe(true);
    }
  });

  it("brings an option picked by its number into view", () => {
    const reveal = vi.fn();
    Element.prototype.scrollIntoView = reveal;
    const host = render(14);
    vi.spyOn(performance, "now").mockReturnValue(Number.MAX_SAFE_INTEGER);
    act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "9", bubbles: true, cancelable: true })); });
    expect(reveal).toHaveBeenCalledWith({ block: "nearest" });
    expect(reveal.mock.instances.at(-1)).toBe(host.querySelectorAll("[data-question-option]")[8]);
    act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "0", bubbles: true, cancelable: true })); });
    expect(reveal.mock.instances.at(-1)).toBe(host.querySelector("[data-question-other]"));
  });

  it("opens a question whose Other answer is already chosen at its first option", () => {
    const reveal = vi.fn();
    Element.prototype.scrollIntoView = reveal;
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const preset = request(14);
    (preset.questions[0] as { defaultFreeText?: string }).defaultFreeText = "auth first";
    act(() => root.render(createElement(TooltipProvider, null, createElement(QuestionCard, { request: preset, onRespond: () => {} }))));
    cleanup = () => act(() => root.unmount());
    expect(host.querySelector("[data-question-other] textarea")).not.toBeNull();
    expect(reveal).not.toHaveBeenCalled();
  });
});
