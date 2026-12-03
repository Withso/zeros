// TaskToolRecord — Claude's durable task-list lifecycle.
//
// TaskCreate renders the task subject as the row description and preserves the
// longer task body in its detail. TaskUpdate translates the provider status
// into a useful lifecycle label while retaining the exact status and task id.

import { memo } from "react";
import { Circle, CircleCheck, CircleDot, CircleX, SquareCheckBig } from "lucide-react";

import { DETAIL_BODY_CLS } from "./tool-detail-surface";

import type { AgentToolMessage } from "../use-agent-session";
import { EventRow, type EventMeta } from "./event-row";
import type { Renderer } from "./types";

const asObject = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const text = (...values: unknown[]): string | null => {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) return value;
    if (typeof value === "number" && Number.isFinite(value)) {
      return String(value);
    }
  }
  return null;
};

function taskLabel(message: AgentToolMessage, status: string | null): string {
  if (message.toolKind === "task_create") return "Task Created";
  if (status === "in_progress") return "Task Started";
  if (status === "completed") return "Task Completed";
  if (status === "deleted") return "Task Deleted";
  return "Task Updated";
}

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

export function isAcpTaskList(message: AgentToolMessage): boolean {
  const input = asObject(message.rawInput);
  return input.acpPlan === true && Array.isArray(input.todos);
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
          {priority && <span className="shrink-0 text-fg3">{priority}</span>}
        </li>
      ))}
    </ul>
  ) : <p className="px-3 py-2 text-xs text-fg3">No plan tasks</p>;
}

export const TaskToolRecord: Renderer<AgentToolMessage> = memo(
  function TaskToolRecord({ message, ctx }) {
    const input = asObject(message.rawInput);
    if (input.acpPlan === true && Array.isArray(input.todos)) {
      return <EventRow
        message={message}
        ctx={ctx}
        meta={{ Icon: SquareCheckBig, label: "Plan updated", expandable: true }}
        detail={<TaskChecklist todos={input.todos} />}
      />;
    }
    const output = asObject(message.rawOutput);
    const outputTask = asObject(output.task);
    const statusChange = asObject(output.statusChange);
    const status = text(input.status, statusChange.to);
    const subject = text(input.subject, outputTask.subject);
    const description = text(input.description);
    const taskId =
      text(input.taskId, output.taskId, outputTask.id) ??
      taskIdFromText(message);
    const target = subject ?? text(input.activeForm);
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
        detail={
          <div className={DETAIL_BODY_CLS}>
            {subject ? (
              <strong className="text-fg1 font-medium">{subject}</strong>
            ) : null}
            {description ? (
              <span className="text-fg2 break-words">{description}</span>
            ) : null}
            {status ? <InfoRow label="Status" value={status} /> : null}
            <InfoRow label="Task ID" value={taskId ?? "Unknown"} mono />
          </div>
        }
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
      <span className="text-fg3">{label}</span>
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
