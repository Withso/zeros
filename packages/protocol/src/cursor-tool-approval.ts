import type { RequestPermissionRequest, RequestPermissionResponse, ToolCall } from "./agent-events";

/** The decision @cursor/sdk 1.6.1's `onToolApproval` handler returns. */
export type CursorToolApprovalDecision =
  | { kind: "approved" }
  | { kind: "rejected"; reason: string };

export const CURSOR_TOOL_APPROVAL_REJECTED = "The person declined this action.";
/** Card copy is bounded; the SDK sends whole new files as the write diff. */
export const CURSOR_TOOL_APPROVAL_TEXT_LIMIT = 16 * 1024;

const OPTIONS = [
  { optionId: "allow_once", name: "Approve once", kind: "allow_once" },
  { optionId: "reject_once", name: "No", kind: "reject_once" },
] as const;

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value : undefined;

const bounded = (value: string): string =>
  value.length > CURSOR_TOOL_APPROVAL_TEXT_LIMIT ? `${value.slice(0, CURSOR_TOOL_APPROVAL_TEXT_LIMIT)}\n…` : value;

const reasonOf = (request: Record<string, unknown>) => {
  const reason = text(request.reason);
  return reason ? { reason: bounded(reason) } : {};
};

/** A permission card for one operation Cursor's Auto-review would refuse
 * (`ToolApprovalRequest`). Unknown kinds, which the SDK may add in minor
 * releases, and malformed requests return undefined and are rejected. Every
 * answer covers this call only, so saved chat policies never apply. */
export function cursorToolApprovalPermission(
  request: unknown,
  ids: { sessionId: string; toolCallId: string },
): RequestPermissionRequest | undefined {
  if (!request || typeof request !== "object" || Array.isArray(request)) return;
  const raw = request as Record<string, unknown>;
  const nativeToolCallId = text(raw.toolCallId);
  const base = { toolCallId: ids.toolCallId, status: "pending" as const, ...(nativeToolCallId ? { nativeToolCallId } : {}) };
  let toolCall: ToolCall;
  let title: string;
  let mcpTool: RequestPermissionRequest["mcpTool"];
  switch (raw.kind) {
    case "shell": {
      const command = text(raw.command);
      if (!command) return;
      toolCall = { ...base, title: "Shell", kind: "execute",
        rawInput: { command: bounded(command), ...(text(raw.workingDirectory) ? { cwd: raw.workingDirectory } : {}), ...reasonOf(raw) } };
      title = "Auto mode would block this command";
      break;
    }
    case "write": {
      const path = text(raw.path);
      if (!path) return;
      const diff = text(raw.diff);
      toolCall = { ...base, title: raw.isNewFile === true ? "Create file" : "Edit file", kind: "edit",
        rawInput: { path, ...(diff ? { diff: bounded(diff) } : {}), ...reasonOf(raw) } };
      title = "Auto mode would block this change";
      break;
    }
    case "delete": {
      const path = text(raw.path);
      if (!path) return;
      toolCall = { ...base, title: "Delete file", kind: "delete", rawInput: { path } };
      title = "Auto mode would block deleting this file";
      break;
    }
    case "read": {
      const path = text(raw.path);
      if (!path) return;
      toolCall = { ...base, title: "Read file", kind: "read", rawInput: { path, ...reasonOf(raw) } };
      title = "Auto mode would block reading outside the workspace";
      break;
    }
    case "mcp": {
      const server = text(raw.serverName), tool = text(raw.toolName);
      if (!server || !tool) return;
      const args = raw.args && typeof raw.args === "object" && !Array.isArray(raw.args) ? raw.args : {};
      toolCall = { ...base, title: tool, kind: "mcp", rawInput: args };
      mcpTool = { server, tool, readOnly: false };
      title = "Auto mode would block this tool call";
      break;
    }
    default:
      return;
  }
  return {
    sessionId: ids.sessionId,
    toolCall,
    options: OPTIONS.map((option) => ({ ...option })),
    title,
    requiresExplicitApproval: true,
    allowLocalPolicies: false,
    approveOnce: true,
    ...(mcpTool ? { mcpTool } : {}),
    nativeRequestId: nativeToolCallId ?? ids.toolCallId,
  };
}

/** Only an explicit Approve once runs the operation; anything else, including
 * an option this request never offered, a cancel or a timeout, rejects it. */
export function cursorToolApprovalDecision(response: RequestPermissionResponse | undefined): CursorToolApprovalDecision {
  const outcome = response?.outcome;
  return outcome?.outcome === "selected" && outcome.optionId === "allow_once"
    ? { kind: "approved" }
    : { kind: "rejected", reason: CURSOR_TOOL_APPROVAL_REJECTED };
}
