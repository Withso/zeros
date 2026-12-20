import type { RequestPermissionRequest, RequestPermissionResponse, ToolCall } from "./agent-events";

/** The decision @cursor/sdk 1.6.1's `onToolApproval` handler returns. */
export type CursorToolApprovalDecision =
  | { kind: "approved" }
  | { kind: "rejected"; reason: string };

export const CURSOR_TOOL_APPROVAL_DECLINED = "The person declined this action.";
export const CURSOR_TOOL_APPROVAL_UNANSWERED = "This action needs approval and no one approved it.";
/** Display-only text (the diff, a reason) is cut here with a mark; the SDK
 * sends whole new files as the write diff. */
export const CURSOR_TOOL_APPROVAL_TEXT_LIMIT = 16 * 1024;
/** What would run must be shown whole, so a longer value is refused unasked. */
const EXACT_LIMITS = { command: 16 * 1024, path: 4096, workingDirectory: 4096, serverName: 200, toolName: 200 } as const;
const MAX_ARGS_JSON = 32 * 1024;

const OPTIONS = [
  { optionId: "allow_once", name: "Approve once", kind: "allow_once" },
  { optionId: "reject_once", name: "No", kind: "reject_once" },
] as const;

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value : undefined;

/** undefined when absent or too long to show whole. */
const exact = (request: Record<string, unknown>, key: keyof typeof EXACT_LIMITS): string | undefined => {
  const value = text(request[key]);
  return value && value.length <= EXACT_LIMITS[key] ? value : undefined;
};
const tooLong = (request: Record<string, unknown>, key: keyof typeof EXACT_LIMITS) =>
  typeof request[key] === "string" && (request[key] as string).length > EXACT_LIMITS[key];

const argsOf = (value: unknown): Record<string, unknown> | undefined => {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  try {
    return (JSON.stringify(value)?.length ?? 0) <= MAX_ARGS_JSON ? value as Record<string, unknown> : undefined;
  } catch {
    return;
  }
};

const bounded = (value: string): string =>
  value.length > CURSOR_TOOL_APPROVAL_TEXT_LIMIT ? `${value.slice(0, CURSOR_TOOL_APPROVAL_TEXT_LIMIT)}\n…` : value;

const reasonOf = (request: Record<string, unknown>) => {
  const reason = text(request.reason);
  return reason ? { reason: bounded(reason) } : {};
};

/** A permission card for one operation Cursor's Auto-review would refuse
 * (`ToolApprovalRequest`). Unknown kinds, which the SDK may add in minor
 * releases, malformed requests and anything too large to show whole return
 * undefined and are rejected unasked. Every answer covers this call only, so
 * saved chat policies never apply. */
export function cursorToolApprovalPermission(
  request: unknown,
  ids: { sessionId: string; toolCallId: string },
): RequestPermissionRequest | undefined {
  if (!request || typeof request !== "object" || Array.isArray(request)) return;
  const raw = request as Record<string, unknown>;
  if ((Object.keys(EXACT_LIMITS) as Array<keyof typeof EXACT_LIMITS>).some((key) => tooLong(raw, key))) return;
  const nativeToolCallId = text(raw.toolCallId);
  const base = { toolCallId: ids.toolCallId, status: "pending" as const, ...(nativeToolCallId ? { nativeToolCallId } : {}) };
  let toolCall: ToolCall;
  let title: string;
  let mcpTool: RequestPermissionRequest["mcpTool"];
  switch (raw.kind) {
    case "shell": {
      const command = exact(raw, "command"), cwd = exact(raw, "workingDirectory");
      if (!command) return;
      toolCall = { ...base, title: "Shell", kind: "execute",
        rawInput: { command, ...(cwd ? { cwd } : {}), ...reasonOf(raw) } };
      title = "Auto mode would block this command";
      break;
    }
    case "write": {
      const path = exact(raw, "path");
      if (!path) return;
      const diff = text(raw.diff);
      toolCall = { ...base, title: raw.isNewFile === true ? "Create file" : "Edit file", kind: "edit",
        rawInput: { path, ...(diff ? { diff: bounded(diff) } : {}), ...reasonOf(raw) } };
      title = "Auto mode would block this change";
      break;
    }
    case "delete": {
      const path = exact(raw, "path");
      if (!path) return;
      toolCall = { ...base, title: "Delete file", kind: "delete", rawInput: { path } };
      title = "Auto mode would block deleting this file";
      break;
    }
    case "read": {
      const path = exact(raw, "path");
      if (!path) return;
      toolCall = { ...base, title: "Read file", kind: "read", rawInput: { path, ...reasonOf(raw) } };
      title = "Auto mode would block reading outside the workspace";
      break;
    }
    case "mcp": {
      const server = exact(raw, "serverName"), tool = exact(raw, "toolName"), args = argsOf(raw.args);
      if (!server || !tool || !args) return;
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

/** Only an explicit Approve once runs the operation. Any other choice,
 * including an option this request never offered, is a decline; a cancel,
 * timeout or no answer rejects it as unanswered. */
export function cursorToolApprovalDecision(response: RequestPermissionResponse | undefined): CursorToolApprovalDecision {
  const outcome = response?.outcome;
  if (outcome?.outcome !== "selected") return { kind: "rejected", reason: CURSOR_TOOL_APPROVAL_UNANSWERED };
  return outcome.optionId === "allow_once" ? { kind: "approved" } : { kind: "rejected", reason: CURSOR_TOOL_APPROVAL_DECLINED };
}
