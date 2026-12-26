import { outputCopy } from "../../../shared/local-tool-output";
import type { AgentSessionUpdateMessage } from "../types";
import { MAX_BRIDGE_FRAME_BYTES } from "@zeros/protocol/schemas";

// Transport-only. A failed write or a session without a chat has no row to request.
export const savedTool = Symbol("saved tool");

export function localToolJson(message: AgentSessionUpdateMessage & { [savedTool]?: string }): string {
  const { notification } = message;
  const { update } = notification;
  if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update")
    return JSON.stringify(message);

  // Codex dynamic tools and commands give us the same result in two forms.
  // Keep the renderable blocks intact for older windows. Only elide exact
  // copies, retaining the data URL prefix and any provider metadata.
  const { rawOutput, content } = update;
  let raw = rawOutput;
  const copies: number[] = [];
  if (content && rawOutput && typeof rawOutput === "object") {
    const array = Array.isArray(rawOutput);
    for (let i = 0; i < (array ? content.length : 1); i++) {
      const copy = outputCopy(content[i], array);
      if (!copy || copy.data.length < 4096) continue;
      const item = array ? rawOutput[i] : rawOutput;
      const value = item?.[copy.field];
      if (typeof value !== "string" || !value.endsWith(copy.data)) continue;
      const compact = { ...item, [copy.field]: value.slice(0, -copy.data.length) };
      if (array) {
        if (raw === rawOutput) raw = rawOutput.slice();
        (raw as unknown[])[i] = compact;
      } else raw = compact;
      copies.push(i);
    }
  }
  const json = JSON.stringify(copies.length ? { ...message, localToolCopies: copies,
    notification: { ...notification, update: { ...update, rawOutput: raw } } } : message);
  if (json.length < MAX_BRIDGE_FRAME_BYTES / 3 || Buffer.byteLength(json) <= MAX_BRIDGE_FRAME_BYTES) return json;

  // Older windows and unsaved tools still get a terminal status and an
  // explicit explanation. A current window replaces this from the saved row.
  return JSON.stringify({ ...message, localToolResult: message[savedTool], notification: {
    sessionId: notification.sessionId, executionId: notification.executionId, turnId: notification.turnId,
    update: { sessionUpdate: update.sessionUpdate, toolCallId: update.toolCallId, status: update.status,
      content: [{ type: "content", content: { type: "text", text: "This result is too large." } }] },
  } });
}
