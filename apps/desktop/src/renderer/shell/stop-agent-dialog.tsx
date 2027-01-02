import { useState, type ReactNode } from "react";
import { agentSessionHasActiveWork, useSessionsStore } from "../features/agent/sessions-store";
import { parkedOnUser } from "../features/agent/agent-activity";
import { parseCloudScopedId, parseCloudWorkspaceKey } from "../platform/bridge/cloud-workspace-key";
import { Button, Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../shared/ui/primitives";
import { cloudLiveTurnOf } from "./sidebar-cloud-live";

/** Before a cloud workspace stops under an agent that works in it. `action` names the button and the question. */
export function StopAgentDialog({ name, action, onConfirm, onClose }: { name: string; action: string; onConfirm: () => void; onClose: () => void }) {
  const confirm = () => { onClose(); onConfirm(); };
  return (
    <Dialog open onOpenChange={open => !open && onClose()}>
      <DialogContent className="max-w-md" onSubmitShortcut={confirm}>
        <DialogHeader><DialogTitle>{action}?</DialogTitle></DialogHeader>
        <DialogBody><DialogDescription>{`“${name}” is working. Its agent stops; its files and chats are kept.`}</DialogDescription></DialogBody>
        <DialogFooter>
          <Button variant="secondary" autoFocus onClick={onClose}>Cancel</Button>
          <Button variant="destructive" onClick={confirm}>{action}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** An agent works there or waits for an answer. The account's stream knows of the chats that aren't open here. */
function agentWorksIn(folder: string): boolean {
  if (cloudLiveTurnOf(folder)) return true;
  const target = parseCloudWorkspaceKey(folder), { sessions, pendingLocalTurns, askingChats } = useSessionsStore.getState();
  return !!target && Object.keys({ ...sessions, ...pendingLocalTurns }).some(id => {
    const chat = parseCloudScopedId(id);
    return chat?.organizationId === target.organizationId && chat.workspaceId === target.workspaceId &&
      (agentSessionHasActiveWork(sessions[id], pendingLocalTurns[id]) || parkedOnUser(sessions[id], askingChats.has(id)));
  });
}

/** "Stop workspace", which asks first while an agent works there. */
export function useStopWorkspace({ folder, name, stop, onAsk, onAnswered }: {
  folder: string; name: string;
  /** Undefined while it can't be stopped. */
  stop: (() => void) | undefined;
  onAsk?: () => void; onAnswered?: () => void;
}): { request: (() => void) | undefined; dialog: ReactNode } {
  const [asking, setAsking] = useState(false);
  // It stopped meanwhile: the question is over, also when it runs again later.
  if (asking && !stop) setAsking(false);
  const request = stop && (() => {
    if (!agentWorksIn(folder)) return stop();
    onAsk?.();
    // Opened after a menu closes, so its focus restore does not dismiss it.
    window.setTimeout(() => setAsking(true), 0);
  });
  return { request, dialog: asking && stop
    ? <StopAgentDialog name={name} action="Stop workspace" onConfirm={stop} onClose={() => { setAsking(false); onAnswered?.(); }} /> : null };
}
