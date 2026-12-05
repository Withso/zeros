// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { SuggestionStore } from "../composer-editor/suggestion";
import { ComposerSuggestionPopup } from "../composer-editor/suggestion-popup";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
Element.prototype.scrollIntoView ??= () => {};
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never;

const items = ["src/a.ts", "src/b.ts", "src/c.ts"].map(path => ({
  id: path, kind: "file", query: path, label: path.split("/")[1], hint: "src", token: `\`${path}\``, expansion: path,
}));
let cleanup: (() => void) | null = null;
afterEach(() => { cleanup?.(); cleanup = null; });

describe("@ menu accessibility", () => {
  // Focus stays in the editor while the menu is open, so assistive tools only
  // learn about the menu and its highlighted row through ARIA on the editor.
  it("exposes a listbox and points the editor at the highlighted option", async () => {
    const editor = document.createElement("div");
    editor.setAttribute("contenteditable", "true");
    const host = document.createElement("div");
    document.body.append(editor, host);
    const store = new SuggestionStore();
    const root = createRoot(host);
    cleanup = () => { act(() => root.unmount()); editor.remove(); host.remove(); };
    await act(async () => root.render(createElement(TooltipProvider, null,
      createElement(ComposerSuggestionPopup, { store, agentId: null }))));
    await act(async () => store.open("@", { query: "", items: items as never, status: "ready", command: () => {},
      anchor: { element: editor, getBoundingClientRect: () => new DOMRect(), dismiss: () => {} } }));
    const listbox = document.querySelector("[role='listbox']");
    expect(listbox).not.toBeNull();
    expect(listbox!.querySelectorAll("[role='option']")).toHaveLength(3);
    expect(editor.getAttribute("aria-controls")).toBe(listbox!.id);
    const active = () => document.getElementById(editor.getAttribute("aria-activedescendant") ?? "");
    expect(active()?.getAttribute("aria-selected")).toBe("true");
    expect(active()?.textContent).toContain("a.ts");
    await act(async () => store.move(1));
    expect(active()?.textContent).toContain("b.ts");
    await act(async () => store.close());
    expect(editor.hasAttribute("aria-activedescendant")).toBe(false);
    expect(editor.hasAttribute("aria-controls")).toBe(false);
  });

  it("points at the highlighted row of the slash menu's current tab", async () => {
    const editor = document.createElement("div");
    const host = document.createElement("div");
    document.body.append(editor, host);
    const store = new SuggestionStore();
    const root = createRoot(host);
    cleanup = () => { act(() => root.unmount()); editor.remove(); host.remove(); };
    await act(async () => root.render(createElement(TooltipProvider, null,
      createElement(ComposerSuggestionPopup, { store, agentId: null }))));
    const commands = [
      { name: "fixture", description: "Run a command", kind: "command" },
      { name: "compact", description: "Compact the session", kind: "command" },
      { name: "report", description: "Collect diagnostics", kind: "skill" },
      { name: "legacy", description: "Unclassified command" },
    ] as const;
    await act(async () => store.open("/", { query: "", items: [...commands], status: "ready", command: () => {},
      anchor: { element: editor, getBoundingClientRect: () => new DOMRect(), dismiss: () => {} } }));
    const active = () => document.getElementById(editor.getAttribute("aria-activedescendant") ?? "");
    const listbox = () => document.querySelector("[role='listbox']");
    expect(listbox()?.id).toBe(editor.getAttribute("aria-controls"));
    expect(active()?.textContent).toContain("fixture");
    await act(async () => store.setSlashTab("skills"));
    expect(listbox()?.querySelectorAll("[role='option']")).toHaveLength(1);
    expect(active()?.textContent).toContain("report");
    await act(async () => store.setSlashTab("commands"));
    expect(listbox()?.querySelectorAll("[role='option']")).toHaveLength(3);
    await act(async () => store.move(1));
    expect(active()?.textContent).toContain("compact");
    await act(async () => store.move(1));
    expect(active()?.textContent).toContain("legacy");
  });
});
