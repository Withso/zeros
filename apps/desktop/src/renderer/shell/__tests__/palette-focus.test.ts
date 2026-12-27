// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { PaletteDialog } from "../../shared/ui/primitives/palette-dialog";
import { usePaletteFocus } from "../palette-focus";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root, leave: () => void;
function Palette({ name }: { name: string }) {
  const focus = usePaletteFocus();
  leave = focus.leave;
  return createElement(PaletteDialog, { open: true, title: name, description: name, onCloseAutoFocus: focus.onCloseAutoFocus,
    children: createElement("input", { "aria-label": name, autoFocus: true }) });
}
const show = async (name: string | null) => {
  await act(async () => root.render(name && createElement(Palette, { key: name, name })));
  await act(async () => { await vi.advanceTimersByTimeAsync(20); });
};
const focused = () => document.activeElement?.getAttribute("aria-label") ?? null;

beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML = '<textarea aria-label="message"></textarea><div id="app"></div>';
  document.querySelector("textarea")!.focus();
  root = createRoot(document.querySelector("#app")!);
});
afterEach(async () => {
  await show(null);
  act(() => root.unmount());
  vi.useRealTimers();
  document.body.innerHTML = "";
});

it("gives the keyboard back to what had it", async () => {
  await show("commands");
  expect(focused()).toBe("commands");
  await show(null);
  expect(focused()).toBe("message");
});

it("gives it back also after one palette took the place of another", async () => {
  await show("commands");
  await show("files");
  expect(focused()).toBe("files");
  await show("commands");
  expect(focused()).toBe("commands");
  await show(null);
  expect(focused()).toBe("message");
});

it("leaves it to what the person chose, and starts over the next time", async () => {
  await show("files");
  leave();
  await show(null);
  expect(focused()).not.toBe("message");
  document.querySelector("textarea")!.focus();
  await show("files");
  await show(null);
  expect(focused()).toBe("message");
});
