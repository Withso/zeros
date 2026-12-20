// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { PermissionCard } from "../permission-card";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import type { RequestPermissionRequest } from "../../../platform/bridge/agent-events";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let host: HTMLDivElement | null = null;
let root: Root | null = null;
afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  host = root = null;
  vi.restoreAllMocks();
});

const request = {
  sessionId: "s",
  toolCall: { toolCallId: "t", title: "Run tests", kind: "execute", status: "pending", rawInput: {} },
  options: [
    { optionId: "yes", name: "Allow once", kind: "allow_once" },
    { optionId: "no", name: "Deny", kind: "reject_once" },
  ],
} as unknown as RequestPermissionRequest;

it("leaves Shift+Command+Backspace to Stop instead of answering No", async () => {
  const now = vi.spyOn(performance, "now").mockReturnValue(0);
  const onRespond = vi.fn();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(createElement(TooltipProvider, null,
    createElement(PermissionCard, { request, onRespond, chatId: "c", cwd: null }))));
  now.mockReturnValue(10_000);
  const press = (init: KeyboardEventInit) =>
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true, ...init }));

  press({ shiftKey: true, metaKey: true });
  press({ shiftKey: true, ctrlKey: true });
  expect(onRespond).not.toHaveBeenCalled();

  press({});
  expect(onRespond).toHaveBeenCalledWith({ outcome: { outcome: "selected", optionId: "no" } });
});
