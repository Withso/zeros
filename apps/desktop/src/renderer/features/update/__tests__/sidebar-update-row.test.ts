// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { SidebarUpdateRow } from "../sidebar-update-row";
import { setUpdatePrompt, updatePromptHosted, type UpdatePrompt } from "../update-prompt";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement, root: Root;
const prompt = (extra: Partial<UpdatePrompt> = {}): UpdatePrompt => ({
  version: "1.2.3", restartLabel: "Restart", onSeeChanges: vi.fn(), onRestart: vi.fn(), onDismiss: vi.fn(), ...extra,
});
const mount = (hidden = false) => act(() => root.render(createElement(SidebarUpdateRow, { hidden })));
const buttons = () => [...host.querySelectorAll("button")];

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  act(() => setUpdatePrompt(null));
});

it("shows nothing until an update is staged, then one row with Restart and its options", () => {
  mount();
  expect(host.textContent).toBe("");
  const staged = prompt();
  act(() => setUpdatePrompt(staged));
  expect(host.textContent).toContain("Update ready");
  expect(buttons().map((button) => button.textContent || button.getAttribute("aria-label"))).toEqual(["Restart", "Update options"]);
  act(() => buttons()[0]!.click());
  expect(staged.onRestart).toHaveBeenCalledOnce();
  act(() => setUpdatePrompt(null));
  expect(host.textContent).toBe("");
});

it("offers the deferred restart first while work is running, and names a restart past the setup wait", () => {
  mount();
  const working = prompt({ activity: "Agents running", onRestartWhenIdle: vi.fn() });
  act(() => setUpdatePrompt(working));
  expect(buttons()[0]!.textContent).toBe("Restart when idle");
  act(() => buttons()[0]!.click());
  expect(working.onRestartWhenIdle).toHaveBeenCalledOnce();
  expect(working.onRestart).not.toHaveBeenCalled();
  act(() => setUpdatePrompt(prompt({ activity: "Setup still running", restartLabel: "Restart anyway" })));
  expect(buttons()[0]!.textContent).toBe("Restart anyway");
});

it("counts as the prompt's host only while its sidebar is shown", () => {
  expect(updatePromptHosted()).toBe(false);
  mount();
  expect(updatePromptHosted()).toBe(true);
  act(() => setUpdatePrompt(prompt()));
  mount(true);
  expect(updatePromptHosted()).toBe(false);
  expect(host.textContent).toBe("");
  mount();
  expect(updatePromptHosted()).toBe(true);
  act(() => root.unmount());
  expect(updatePromptHosted()).toBe(false);
  root = createRoot(host);
});
