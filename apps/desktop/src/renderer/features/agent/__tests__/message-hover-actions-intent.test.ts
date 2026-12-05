// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { MessageHoverActions } from "../message-hover-actions";

let root: Root | null = null;
afterEach(() => { act(() => root?.unmount()); root = null; document.body.innerHTML = ""; });

function mount(onEdit: () => void) {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root!.render(createElement(MessageHoverActions, { text: "hello", timeLabel: "Sent", onEdit, revealClassName: "" })));
  return {
    bar: host.querySelector<HTMLElement>("[data-message-hover-actions]")!,
    edit: host.querySelector<HTMLButtonElement>('button[aria-label="Edit message"]')!,
  };
}
const click = (target: HTMLElement, detail: number) =>
  act(() => { target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail })); });
const pointer = (target: HTMLElement, type: "pointermove" | "pointerleave") =>
  act(() => { target.dispatchEvent(new MouseEvent(type, { bubbles: type === "pointermove" })); });

// Regression (U5): another Mac's prompt arrived as Tester 2 clicked a card below it. The new bubble slid under the
// still pointer, hover revealed its Edit button there, and the click opened an inline edit composer.
it("ignores a pointer click on an action the pointer never moved over", () => {
  const onEdit = vi.fn();
  const { edit } = mount(onEdit);
  click(edit, 1);
  expect(onEdit).not.toHaveBeenCalled();
});

it("acts once the pointer has moved over the bar, until it leaves again", () => {
  const onEdit = vi.fn();
  const { bar, edit } = mount(onEdit);
  pointer(edit, "pointermove");
  click(edit, 1);
  expect(onEdit).toHaveBeenCalledOnce();
  pointer(bar, "pointerleave");
  click(edit, 1);
  expect(onEdit).toHaveBeenCalledOnce();
});

it("keeps keyboard activation", () => {
  const onEdit = vi.fn();
  const { edit } = mount(onEdit);
  click(edit, 0);
  expect(onEdit).toHaveBeenCalledOnce();
});
