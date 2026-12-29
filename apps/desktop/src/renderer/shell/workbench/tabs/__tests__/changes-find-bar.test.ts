// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/renderer/shared/ui/primitives/tooltip";
import { ChangesFindBar } from "../changes-find-bar";
import { parseUnifiedDiffFiles } from "../changes-parse";

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it("keeps find and step with the active Changes pane and restores focus without changing the path filter", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  document.body.innerHTML = `
    <div data-workbench-tab aria-selected="true" tabindex="0" id="tab"></div>
    <div data-testid="changes-toolbar"><button id="toolbar"></button></div>
    <div data-changes-surface>
      <input id="files" value="path">
      <div id="host"></div>
      <div tabindex="0" id="diff"></div>
      <div class="cm-editor" id="editor"></div>
      <div role="dialog" id="dialog"></div>
    </div>
    <div class="xterm" id="term"></div>
    <div id="chat"></div>`;
  const at = (id: string) => document.getElementById(id)!;
  const root = createRoot(at("host"));
  const view = { current: null };
  const redraw = { current: null };
  const files = parseUnifiedDiffFiles("diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old name\n+new name\n");
  const openFile = vi.fn();
  const render = (active: boolean) => act(() => root.render(h(TooltipProvider, null, h(ChangesFindBar, {
    active, scroller: at("diff"), view, redraw, openFile, shows: () => "lines", files, cwd: "/a", refreshKey: 0,
    layout: "unified", queryForFile: file => ({ path: file.path, workspaceId: "/a" }),
  }))));
  const press = (target: HTMLElement, key = "f", shiftKey = false) => {
    target.focus();
    const event = new KeyboardEvent("keydown", { key, code: "Key" + key.toUpperCase(), bubbles: true, cancelable: true, metaKey: key.length === 1, shiftKey });
    act(() => { target.dispatchEvent(event); });
    return event.defaultPrevented;
  };
  try {
    render(true);
    for (const id of ["term", "editor", "dialog", "chat"]) expect(press(at(id))).toBe(false);
    expect(press(document.body)).toBe(false);
    for (const id of ["tab", "toolbar", "files", "diff"]) {
      expect(press(at(id))).toBe(true);
      const input = at("host").querySelector("input")!;
      expect(document.activeElement).toBe(input);
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "name");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(openFile).toHaveBeenCalledWith("x");
      const count = () => at("host").querySelector("[data-find-count]")?.textContent;
      expect(count()).toBe("1 of 2");
      press(input, "Enter", true);
      expect(count()).toBe("2 of 2");
      press(at("diff"), "g");
      expect(count()).toBe("1 of 2");
      press(at("diff"));
      expect(input.selectionEnd).toBe(4);
      press(input, "Escape");
      expect(document.activeElement).toBe(at(id));
      expect((at("files") as HTMLInputElement).value).toBe("path");
    }
    press(at("diff"));
    render(false);
    expect(at("host").querySelector("input")).toBeNull();
    expect(press(at("tab"))).toBe(false);
    render(true);
    at("host").parentElement!.setAttribute("inert", "");
    expect(press(at("tab"))).toBe(false);
  } finally {
    act(() => root.unmount());
  }
});
