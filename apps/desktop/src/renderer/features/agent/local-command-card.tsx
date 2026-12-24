import { memo, useLayoutEffect, useRef, useState } from "react";
import { MACHINE_SYSTEMS } from "../../../../shared/machine-text";
import { LOCAL_COMMAND_ICONS, MACHINE_COMMAND_ICONS, WORKSPACE_COMMAND_ICONS } from "./renderers/workspace-tool-presentation";
import { cn } from "../../shared/ui/cn";
import { DOCK_CARD_CLS } from "./composer-shell";
import { PermRow } from "./permission-card";

/** What this Mac, a paired computer or another Cloud workspace is asked to run; everything here comes
 * from the request the control plane delivered to this device. */
export interface LocalCommandApproval {
  requestId: string;
  /** The computer, or the Cloud workspace with its title, that would run it. */
  macName: string;
  /** Set for a computer paired with a code. */
  platform?: keyof typeof MACHINE_SYSTEMS;
  /** Set for another Cloud workspace. */
  target?: { asleep: boolean };
  workspaceName: string;
  chatTitle: string;
  command: string;
  cwd?: string;
  description?: string;
  reason?: string;
  timeoutMs: number;
  extendedTimeoutReason?: string;
  /** Set when the agent named this Mac explicitly: the Mac the chat's latest message came from. */
  explicitFrom?: string;
}
export type LocalCommandDecision = "deny" | "yes" | "always";

export function formatCommandTimeout(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  return seconds < 120 ? `${seconds} s` : `${Math.round(seconds / 60)} min`;
}

/** The whole command, never truncated: it is what the person approves. The last lines fade while more follow. */
function CommandText({ command }: { command: string }) {
  const ref = useRef<HTMLPreElement>(null), [more, setMore] = useState(false);
  const look = () => { const box = ref.current; if (box) setMore(box.scrollTop + box.clientHeight < box.scrollHeight - 1); };
  useLayoutEffect(() => {
    look();
    const resized = new ResizeObserver(look);
    resized.observe(ref.current!);
    return () => resized.disconnect();
  }, [command]);
  return <pre ref={ref} onScroll={look} data-more-below={more ? "" : undefined}
    className={cn("text-fg2 max-h-40 min-w-0 overflow-auto font-mono text-3xxs leading-4 break-all whitespace-pre-wrap select-text", more && "mask-b-from-85%")}>{command}</pre>;
}

/** Asks the person to run one command from a cloud agent. Nothing runs
 * without one of these choices; there is no keyboard shortcut that decides,
 * only the focused button's own activation. */
export const LocalCommandApprovalCard = memo(function LocalCommandApprovalCard({ request, deciding = false, onDecide }: {
  request: LocalCommandApproval;
  deciding?: boolean;
  onDecide(decision: LocalCommandDecision): void;
}) {
  const timeout = formatCommandTimeout(request.timeoutMs) + (request.extendedTimeoutReason ? ` · ${request.extendedTimeoutReason}` : "");
  const rows = [
    { label: "Directory", value: request.cwd ?? (request.target ? "Project folder" : "Home folder") },
    { label: "Timeout", value: timeout },
    ...(request.platform ? [{ label: "Shell", value: MACHINE_SYSTEMS[request.platform] }] : []),
    ...(request.target?.asleep ? [{ label: "Workspace", value: "Asleep. It wakes for this." }] : []),
  ];
  const where = `${request.target ? "in" : "on"} ${request.macName}`, icons = request.target ? WORKSPACE_COMMAND_ICONS : request.platform ? MACHINE_COMMAND_ICONS : LOCAL_COMMAND_ICONS;
  return (
    <div data-local-command-card="" role="group" aria-label={`Run a command ${where}`}
      className={cn(DOCK_CARD_CLS, "flex w-full min-w-0 flex-col gap-2.5 px-3.5 py-3")}>
      <div className="flex min-w-0 flex-col gap-0.5">
        <div className="text-fg1 text-xs leading-4.5 font-medium">Run this command {where}?</div>
        {/* Why the agent needs this Mac rather than the cloud VM (wire v1.3). */}
        {request.reason && <p className="text-fg3 min-w-0 text-xs leading-4.5 break-words select-text" data-local-command-reason="">{request.reason}</p>}
      </div>
      <div className="flex min-w-0 flex-wrap gap-1.5">
        {[request.workspaceName, request.chatTitle].map((item, index) => (
          <span key={index} className="border-border1 bg-bg1 text-fg2 max-w-full select-text truncate rounded-md border px-2 py-1 text-xs">{item}</span>
        ))}
      </div>
      {request.explicitFrom && (
        <p className="text-fg2 text-xs leading-4.5">Asked for this Mac from a chat whose latest message came from {request.explicitFrom}.</p>
      )}
      <div className="border-border1 bg-bg1 flex min-w-0 flex-col gap-1 rounded-lg border px-2.5 py-2">
        <div className="flex min-w-0 items-center gap-2">
          {/* The computer or workspace, then a prompt. */}
          <span className="text-fg2 inline-flex shrink-0 items-center gap-1" aria-hidden="true" data-local-command-icons="">
            {icons.map((Icon, index) => <Icon key={index} className="size-3.5" />)}
          </span>
          {request.description && <span className={cn("text-fg1 min-w-0 select-text text-xs leading-4.5", request.platform || request.target ? "break-words" : "truncate")}>{request.description}</span>}
        </div>
        <CommandText command={request.command} />
      </div>
      <dl className="flex flex-col gap-1">
        {rows.map(row => (
          <div key={row.label} className="flex min-w-0 gap-2 text-xs leading-4.5">
            <dt className="text-fg3 shrink-0">{row.label}</dt>
            <dd className="text-fg2 min-w-0 break-all select-text">{row.value}</dd>
          </div>
        ))}
      </dl>
      <div className="-mx-2 -mb-1.5 flex flex-col gap-0.5">
        <PermRow label="Deny" hint="" disabled={deciding} onClick={() => onDecide("deny")} />
        <PermRow label="Yes" hint="" disabled={deciding} onClick={() => onDecide("yes")} />
        {!request.target && <PermRow label="Yes always" hint="" disabled={deciding} onClick={() => onDecide("always")} />}
      </div>
    </div>
  );
});
