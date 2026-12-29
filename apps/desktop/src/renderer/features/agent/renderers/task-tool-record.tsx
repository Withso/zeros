// TaskToolRecord — Claude's durable task-list lifecycle.
//
// TaskCreate renders the task subject as the row description and preserves the
// longer task body in its detail. TaskUpdate translates the provider status
// into a useful lifecycle label while retaining the exact status and task id.
// The chat's latest task row instead expands to the whole task checklist.

import { memo } from "react";
import { Circle, CircleCheck, CircleDot, CircleX, SquareCheckBig } from "lucide-react";

import { DETAIL_BODY_CLS } from "./tool-detail-surface";
import { asObject, readClaudeTask, text } from "./claude-task-list";

import type { AgentToolMessage } from "../use-agent-session";
import { EventRow, type EventMeta } from "./event-row";
import type { Renderer } from "./types";

export function taskLabel(message: AgentToolMessage, status: string | null): string {
  if (message.toolKind === "task_create") return "Task Created";
  if (status === "in_progress") return "Task Started";
  if (status === "completed") return "Task Completed";
  if (status === "deleted") return "Task Deleted";
  return "Task Updated";
}

export function isAcpTaskList(message: AgentToolMessage): boolean {
  const input = asObject(message.rawInput);
  return input.acpPlan === true && Array.isArray(input.todos);
}

/** Claude's older to-do tool, TodoWrite: titled "Updating plan" by both
 *  Claude translators, with the whole list as its input. */
export function isClaudeTodoList(message: AgentToolMessage): boolean {
  return (message.toolKind === "other" || message.toolKind === undefined) &&
    (message.title === "Updating plan" || message.title === "TodoWrite") &&
    Array.isArray(asObject(message.rawInput).todos);
}

const TODO_STATUS = {
  pending: { icon: Circle, label: "Pending" },
  in_progress: { icon: CircleDot, label: "In progress" },
  completed: { icon: CircleCheck, label: "Completed" },
  cancelled: { icon: CircleX, label: "Cancelled" },
};

function TaskChecklist({ todos }: { todos: unknown[] }) {
  const entries = todos.flatMap(todo => {
    const input = asObject(todo);
    if (typeof input.content !== "string" || !input.content.trim()) return [];
    const status = typeof input.status === "string" && Object.hasOwn(TODO_STATUS, input.status)
      ? TODO_STATUS[input.status as keyof typeof TODO_STATUS] : TODO_STATUS.pending;
    return [{ content: input.content, status, priority: text(input.priority) }];
  });
  return entries.length > 0 ? (
    <ul className="min-w-0 space-y-2 px-3 py-2 text-xs">
      {entries.map(({ content, status, priority }, index) => (
        <li key={index} className="flex min-w-0 items-start gap-2">
          <status.icon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-fg2" />
          <span className="sr-only">{status.label}</span>
          <span className="min-w-0 flex-1 wrap-anywhere text-fg1">{content}</span>
          {priority && <span data-find-skip="" className="shrink-0 text-fg3">{priority}</span>}
        </li>
      ))}
    </ul>
  ) : <p data-find-skip="" className="px-3 py-2 text-xs text-fg3">No plan tasks</p>;
}

export const TaskToolRecord: Renderer<AgentToolMessage> = memo(
  function TaskToolRecord({ message, ctx }) {
    const input = asObject(message.rawInput);
    if (isAcpTaskList(message) || isClaudeTodoList(message)) {
      return <EventRow
        message={message}
        ctx={ctx}
        meta={{ Icon: SquareCheckBig, label: "Plan updated", expandable: true }}
        detail={<TaskChecklist todos={input.todos as unknown[]} />}
      />;
    }
    const { status, subject, description, activeForm, taskId } = readClaudeTask(message);
    const target = subject ?? activeForm;
    const checklist = ctx.claudeTaskChecklist?.latestToolCallId === message.toolCallId
      ? ctx.claudeTaskChecklist.tasks : null;
    const meta: EventMeta = {
      Icon: SquareCheckBig,
      label: taskLabel(message, status),
      ...(target ? { target } : {}),
      expandable: true,
    };

    return (
      <EventRow
        message={message}
        ctx={ctx}
        meta={meta}
        detail={checklist ? <TaskChecklist todos={checklist} /> : (
          <div className={DETAIL_BODY_CLS}>
            {subject ? (
              <strong className="text-fg1 font-medium">{subject}</strong>
            ) : null}
            {description ? (
              <span data-find-part="" className="text-fg2 break-words">{description}</span>
            ) : null}
            {status ? <InfoRow label="Status" value={status} /> : null}
            <InfoRow label="Task ID" value={taskId ?? "Unknown"} mono />
          </div>
        )}
      />
    );
  },
);

function InfoRow({
  label,
  value,
  mono,
}: {
  label: string;
  value: string;
  mono?: boolean;
}) {
  return (
    <div className="grid min-w-0 grid-cols-[88px_minmax(0,1fr)] gap-2">
      <span data-find-skip="" className="text-fg3">{label}</span>
      <span
        className={
          mono
            ? "text-fg1 font-mono text-xs break-words"
            : "text-fg1 break-words"
        }
      >
        {value}
      </span>
    </div>
  );
}
