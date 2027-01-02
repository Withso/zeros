// The plan of an agent as one line that changes in its place: the step it's at
// and how many are done. Cursor, OpenCode, Codex and an older Claude send the
// whole list each time. Claude now sends one task at a time, so the list is read
// from all of its calls up to this one.

import { ListChecks } from "lucide-react";
import { asObject, readClaudeTask, text } from "../../../renderers/claude-task-list";
import { isAcpTaskList, isClaudeTodoList } from "../../../renderers/task-tool-record";
import type { AgentMessage, AgentToolMessage } from "../../../use-agent-session";
import { stepEnd } from "./step-end";
import { oneLine } from "./step-input";
import type { StepIs } from "./step-is";

export interface PlanTask { say: string; is: "done" | "now" | "open"; /** What the step means, below it while it runs. */ more?: string }

const isTask = ({ toolKind }: AgentToolMessage) => toolKind === "task_create" || toolKind === "task_update";
const state = (status: unknown): PlanTask["is"] => status === "completed" ? "done" : status === "in_progress" ? "now" : "open";

/** The plan as it was after the last of these changes. One that didn't work changed nothing. `calls`: Claude's own about its tasks in this chat, oldest first. */
export function planTasks(events: readonly AgentToolMessage[], calls: readonly AgentToolMessage[]): PlanTask[] {
  const last = events.filter((event) => event.status !== "failed").at(-1);
  if (!last) return [];
  if (isAcpTaskList(last) || isClaudeTodoList(last)) return (asObject(last.rawInput).todos as unknown[]).flatMap((todo): PlanTask[] => {
    const { content, status } = asObject(todo), say = oneLine(text(content) ?? undefined, 400);
    return say && status !== "cancelled" ? [{ say, is: state(status) }] : [];
  });
  const until = calls.findIndex(({ id }) => id === last.id), tasks = new Map<string, PlanTask>();
  for (const call of until < 0 ? events : calls.slice(0, until + 1)) {
    if (call.status === "failed" || !isTask(call)) continue;
    const { taskId, status, subject, description } = readClaudeTask(call), id = taskId ?? call.id, before = tasks.get(id);
    if (status === "deleted") { tasks.delete(id); continue; }
    const say = oneLine(subject ?? undefined, 400) ?? before?.say, more = oneLine(description ?? undefined, 400) ?? before?.more;
    // A task from before the part of the chat that is loaded has only its number.
    if (say) tasks.set(id, { say, is: status ? state(status) : before?.is ?? "open", ...(more && { more }) });
  }
  return [...tasks.values()];
}

/** Its line: the step it's at, and how many are done. */
export function planWords(events: readonly AgentToolMessage[], tasks: readonly PlanTask[], live = true): StepIs {
  const end = stepEnd(events.at(-1)!, live), done = tasks.filter(({ is }) => is === "done").length;
  if (end.state === "failed" || !tasks.length) return { ...end, Icon: ListChecks, name: "Plan" };
  const at = tasks.find(({ is }) => is === "now") ?? tasks.find(({ is }) => is === "open");
  return { ...end, Icon: ListChecks, name: "Plan", ...(at && { what: at.say }), more: `${done} of ${tasks.length} done` };
}

export const isPlanEvent = (event: AgentMessage): event is AgentToolMessage =>
  event.kind === "tool" && (isTask(event) || isAcpTaskList(event) || isClaudeTodoList(event));
