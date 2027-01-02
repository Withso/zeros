import { useState, type ReactNode } from "react";
import { agentSessionHasActiveWork, useSessionsStore } from "../features/agent/sessions-store";
import { chatCompacting, parkedOnUser } from "../features/agent/agent-activity";
import { parseCloudScopedId, parseCloudWorkspaceKey } from "../platform/bridge/cloud-workspace-key";
import { Button, Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../shared/ui/primitives";
import { accountStreamProvesTurnsFor } from "../state/cloud-account-stream";
import { cloudLiveTurnOf } from "./sidebar-cloud-live";

/** Before a cloud workspace stops under an agent. `action` names the button and the question; `unsure` when this computer can't tell whether one works. */
export function StopAgentDialog({ name, action, unsure = false, onConfirm, onClose }: {
  name: string; action: string; unsure?: boolean; onConfirm: () => void; onClose: () => void;
}) {
  const confirm = () => { onClose(); onConfirm(); };
  return (
    <Dialog open onOpenChange={open => !open && onClose()}>
      <DialogContent className="max-w-md" onSubmitShortcut={confirm}>
        <DialogHeader><DialogTitle>{action}?</DialogTitle></DialogHeader>
        <DialogBody><DialogDescription>{`“${name}” ${unsure ? "may be" : "is"} working. Its agent stops; its files and chats are kept.`}</DialogDescription></DialogBody>
        <DialogFooter>
          <Button variant="secondary" autoFocus onClick={onClose}>Cancel</Button>
          <Button variant="destructive" onClick={confirm}>{action}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Whether an agent works there or waits for an answer. Chats that aren't open here are known from the account's stream and from
 * what they ask of this computer. Without the stream, or without the right to see its turns, nobody can say. */
function agentWorksIn(folder: string): boolean | "unsure" {
  const target = parseCloudWorkspaceKey(folder);
  if (!target) return false;
  if (cloudLiveTurnOf(folder)) return true;
  const { sessions, pendingLocalTurns, askingChats } = useSessionsStore.getState();
  return [...Object.keys({ ...sessions, ...pendingLocalTurns }), ...askingChats].some(id => {
    const chat = parseCloudScopedId(id);
    return chat?.organizationId === target.organizationId && chat.workspaceId === target.workspaceId &&
      (askingChats.has(id) || agentSessionHasActiveWork(sessions[id], pendingLocalTurns[id]) || parkedOnUser(sessions[id]) || chatCompacting(sessions[id]));
  }) || (accountStreamProvesTurnsFor(target.workspaceId) ? false : "unsure");
}

/** "Stop workspace", which asks first unless it's sure that no agent works there. */
export function useStopWorkspace({ folder, name, stop, onAsk, onAnswered }: {
  folder: string; name: string;
  /** Undefined while it can't be stopped. */
  stop: (() => void) | undefined;
  onAsk?: () => void; onAnswered?: () => void;
}): { request: (() => void) | undefined; dialog: ReactNode } {
  const [asking, setAsking] = useState<false | "works" | "unsure">(false);
  // It stopped meanwhile: the question is over, also when it runs again later.
  if (asking && !stop) setAsking(false);
  const request = stop && (() => {
    const works = agentWorksIn(folder);
    if (!works) return stop();
    onAsk?.();
    // Opened after a menu closes, so its focus restore does not dismiss it.
    window.setTimeout(() => setAsking(works === "unsure" ? "unsure" : "works"), 0);
  });
  return { request, dialog: asking && stop
    ? <StopAgentDialog name={name} action="Stop workspace" unsure={asking === "unsure"} onConfirm={stop} onClose={() => { setAsking(false); onAnswered?.(); }} /> : null };
}
