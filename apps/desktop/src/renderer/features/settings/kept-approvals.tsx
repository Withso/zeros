import { useCallback, useEffect, useState } from "react";
import { Server } from "lucide-react";
import { AGENT_PROVIDERS, type AgentProviderId } from "@zeros/protocol/agent-providers";
import type { HostApproval } from "@zeros/protocol/remote-host-approvals";
import { activeRemoteHostBridge } from "../../platform/bridge/remote-host-bridge";
import { remoteUnavailableError } from "../../platform/bridge/remote-unavailable";
import { KeyedAsyncCache } from "../../shared/lib/keyed-async-cache";
import { Button } from "../../shared/ui/primitives/button";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../shared/ui/primitives/dialog";
import { toast } from "../../shared/ui/primitives/elements";
import { Tooltip } from "../../shared/ui/primitives/tooltip";
import { useRecoveringRead } from "../../state/use-recovering-read";
import { NOT_CONNECTED } from "../remote-hosts/remote-chat-words";
import type { RemoteMachine } from "../remote-hosts/remote-workspaces-sync";
import { getOrganizationStoreGeneration } from "../team/team-store";
import { agentsRefusalText } from "./machine-agents-model";
import { machineName } from "./machine-text";
import { SettingsGroup, SettingsRow } from "./settings-ui";

const lists = new KeyedAsyncCache<HostApproval[]>({ maxEntries: 32 });
const LABEL = "Allowed without asking";

function where({ provider, repository, chat }: HostApproval): string {
  const agent = AGENT_PROVIDERS[provider as AgentProviderId]?.name ?? provider;
  return [agent, repository, ...(chat ? [chat.title ? `Only in “${chat.title}”` : "Only in one chat"] : [])].join(" · ");
}

function ApprovalsRow({ machine, onPage, surfaceActive, onShown }: { machine: RemoteMachine; onPage: boolean; surfaceActive: boolean; onShown(pairing: string, shown: boolean): void }) {
  const { hostId, pairing, connected } = machine, key = JSON.stringify([getOrganizationStoreGeneration(), hostId, pairing]);
  const ask = async () => {
    const bridge = activeRemoteHostBridge();
    if (!bridge) throw remoteUnavailableError();
    return bridge.hostApprovals.list(hostId);
  };
  const { data = [] } = useRecoveringRead(lists, key, ask, { enabled: surfaceActive, connected, maxAgeMs: 1_000 });
  const [open, setOpen] = useState(false), [removing, setRemoving] = useState<string | null>(null);
  const visible = data.length > 0 || open;
  useEffect(() => {
    onShown(pairing, visible);
    return () => onShown(pairing, false);
  }, [onShown, pairing, visible]);
  if (!visible) return null;

  const name = machineName(machine.name);
  const remove = async (approvalId: string) => {
    setRemoving(approvalId);
    const failed = await activeRemoteHostBridge()!.hostApprovals.remove(hostId, approvalId).then(() => undefined, (error: unknown) => ({ error }));
    const now = await lists.load(key, ask, { force: true }).catch(() => undefined);
    setRemoving(null);
    // An answer that was lost on its way changed it all the same.
    if (failed && (!now || now.some(row => row.approvalId === approvalId))) toast.error(agentsRefusalText(failed.error));
    else if (now && !now.length) setOpen(false);
  };
  const show = <Button variant="secondary" className="font-normal" aria-label={`${LABEL} on ${name}: ${data.length}`} aria-disabled={!connected || undefined} onClick={connected ? () => setOpen(true) : undefined}>Show</Button>;
  return (
    <SettingsRow leading={onPage ? undefined : <Server className="text-fg2 size-4 shrink-0" strokeWidth={1.5} aria-hidden />} label={onPage ? LABEL : <bdi>{name}</bdi>}
      hint={`${data.length} ${data.length === 1 ? "approval" : "approvals"}`}>
      {connected ? show : <Tooltip label={NOT_CONNECTED}>{show}</Tooltip>}
      {surfaceActive && open && (
        <Dialog open onOpenChange={next => { if (!next) setOpen(false); }}>
          <DialogContent className="max-w-md">
            <DialogHeader>
              <DialogTitle>{LABEL} on <bdi>{name}</bdi></DialogTitle>
              <DialogDescription>Your agents there don’t ask you about these.</DialogDescription>
            </DialogHeader>
            <DialogBody>
              <ul className="m-0 flex max-h-64 list-none flex-col gap-3 overflow-y-auto p-0">
                {data.map(row => (
                  <li key={row.approvalId} className="flex items-center gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="text-fg1 text-xs break-words"><bdi>{row.text}</bdi></div>
                      <div className="text-fg3 truncate text-xs"><bdi>{where(row)}</bdi></div>
                    </div>
                    <Button variant="secondary" aria-label={`Remove: ${row.text}`} loading={removing === row.approvalId} disabled={removing !== null || !connected} onClick={() => void remove(row.approvalId)}>Remove</Button>
                  </li>
                ))}
              </ul>
            </DialogBody>
            <DialogFooter><Button variant="secondary" onClick={() => setOpen(false)}>Done</Button></DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </SettingsRow>
  );
}

/**
 * What this person's agents do on a computer without asking, because of what they allowed on an approval card. On the
 * computer's own page, or by its name where they can't open that page. Nothing at all while there is none.
 */
export function KeptApprovals({ machines, onPage = false, surfaceActive }: { machines: readonly RemoteMachine[]; onPage?: boolean; surfaceActive: boolean }) {
  const [rows, setRows] = useState<ReadonlySet<string>>(new Set());
  const onShown = useCallback((pairing: string, shown: boolean) => setRows(previous => {
    if (previous.has(pairing) === shown) return previous;
    const next = new Set(previous);
    if (shown) next.add(pairing); else next.delete(pairing);
    return next;
  }), []);
  return (
    <div hidden={!rows.size}>
      <SettingsGroup title={onPage ? "Approvals" : LABEL}>
        {machines.map(machine => <ApprovalsRow key={machine.pairing} machine={machine} onPage={onPage} surfaceActive={surfaceActive} onShown={onShown} />)}
      </SettingsGroup>
    </div>
  );
}
