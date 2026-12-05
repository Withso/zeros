// @vitest-environment jsdom
import { act, createElement, createRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { Tooltip, TooltipProvider } from "../tooltip";
import { Toolbar, ToolbarText } from "../toolbar";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  vi.restoreAllMocks();
});

// A Tooltip's asChild trigger hands its child a ref, as the message time does.
it("forwards its ref, so a Tooltip can anchor on it without a React warning", () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const ref = createRef<HTMLSpanElement>();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() => root.render(createElement(TooltipProvider, null,
    createElement(Toolbar, { size: "inline", "aria-label": "Message actions" },
      createElement(Tooltip, {
        label: "Sent 11:30 AM",
        children: createElement(ToolbarText, { ref, className: "text-fg3" }, "11:30 AM"),
      })))));
  expect(ref.current).toBeInstanceOf(HTMLSpanElement);
  expect(ref.current?.textContent).toBe("11:30 AM");
  expect(error.mock.calls.map((call) => String(call[0])).join("\n")).not.toMatch(/cannot be given refs/);
  act(() => root.unmount());
  host.remove();
});
