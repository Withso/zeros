// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { applyUpdate } from "@zeros/protocol/agent-messages";
import { EventRowRenderer } from "../renderers/event-row-renderer";
import type { RendererContext } from "../renderers/types";

const info = vi.hoisted(() => vi.fn());
vi.mock("@/renderer/shared/ui/primitives/elements", async original => ({ ...await original<object>(), toast: { info, error: vi.fn() } }));
vi.mock("../markdown", () => ({ renderMarkdown: (text: string) => text }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let element: HTMLElement;
beforeEach(() => { info.mockReset(); element = document.body.appendChild(document.createElement("div")); });
afterEach(() => { element.remove(); });

const REASON = "Not allowed: It writes outside the workspace";
/** The row as Codex's adapter sends it. A chat on another computer gets it without `rawOutput`. */
async function row(rawOutput: object | undefined, ctx: Partial<RendererContext> = {}) {
  const [message] = applyUpdate([], { sessionId: "s", update: { sessionUpdate: "tool_call", toolCallId: "review", title: "Safety review", kind: "other", status: "completed",
    content: [{ type: "content", content: { type: "text", text: REASON } }], ...(rawOutput && { rawOutput }) } } as never);
  await act(async () => { createRoot(element).render(createElement(EventRowRenderer, { message: message!, ctx: { pendingQuestionToolCallIds: new Set(), editBaselines: new Map(), subagentChildren: new Map(), ...ctx } as unknown as RendererContext })); });
  expect(element.textContent).toContain("Safety review");
  await act(async () => { element.querySelector<HTMLElement>("[aria-expanded]")!.click(); });
}
const again = () => [...element.querySelectorAll("button")].find(button => button.textContent === "Approve and retry once");

it("shows a chat on another computer the reason, and nothing to press", async () => {
  await row(undefined);
  expect(element.textContent).toContain(REASON);
  expect(again()).toBeUndefined();
});

it.each([[false, 1], [true, 0]])("lets a refused action through once in Local, and says what comes next while nothing runs (running: %s)", async (isStreaming, told) => {
  const retrySafetyReview = vi.fn(async () => {});
  await row({ zerosSafetyReview: { status: "denied", riskLevel: "high", rationale: "It writes outside the workspace" } }, { isStreaming, safetyReviewRetries: { review: "retry-1" }, retrySafetyReview });
  expect(element.textContent).toContain("It writes outside the workspace");
  await act(async () => { again()!.click(); });
  expect(retrySafetyReview).toHaveBeenCalledExactlyOnceWith("retry-1");
  expect(info).toHaveBeenCalledTimes(told);
});
