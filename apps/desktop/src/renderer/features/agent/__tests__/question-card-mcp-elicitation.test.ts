// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it } from "vitest";

import type { QuestionRequest } from "../../../platform/bridge/agent-events";
import { QuestionCard } from "../question-card";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
afterEach(() => { document.body.innerHTML = ""; });

const ask = (toolCallId: string): QuestionRequest => ({
  sessionId: "session-a" as never, questionId: "q", nativeRequestId: "n", toolCallId, source: "native_rpc", blocking: true, allowDecline: true,
  questions: [{ id: "file", prompt: "Figma needs a file to open", header: "Figma", options: [], allowOther: true }],
}) as QuestionRequest;

function render(request: QuestionRequest): string {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() => root.render(createElement(TooltipProvider, null, createElement(QuestionCard, { request, onRespond: () => {} }))));
  const text = host.textContent ?? "";
  act(() => root.unmount());
  return text;
}

it("says an MCP server asked during this turn, and which (Cust-MCP-Chat #4, D47)", () => {
  const text = render(ask("mcp-elicitation:abc"));
  expect(text).toContain("Figma needs a file to open");
  expect(text).toContain("Asked during this turn · Figma");
  expect(text).toContain("Decline");
  expect(render(ask("tool-1"))).not.toContain("Asked during this turn");
});
