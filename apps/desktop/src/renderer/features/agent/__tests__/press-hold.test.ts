// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import { TextMessage } from "../renderers/text-message";
import type { RendererContext } from "../renderers/types";

let host: HTMLElement;
let root: Root;
const openFile = vi.fn();

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  openFile.mockClear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const START = "Open `src/app.ts` and";
const show = (text: string, { live = true, active = true, cwd = "/Users/fixture/project" }: { live?: boolean; active?: boolean; cwd?: string } = {}) =>
  act(() => root.render(h(TooltipProvider, null, h(TextMessage, {
    message: { id: "answer", kind: "text", role: "agent", createdAt: 1, text },
    ctx: { isStreaming: live, lastMessageId: "answer", attachmentCwd: cwd, attachmentImagesActive: active, openFile } as unknown as RendererContext,
  }))));
const shown = () => host.querySelector(".zeros-agent-md")!.textContent!.trim();
const link = () => host.querySelector<HTMLElement>("[data-file-path]")!;
type Press = MouseEventInit & { pointerId?: number };
const fire = (target: EventTarget, type: string, { pointerId = 1, ...init }: Press = {}) =>
  act(() => void target.dispatchEvent(Object.assign(new MouseEvent(type, { bubbles: true, cancelable: true, ...init }), { pointerId })));
const press = (target: EventTarget = link(), init?: Press) => fire(target, "pointerdown", init);
const wait = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
const written = (words: string) => `Open src/app.ts and${words}`;

describe("pressing on an answer that is still written", () => {
  it.each([
    ["this Mac", "/Users/fixture/project"],
    ["Cloud", "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222"],
    ["another computer", "remote://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222"],
  ])("opens the file and then shows all that arrived, on %s", (_place, cwd) => {
    show(START, { cwd });
    const pressed = link();
    press();
    for (const words of [" then", " then read", " then read it"]) {
      show(START + words, { cwd });
      wait(50);
      expect(shown()).toBe(written(""));
    }
    fire(pressed, "pointerup");
    // The browser sends the click after the button is up, in the same turn.
    expect(shown()).toBe(written(""));
    fire(pressed, "click");
    expect(openFile).toHaveBeenCalledWith("src/app.ts");
    wait(20);
    expect(shown()).toBe(written(" then read it"));
    show(`${START} then read it all`, { cwd });
    expect(shown()).toBe(written(" then read it all"));
  });

  const ends: [string, () => void][] = [
    ["the button goes up outside the answer", () => { fire(document.body, "pointerup"); wait(20); }],
    ["the press is cancelled", () => fire(document.body, "pointercancel")],
    ["the window loses focus", () => act(() => void window.dispatchEvent(new Event("blur")))],
    ["the window is hidden", () => {
      vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
      act(() => void document.dispatchEvent(new Event("visibilitychange")));
    }],
    ["the answer finishes", () => show(`${START} then read`, { live: false })],
    ["the chat is hidden", () => show(`${START} then read`, { active: false })],
    ["the button never comes up", () => wait(1_000)],
  ];
  it.each(ends)("lets go when %s", (_name, end) => {
    show(START);
    press();
    show(`${START} then read`);
    wait(900);
    expect(shown()).toBe(written(""));
    end();
    expect(shown()).toBe(written(" then read"));
    // Nothing is left behind: the next words show at once.
    show(`${START} then read it`);
    expect(shown()).toBe(written(" then read it"));
  });

  it("holds each press afresh, and only for a second", () => {
    show(START);
    press();
    wait(600);
    fire(link(), "pointerup");
    wait(20);
    show(`${START} then`);
    press();
    show(`${START} then read`);
    // The first press's end does not end the second.
    wait(600);
    expect(shown()).toBe(written(" then"));
    wait(400);
    expect(shown()).toBe(written(" then read"));
  });

  it.each([
    ["finger", { pointerId: 2 }], ["button", { button: 1 }],
  ])("counts the second from the first press when a second %s comes down", (_name, second) => {
    show(START);
    press();
    show(`${START} then`);
    wait(600);
    press(link(), second);
    wait(399);
    expect(shown()).toBe(written(""));
    wait(1);
    expect(shown()).toBe(written(" then"));
    // Still down: another one starts no new second.
    press(link(), { pointerId: 3 });
    show(`${START} then read`);
    expect(shown()).toBe(written(" then read"));
  });

  it("holds until the last finger is up, and then holds the next press again", () => {
    show(START);
    press();
    press(link(), { pointerId: 2 });
    show(`${START} then`);
    fire(link(), "pointerup");
    wait(20);
    expect(shown()).toBe(written(""));
    fire(link(), "pointercancel", { pointerId: 2 });
    expect(shown()).toBe(written(" then"));
    press();
    show(`${START} then read`);
    expect(shown()).toBe(written(" then"));
  });

  it("notices a release it was not told of, so that the next press holds", () => {
    show(START);
    press();
    wait(1_000);
    fire(link(), "pointermove", { buttons: 1 });
    fire(link(), "pointermove");
    wait(20);
    press();
    show(`${START} then`);
    expect(shown()).toBe(written(""));
  });

  it("starts no new second for a press that comes before the last one is through", () => {
    show(START);
    press();
    show(`${START} then`);
    for (let clicks = 0; clicks < 9; clicks++) {
      wait(100);
      fire(link(), "pointerup");
      press();
    }
    expect(shown()).toBe(written(""));
    wait(100);
    expect(shown()).toBe(written(" then"));
  });

  it("shows a corrected answer at once", () => {
    show(START);
    press();
    show("Something else");
    expect(shown()).toBe("Something else");
  });

  it("does not hold for the context menu, nor an answer that is done", () => {
    show(START);
    press(link(), { button: 2 });
    show(`${START} then`);
    expect(shown()).toBe(written(" then"));
    show(`${START} then`, { live: false });
    press();
    show(`${START} then read`, { live: false });
    expect(shown()).toBe(written(" then read"));
  });

  it("leaves no listener or timer behind when the chat closes", () => {
    show(START);
    const before = vi.getTimerCount();
    press();
    expect(vi.getTimerCount()).toBe(before + 1);
    act(() => root.unmount());
    expect(vi.getTimerCount()).toBe(before);
    root = createRoot(host);
  });
});
