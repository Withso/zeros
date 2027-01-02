import type { ComponentProps } from "react";
import { BackgroundTasksCard } from "./background-task-activity";
import { EmbeddedTerminalCommand } from "./embedded-terminal-command";
import { GoalCard } from "./goal-card";

/** What goes on beside the conversation. null: there is none. */
export interface ChatBesideProps {
  chatId: string | undefined;
  /** Claude's /mcp, /login and the like, in a terminal of their own. */
  terminal: ComponentProps<typeof EmbeddedTerminalCommand> | null;
  goal: ComponentProps<typeof GoalCard> | null;
  tasks: ComponentProps<typeof BackgroundTasksCard>;
}

/** The cards above the composer for what runs beside the conversation. */
export function ChatBeside({ chatId, terminal, goal, tasks }: ChatBesideProps) {
  return (
    <>
      {/* Embedded-terminal command (Claude /mcp, /login, …): a banner →
        inline ephemeral PTY mounted directly above the composer. Only
        present while a terminal command is active; requires a cwd. */}
      {terminal && (
        <EmbeddedTerminalCommand
          // Key by command so switching to a different command (e.g. /mcp →
          // /login) remounts fresh — the old instance's unmount effect reaps
          // its ephemeral PTY rather than stranding it under a stale label.
          key={terminal.command}
          {...terminal}
        />
      )}
      {goal && <GoalCard {...goal} />}
      <BackgroundTasksCard key={chatId} {...tasks} />
    </>
  );
}
