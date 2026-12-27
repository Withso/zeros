import { describe, expect, it, vi } from "vitest";
import { runMenuAppCommand } from "../menu-app-commands";

function handlers() {
  return { openSettings: vi.fn(), toggleSidebar: vi.fn(), toggleRightPanel: vi.fn(), toggleBothSides: vi.fn(), searchText: vi.fn() };
}

describe("runMenuAppCommand", () => {
  it.each([
    ["settings", "openSettings"],
    ["toggle-sidebar", "toggleSidebar"],
    ["toggle-right-panel", "toggleRightPanel"],
    ["toggle-both-sides", "toggleBothSides"],
    ["search-text", "searchText"],
  ] as const)("runs %s once, and nothing else", (command, handler) => {
    const run = handlers();
    runMenuAppCommand({ command }, run);
    expect(Object.entries(run).flatMap(([name, fn]) => fn.mock.calls.map(() => name))).toEqual([handler]);
  });

  it("ignores unknown commands", () => {
    const run = handlers();
    for (const payload of [{ command: "quit" }, {}, null]) runMenuAppCommand(payload, run);
    expect(Object.values(run).every((fn) => fn.mock.calls.length === 0)).toBe(true);
  });
});
