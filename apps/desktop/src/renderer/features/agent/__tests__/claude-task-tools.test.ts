import { cloneElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { CircleStop, SquareCheckBig, Terminal, Wrench } from "lucide-react";

vi.mock("dompurify", () => ({
  default: { addHook: vi.fn(), sanitize: (value: string) => value },
}));

import { claudeTaskChecklist } from "../renderers/claude-task-list";
import { metaForEvent } from "../renderers/event-meta";
import { resolveRenderer } from "../renderers/registry";
import { TaskToolRecord } from "../renderers/task-tool-record";
import type { RendererContext } from "../renderers/types";
import type { AgentMessage, AgentToolMessage } from "../use-agent-session";

let next = 0;
const tool = (overrides: Partial<AgentToolMessage>): AgentToolMessage => ({
  id: `row-${++next}`, kind: "tool", toolCallId: `call-${next}`, title: "Tool", toolKind: "other",
  status: "completed", createdAt: next, updatedAt: next, ...overrides,
});
const create = (id: string, subject: string, extra: Partial<AgentToolMessage> = {}) => tool({
  title: "Task Created", toolKind: "task_create", rawInput: { subject }, rawOutput: { task: { id, subject } }, ...extra,
});
const update = (taskId: string, status: string, extra: Partial<AgentToolMessage> = {}) => tool({
  title: "Task Updated", toolKind: "task_update", rawInput: { taskId, status }, ...extra,
});

function expandedTaskRow(message: AgentToolMessage, ctx: Partial<RendererContext>): string {
  const record = (TaskToolRecord as unknown as {
    type: (props: { message: AgentToolMessage; ctx: RendererContext }) => ReactElement;
  }).type({ message, ctx: ctx as RendererContext });
  return renderToStaticMarkup(cloneElement(record, { defaultOpen: true }));
}

describe("Claude task tool rows", () => {
  it.each([
    ["Monitor", { description: "dev server until ready" }, "Watching task output", "dev server until ready", Terminal],
    ["TaskStop", { task_id: "bash_2" }, "Stopped task", "bash_2", CircleStop],
    ["KillShell", { shell_id: "bash_1" }, "Stopped task", "bash_1", CircleStop],
    ["TaskList", {}, "Listed tasks", undefined, SquareCheckBig],
    ["TaskGet", { taskId: "3" }, "Checked task", "3", SquareCheckBig],
  ])("labels %s in plain words", (title, rawInput, label, target, Icon) => {
    const meta = metaForEvent(tool({ title, rawInput }));
    expect(meta.label).toBe(label);
    expect(meta.target).toBe(target);
    expect(meta.Icon).toBe(Icon);
  });

  it("keeps the generic row for an unknown task tool and for another kind's title", () => {
    expect(metaForEvent(tool({ title: "TaskPause" }))).toMatchObject({ Icon: Wrench, label: "TaskPause" });
    expect(metaForEvent(tool({ title: "Monitor", toolKind: "mcp", rawInput: {} })).label).not.toBe("Watching task output");
  });

  it("shows Claude's TodoWrite list as the plan checklist", () => {
    const message = tool({ title: "Updating plan", rawInput: { todos: [
      { content: "Write tests", status: "completed", activeForm: "Writing tests" },
      { content: "Fix the bug", status: "in_progress", activeForm: "Fixing the bug" },
    ] } });
    expect(resolveRenderer(message).Component).toBe(TaskToolRecord);
    expect(metaForEvent(message).label).toBe("Plan updated");
    const html = expandedTaskRow(message, {});
    expect(html).toContain("Plan updated");
    expect(html).toContain("Write tests");
    expect(html).toContain("Completed");
    expect(html).toContain("In progress");
    expect(html).not.toContain("activeForm");
  });
});

describe("the chat's Claude task checklist", () => {
  it("combines create and update rows into each task's latest state", () => {
    const rows: AgentMessage[] = [
      create("1", "Read the code"), create("2", "Write tests"), create("3", "Drop old flag"),
      update("1", "completed"), update("2", "in_progress"), update("3", "deleted"),
      update("2", "completed", { status: "failed" }),
    ];
    const list = claudeTaskChecklist(rows);
    expect(list).toEqual({
      latestToolCallId: (rows[5] as AgentToolMessage).toolCallId,
      tasks: [
        { content: "Read the code", status: "completed" },
        { content: "Write tests", status: "in_progress" },
      ],
    });
    expect(claudeTaskChecklist([tool({ title: "Bash", toolKind: "execute" })])).toBeNull();
  });

  it("names a task whose create row is outside the window and reads the id from text output", () => {
    const fromText = create("", "Ship it", { rawOutput: "Task #7 created successfully: Ship it" });
    expect(claudeTaskChecklist([update("4", "in_progress"), fromText, update("7", "completed")])?.tasks).toEqual([
      { content: "Task 4", status: "in_progress" },
      { content: "Ship it", status: "completed" },
    ]);
  });

  it("expands only the latest task row to the whole checklist", () => {
    const rows = [create("1", "Read the code"), create("2", "Write tests"), update("1", "completed")];
    const claudeTaskChecklistCtx = claudeTaskChecklist(rows);
    const latest = expandedTaskRow(rows[2] as AgentToolMessage, { claudeTaskChecklist: claudeTaskChecklistCtx });
    expect(latest).toContain("Read the code");
    expect(latest).toContain("Write tests");
    expect(latest).not.toContain("Task ID");
    const earlier = expandedTaskRow(rows[1] as AgentToolMessage, { claudeTaskChecklist: claudeTaskChecklistCtx });
    expect(earlier).toContain("Task ID");
    expect(earlier).not.toContain("Read the code");
  });
});
