import { ChevronDown } from "lucide-react";
import { useState, type ElementType } from "react";
import { EmptyState, EmptyStateError } from "../shared/ui/layout/empty-state";
import { Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../shared/ui/primitives";
import { parseCloudWorkspaceKey } from "../platform/bridge/cloud-workspace-key";
import { cloudWorkspaceDocument, manageCloudWorkspace } from "../state/cloud-workspace-catalog";
import { requestCloudWorkspaceOpen } from "../state/cloud-workspace-open-intent";
import { useCloudStartFailure, useCloudWake, type CloudWakeState } from "../state/use-cloud-wake";
import { toastCloudLifecycleFailure } from "./cloud-workspace-stop";
import { cloudStartOperation } from "./conversation/cloud-workspace-details";
import { StopAgentDialog } from "./stop-agent-dialog";

/** The memory its organization's running workspaces use, when that leaves none for one more. */
export interface CloudMemoryFull {
  usedGb: number;
  limitGb: number;
  running: readonly { id: string; name: string; gb: number; working: boolean }[];
  onSleep: (id: string) => void;
}

export const cloudMemoryInUse = ({ usedGb, limitGb }: Pick<CloudMemoryFull, "usedGb" | "limitGb">) => `${usedGb} of ${limitGb} GB in use`;

/** The running workspaces, those that work last; one that works asks first. */
export function PutToSleepMenu({ full, variant = "secondary" }: { full: CloudMemoryFull; variant?: "secondary" | "ghost" }) {
  const [asking, setAsking] = useState<CloudMemoryFull["running"][number] | null>(null);
  const rows = [...full.running].sort((a, b) => Number(a.working) - Number(b.working));
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant={variant} size="compact">Put to sleep<ChevronDown aria-hidden /></Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-72">
          {rows.map(row => (
            <DropdownMenuItem key={row.id} onSelect={() => (row.working ? setAsking(row) : full.onSleep(row.id))}>
              <span className="min-w-0 flex-1 truncate">{row.name}</span>
              <span className="text-fg3 text-3xxs shrink-0 tabular-nums">{`${row.working ? "Working · " : ""}${row.gb} GB`}</span>
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      {asking && <StopAgentDialog name={asking.name} action="Put to sleep" onConfirm={() => full.onSleep(asking.id)} onClose={() => setAsking(null)} />}
    </>
  );
}

// One height for the button, the reason and neither, so nothing moves from the click until the workspace runs.
const SLOT = "flex min-h-7 items-center justify-center gap-2";

function wake(folder: string): void {
  const target = parseCloudWorkspaceKey(folder), doc = target ? cloudWorkspaceDocument(target) : undefined;
  if (!target || doc?.status !== "failed") return requestCloudWorkspaceOpen(folder, "button");
  const operation = cloudStartOperation(doc);
  void manageCloudWorkspace(target, operation).catch(error => toastCloudLifecycleFailure(operation, error));
}

function WakePart({ folder, state, full, onWake }: { folder: string; state: CloudWakeState; full?: CloudMemoryFull; onWake?: () => void }) {
  if (state !== "waiting")
    return <Button variant="secondary" onClick={() => { wake(folder); onWake?.(); }}>Wake workspace</Button>;
  return full ? <>
    <span className="text-fg3 text-xs tabular-nums">{cloudMemoryInUse(full)}</span>
    <PutToSleepMenu full={full} />
  </> : null;
}

/** Above the message box. Nothing while using the box wakes the workspace by itself. `reasonShown`: the card of a
 * message that couldn't go out already says why the start failed. */
export function CloudWakeRow({ folder, full, reasonShown, startFailureCard, onWake }: {
  folder: string | null | undefined; full?: CloudMemoryFull; reasonShown?: boolean; startFailureCard?: boolean; onWake?: () => void;
}) {
  const state = useCloudWake(folder), failure = useCloudStartFailure(folder);
  if (!folder || !state || state === "dozing" || (startFailureCard && failure?.failed && state === "failed")) return null;
  if (state === "failed") return (
    <div data-cloud-wake={state} className="flex flex-col items-center gap-2">
      {failure?.reason && !reasonShown && <EmptyStateError>{failure.reason}</EmptyStateError>}
      {failure?.canStart && <WakePart folder={folder} state={state} onWake={onWake} />}
    </div>
  );
  return (
    <div data-cloud-wake={state} className={SLOT}>
      {state === "waiting" && <span role="status" className="text-fg2 text-sm">Waiting for workspace</span>}
      <WakePart folder={folder} state={state} full={full} onWake={onWake} />
    </div>
  );
}

/** A tab with nothing to show from a workspace that slept. */
export function CloudWakeTab({ icon, folder, state, full }: { icon: ElementType; folder: string; state: CloudWakeState; full?: CloudMemoryFull }) {
  const failure = useCloudStartFailure(folder);
  return (
    <EmptyState icon={icon} data-workbench-empty="" data-cloud-wake={state} error={state === "failed" ? failure?.reason : undefined}
      action={state === "failed" && !failure?.canStart ? undefined : <div className={SLOT}><WakePart folder={folder} state={state} full={full} /></div>}>
      {state === "waiting" ? "Waiting for workspace" : "The workspace is asleep"}
    </EmptyState>
  );
}
