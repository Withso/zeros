// @vitest-environment jsdom
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { applyUpdate } from "@zeros/protocol/agent-messages";
import { CLAUDE_AUTO_UNCHECKED_CODE } from "@zeros/protocol/claude-auto-mode";
import { EventRowRenderer } from "../renderers/event-row-renderer";
import type { RendererContext } from "../renderers/types";

vi.mock("../renderers/highlighted-code", () => ({ HighlightedCode: ({ code }: { code: string }) => code, CodeWithGutter: ({ code }: { code: string }) => code }));
vi.mock("../markdown", () => ({ renderMarkdown: (text: string) => text }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const containers: HTMLElement[] = [];
afterEach(() => { for (const container of containers.splice(0)) container.remove(); });

const message = applyUpdate([], { sessionId: "local", update: {
  sessionUpdate: "error_notice", noticeId: "claude-auto-unchecked-result", severity: "warning", recoverable: true,
  code: CLAUDE_AUTO_UNCHECKED_CODE, message: "Auto mode couldn't check rm -rf build, so Claude didn't run it.",
} })[0]!;

function render(ctx: Partial<RendererContext>) {
  const container = document.createElement("div");
  document.body.append(container);
  containers.push(container);
  const base = { pendingQuestionToolCallIds: new Set(), editBaselines: new Map(), subagentChildren: new Map() };
  act(() => createRoot(container).render(createElement(EventRowRenderer, { message, ctx: { ...base, ...ctx } as unknown as RendererContext })));
  return container;
}

it("shows the unchecked Auto mode action as a status row whose text action switches to Manual", () => {
  const setMode = vi.fn();
  const container = render({ setMode });
  expect(container.querySelector('[role="status"]')?.textContent).toContain("Auto mode couldn't check rm -rf build, so Claude didn't run it.");
  expect(container.querySelector("[data-agent-notice]")).toBeNull();
  const button = [...container.querySelectorAll("button")].find(item => item.textContent?.trim() === "Switch to Manual");
  expect(button?.classList.contains("text-accent-text")).toBe(true);
  act(() => button!.click());
  expect(setMode).toHaveBeenCalledExactlyOnceWith("default");
});

it.each([
  { name: "without mode control", ctx: { setMode: null } },
  { name: "in a read-only transcript", ctx: { setMode: vi.fn(), transcriptReadOnly: true } },
])("keeps the row passive $name", ({ ctx }) => {
  const container = render(ctx);
  expect(container.textContent).toContain("Auto mode couldn't check");
  expect(container.querySelector("button")).toBeNull();
});
