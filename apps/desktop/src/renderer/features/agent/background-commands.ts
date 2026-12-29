// A chat's background shell commands, from its Background Task records, and
// the read-only tail of one command's output (Local engine or cloud worker).
import { useMemo } from "react";
import { create } from "zustand";
import type { AgentMessage } from "@zeros/protocol/agent-messages";
import type { BackgroundTask } from "@zeros/protocol/agent-events";
import type { BackgroundTaskOutput } from "@zeros/protocol/messages";
import type { RuntimeClient } from "../../platform/bridge/runtime-client";
import type { AgentErrorMessage, WorkspaceResponseMessage } from "../../platform/bridge/messages";
import { refuseRemoteSession, slotIdentities } from "./remote-session";
import { useSessionsStore } from "./sessions-store";
import { liveCodexTerminals, type EndedCodexTerminal } from "./codex-terminal-history";

export interface BackgroundCommand {
  chatId: string;
  taskId: string;
  command: string;
  state: "running" | "done" | "failed" | "stopped";
  startedAt: number;
  /** When it ended; absent while running. */
  endedAt?: number;
  canOpen?: boolean;
  canStop?: boolean;
}

const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value : null);
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
/** Subagents and workflows have their own rows; shell work (Claude tasks, Codex terminals) has an output read. */
const NO_OUTPUT = new Set(["local_agent", "local_workflow", "scheduled_wakeup"]);

/** Whether a background task's output can be opened. Claude may omit the task type on shell work. */
export function hasCommandOutput(task: { taskType?: unknown; command?: unknown; canOpen?: unknown }): boolean {
  return task.canOpen !== false && text(task.command) !== null && !NO_OUTPUT.has(text(task.taskType) ?? "");
}

/** Newest first. A provider can reuse a task id for a later run: the newest record wins.
 * Codex, Cursor and OpenCode terminals come from the live snapshot and ended list. */
export function backgroundCommandsOf(
  chatId: string,
  messages: readonly AgentMessage[],
  live?: readonly BackgroundTask[],
  ended?: readonly EndedCodexTerminal[],
): BackgroundCommand[] {
  const byTask = new Map<string, BackgroundCommand>();
  for (const m of messages) {
    if (m.kind !== "tool" || m.toolKind !== "background_task") continue;
    const input = object(m.rawInput), output = object(m.rawOutput);
    const taskId = text(input.taskId), command = text(input.command);
    if (!taskId || !command || !hasCommandOutput(input)) continue;
    const running = m.status === "pending" || m.status === "in_progress";
    const provider = text(output.status)?.toLowerCase();
    const state = running ? "running" : provider === "stopped" || provider === "killed" ? "stopped" : m.status === "failed" ? "failed" : "done";
    byTask.set(taskId, {
      chatId, taskId, command, state, startedAt: m.createdAt,
      ...(running ? {} : { endedAt: m.settledAt ?? m.updatedAt }),
    });
  }
  for (const { stopped, ...task } of ended ?? []) {
    if (!byTask.has(task.taskId)) byTask.set(task.taskId, { chatId, ...task, state: stopped ? "stopped" : "done" });
  }
  for (const task of liveCodexTerminals(live)) {
    byTask.set(task.taskId, {
      chatId, taskId: task.taskId, command: task.command, state: "running", startedAt: task.startedAt,
      canOpen: task.canOpen, canStop: task.canStop,
    });
  }
  return [...byTask.values()].sort((a, b) => b.startedAt - a.startedAt);
}

const SEP = "\u0000";
const ROW = "\u0001";

/** One primitive selector key, so transcript deltas that touch no command leave subscribers alone. */
export function useBackgroundCommands(chatIds: readonly string[]): readonly BackgroundCommand[] {
  const key = useSessionsStore((state) => chatIds.flatMap((chatId) => {
    const slot = state.sessions[chatId];
    return slot?.messages
      ? backgroundCommandsOf(chatId, slot.messages, slot.backgroundTasks, slot.endedCodexTerminals).map((c) => [c.chatId, c.taskId, c.command, c.state, c.startedAt, c.endedAt ?? "", c.canOpen !== false, c.canStop !== false].join(SEP))
      : [];
  }).join(ROW));
  return useMemo(() => (key
    ? key.split(ROW).map((row) => {
        const [chatId, taskId, command, state, startedAt, endedAt, canOpen, canStop] = row.split(SEP);
        return { chatId: chatId!, taskId: taskId!, command: command!, state: state as BackgroundCommand["state"],
          canOpen: canOpen === "true", canStop: canStop === "true",
          startedAt: Number(startedAt), ...(endedAt ? { endedAt: Number(endedAt) } : {}) };
      })
    : []), [key]);
}

/** The read-only tail of one task's output, through the chat's live agent session. */
export async function readBackgroundTaskOutput(bridge: RuntimeClient | null, chatId: string, taskId: string): Promise<BackgroundTaskOutput> {
  const slot = useSessionsStore.getState().sessions[chatId];
  if (refuseRemoteSession(chatId, ...slotIdentities(slot))) throw new Error("This chat runs on another Mac.");
  if (!bridge) throw new Error("Engine not connected");
  if (!slot?.agentId || !slot.sessionId) throw new Error("This task's output is no longer available.");
  const response = await bridge.request<WorkspaceResponseMessage | AgentErrorMessage>({
    type: "AGENT_BACKGROUND_TASK_OUTPUT",
    agentId: slot.agentId,
    executionId: slot.executionId ?? slot.sessionId,
    sessionId: slot.sessionId,
    taskId,
  }, 15_000);
  if (response.type === "AGENT_ERROR") throw new Error(response.message || "The output could not be read.");
  const result = object(response.result);
  return {
    taskId,
    output: typeof result.output === "string" ? result.output : "",
    totalBytes: typeof result.totalBytes === "number" ? result.totalBytes : 0,
    truncated: result.truncated === true,
  };
}

// Colours and cursor movement mean nothing in a plain-text view.
// eslint-disable-next-line no-control-regex
const ESCAPES = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;
export function plainOutput(output: string): string {
  const stripped = output.replace(ESCAPES, "");
  // A carriage return without a newline redraws its line (progress bars): keep the last drawing.
  return stripped.split("\n").map((line) => {
    const parts = line.replace(/\r$/, "").split("\r");
    return parts[parts.length - 1] ?? "";
  }).join("\n");
}

/** Which background command each workbench scope shows in its Agents tab. */
interface OpenCommands {
  byScope: Readonly<Record<string, { chatId: string; taskId: string }>>;
  open(scope: string, chatId: string, taskId: string): void;
  close(scope: string): void;
}
export const useOpenBackgroundCommand = create<OpenCommands>((set) => ({
  byScope: {},
  open: (scope, chatId, taskId) => set((state) => ({ byScope: { ...state.byScope, [scope]: { chatId, taskId } } })),
  close: (scope) => set((state) => {
    if (!(scope in state.byScope)) return state;
    const { [scope]: _closed, ...rest } = state.byScope;
    return { byScope: rest };
  }),
}));
