// @vitest-environment jsdom
import { act, createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createPortal } from "react-dom";
import { afterEach, beforeEach, expect, it } from "vitest";

import { useDesignFieldLeftFirst } from "../design-leave-field";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root, host: HTMLElement, left: string[];

function Field({ name, shown }: { name: string; shown: boolean }) {
  return createElement("input", { "aria-label": name, onBlur: () => { if (shown) left.push(name); } });
}

/** The places of the tab where something is typed. A field takes nothing once
 * its surface is off, as the real ones. */
function Surface({ active }: { active: boolean }) {
  const ref = useRef<HTMLElement | null>(null), shown = useDesignFieldLeftFirst(active, ref);
  const field = (name: string) => createElement(Field, { name, shown });
  return createElement("section", { ref, "data-shown": `${shown}` },
    createElement("header", null, field("Page title")),
    createElement("div", { "data-design-canvas-viewport": "" }, field("Rename Launch home")),
    createElement("aside", { "data-design-inspector": "" }, field("Opacity"),
      createElement("div", { "data-design-panel-row": "" }, field("Layer name"))),
    createElement("div", { "data-design-card": "layers" },
      createElement("div", { "data-design-panel-row": "" }, field("Layer name in the card"))),
    createPortal(createElement("div", { "data-design-popover": "" }, field("Fill value")), document.body));
}

const show = (active: boolean) => act(() => root.render(createElement(Surface, { active })));

beforeEach(() => {
  left = [];
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  show(true);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

const hideWhileTyping = (name: string) => {
  act(() => document.querySelector<HTMLInputElement>(`[aria-label="${name}"]`)!.focus());
  show(false);
  expect(host.querySelector("section")!.dataset.shown).toBe("false");
  return left;
};

it.each(["Opacity", "Fill value"])("a value typed in %s is taken before the tab is off", (name) => {
  expect(hideWhileTyping(name)).toEqual([name]);
});

it.each(["Layer name", "Layer name in the card", "Rename Launch home", "Page title"])("an unfinished name is dropped: %s", (name) => {
  expect(hideWhileTyping(name)).toEqual([]);
});
