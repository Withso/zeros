// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { setSendKey, type SendKey } from "../../features/settings/send-key";
import { ShortcutsPalette } from "../shortcuts-palette";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
Element.prototype.scrollIntoView ??= () => {};
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never;

afterEach(() => {
  setSendKey("enter");
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

async function open(sendKey: SendKey, platform: string) {
  vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
  setSendKey(sendKey);
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(createElement(ShortcutsPalette, { open: true, onOpenChange: () => {} })));
  await act(async () => [...document.querySelectorAll("button")].find((tab) => tab.textContent === "Chats")!.click());
  const rows = () => Object.fromEntries([...document.querySelectorAll<HTMLElement>("[data-shortcut-row]")].map((row) =>
    [row.dataset.shortcutRow!, [row.querySelector("span span")!.textContent, ...[...row.querySelectorAll("[data-slot=kbd]")].map((key) => key.textContent)]]));
  return { rows, close: () => act(async () => root.unmount()) };
}

it("lists the message box's keys as they are for the chosen send key, and changes no other row", async () => {
  const enter = await open("enter", "MacIntel"), usual = enter.rows();
  expect(usual).toMatchObject({ "send-message": ["Send message", "↵"], "send-now": ["Send now", "⌘↵"], "insert-line-break": ["Insert line break", "⇧↵"] });
  // The list follows the setting while it is open.
  await act(async () => setSendKey("mod-enter"));
  expect(enter.rows()).toEqual({ ...usual, "send-message": ["Send message", "⌘↵"],
    "send-now": ["Send now (on a selected queued message)", "⌘↵"], "insert-line-break": ["Insert line break", "↵", "⇧↵"] });
  await enter.close();
  const windows = await open("mod-enter", "Win32");
  expect(windows.rows()).toMatchObject({ "send-message": ["Send message", "⌃↵"] });
  await windows.close();
});
