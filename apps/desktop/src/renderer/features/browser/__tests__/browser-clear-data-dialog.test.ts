// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TooltipProvider } from "@/renderer/shared/ui/primitives/tooltip";
import { BrowserClearDataDialog } from "../browser-clear-data-dialog";

// Frame 03 "Clear cookies…": a confirm with Cancel and the red action, no ✕.

let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

describe("Clear Browser data dialog", () => {
  it("asks with Cancel and the action only", () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const host = document.createElement("div");
    document.body.appendChild(host);
    act(() => {
      root = createRoot(host);
      root.render(
        createElement(
          TooltipProvider,
          null,
          createElement(BrowserClearDataDialog, {
            kind: "cookies",
            onOpenChange: vi.fn(),
            clear: vi.fn(async () => undefined),
          }),
        ),
      );
    });
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain("Clear cookies for every Browser tab?");
    const buttons = [...dialog.querySelectorAll("button:not([aria-hidden])")].map((button) => button.textContent);
    expect(buttons).toEqual(["Cancel", "Clear cookies"]);
  });
});
