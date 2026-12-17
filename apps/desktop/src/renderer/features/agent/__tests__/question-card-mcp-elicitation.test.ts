// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { answerMcpElicitation, buildMcpElicitationQuestion } from "@zeros/protocol/mcp-elicitation";

import type { QuestionRequest, QuestionResponse } from "../../../platform/bridge/agent-events";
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

const form = (schema: Record<string, unknown>, required: string[] = []) => buildMcpElicitationQuestion({
  sessionId: "session-a", questionId: "q", nativeRequestId: "n", toolCallId: "mcp-elicitation:n",
  request: { serverName: "Figma", message: "Figma needs a file to open", requestedSchema: { type: "object", properties: schema, required } },
});

function mount(request: QuestionRequest) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const responses: QuestionResponse[] = [];
  act(() => root.render(createElement(TooltipProvider, null, createElement(QuestionCard, { request, onRespond: (response) => responses.push(response) }))));
  const button = (name: string) => [...host.querySelectorAll("button")].find((element) => element.textContent === name);
  return { host, root, responses, button };
}

function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => { setter.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true })); });
}

it("shows an MCP server's form as the frame does: message, source, labelled field, Decline / Send (Cust-MCP-Chat #4)", () => {
  const request = form({ file: { type: "string", title: "File" } }, ["file"]);
  const { host, root, responses, button } = mount(request);
  const text = host.textContent ?? "";
  expect(text).toContain("Figma needs a file to open");
  expect(text).toContain("Asked during this turn · Figma");
  expect(host.querySelector("label")?.textContent).toBe("File");
  expect(text).not.toContain("is requesting information");
  expect(text).not.toContain("Type something");
  expect(text).not.toContain("Cancel");
  expect([...host.querySelectorAll("[data-question-footer] button")].map((element) => element.textContent)).toEqual(["Decline", "Send"]);
  expect(button("Send")?.disabled).toBe(true);
  type(host.querySelector("input")!, "Design system v2");
  act(() => button("Send")!.click());
  expect(responses).toHaveLength(1);
  expect(answerMcpElicitation({ serverName: "Figma", requestedSchema: { type: "object", properties: { file: { type: "string", title: "File" } }, required: ["file"] } }, responses[0]!).response)
    .toEqual({ action: "accept", content: { file: "Design system v2" }, _meta: null });
  act(() => root.unmount());
});

it("skips an empty optional field, and Decline and Escape decline and cancel", () => {
  const schema = { file: { type: "string", title: "File" }, note: { type: "string", title: "Note" } };
  const request = form(schema, ["file"]);
  const first = mount(request);
  type(first.host.querySelector("input")!, "Roadmap");
  act(() => first.button("Send")!.click());
  expect(answerMcpElicitation({ requestedSchema: { type: "object", properties: schema, required: ["file"] } }, first.responses[0]!).response.content)
    .toEqual({ file: "Roadmap" });
  act(() => first.root.unmount());

  const second = mount(request);
  act(() => second.button("Decline")!.click());
  expect(second.responses).toEqual([{ outcome: { outcome: "declined" } }]);
  act(() => second.root.unmount());

  vi.useFakeTimers();
  const third = mount(request);
  act(() => { vi.advanceTimersByTime(300); });
  vi.useRealTimers();
  act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  expect(third.responses).toEqual([{ outcome: { outcome: "dismissed" } }]);
  act(() => third.root.unmount());
});

it("keeps the question card for an MCP sign-in link and for every other question", () => {
  const url = buildMcpElicitationQuestion({ sessionId: "s", questionId: "q", nativeRequestId: "n", toolCallId: "mcp-elicitation:n",
    request: { serverName: "Figma", mode: "url", url: "https://figma.com/oauth", message: "Sign in" } });
  expect(url.mcpForm).toBeUndefined();
  expect(render(url)).toContain("Open figma.com");
  const other = { ...form({ file: { type: "string", title: "File" } }), toolCallId: "tool-1" };
  expect(render(other)).toContain("Type something");
});
