// @vitest-environment jsdom
import { act, createElement, useRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { useWriting } from "../use-writing";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
afterEach(() => { vi.restoreAllMocks(); });

it("knows that somebody writes in the box: a letter came just now, and the keyboard is still there", () => {
  let now = 100;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  let writes = () => false;
  function Box() {
    const card = useRef<HTMLDivElement>(null), { onInput, isWriting } = useWriting(card);
    writes = isWriting;
    return createElement("div", { onInput }, createElement("input", { className: "answer" }), createElement("div", { ref: card }, createElement("textarea")));
  }
  const host = document.body.appendChild(document.createElement("div"));
  act(() => createRoot(host).render(createElement(Box)));
  const type = (selector: string) => { const field = host.querySelector<HTMLElement>(selector)!; field.focus(); act(() => void field.dispatchEvent(new Event("input", { bubbles: true }))); };
  expect(writes()).toBe(false);
  type(".answer");
  expect(writes()).toBe(false);
  type("textarea");
  expect(writes()).toBe(true);
  now += 1_999;
  expect(writes()).toBe(true);
  now += 1;
  expect(writes()).toBe(false);
  type("textarea");
  host.querySelector<HTMLElement>(".answer")!.focus();
  expect(writes()).toBe(false);
});
