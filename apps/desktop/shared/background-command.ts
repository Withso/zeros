import type { BackgroundTask } from "@zeros/protocol/agent-events";

/** Native shell membership can precede command text. Older Claude versions
 * can also supply a command without a task type. */
export function isBackgroundCommand(task: Pick<BackgroundTask, "taskType" | "command">): boolean {
  switch (task.taskType) {
    case "local_bash":
    case "shell":
    case "codex_terminal":
    case "cursor_shell":
    case "opencode_shell":
      return true;
    case "local_agent":
    case "local_workflow":
    case "scheduled_wakeup":
      return false;
    default:
      return !!task.command?.trim();
  }
}
