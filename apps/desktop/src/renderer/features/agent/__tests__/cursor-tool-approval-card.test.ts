// @vitest-environment jsdom
// Cursor's Auto-review approvals (@cursor/sdk 1.6.1 onToolApproval) use the
// existing PermissionCard: an explicit Approve once / No gate that starts on
// No, with the change's diff when Cursor sends one.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { cursorToolApprovalPermission } from "@zeros/protocol/cursor-tool-approval";

import { PermissionCard } from "../permission-card";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let host: HTMLDivElement | null = null;
let root: Root | null = null;
afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  host = root = null;
  vi.restoreAllMocks();
});

const ids = { sessionId: "s", toolCallId: "p1" };

async function render(request: unknown, onRespond = vi.fn()) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(createElement(TooltipProvider, null,
    createElement(PermissionCard, { request: request as never, onRespond, chatId: "c", cwd: "/repo" }))));
  return onRespond;
}

it("starts an MCP tool call Auto mode would block on No, and Enter answers No", async () => {
  const now = vi.spyOn(performance, "now").mockReturnValue(0);
  const request = cursorToolApprovalPermission({ kind: "mcp", serverName: "linear", toolName: "create_issue", args: { title: "Bug" } }, ids);
  const onRespond = await render(request);
  expect(host!.textContent).toContain("Auto mode would block this tool call");
  const buttons = [...host!.querySelectorAll("button")];
  expect(buttons.map((button) => button.textContent)).toEqual(["No", "Approve once"]);
  expect(document.activeElement).toBe(buttons[0]);
  now.mockReturnValue(10_000);
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  expect(onRespond).toHaveBeenCalledWith({ outcome: { outcome: "selected", optionId: "reject_once" } });
});

it("shows the file and the change Cursor would write", async () => {
  await render(cursorToolApprovalPermission(
    { kind: "write", path: "/repo/src/a.ts", isNewFile: false, diff: "-old\n+new", reason: "Edits outside the plan" }, ids));
  expect(host!.textContent).toContain("Auto mode would block this change");
  expect(host!.textContent).toContain("src/a.ts");
  expect(host!.querySelector("[data-permission-diff]")?.textContent).toBe("-old\n+new");
  expect([...host!.querySelectorAll("button")].map((button) => button.textContent)).toEqual(["Approve once", "No↵"]);
});
