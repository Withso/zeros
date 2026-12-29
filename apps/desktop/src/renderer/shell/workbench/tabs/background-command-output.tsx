// A background command's output, read-only, inside the Agents tab. It follows
// the output while the command runs, reads it once more when it ends, and
// offers Stop while it runs. Back returns to the list.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, Square, SquareTerminal } from "lucide-react";
import type { BackgroundTaskOutput } from "@zeros/protocol/messages";
import { formatCompactAge } from "../../../features/agent/format-age";
import { plainOutput, readBackgroundTaskOutput, type BackgroundCommand } from "../../../features/agent/background-commands";
import { useOptionalAgentSessions } from "../../../features/agent/sessions-hooks";
import { useBridge } from "../../../platform/bridge/use-bridge";
import { cn } from "../../../shared/ui/cn";
import { formatElapsed } from "../../../shared/ui/loading";
import { Button, IconButton, Tooltip } from "../../../shared/ui/primitives";
import { useVisibleClock } from "../../../state/use-visible-clock";

/** Fast enough to read as live without flooding the agent's control channel. */
export const BACKGROUND_OUTPUT_POLL_MS = 1_000;

export const COMMAND_STATE_LABEL: Record<BackgroundCommand["state"], string> = {
  running: "Running", done: "Done", failed: "Failed", stopped: "Stopped",
};

interface BackgroundCommandOutputProps {
  command: BackgroundCommand;
  active: boolean;
  onBack(): void;
}

export function BackgroundCommandOutput(props: BackgroundCommandOutputProps) {
  const { chatId, taskId, startedAt } = props.command;
  // A second run can reuse a task ID while its previous output is still open.
  return <CommandOutput key={JSON.stringify([chatId, taskId, startedAt])} {...props} />;
}

function CommandOutput({ command, active, onBack }: BackgroundCommandOutputProps) {
  const bridge = useBridge();
  const sessions = useOptionalAgentSessions();
  const [output, setOutput] = useState<BackgroundTaskOutput | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [stopping, setStopping] = useState(false);
  const running = command.state === "running";
  const { chatId, taskId } = command;

  useEffect(() => {
    if (!active) return;
    let live = true, timer = 0;
    const read = () => {
      void readBackgroundTaskOutput(bridge, chatId, taskId).then(
        (next) => { if (live) { setOutput(next); setError(null); } },
        (cause: unknown) => { if (live) setError(cause instanceof Error ? cause.message : "The output could not be read."); },
      ).finally(() => { if (live && running) timer = window.setTimeout(read, BACKGROUND_OUTPUT_POLL_MS); });
    };
    read();
    return () => { live = false; window.clearTimeout(timer); };
  }, [active, bridge, chatId, taskId, running]);

  // Follow the end unless the person scrolled up to read.
  const scroller = useRef<HTMLPreElement>(null);
  const pinned = useRef(true);
  const text = output ? plainOutput(output.output) : "";
  useLayoutEffect(() => {
    const node = scroller.current;
    if (node && pinned.current) node.scrollTop = node.scrollHeight;
  }, [text]);

  const stop = useCallback(() => {
    if (!sessions) return;
    setStopping(true);
    sessions.stopBackgroundTask(chatId, taskId).catch((cause: unknown) =>
      setError(cause instanceof Error && cause.message ? cause.message : "The task could not be stopped."),
    ).finally(() => setStopping(false));
  }, [sessions, chatId, taskId]);

  return (
    <section className="flex h-full min-h-0 flex-col" aria-label={`${command.command} output`} data-background-command-output={taskId}>
      <header className="border-border1 flex h-10 shrink-0 items-center gap-2 border-b px-2">
        <Tooltip label="Back to agents">
          <IconButton size="compact" label="Back to agents" onClick={onBack}><ArrowLeft aria-hidden /></IconButton>
        </Tooltip>
        <SquareTerminal className="text-fg2 size-3.5 shrink-0" strokeWidth={1.5} aria-hidden />
        <Tooltip label={command.command}>
          <span className="text-fg1 min-w-0 truncate text-xs">{command.command}</span>
        </Tooltip>
        <span className="text-fg3 flex shrink-0 items-center gap-1.5 text-3xxs" data-background-command-state={command.state}>
          {running && <span className="bg-green-text size-1.5 rounded-full" aria-hidden />}
          <CommandTime command={command} active={active} />
          <span aria-hidden>·</span>
          <span>Read only</span>
        </span>
        <span className="flex-1" />
        {running && command.canStop !== false && sessions && (
          <Button variant="ghost" size="compact" disabled={stopping} onClick={stop}>
            <Square aria-hidden />{stopping ? "Stopping…" : "Stop"}
          </Button>
        )}
      </header>
      {error && <p role="alert" className="text-fg2 border-border1 m-0 shrink-0 border-b px-3 py-1.5 text-xs">{error}</p>}
      {output?.truncated && <p className="text-fg3 m-0 shrink-0 px-3 pt-2 text-3xxs">Showing the end of the output.</p>}
      <pre
        ref={scroller}
        tabIndex={0}
        aria-label="Output"
        aria-busy={!output && !error ? true : undefined}
        onScroll={(event) => {
          const node = event.currentTarget;
          pinned.current = node.scrollHeight - node.scrollTop - node.clientHeight < 8;
        }}
        className={cn(
          "text-fg1 focus-visible:outline-accent m-0 min-h-0 flex-1 overflow-auto px-3 py-2 font-code text-xs leading-5 whitespace-pre-wrap select-text focus-visible:outline-1 focus-visible:-outline-offset-1",
          !text && "text-fg3",
        )}
      >
        {output ? text || (running ? "No output yet." : "This command printed nothing.") : ""}
      </pre>
    </section>
  );
}

/** "Running · 4m" while it runs, then its end state and when it ended. */
function CommandTime({ command, active }: { command: BackgroundCommand; active: boolean }) {
  const now = useVisibleClock(active && command.state === "running");
  if (command.state === "running") {
    return <span className="tabular-nums">{COMMAND_STATE_LABEL.running} · {formatElapsed(Math.max(0, now - command.startedAt))}</span>;
  }
  const age = command.endedAt ? formatCompactAge(command.endedAt) : null;
  return <span className="tabular-nums">{COMMAND_STATE_LABEL[command.state]}{age ? ` · ${age}` : ""}</span>;
}
