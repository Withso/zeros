// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "../hover-card";

beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); document.body.replaceChildren(); });

/** The pointer enters from outside the page's elements, as after a menu closed over the row. */
function pointer(type: "pointerover" | "pointerout", target: Element, timeStamp: number) {
  const event = new MouseEvent(type, { bubbles: true, relatedTarget: null });
  Object.defineProperties(event, { pointerType: { value: "mouse" }, timeStamp: { value: timeStamp } });
  act(() => { target.dispatchEvent(event); });
}

it.each([["once", 1], ["twice", 2]])("opens no card after the pointer has left, with its entry reported %s", async (_, times) => {
  const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
  await act(async () => root.render(createElement(HoverCard, { openDelay: 350 },
    createElement(HoverCardTrigger, { asChild: true }, createElement("button", null, "Row")), createElement(HoverCardContent, null, "Card"))));
  const row = host.querySelector("button")!, card = () => document.querySelector("[data-slot=hover-card-content]");
  for (let time = 0; time < times; time++) pointer("pointerover", row, 100);
  pointer("pointerout", row, 130);
  await act(async () => { vi.advanceTimersByTime(1_000); });
  expect(card()).toBeNull();
  // A later entry still opens it.
  for (let time = 0; time < times; time++) pointer("pointerover", row, 2_000);
  await act(async () => { vi.advanceTimersByTime(400); });
  expect(card()).not.toBeNull();
  await act(async () => root.unmount());
});
