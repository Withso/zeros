// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MessageHoverActions } from "../message-hover-actions";
import { PlanReviewCard } from "../plan-review-card";
import { PlanRowActions } from "../renderers/tool-exit-plan-mode";
import { clickLater } from "./after-the-wait";

let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

function mount(element: ReactElement) {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root!.render(element));
  return host;
}
const buttons = (host: HTMLElement) => [...host.querySelectorAll("button")].map(button => button.textContent);
const button = (host: HTMLElement, name: string) =>
  [...host.querySelectorAll("button")].find(candidate => candidate.textContent === name || candidate.getAttribute("aria-label") === name)!;
const card = (props: Partial<Parameters<typeof PlanReviewCard>[0]> = {}) =>
  createElement(PlanReviewCard, { planText: "# Plan", onApprove: vi.fn(), onReject: vi.fn(), ...props });

describe("plan review card", () => {
  it("offers Copy and Implement in new chat on Claude and Codex plans", () => {
    const implement = vi.fn();
    const claude = mount(card({ onImplementInNewChat: implement }));
    expect(buttons(claude)).toEqual(["Copy", "Reject", "Implement in new chat", "Approve"]);
    act(() => clickLater(button(claude, "Implement in new chat")));
    expect(implement).toHaveBeenCalledOnce();
    act(() => root?.unmount());
    const codex = mount(card({ codex: true, onImplementInNewChat: vi.fn() }));
    expect(buttons(codex)).toEqual(["Copy", "Keep planning", "Implement in new chat", "Implement here"]);
  });

  it("names the approval with a note while the composer has text", () => {
    const approve = vi.fn();
    const claude = mount(card({ withNote: true, onApprove: approve }));
    act(() => clickLater(button(claude, "Approve with note")));
    expect(approve).toHaveBeenCalledOnce();
    act(() => root?.unmount());
    expect(buttons(mount(card({ codex: true, withNote: true })))).toContain("Implement with note");
  });

  it("hides the hand-off without plan text", () => {
    expect(buttons(mount(card({ planText: null, onImplementInNewChat: vi.fn() })))).not.toContain("Implement in new chat");
  });
});

describe("plan row actions", () => {
  it("copies the plan and hands it to a new chat", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const implement = vi.fn();
    const host = mount(createElement(PlanRowActions, { planText: "# Plan", onImplementInNewChat: implement }));
    await act(async () => button(host, "Copy").click());
    expect(writeText).toHaveBeenCalledWith("# Plan");
    expect(buttons(host)).toContain("Copied");
    act(() => button(host, "Implement in new chat").click());
    expect(implement).toHaveBeenCalledWith("# Plan");
  });

  it("keeps Copy only where the transcript cannot start a chat", () => {
    expect(buttons(mount(createElement(PlanRowActions, { planText: "# Plan" })))).toEqual(["Copy"]);
  });

  it("puts the hand-off on a Codex plan reply's hover bar", () => {
    const implement = vi.fn();
    const host = mount(createElement(MessageHoverActions, { text: "plan", timeLabel: "Received", revealClassName: "", onImplementPlan: implement }));
    act(() => button(host, "Implement in new chat").click());
    expect(implement).toHaveBeenCalledOnce();
  });
});

describe("plan wiring", () => {
  const source = (path: string) => readFileSync(resolve(process.cwd(), "apps/desktop/src/renderer/features/agent", path), "utf8");

  it("approves with the composer's note and sends it once the review leaves", () => {
    const chat = source("agent-chat.tsx");
    expect(chat).toContain("onApprove={approvePlanWithNote}");
    expect(chat).toContain("if (!noteAfterPlan || noteAfterPlan === reviewId) return;");
    expect(chat).toContain('handleSend(undefined, { handoffContext: "Implement the approved plan.\\n\\n"');
  });

  it("offers Attach plan on a chat pill", () => {
    const pills = source("chat-transcript-pills.tsx");
    expect(pills).toContain("onSelect={() => onAttachPlan(summary)}");
    expect(pills).toContain("<span>Attach plan</span>");
    expect(source("agent-chat.tsx")).toContain("onAttachPlan={attachPlan}");
  });
});
