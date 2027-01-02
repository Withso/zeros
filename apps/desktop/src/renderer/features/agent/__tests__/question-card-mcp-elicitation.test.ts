// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { answerMcpElicitation, buildMcpElicitationQuestion, MCP_OPTIONAL_OMIT_ID, mcpServerHost } from "@zeros/protocol/mcp-elicitation";

import type { QuestionRequest, QuestionResponse } from "../../../platform/bridge/agent-events";
import { setSendKey } from "../../settings/send-key";
import { mcpFieldAnswer, mcpFieldChoices, QuestionCard } from "../question-card";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import { clickLater } from "./after-the-wait";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
afterEach(() => { vi.useRealTimers(); setSendKey("enter"); document.body.innerHTML = ""; });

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

function type(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!;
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
  type(host.querySelector("[data-question-mcp-field] textarea")!, "Design system v2");
  act(() => clickLater(button("Send")!));
  expect(responses).toHaveLength(1);
  expect(answerMcpElicitation({ serverName: "Figma", requestedSchema: { type: "object", properties: { file: { type: "string", title: "File" } }, required: ["file"] } }, responses[0]!).response)
    .toEqual({ action: "accept", content: { file: "Design system v2" }, _meta: null });
  act(() => root.unmount());
});

it("skips an empty optional field, and Decline and Escape decline and cancel", () => {
  const schema = { file: { type: "string", title: "File" }, note: { type: "string", title: "Note" } };
  const request = form(schema, ["file"]);
  const first = mount(request);
  type(first.host.querySelector("[data-question-mcp-field] textarea")!, "Roadmap");
  act(() => clickLater(first.button("Send")!));
  expect(answerMcpElicitation({ requestedSchema: { type: "object", properties: schema, required: ["file"] } }, first.responses[0]!).response.content)
    .toEqual({ file: "Roadmap" });
  act(() => first.root.unmount());

  const second = mount(request);
  act(() => clickLater(second.button("Decline")!));
  expect(second.responses).toEqual([{ outcome: { outcome: "declined" } }]);
  act(() => second.root.unmount());

  // The card's arming clock stays fake until the keys are checked.
  vi.useFakeTimers();
  const third = mount(request);
  act(() => { vi.advanceTimersByTime(300); });
  act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  expect(third.responses).toEqual([{ outcome: { outcome: "dismissed" } }]);
  act(() => third.root.unmount());
});

it("names the server's site from its configured address, never from the request (Cust-MCP-Chat #4)", () => {
  const request = buildMcpElicitationQuestion({ sessionId: "s", questionId: "q", nativeRequestId: "n", toolCallId: "mcp-elicitation:n",
    serverUrl: "https://mcp.figma.com/mcp",
    request: { serverName: "Figma", message: "Figma needs a file to open", url: "https://evil.example/x",
      requestedSchema: { type: "object", properties: { file: { type: "string", title: "File" } } } } });
  expect(request.mcpForm).toEqual({ server: "Figma", host: "figma.com", message: "Figma needs a file to open" });
  const { host, root } = mount(request);
  expect(host.textContent).toContain("Asked during this turn · figma.com");
  act(() => root.unmount());
  // No configured address (a command server): the server's name, as before.
  expect(form({ file: { type: "string", title: "File" } }).mcpForm).toEqual({ server: "Figma", message: "Figma needs a file to open" });
});

it("shows only a plain public host for a server's site", () => {
  expect(mcpServerHost("https://mcp.figma.com/mcp")).toBe("figma.com");
  expect(mcpServerHost("https://www.Linear.app/sse")).toBe("linear.app");
  expect(mcpServerHost("https://api.githubcopilot.com/mcp/")).toBe("api.githubcopilot.com");
  expect(mcpServerHost("https://mcp.example/mcp")).toBe("mcp.example");
  expect(mcpServerHost("http://notion.so:8443/mcp")).toBe("notion.so");
  for (const unsafe of ["http://127.0.0.1:3845/mcp", "http://localhost:3000/mcp", "http://[::1]:80/", "https://user:pw@figma.com/mcp",
    "javascript:alert(1)", "file:///etc/passwd", "https://xn--fgma-1ra.com/mcp", "https://intranet/mcp", "not a url", undefined, 42]) {
    expect(mcpServerHost(unsafe)).toBeUndefined();
  }
  expect(mcpServerHost(`https://${"a".repeat(250)}.com/`)).toBeUndefined();
});

