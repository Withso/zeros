// Codex, Cursor and OpenCode background terminals exist only in the live task snapshot: they never
// become transcript records the way Claude's shell tasks do. Remember the ones
// that left the snapshot so the Agents tab keeps listing them as finished and
// their last output stays one click away, as Claude's do.
import type { BackgroundTask } from "@zeros/protocol/agent-events";

const TERMINALS: ReadonlySet<string | undefined> = new Set(["codex_terminal", "cursor_shell", "opencode_shell"]);
export const MAX_ENDED_CODEX_TERMINALS = 20;

export interface EndedCodexTerminal {
  taskId: string;
  command: string;
  startedAt: number;
  endedAt: number;
  canOpen?: boolean;
  stopped?: boolean;
}

const isTerminal = (task: BackgroundTask): task is BackgroundTask & { command: string } =>
  TERMINALS.has(task.taskType) && typeof task.command === "string" && task.command.trim() !== "";

/** Newest first, bounded. Returns `history` itself when nothing ended, so an
 * unchanged snapshot keeps a stable reference. */
export function endCodexTerminals(
  previous: readonly BackgroundTask[],
  next: readonly BackgroundTask[],
  history: readonly EndedCodexTerminal[] | undefined,
  now: number,
  stoppedTaskIds?: readonly string[],
): readonly EndedCodexTerminal[] | undefined {
  const live = new Set(next.map((task) => task.taskId));
  const ended = previous
    .filter(isTerminal)
    .filter((task) => !live.has(task.taskId))
    .map((task) => ({
      taskId: task.taskId, command: task.command, startedAt: task.startedAt, endedAt: now,
      ...(task.canOpen === false ? { canOpen: false } : {}),
      ...(stoppedTaskIds?.includes(task.taskId) ? { stopped: true } : {}),
    }));
  // A task that comes back (a resumed snapshot) is live again, not finished.
  const kept = history?.filter((entry) => !live.has(entry.taskId) && !ended.some((e) => e.taskId === entry.taskId));
  if (!ended.length && kept?.length === history?.length) return history;
  return [...ended, ...(kept ?? [])].slice(0, MAX_ENDED_CODEX_TERMINALS);
}

export function liveCodexTerminals(tasks: readonly BackgroundTask[] | undefined): Array<BackgroundTask & { command: string }> {
  return (tasks ?? []).filter(isTerminal);
}
