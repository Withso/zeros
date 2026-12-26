import type { AgentSessionUpdateMessage } from "@zeros/protocol/messages";
import type { ToolCallContent } from "@zeros/protocol/agent-events";

/** Only the desktop loopback encoder and decoder use these hints. The
 * ordinary notification remains readable by windows predating them. */
export type LocalToolFrame = AgentSessionUpdateMessage & {
  localToolCopies?: number[];
  localToolResult?: string;
};

/** The Local socket can send a large output once when both a rendered block
 * and its provider-native representation carry exactly the same string. */
export function outputCopy(part: ToolCallContent | undefined, array: boolean) {
  if (part?.type !== "content") return;
  const block = part.content;
  if (block.type === "text") return { field: array ? "text" : "output", data: block.text };
  if (array && block.type === "image") return { field: "imageUrl", data: block.data };
  if (array && block.type === "audio") return { field: "audioUrl", data: block.data };
}

/** Called only on a newly parsed frame, before any client can observe it. */
export function restoreLocalOutput(message: LocalToolFrame) {
  const { update } = message.notification;
  if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return false;
  const { rawOutput, content } = update;
  const array = Array.isArray(rawOutput);
  for (const i of new Set(message.localToolCopies)) {
    if (!Number.isSafeInteger(i) || i < 0 || (!array && i !== 0)) return false;
    const copy = outputCopy(content?.[i], array);
    const target = array ? rawOutput[i] : rawOutput;
    if (!copy || typeof copy.data !== "string" || typeof target?.[copy.field] !== "string") return false;
    target[copy.field] += copy.data;
  }
  delete message.localToolCopies;
  return true;
}