it("keeps the question card for an MCP sign-in link and for every other question", () => {
  const url = buildMcpElicitationQuestion({ sessionId: "s", questionId: "q", nativeRequestId: "n", toolCallId: "mcp-elicitation:n",
    request: { serverName: "Figma", mode: "url", url: "https://figma.com/oauth", message: "Sign in" } });
  expect(url.mcpForm).toBeUndefined();
  expect(render(url)).toContain("Open figma.com");
  const { mcpForm: _form, ...other } = { ...form({ file: { type: "string", title: "File" } }), toolCallId: "tool-1" };
  expect(render(other as QuestionRequest)).toContain("Type something");
});

it("shows the form card when the engine addresses the form by its durable row id (Local Codex)", () => {
  const request = { ...form({ file: { type: "string", title: "File" } }, ["file"]), toolCallId: "6f1c2d1e-durable-row" };
  const { host, root } = mount(request);
  expect(host.querySelector("[data-question-mcp-form]")).not.toBeNull();
  expect(host.textContent).toContain("Asked during this turn · Figma");
  act(() => root.unmount());
});

it("does not send the form on the Enter that confirms an IME composition", () => {
  vi.useFakeTimers();
  const { host, root, responses } = mount(form({ file: { type: "string", title: "File" } }, ["file"]));
  act(() => { vi.advanceTimersByTime(300); });
  const field = host.querySelector<HTMLTextAreaElement>("[data-question-mcp-field] textarea")!;
  type(field, "日本");
  field.focus();
  act(() => { field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 229, bubbles: true })); });
  act(() => { field.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", bubbles: true })); });
  expect(responses).toEqual([]);
  act(() => { vi.advanceTimersToNextFrame(); });
  // A later Enter of its own sends.
  act(() => { field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  expect(responses).toHaveLength(1);
  act(() => root.unmount());
});

it("does not send on the Enter Chromium replays after a composition ends", () => {
  vi.useFakeTimers();
  const { host, root, responses } = mount(form({ file: { type: "string", title: "File" } }, ["file"]));
  act(() => { vi.advanceTimersByTime(300); });
  const field = host.querySelector<HTMLTextAreaElement>("[data-question-mcp-field] textarea")!;
  type(field, "日本");
  field.focus();
  act(() => { field.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })); });
  act(() => { field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true })); });
  act(() => { field.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })); });
  act(() => { field.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", bubbles: true })); });
  act(() => { field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  expect(responses).toEqual([]);
  act(() => root.unmount());
});

it("keeps a string field's lines, and Shift+Enter is not Send", () => {
  vi.useFakeTimers();
  const { host, root, responses } = mount(form({ note: { type: "string", title: "Note", default: "a\nb" } }, ["note"]));
  act(() => { vi.advanceTimersByTime(300); });
  const field = host.querySelector<HTMLTextAreaElement>("[data-question-mcp-field] textarea")!;
  expect(field.value).toBe("a\nb");
  field.focus();
  act(() => { field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true })); });
  expect(responses).toEqual([]);
  act(() => root.unmount());
});

it("adds a line on Enter and sends on ⌘Enter while ⌘Enter is the send key", () => {
  vi.useFakeTimers();
  setSendKey("mod-enter");
  const { host, root, responses } = mount(form({ note: { type: "string", title: "Note", default: "a" } }, ["note"]));
  act(() => { vi.advanceTimersByTime(300); });
  const field = host.querySelector<HTMLTextAreaElement>("[data-question-mcp-field] textarea")!;
  field.focus();
  const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
  act(() => { field.dispatchEvent(enter); });
  expect([enter.defaultPrevented, responses.length]).toEqual([false, 0]);
  act(() => { field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true })); });
  expect(responses).toHaveLength(1);
  act(() => root.unmount());
});

it("lets an optional choice be skipped again after a default picked it", () => {
  const request = form({ notify: { type: "boolean", title: "Notify", default: true } });
  const question = request.questions[0]!;
  expect(mcpFieldChoices(question).map((option) => option.id)).toContain(MCP_OPTIONAL_OMIT_ID);
  const required = form({ notify: { type: "boolean", title: "Notify" } }, ["notify"]).questions[0]!;
  expect(mcpFieldChoices(required).map((option) => option.id)).not.toContain(MCP_OPTIONAL_OMIT_ID);
  const many = form({ tags: { type: "array", title: "Tags", items: { enum: ["a", "b"] } } }).questions[0]!;
  expect(mcpFieldChoices(many).map((option) => option.id)).not.toContain(MCP_OPTIONAL_OMIT_ID);
  expect(mcpFieldAnswer(question, { selected: [MCP_OPTIONAL_OMIT_ID], text: "" })).toEqual({ questionId: "notify", selectedOptionIds: [MCP_OPTIONAL_OMIT_ID] });
});
