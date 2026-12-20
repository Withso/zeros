import type { AgentMessage, AgentToolMessage } from "../use-agent-session";

export const asObject = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

export const text = (...values: unknown[]): string | null => {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) return value;
    if (typeof value === "number" && Number.isFinite(value)) {
      return String(value);
    }
  }
  return null;
};

function taskIdFromText(message: AgentToolMessage): string | null {
  const values: string[] = [];
  if (typeof message.rawOutput === "string") values.push(message.rawOutput);
  for (const block of message.content ?? []) {
    if (block.type !== "content" || block.content.type !== "text") continue;
    values.push(block.content.text);
  }
  for (const value of values) {
    const match = value.match(/\bTask\s+#?([\w.-]+)\b/i);
    if (match?.[1]) return match[1];
  }
  return null;
}

/** One TaskCreate / TaskUpdate call, read from its input and structured result. */
export function readClaudeTask(message: AgentToolMessage) {
  const input = asObject(message.rawInput);
  const output = asObject(message.rawOutput);
  const outputTask = asObject(output.task);
  const statusChange = asObject(output.statusChange);
  return {
    status: text(input.status, statusChange.to),
    subject: text(input.subject, outputTask.subject),
    description: text(input.description),
    activeForm: text(input.activeForm),
    taskId: text(input.taskId, output.taskId, outputTask.id) ?? taskIdFromText(message),
  };
}

export interface ClaudeTaskChecklist {
  /** The task row whose expanded body shows the whole list. */
  latestToolCallId: string;
  tasks: { content: string; status: string }[];
}

/** Every task in the chat at its latest state, from its TaskCreate and
 *  TaskUpdate rows in order. Failed calls changed nothing; deleted tasks
 *  drop out. Pass only the chat's own rows: a subagent's tasks stay with it. */
export function claudeTaskChecklist(messages: readonly AgentMessage[]): ClaudeTaskChecklist | null {
  const tasks = new Map<string, { content: string; status: string }>();
  let latestToolCallId: string | null = null;
  for (const message of messages) {
    if (message.kind !== "tool") continue;
    const tool = message as AgentToolMessage;
    if ((tool.toolKind !== "task_create" && tool.toolKind !== "task_update") || tool.status === "failed") continue;
    latestToolCallId = tool.toolCallId;
    const task = readClaudeTask(tool);
    const key = task.taskId ?? `call:${tool.toolCallId}`;
    if (tool.toolKind === "task_update" && task.status === "deleted") {
      tasks.delete(key);
      continue;
    }
    const previous = tasks.get(key);
    const content = task.subject ?? previous?.content ?? (task.taskId ? `Task ${task.taskId}` : null);
    if (!content) continue;
    tasks.set(key, {
      content,
      status: task.status ?? previous?.status ?? "pending",
    });
  }
  return latestToolCallId && tasks.size > 0
    ? { latestToolCallId, tasks: [...tasks.values()] }
    : null;
}
