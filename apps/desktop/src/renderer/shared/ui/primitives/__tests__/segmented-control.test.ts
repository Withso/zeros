// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SegmentedControl } from "../segmented-control";
import { TooltipProvider } from "../tooltip";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
const key = (target: Element, name: string) =>
  act(() => { target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true })); });
const options = [
  { value: "off", label: "Off" },
  { value: "ask", label: "Ask", disabled: true, disabledReason: "Not supported yet" },
  { value: "allow", label: "Allow" },
] as const;
const render = (props: Partial<Parameters<typeof SegmentedControl>[0]> & { onValueChange: (value: string) => void }) =>
  act(() => root.render(createElement(TooltipProvider, null, createElement(SegmentedControl, {
    "aria-label": "Tool policy", value: "off", options, ...props,
  }))));
const radios = () => [...host.querySelectorAll('[role="radio"]')] as HTMLButtonElement[];

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("a segmented control", () => {
  it("is a named radiogroup with one tab stop on the chosen segment, filled with selected-bg", () => {
    render({ onValueChange: () => {} });
    expect(host.querySelector('[role="radiogroup"]')!.getAttribute("aria-label")).toBe("Tool policy");
    expect(radios().map((radio) => radio.tabIndex)).toEqual([0, -1, -1]);
    expect(radios()[0]!.classList).toContain("bg-selected-bg");
    // Choosing changes the fill and text only: never an edge, ring or shadow.
    const on = new Set(radios()[0]!.classList);
    const off = new Set(radios()[2]!.classList);
    expect([...on].filter((cls) => !off.has(cls)).sort()).toEqual(["bg-selected-bg", "text-fg1"]);
    expect(radios()[2]!.classList).not.toContain("bg-selected-bg");
  });

  it("arrows move focus and choose, skipping unavailable segments and wrapping", () => {
    const onValueChange = vi.fn();
    render({ onValueChange });
    radios()[0]!.focus();
    key(radios()[0]!, "ArrowRight");
    expect(onValueChange).toHaveBeenLastCalledWith("allow");
    expect(document.activeElement).toBe(radios()[2]);
    key(radios()[2]!, "ArrowDown");
    expect(onValueChange).toHaveBeenLastCalledWith("off");
    expect(document.activeElement).toBe(radios()[0]);
    key(radios()[0]!, "ArrowLeft");
    expect(onValueChange).toHaveBeenLastCalledWith("allow");
    key(radios()[0]!, "Enter");
    expect(onValueChange).toHaveBeenCalledTimes(3);
  });

  it("an unavailable segment keeps its reason and ignores clicks", () => {
    const onValueChange = vi.fn();
    render({ onValueChange });
    const ask = radios()[1]!;
    expect(ask.getAttribute("aria-disabled")).toBe("true");
    expect(ask.disabled).toBe(false);
    act(() => ask.click());
    expect(onValueChange).not.toHaveBeenCalled();
  });

  it("sizes are 24 and 20", () => {
    render({ onValueChange: () => {} });
    expect(radios()[0]!.classList).toContain("h-6");
    render({ onValueChange: () => {}, size: "inline" });
    expect(radios()[0]!.classList).toContain("h-5");
  });

  it("a disabled group disables every segment", () => {
    render({ onValueChange: () => {}, disabled: true });
    expect(radios().every((radio) => radio.disabled)).toBe(true);
  });
});
