// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import type { QuestionRequest } from "../../../platform/bridge/agent-events";
import { QuestionCard } from "../question-card";
import { QuestionRecordCard } from "../renderers/question-card";
import type { RendererContext } from "../renderers/types";
import type { AgentToolMessage } from "../use-agent-session";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const PROMPT = "# Choose\nUse **bold** and `code`.\nSecond line.\n\n1. one\n2. two\n\n![shot](https://example.com/a.png) [docs](https://example.com)";

let cleanup: (() => void) | null = null;
afterEach(() => { cleanup?.(); cleanup = null; document.body.innerHTML = ""; });

function expectFormatted(root: Element) {
  expect([...root.querySelectorAll("strong")].map((node) => node.textContent)).toEqual(["Choose", "bold"]);
  expect(root.querySelector("code")?.textContent).toBe("code");
  expect(root.querySelectorAll("ol > li")).toHaveLength(2);
  expect(root.querySelector("br")).not.toBeNull();
  expect(root.querySelector("h1, h2, h3, h4, h5, h6")).toBeNull();
  expect(root.textContent).toContain("Choose");
  expect(root.querySelector("img")).toBeNull();
  expect(root.querySelector("a")?.getAttribute("target")).toBe("_blank");
  expect(root.textContent).not.toContain("**");
}

describe("agent question text", () => {
  it("renders the docked question as Markdown inside its six-line scroller", () => {
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const request = {
      sessionId: "s" as never, questionId: "q", nativeRequestId: "n", source: "native_rpc",
      blocking: true, allowDecline: false,
      questions: [{ id: "a", prompt: PROMPT, options: [{ id: "o", label: "Go" }] }],
    } as unknown as QuestionRequest;
    act(() => root.render(createElement(TooltipProvider, null, createElement(QuestionCard, { request, onRespond: () => {} }))));
    cleanup = () => act(() => root.unmount());
    const prompt = host.querySelector("[data-question-header] .zeros-agent-md")!;
    expect(prompt.className).toContain("max-h-30");
    expect(prompt.className).toContain("overflow-y-auto");
    expectFormatted(prompt);
  });

  it("renders the transcript record's question as Markdown", () => {
    const message = {
      id: "q", kind: "tool", toolCallId: "q", title: "Question", toolKind: "question", status: "completed",
      rawInput: { questions: [{ question: PROMPT, options: ["Go"] }] },
      rawOutput: { zerosQuestion: { outcome: "answered", answers: [{ prompt: PROMPT, value: "Go" }] } },
      createdAt: 1, updatedAt: 2,
    } as AgentToolMessage;
    const ctx = { pendingQuestionToolCallIds: new Set<string>() } as unknown as RendererContext;
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    act(() => root.render(createElement(TooltipProvider, null, createElement(QuestionRecordCard as never, { message, ctx }))));
    cleanup = () => act(() => root.unmount());
    act(() => host.querySelector<HTMLElement>("[aria-expanded]")!.click());
    expectFormatted(host.querySelector(".zeros-agent-md")!);
  });
});
