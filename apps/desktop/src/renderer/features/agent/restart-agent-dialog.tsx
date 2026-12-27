import { Button, Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Tooltip } from "../../shared/ui/primitives";
import type { AgentSessionState } from "./use-agent-session";
import { workflowIsStoppable } from "./workflow-activity";

const NAMED = 4;

/** What a restart would end in this chat, in words and by name. */
export function restartStops(
  session: Pick<AgentSessionState, "status" | "backgroundTasks" | "workflows" | "waitingForBackgroundTasks" | "queuePaused">,
  queuedCount: number,
): { description: string; names: string[]; more: number } {
  const running = [...session.backgroundTasks, ...session.workflows.filter((workflow) => workflowIsStoppable(workflow.status))]
    .map((task) => task.name);
  const replying = session.status === "streaming" && !session.waitingForBackgroundTasks;
  // Neither: only the engine knows what runs, or it ended while the dialog was open.
  const stops = [replying && "Claude's reply", running.length > 0 && "what runs in the background"].filter(Boolean).join(" and ")
    || "whatever is still running";
  return {
    description: `Stops ${stops}. The conversation stays${queuedCount > 0 && !session.queuePaused ? ", and queued messages are sent afterwards" : ""}.`,
    names: running.slice(0, NAMED),
    more: Math.max(0, running.length - NAMED),
  };
}

export function RestartAgentDialog({ session, queuedCount, onCancel, onConfirm, onCloseFocus }: {
  session: Parameters<typeof restartStops>[0];
  queuedCount: number;
  onCancel: () => void;
  onConfirm: () => void;
  /** It opens from a typed command, so there is no button to give focus back to. */
  onCloseFocus: () => void;
}) {
  const { description, names, more } = restartStops(session, queuedCount);
  return (
    <Dialog open onOpenChange={(open) => !open && onCancel()}>
      <DialogContent
        className="max-w-md"
        onSubmitShortcut={onConfirm}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          onCloseFocus();
        }}
      >
        <DialogHeader>
          <DialogTitle>Restart Claude?</DialogTitle>
        </DialogHeader>
        <DialogBody>
          <DialogDescription>{description}</DialogDescription>
          {names.length > 0 && (
            <ul className="text-fg1 flex flex-col gap-1 text-sm">
              {names.map((name, index) => <li key={index} className="truncate">{name}</li>)}
              {more > 0 && <li className="text-fg2">{`${more} more`}</li>}
            </ul>
          )}
        </DialogBody>
        <DialogFooter>
          <Button variant="secondary" autoFocus onClick={onCancel}>Cancel</Button>
          <Tooltip label="Stop and restart" shortcut="⌘↩">
            <Button variant="destructive" onClick={onConfirm} aria-keyshortcuts="Meta+Enter Control+Enter">Stop and restart</Button>
          </Tooltip>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
