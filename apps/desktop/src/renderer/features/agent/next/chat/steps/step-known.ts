// What a step says only with a number, and another step of the chat with words:
// Claude's tasks, and what runs in the background. Read once for the whole chat.

import { createContext } from "react";
import { asObject, text } from "../../../renderers/claude-task-list";
import { toolResultText } from "../../../renderers/workspace-tool-presentation";
import type { Turn } from "../../../turn-grouping";
import type { AgentToolMessage } from "../../../use-agent-session";

export interface StepsKnown {
  /** Claude's own calls about its tasks, oldest first. */
  plan: readonly AgentToolMessage[];
  /** What started something in the background. */
  started: readonly AgentToolMessage[];
}
export const NOTHING_KNOWN: StepsKnown = { plan: [], started: [] };
export const StepsKnownContext = createContext(NOTHING_KNOWN);

export function stepsKnown(turns: readonly Turn[]): StepsKnown {
  const plan: AgentToolMessage[] = [], started: AgentToolMessage[] = [];
  for (const { events } of turns) for (const event of events) {
    if (event.kind !== "tool") continue;
    if (event.toolKind === "task_create" || event.toolKind === "task_update") { if (!event.parentToolId) plan.push(event); }
    else if (event.toolKind === "background_task" || (event.toolKind === "execute" && asObject(event.rawInput).run_in_background === true)) started.push(event);
  }
  return { plan, started };
}

/** Every word of an answer makes a new list of turns, and what is known changes rarely. */
export const sameKnown = (one: StepsKnown, other: StepsKnown): boolean => same(one.plan, other.plan) && same(one.started, other.started);
const same = (one: readonly unknown[], other: readonly unknown[]) => one.length === other.length && one.every((entry, index) => entry === other[index]);

/** What a background task is called, by its number. */
export function taskNameOf(started: readonly AgentToolMessage[], id: string): string | undefined {
  for (const tool of started) {
    const input = asObject(tool.rawInput);
    const own = tool.toolKind === "background_task" ? text(input.taskId) : /\bID:?\s+([\w-]+)/i.exec(toolResultText(tool))?.[1]?.trim();
    if (own === id) return text(input.name, input.description, input.command, input.prompt) ?? undefined;
  }
  return undefined;
}
/** The steps that say only the number of such a task. */
export const namesTask = (tool: AgentToolMessage): boolean => /^(Monitor|TaskOutput|BashOutput|TaskStop|KillShell|KillBash)$/.test(tool.title);
