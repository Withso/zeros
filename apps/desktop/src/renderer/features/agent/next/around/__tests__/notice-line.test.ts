// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { CLAUDE_AUTO_UNCHECKED_CODE } from "@zeros/protocol/claude-auto-mode";
import { resolveRenderer } from "../../../renderers/registry";
import type { RendererContext } from "../../../renderers/types";
import type { AgentMessage } from "../../../use-agent-session";
import type { TurnNotices } from "../notice-line";

vi.mock("../../../renderers/highlighted-code", () => ({ HighlightedCode: ({ code }: { code: string }) => code, CodeWithGutter: ({ code }: { code: string }) => code }));
vi.mock("../../../markdown", () => ({ renderMarkdown: (text: string) => text, renderMarkdownSegments: () => [] }));
let sent: AgentMessage[] = [];
vi.mock("../../../sessions-hooks", async (original) => ({ ...await original<object>(), useAgentSessions: () => ({ getSession: () => ({ messages: sent }) }) }));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
// jsdom has none.
Object.assign(window, { matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
const drawn: (() => void)[] = [];
afterEach(() => { for (const end of drawn.splice(0)) end(); vi.useRealTimers(); });
const TURN: TurnNotices = { agent: "claude", name: "Claude", last: true, failed: false };
function draw(message: AgentMessage, ctx: Partial<RendererContext> = {}) {
  const host = document.body.appendChild(document.createElement("div")), root = createRoot(host), { Component } = resolveRenderer(message);
  const base = { pendingQuestionToolCallIds: new Set(), editBaselines: new Map(), subagentChildren: new Map(), notices: TURN, lastMessageId: message.id, isStreaming: false };
  act(() => root.render(createElement(Component, { message, ctx: { ...base, ...ctx } as unknown as RendererContext })));
  drawn.push(() => { act(() => root.unmount()); host.remove(); });
  return host;
}
const notice = (code: string | undefined, message: string) => ({ id: "n1", kind: "error_notice", severity: "warning", recoverable: true, code, message, createdAt: 1, turnId: "u1" }) as AgentMessage;
const UNCHECKED = notice(CLAUDE_AUTO_UNCHECKED_CODE, "Auto mode couldn't check rm -rf dist, so Claude didn't run it.");
const button = (host: HTMLElement, label: string) => [...host.querySelectorAll("button")].find((each) => each.textContent === label);

it("is one line that find can reach, with one button that works", () => {
  const setMode = vi.fn(), host = draw(UNCHECKED, { setMode });
  expect(host.querySelector("[data-find-row=n1] [data-said]")?.textContent).toBe("Auto couldn’t check rm -rf distSwitch to Manual");
  act(() => button(host, "Switch to Manual")!.click());
  expect(setMode).toHaveBeenCalledExactlyOnceWith("default");
});
it("has no button for somebody who only reads, without a way to do it, and once the chat went on", () => {
  for (const ctx of [{ setMode: vi.fn(), transcriptReadOnly: true }, { setMode: null }, { setMode: vi.fn(), notices: { ...TURN, last: false } }])
    expect(draw(UNCHECKED, ctx).querySelector("button")).toBeNull();
});
it("is today's row in today's chat", () => {
  const host = draw(UNCHECKED, { notices: undefined });
  expect(host.querySelector("[data-said]")).toBeNull();
  expect(host.textContent).toContain("so Claude didn't run it.");
});
it("says that it connects again only after a moment, and leaves nothing behind", () => {
  vi.useFakeTimers({ now: 10_000 });
  const message = { ...notice("api_retry", "Retrying"), id: "retry" } as AgentMessage, host = draw(message, { isStreaming: true });
  expect(host.textContent).toBe("");
  act(() => { vi.advanceTimersByTime(3_100); });
  expect(host.textContent).toBe("Reconnecting to Claude");
  act(() => { vi.advanceTimersByTime(60_000); });
  expect(host.textContent).toBe("");
  expect(draw(message).textContent).toBe("");
});
it("sends a message again that the agent didn't take, and says when that failed", async () => {
  const message = notice(undefined, "The agent did not apply your follow-up."), asked = (id: string) => ({ id, kind: "text", role: "user", text: "Then look at the reminder too.", steeredTurnId: "u1", createdAt: 1 }) as AgentMessage;
  const sendAgain = vi.fn().mockRejectedValueOnce(new Error("The engine is busy.")).mockResolvedValue(undefined), ctx = { chatId: "c1", notices: { ...TURN, agent: "antigravity", sendAgain } };
  sent = [asked("s1")];
  const host = draw(message, ctx);
  await act(async () => { button(host, "Send again")!.click(); });
  expect(host.textContent).toContain("Not sent");
  await act(async () => { button(host, "Send again")!.click(); });
  expect(sendAgain).toHaveBeenCalledTimes(2);
  expect(host.textContent).not.toContain("Not sent");
  // Of two nobody knows which one it was. The other one would go out twice.
  sent = [asked("s1"), asked("s2")];
  expect(button(draw(message, ctx), "Send again")).toBeUndefined();
});
it("is a card for what Codex blocked, and the helpline stands in full", () => {
  const blocked = { id: "b1", kind: "text", role: "agent", text: "Response blocked", createdAt: 1, moderation: { mode: "block", reason: "cyber", trustedAccess: false } } as AgentMessage;
  expect(draw(blocked).querySelector("[data-chat-card]")?.textContent).toContain("Blocked by CodexCybersecurity rulesYour admin can ask for access");
  expect(draw(blocked, { notices: { ...TURN, last: false } }).querySelector("[data-said]")).not.toBeNull();
  const hidden = { ...blocked, moderation: { mode: "hide", replacement: "wellbeingPromptHelpline" } } as AgentMessage;
  expect(draw(hidden).textContent).toBe("Answer hidden by Codex. It recommends contacting a wellbeing helpline.");
});
