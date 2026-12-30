import { useEffect, useRef, useState } from "react";
import { workspaceRunLog } from "../../platform/git";
import { runSessionId } from "../../platform/workspace-run-identity";
import { toast } from "../../shared/ui/primitives/elements";
import { runPreviewCache } from "./run-preview-cache";
import { CUT, LogTerminal, type LogTerminalHandle } from "./log-terminal";

const READ_MS = 1500;
/** Of the last read, once nothing runs any more. */
const LAST_TRIES = 4;

export function RemoteRunLog({ workspaceId, actionId, operationId, running }: {
  workspaceId: string; actionId: string; operationId: string; running: boolean;
}) {
  const log = useRef<LogTerminalHandle | null>(null);
  const told = useRef(false);
  const [shown, setShown] = useState(false);
  useEffect(() => {
    let cancelled = false, tries = 0, timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const sessionId = runSessionId(workspaceId, actionId), reply = await workspaceRunLog({ workspaceId, sessionId, actionId, operationId });
        if (cancelled) return;
        runPreviewCache.show({ folderKey: workspaceId, workspaceId, sessionId, startedAt: null, run: operationId }, reply.log);
        told.current = false;
        log.current?.show((reply.truncated ? CUT : "") + reply.log);
        setShown(true);
        if (running) timer = setTimeout(read, READ_MS);
      } catch (error) {
        if (cancelled) return;
        if (!told.current) toast.error(error instanceof Error ? error.message : String(error));
        told.current = true;
        if (running || ++tries < LAST_TRIES) timer = setTimeout(read, READ_MS);
      }
    }
    void read();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [workspaceId, actionId, operationId, running]);
  return <div className="pointer-events-auto absolute inset-0"><LogTerminal ref={log} visible shown={shown} sessionId={runSessionId(workspaceId, actionId)} /></div>;
}
