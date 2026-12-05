import { z } from "zod";
import type { AcpExtensionContext } from "../acp/descriptor";

const record = z.record(z.string(), z.unknown());
const sessionId = z.string().min(1).max(256);
const childTool = z.object({
  _meta: z.object({
    "opencode/child-session": z.object({ id: sessionId, parentID: sessionId, depth: z.number().int().positive() }),
  }),
});

export function openCodePermissionChild(toolCall: Record<string, unknown>): string | undefined {
  return childTool.safeParse(toolCall).data?._meta["opencode/child-session"].id;
}

const childBase = z.object({ childSessionId: sessionId, rootSessionId: sessionId, parentSessionId: sessionId });
const childEvent = z.discriminatedUnion("type", [
  childBase.extend({ type: z.literal("update"), update: record }),
  childBase.extend({ type: z.literal("status"), status: z.enum(["created", "running", "completed", "failed", "interrupted"]) }),
]);

export function receiveOpenCodeChild(params: unknown, context: AcpExtensionContext): void {
  const event = childEvent.safeParse(params);
  if (!event.success) return;
  const child = event.data;
  if (child.rootSessionId !== context.nativeSessionId || child.childSessionId === child.rootSessionId) return;
  if (child.type === "update") {
    context.forwardChildUpdate(child.childSessionId, child.update);
  } else if (child.status !== "created" && child.status !== "running") {
    context.finishChild(child.childSessionId);
  }
}

const result = z.object({
  metadata: z.object({ sessionID: sessionId, status: z.string() }),
});
const todos = z.object({
  todos: z.array(z.object({
    content: z.string(), status: z.enum(["pending", "in_progress", "completed"]), priority: z.string().optional(),
  })),
});
const todoResult = z.object({ metadata: todos });
const childInput = z.object({ description: z.string().min(1) });

export function projectOpenCodeTool(update: Record<string, unknown>, context: AcpExtensionContext): void {
  if ((update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") ||
      typeof update.toolCallId !== "string") return;
  // Core retains the native name from the initial call for sparse completions.
  if (update.name === "subagent") {
    const child = result.safeParse(update.rawOutput);
    update.kind = "subagent";
    const input = childInput.safeParse(update.rawInput);
    if (input.success || update.title === "subagent") update.title = input.success ? input.data.description : "Agent";
    if (child.success) context.bindChild(child.data.metadata.sessionID, update.toolCallId);
  }

  if (update.name !== "todowrite") return;
  const completed = todoResult.safeParse(update.rawOutput);
  update.title = "Updating plan";
  update.kind = "task";
  const input = todos.safeParse(update.rawInput);
  const items = completed.success ? completed.data.metadata.todos : input.data?.todos;
  if (items) update.rawInput = { acpPlan: true, todos: items };
}
