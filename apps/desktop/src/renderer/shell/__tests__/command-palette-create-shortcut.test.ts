// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { CommandPalette } from "../command-palette";
import type { PaletteEntry } from "../command-palette-model";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
Element.prototype.scrollIntoView ??= () => {};
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never;

const create = { id: "action:create-workspace", label: "Create workspace", group: "Actions", category: "actions",
  icon: "plus", target: { type: "action", action: "create-workspace" } } as unknown as PaletteEntry;

describe("⌘N in the command palette", () => {
  // Workspace shortcuts ignore keys inside dialogs, so ⌘N was swallowed while
  // the palette was open. The palette runs its own Create workspace action.
  it("closes the palette and runs Create workspace", async () => {
    const host = document.createElement("div"); document.body.append(host);
    const root = createRoot(host);
    const onSelect = vi.fn(() => true), onDismiss = vi.fn();
    await act(async () => root.render(createElement(CommandPalette, {
      entries: [create], query: "", onQueryChange: () => {}, category: "all", onCategoryChange: () => {},
      workspaceFilter: "active", onWorkspaceFilterChange: () => {}, onDismiss, onSelect,
    })));
    const input = document.querySelector<HTMLInputElement>("[aria-label='Search commands']")!;
    const event = new KeyboardEvent("keydown", { key: "n", code: "KeyN", metaKey: true, bubbles: true, cancelable: true });
    await act(async () => { input.dispatchEvent(event); });
    expect(onSelect).toHaveBeenCalledWith(create);
    expect(onDismiss).toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(true);
    act(() => root.unmount()); host.remove();
  });

  it("runs Create workspace from branch on Shift+Command+N", async () => {
    const fromSource = { ...create, id: "action:create-workspace-from-source",
      target: { type: "action", action: "create-workspace-from-source" } } as unknown as PaletteEntry;
    const host = document.createElement("div"); document.body.append(host);
    const root = createRoot(host);
    const onSelect = vi.fn(() => true), onDismiss = vi.fn();
    await act(async () => root.render(createElement(CommandPalette, {
      entries: [create, fromSource], query: "", onQueryChange: () => {}, category: "all", onCategoryChange: () => {},
      workspaceFilter: "active", onWorkspaceFilterChange: () => {}, onDismiss, onSelect,
    })));
    const input = document.querySelector<HTMLInputElement>("[aria-label='Search commands']")!;
    const event = new KeyboardEvent("keydown", { key: "N", code: "KeyN", metaKey: true, shiftKey: true, bubbles: true, cancelable: true });
    await act(async () => { input.dispatchEvent(event); });
    expect(onSelect).toHaveBeenCalledWith(fromSource);
    expect(onDismiss).toHaveBeenCalled();
    act(() => root.unmount()); host.remove();
  });
});
