// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useSettingsEscape } from "../settings-escape";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let cleanup: (() => void) | null = null;
afterEach(() => { cleanup?.(); cleanup = null; document.body.innerHTML = ""; });

function mount(active: boolean, onBack: () => void, markup = "") {
  const host = document.createElement("div");
  host.innerHTML = markup;
  document.body.append(host);
  const root = createRoot(host.appendChild(document.createElement("div")));
  function Probe() { useSettingsEscape(active, onBack); return null; }
  act(() => root.render(createElement(Probe)));
  cleanup = () => act(() => root.unmount());
  return host;
}

const escape = (target: EventTarget = document.body, init: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
};

describe("Escape on the Settings page", () => {
  it("goes back when nothing else owns the key", () => {
    const onBack = vi.fn();
    mount(true, onBack);
    expect(escape().defaultPrevented).toBe(true);
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it("does nothing while Settings is hidden", () => {
    const onBack = vi.fn();
    mount(false, onBack);
    escape();
    expect(onBack).not.toHaveBeenCalled();
  });

  it("first leaves a focused text field, then goes back", () => {
    const onBack = vi.fn();
    const host = mount(true, onBack, '<input aria-label="Name" />');
    const input = host.querySelector("input")!;
    input.focus();
    escape(input);
    expect(onBack).not.toHaveBeenCalled();
    expect(document.activeElement).not.toBe(input);
    escape();
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it("leaves Escape to an open dialog or menu, and to handled or composing keys", () => {
    const onBack = vi.fn();
    const host = mount(true, onBack, '<div role="dialog" data-state="open"><button>OK</button></div>');
    escape(host.querySelector("button")!);
    host.querySelector("[role=dialog]")!.remove();
    const handled = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    handled.preventDefault();
    document.body.dispatchEvent(handled);
    escape(document.body, { isComposing: true });
    escape(document.body, { metaKey: true });
    expect(onBack).not.toHaveBeenCalled();
  });
});
