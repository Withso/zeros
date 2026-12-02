// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CREATE_OPEN_TYPING_WINDOW_MS, useCreateOpenFocus } from "../create-open-focus";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let cleanup: (() => void) | null = null;
afterEach(() => { cleanup?.(); cleanup = null; vi.useRealTimers(); document.body.innerHTML = ""; });

function mount() {
  const result: { current: ReturnType<typeof useCreateOpenFocus> | null } = { current: null };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  function Probe() { result.current = useCreateOpenFocus(); return null; }
  act(() => root.render(createElement(Probe)));
  cleanup = () => act(() => root.unmount());
  return result;
}

const key = (k: string, init: KeyboardEventInit = {}, target: EventTarget = document.body) => {
  const event = new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...init });
  act(() => { target.dispatchEvent(event); });
  return event;
};

describe("Create's open focus request", () => {
  it("keeps printable keys typed before the prompt is ready and hands them over once", () => {
    const focus = mount();
    expect(focus.current!.requested).toBe(true);
    expect(key("a").defaultPrevented).toBe(true);
    key("b");
    key(" ");
    key("Enter");
    key("v", { metaKey: true });
    key("x", { isComposing: true });
    let text = "";
    act(() => { text = focus.current!.take(); });
    expect(text).toBe("ab ");
    expect(focus.current!.requested).toBe(false);
    expect(key("c").defaultPrevented).toBe(false);
  });

  it("leaves keys typed into another field alone and stops asking for focus", () => {
    const focus = mount();
    const input = document.body.appendChild(document.createElement("input"));
    expect(key("a", {}, input).defaultPrevented).toBe(false);
    expect(focus.current!.requested).toBe(false);
  });

  it("keeps keys typed while the button that opened Create still has focus", () => {
    const focus = mount();
    const button = document.body.appendChild(document.createElement("button"));
    expect(key(" ", {}, button).defaultPrevented).toBe(true);
    key("a", {}, button);
    const menu = document.body.appendChild(document.createElement("div"));
    menu.setAttribute("role", "menu");
    const item = menu.appendChild(document.createElement("button"));
    expect(key("b", {}, item).defaultPrevented).toBe(false);
    let text = "";
    act(() => { text = focus.current!.take(); });
    expect(text).toBe(" a");
  });

  it("gives up the request when the user clicks or tabs elsewhere", () => {
    const clicked = mount();
    act(() => { window.dispatchEvent(new Event("pointerdown")); });
    expect(clicked.current!.requested).toBe(false);
    cleanup!();
    const tabbed = mount();
    key("Tab");
    expect(tabbed.current!.requested).toBe(false);
  });

  it("stops keeping keys after its short window but still focuses a late prompt", () => {
    vi.useFakeTimers();
    const focus = mount();
    act(() => { vi.advanceTimersByTime(CREATE_OPEN_TYPING_WINDOW_MS + 1); });
    expect(key("a").defaultPrevented).toBe(false);
    expect(focus.current!.requested).toBe(true);
  });
});
