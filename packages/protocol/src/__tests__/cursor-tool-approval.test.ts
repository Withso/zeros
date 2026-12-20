import { describe, expect, it } from "vitest";
import {
  CURSOR_TOOL_APPROVAL_TEXT_LIMIT,
  cursorToolApprovalDecision,
  cursorToolApprovalPermission,
} from "../cursor-tool-approval";

const ids = { sessionId: "session-1", toolCallId: "permission-1" };

describe("Cursor tool approval cards", () => {
  it("maps each operation kind onto the existing card", () => {
    expect(cursorToolApprovalPermission({ kind: "write", path: "/repo/a.ts", isNewFile: true, diff: "+one" }, ids)).toMatchObject({
      title: "Auto mode would block this change",
      toolCall: { toolCallId: "permission-1", title: "Create file", kind: "edit", rawInput: { path: "/repo/a.ts", diff: "+one" } },
      nativeRequestId: "permission-1",
    });
    expect(cursorToolApprovalPermission({ kind: "delete", path: "/repo/a.ts" }, ids)?.toolCall).toMatchObject({ kind: "delete", rawInput: { path: "/repo/a.ts" } });
    expect(cursorToolApprovalPermission({ kind: "read", path: "/etc/hosts", reason: "Outside" }, ids)).toMatchObject({
      title: "Auto mode would block reading outside the workspace",
      toolCall: { kind: "read", rawInput: { path: "/etc/hosts", reason: "Outside" } },
    });
    expect(cursorToolApprovalPermission({ kind: "mcp", serverName: "linear", toolName: "create_issue", args: { title: "Bug" } }, ids)).toMatchObject({
      mcpTool: { server: "linear", tool: "create_issue", readOnly: false },
      toolCall: { kind: "mcp", rawInput: { title: "Bug" } },
    });
  });

  it("offers only Approve once or No and never a saved policy", () => {
    const card = cursorToolApprovalPermission({ kind: "shell", command: "ls" }, ids)!;
    expect(card.options.map((option) => option.kind)).toEqual(["allow_once", "reject_once"]);
    expect(card).toMatchObject({ requiresExplicitApproval: true, allowLocalPolicies: false, approveOnce: true });
  });

  it("bounds long text and refuses unknown or malformed requests", () => {
    const diff = "x".repeat(CURSOR_TOOL_APPROVAL_TEXT_LIMIT + 50);
    const rawInput = cursorToolApprovalPermission({ kind: "write", path: "/a", diff }, ids)!.toolCall.rawInput as { diff: string };
    expect(rawInput.diff).toHaveLength(CURSOR_TOOL_APPROVAL_TEXT_LIMIT + 2);
    for (const request of [null, [], { kind: "network" }, { kind: "shell" }, { kind: "write" }, { kind: "mcp", serverName: "x" }])
      expect(cursorToolApprovalPermission(request, ids)).toBeUndefined();
  });

  it("approves only an explicit Approve once", () => {
    expect(cursorToolApprovalDecision({ outcome: { outcome: "selected", optionId: "allow_once" } })).toEqual({ kind: "approved" });
    for (const response of [undefined, { outcome: { outcome: "cancelled" as const } }, { outcome: { outcome: "selected" as const, optionId: "allow_always" } }])
      expect(cursorToolApprovalDecision(response)).toMatchObject({ kind: "rejected" });
  });
});
