import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

const effects = vi.hoisted(() => [] as Array<() => void>);
vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useRef: (value: unknown) => ({ current: value }),
  useState: (value: unknown) => [typeof value === "function" ? value() : value, vi.fn()],
  useCallback: (callback: unknown) => callback,
  useEffect: (effect: () => () => void) => effects.push(effect()),
  useLayoutEffect: () => {},
  useMemo: (make: () => unknown) => make(),
}));

import { PlanReviewCard } from "../plan-review-card";

function press(target: object) {
  const event = Object.assign(new Event("keydown", { cancelable: true }), {
    metaKey: true, ctrlKey: false, altKey: false, shiftKey: true,
    key: "Enter", repeat: false, nativeEvent: { isComposing: false },
  });
  Object.defineProperty(event, "target", { value: target });
  return event;
}

beforeEach(() => vi.stubGlobal("window", new EventTarget()));
afterEach(() => {
  for (const cleanup of effects.splice(0)) cleanup();
  vi.unstubAllGlobals();
});

describe("plan review keyboard approval", () => {
  it("omits the visible approval shortcut hint", () => {
    const rendered = PlanReviewCard({ planText: "Draft", onApprove: vi.fn(), onReject: vi.fn() });
    expect(renderToStaticMarkup(rendered)).not.toContain('data-slot="button-shortcut"');
  });

  it.each(["terminal", "composer", "another chat"])("leaves a pending plan alone from %s focus", (surface) => {
    const approve = vi.fn();
    PlanReviewCard({ planText: "Draft", onApprove: approve, onReject: vi.fn() });
    const elsewhere = { surface };
    const event = press(elsewhere);
    window.dispatchEvent(event);
    expect(approve).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  it.each([
    ["a focused control", {}, true, false, true],
    ["a repeat on a focused control", { repeat: true }, true, false, false],
    ["an inactive pane", {}, false, false, false],
    ["an inert chat", {}, true, true, false],
    ["composition", { nativeEvent: { isComposing: true } }, true, false, false],
    ["an extra modifier", { altKey: true }, true, false, false],
  ] as const)("scopes the shortcut when pressing from %s", (_, options, paneFocused, inert, expected) => {
    const approve = vi.fn();
    const rendered = PlanReviewCard({ planText: "Draft", onApprove: approve, onReject: vi.fn() });
    const focused = {};
    const card = {
      isConnected: true,
      ownerDocument: { activeElement: focused },
      contains: (el: object) => el === focused,
      closest: (selector: string) => selector === "[data-pane-root]"
        ? { getAttribute: () => String(paneFocused) }
        : inert ? {} : null,
    };
    const event = Object.assign(press(focused), options);
    Object.defineProperty(event, "currentTarget", { value: card });
    rendered.props.onKeyDown(event);
    expect(approve).toHaveBeenCalledTimes(expected ? 1 : 0);
    expect(event.defaultPrevented).toBe(expected || "repeat" in options);
  });
});
