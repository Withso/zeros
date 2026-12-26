// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { runMenuAppCommand } from "../menu-app-commands";

function handlers() {
  return { openSettings: vi.fn(), toggleSidebar: vi.fn(), toggleRightPanel: vi.fn() };
}

describe("runMenuAppCommand", () => {
  it("opens Settings even from a text field", () => {
    const run = handlers();
    runMenuAppCommand({ command: "settings", fromKey: true }, run, document.createElement("textarea"));
    expect(run.openSettings).toHaveBeenCalledOnce();
  });

  it("toggles each panel from a click, whatever has focus", () => {
    const run = handlers();
    const input = document.createElement("input");
    runMenuAppCommand({ command: "toggle-sidebar", fromKey: false }, run, input);
    runMenuAppCommand({ command: "toggle-right-panel", fromKey: false }, run, input);
    expect(run.toggleSidebar).toHaveBeenCalledOnce();
    expect(run.toggleRightPanel).toHaveBeenCalledOnce();
  });

  // The key comes this way from a Browser tab, whose page is a view of its own. This window's focus is then
  // wherever it was before, often in the message box.
  it("toggles the sidebar with its key while a text field keeps this window's focus", () => {
    const run = handlers();
    runMenuAppCommand({ command: "toggle-sidebar", fromKey: true }, run, document.createElement("textarea"));
    expect(run.toggleSidebar).toHaveBeenCalledOnce();
  });

  it("leaves the right panel's key pressed in a text field to the field", () => {
    const run = handlers();
    runMenuAppCommand({ command: "toggle-right-panel", fromKey: true }, run, document.createElement("input"));
    expect(run.toggleRightPanel).not.toHaveBeenCalled();
  });

  it("toggles from a panel key outside text fields, including a terminal", () => {
    const run = handlers();
    const terminal = document.createElement("div");
    terminal.className = "xterm";
    const input = document.createElement("textarea");
    terminal.append(input);
    runMenuAppCommand({ command: "toggle-sidebar", fromKey: true }, run, document.body);
    runMenuAppCommand({ command: "toggle-right-panel", fromKey: true }, run, input);
    expect(run.toggleSidebar).toHaveBeenCalledOnce();
    expect(run.toggleRightPanel).toHaveBeenCalledOnce();
  });

  it("ignores unknown commands", () => {
    const run = handlers();
    runMenuAppCommand({ command: "quit", fromKey: false }, run, null);
    runMenuAppCommand(null, run, null);
    expect(Object.values(run).every((fn) => fn.mock.calls.length === 0)).toBe(true);
  });
});
