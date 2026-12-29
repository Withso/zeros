// Running background tasks (dev servers, watchers, long builds), docked above
// the composer like the queued messages card. A task leaves the list when the
// provider's snapshot drops it, including after its own Stop.
import { memo, useState } from "react";
import { Square, SquareTerminal } from "lucide-react";
import { cn } from "@/renderer/shared/ui/cn";
import { formatElapsed, ZerosSpinner } from "@/renderer/shared/ui/loading";
import { IconButton, Tooltip, TooltipProvider } from "@/renderer/shared/ui/primitives";
import type { BackgroundTask } from "../../platform/bridge/agent-events";
import { useVisibleClock } from "../../state/use-visible-clock";
import { hasCommandOutput } from "./background-commands";
import { DOCK_CARD_CLS } from "./composer-shell";

type StopState = { state: "stopping" } | { state: "failed"; message: string };

export const BackgroundTasksCard = memo(function BackgroundTasksCard({
  tasks,
  waiting = false,
  cloud = false,
  active = true,
  onStop,
  onOpen,
}: {
  tasks: BackgroundTask[];
  /** Claude's parent is idle until these tasks report back. */
  waiting?: boolean;
  cloud?: boolean;
  active?: boolean;
  onStop: (taskId: string) => Promise<void>;
  /** Opens a command's read-only output. */
  onOpen?: (taskId: string) => void;
}) {
  if (tasks.length === 0) return null;
  const count = `${tasks.length} background task${tasks.length === 1 ? "" : "s"}`;
  return (
    <TooltipProvider>
      <div data-background-tasks className={cn(DOCK_CARD_CLS, "flex flex-col")}>
        <span className="text-fg2 truncate px-3.5 py-2.5 text-sm">{waiting ? `Waiting for ${count}` : count}</span>
        <ul className="border-border1 flex max-h-40 flex-col gap-0.5 overflow-y-auto border-t px-1.5 py-1.5">
          {tasks.map((task) => (
            <BackgroundTaskRow
              key={`${task.taskId}:${task.startedAt}`}
              task={task}
              // A cloud wake-up is a cron entry in the Claude process; only chat Stop retires it.
              unavailable={cloud && task.taskType === "scheduled_wakeup" ? "Stop the chat to cancel a wake-up" : undefined}
              active={active}
              onStop={onStop}
              onOpen={onOpen && hasCommandOutput(task) ? onOpen : undefined}
            />
          ))}
        </ul>
      </div>
    </TooltipProvider>
  );
});

const BackgroundTaskRow = memo(function BackgroundTaskRow({
  task,
  unavailable,
  active,
  onStop,
  onOpen,
}: {
  task: BackgroundTask;
  unavailable: string | undefined;
  active: boolean;
  onStop: (taskId: string) => Promise<void>;
  onOpen?: (taskId: string) => void;
}) {
  // A late rejection belongs only to the run that requested Stop.
  const [stop, setStop] = useState<StopState>();
  const stopping = stop?.state === "stopping";
  const requestStop = async () => {
    setStop({ state: "stopping" });
    try {
      await onStop(task.taskId);
    } catch (error) {
      setStop({ state: "failed", message: error instanceof Error && error.message ? error.message : "The task could not be stopped." });
    }
  };
  return (
    <li data-background-task-id={task.taskId} className="hover:bg-bg2-hover flex items-center gap-2 rounded-md py-1 pr-1 pl-2.5">
      <Tooltip label={task.command ?? task.name}>
        <span className="min-w-0 flex-1 select-text">
          <span className="text-fg1 block truncate text-sm">{task.name}</span>
          {stop?.state === "failed" && (
            <span role="alert" className="text-fg2 block truncate text-xs">{stop.message}</span>
          )}
        </span>
      </Tooltip>
      {active && <TaskTime task={task} />}
      {onOpen && (
        <Tooltip label="View output">
          <IconButton type="button" size="compact" label={`View ${task.name} output`} onClick={() => onOpen(task.taskId)}>
            <SquareTerminal aria-hidden="true" />
          </IconButton>
        </Tooltip>
      )}
      {task.canStop !== false && (stopping ? (
        <span className="flex size-6 shrink-0 items-center justify-center">
          <ZerosSpinner size={14} label={`Stopping ${task.name}`} />
        </span>
      ) : (
        <Tooltip label={unavailable ?? "Stop"}>
          <IconButton
            type="button"
            size="compact"
            label={`Stop ${task.name}`}
            aria-disabled={unavailable ? true : undefined}
            onClick={unavailable ? undefined : requestStop}
          >
            <Square aria-hidden="true" />
          </IconButton>
        </Tooltip>
      ))}
    </li>
  );
});

/** Elapsed run time; a pending wake-up counts down to its due time instead. */
const TaskTime = memo(function TaskTime({ task }: { task: BackgroundTask }) {
  const now = useVisibleClock(true);
  const due = task.scheduledFor !== undefined && task.scheduledFor > now ? task.scheduledFor : null;
  return (
    <span aria-live="off" className="text-fg2 shrink-0 text-xs tabular-nums">
      {due !== null ? `in ${formatElapsed(due - now)}` : formatElapsed(Math.max(0, now - task.startedAt))}
    </span>
  );
});
