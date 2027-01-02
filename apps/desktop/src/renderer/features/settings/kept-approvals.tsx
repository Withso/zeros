import { useEffect, useRef, useState } from "react";
import { AGENT_PROVIDERS, type AgentProviderId } from "@zeros/protocol/agent-providers";
import type { HostApproval } from "@zeros/protocol/remote-host-approvals";
import { activeRemoteHostBridge } from "../../platform/bridge/remote-host-bridge";
import { remoteUnavailableError } from "../../platform/bridge/remote-unavailable";
import { KeyedAsyncCache } from "../../shared/lib/keyed-async-cache";
import { Button } from "../../shared/ui/primitives/button";
import { toast } from "../../shared/ui/primitives/elements";
import { Tooltip } from "../../shared/ui/primitives/tooltip";
import { useRecoveringRead } from "../../state/use-recovering-read";
import { NOT_CONNECTED } from "../remote-hosts/remote-chat-words";
import type { RemoteMachine } from "../remote-hosts/remote-workspaces-sync";
import { getOrganizationStoreGeneration } from "../team/team-store";
import { agentsRefusalText } from "./machine-agents-model";
import { SettingsGroup, SettingsRow } from "./settings-ui";

const lists = new KeyedAsyncCache<HostApproval[]>({ maxEntries: 32 });

function where({ provider, repository, chat }: HostApproval): string {
  const agent = AGENT_PROVIDERS[provider as AgentProviderId]?.name ?? provider;
  return [agent, repository, ...(chat ? [chat.title ? `Only in “${chat.title}”` : "Only in one chat"] : [])].join(" · ");
}

/** What this person's agents do on a computer without asking, because of what they allowed on an approval card. Nothing at all while there is none. */
export function KeptApprovals({ machine: { hostId, pairing, connected }, surfaceActive }: { machine: RemoteMachine; surfaceActive: boolean }) {
  const key = JSON.stringify([getOrganizationStoreGeneration(), hostId, pairing]);
  const ask = async () => {
    const bridge = activeRemoteHostBridge();
    if (!bridge) throw remoteUnavailableError();
    return bridge.hostApprovals.list(hostId);
  };
  const { data = [] } = useRecoveringRead(lists, key, ask, { enabled: surfaceActive, connected, maxAgeMs: 1_000 });
  const [removing, setRemoving] = useState<string | null>(null);
  const buttons = useRef(new Map<string, HTMLButtonElement>()), next = useRef<{ button?: string | undefined; title: HTMLElement | null } | null>(null);
  // The button that was pressed is gone with its row, and the focus with it.
  useEffect(() => {
    if (removing || !next.current) return;
    const { button, title } = next.current;
    next.current = null;
    if (document.activeElement === document.body) (button && buttons.current.get(button) || title)?.focus();
  }, [removing]);
  if (!data.length) return null;

  const remove = async (approvalId: string) => {
    const at = data.findIndex(row => row.approvalId === approvalId), title = buttons.current.get(approvalId)?.closest("[data-side-drawer]")?.querySelector("h2") ?? null;
    setRemoving(approvalId);
    const failed = await activeRemoteHostBridge()!.hostApprovals.remove(hostId, approvalId).then(() => undefined, (error: unknown) => ({ error }));
    const now = await lists.load(key, ask, { force: true }).catch(() => undefined);
    // An answer that was lost on its way changed it all the same.
    if (failed && (!now || now.some(row => row.approvalId === approvalId))) toast.error(agentsRefusalText(failed.error));
    else next.current = { button: (data[at + 1] ?? data[at - 1])?.approvalId, title };
    setRemoving(null);
  };
  return (
    <SettingsGroup title="Allowed without asking">
      {data.map(({ approvalId, text, ...row }) => {
        const button = (
          <Button ref={element => { if (element) buttons.current.set(approvalId, element); else buttons.current.delete(approvalId); }} variant="ghost" aria-label={`Remove: ${text}`} loading={removing === approvalId} disabled={removing !== null}
            aria-disabled={!connected || undefined} onClick={connected ? () => void remove(approvalId) : undefined}>Remove</Button>
        );
        return <SettingsRow key={approvalId} label={<code className="font-code break-words"><bdi>{text}</bdi></code>} hint={<bdi>{where({ approvalId, text, ...row })}</bdi>}>{connected ? button : <Tooltip label={NOT_CONNECTED}>{button}</Tooltip>}</SettingsRow>;
      })}
    </SettingsGroup>
  );
}
