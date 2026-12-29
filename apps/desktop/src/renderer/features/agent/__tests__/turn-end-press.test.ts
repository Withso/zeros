// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import type { RendererContext } from "../renderers";
import { TurnEventList } from "../turn-event-list";
import type { AgentMessage } from "../use-agent-session";

let host: HTMLElement;
let root: Root;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  if (!Element.prototype.getAnimations) Element.prototype.getAnimations = () => [];
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const openFile = vi.fn();
const events = (text: string) => [{ id: "answer", kind: "text", role: "agent", text, createdAt: 2 }] as AgentMessage[];
const ctx = {
  activeTurnStartedAt: 1, editBaselines: new Map(), pendingPermission: null, pendingQuestionToolCallIds: new Set(),
  chatId: "chat", setMode: null, subagentChildren: new Map(), attachmentCwd: "/Users/fixture/project", openFile,
} as unknown as RendererContext;
const show = (text: string, { live = true, active = true, surface = true } = {}) => act(() => root.render(h(TooltipProvider, null,
  h(TurnEventList, { events: events(text), isActive: active, isStreaming: live, surfaceActive: surface, activityStartedAt: 1, ctx } as Parameters<typeof TurnEventList>[0]))));
const fire = (target: EventTarget, type: string) => act(() => void target.dispatchEvent(
  Object.assign(new MouseEvent(type, { bubbles: true, cancelable: true }), { pointerId: 1 })));
const wait = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
const link = () => host.querySelector("[data-file-path]")!;

describe("a turn that ends while its answer is pressed", () => {
  it("looks as it did until the click is through", () => {
    show("See `src/app.ts` now");
    const working = host.innerHTML;
    fire(link(), "pointerdown");
    // The end can come with the last words, and take the turn's active state along.
    show("See `src/app.ts` now, done.", { live: false, active: false });
    expect(host.innerHTML).toBe(working);
    fire(link(), "pointerup");
    fire(link(), "click");
    expect(openFile).toHaveBeenCalledWith("src/app.ts");
    wait(20);
    expect(host.innerHTML).not.toBe(working);
    expect(host.textContent).toContain("now, done.");
  });

  it("waits a second at most, and not at all in a chat that is hidden", () => {
    show("See `src/app.ts` now");
    fire(link(), "pointerdown");
    show("See `src/app.ts` now, done.", { live: false });
    wait(999);
    expect(host.textContent).not.toContain("done.");
    wait(1);
    expect(host.textContent).toContain("done.");

    show("See `src/app.ts` again");
    fire(link(), "pointerup");
    wait(20);
    const working = host.innerHTML;
    fire(link(), "pointerdown");
    show("See `src/app.ts` again", { live: false });
    expect(host.innerHTML).toBe(working);
    show("See `src/app.ts` again", { live: false, surface: false });
    expect(host.innerHTML).not.toBe(working);
  });

  it("does not wait once it has ended", () => {
    show("See `src/app.ts` now", { live: false });
    const ended = host.innerHTML;
    fire(link(), "pointerdown");
    show("See `src/app.ts` now");
    expect(host.innerHTML).not.toBe(ended);
  });
});
