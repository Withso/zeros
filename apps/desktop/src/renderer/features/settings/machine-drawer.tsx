import { Ellipsis, Server } from "lucide-react";
import { useState, type RefObject } from "react";
import { AGENT_PROVIDERS } from "@zeros/protocol/agent-providers";
import type { HostAgentRow } from "@zeros/protocol/remote-host-agents";
import type { RemoteMachine as ListedMachine } from "@zeros/protocol/remote-machines";
import { Badge } from "../../shared/ui/primitives/badge";
import { Button } from "../../shared/ui/primitives/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../../shared/ui/primitives/dropdown-menu";
import { toast } from "../../shared/ui/primitives/elements";
import { IconButton } from "../../shared/ui/primitives/icon-button";
import { SideDrawer, SideDrawerBody, SideDrawerHeader, type SideDrawerMode } from "../../shared/ui/primitives/side-drawer";
import { accessNotice } from "../remote-hosts/access-notice";
import { connectRefusal, useMachineState } from "../remote-hosts/connection-line";
import { connectMachine, disconnectMachine, remoteMachines, type RemoteMachine } from "../remote-hosts/remote-workspaces-sync";
import { WhoMayStart } from "./agents-elsewhere";
import { KeptApprovals } from "./kept-approvals";
import { MachineAgents, MachineAgentStates } from "./machine-agents";
import { MachinePeoplePage } from "./machine-people-page";
import { useOrganizationName } from "./machine-people-store";
import { machineName } from "./machine-text";
import { MachineUpdate } from "./machine-update";
import { SettingsDrawerGroups, SettingsGroup, SettingsRow } from "./settings-ui";

export const machineIcon = <Server className="text-fg2 size-4 shrink-0" strokeWidth={1.5} aria-hidden />;

/** What each way of ending it does, in the menu of its row and in its drawer. */
export const ENDINGS = {
  forget: { label: "Forget", hint: "Removes it from this Mac only" },
  remove: { label: "Remove from account", hint: "Removes it from all your devices" },
} as const;

/** How its access ended, main may say beside this answer. That notice then stands in its place. */
function refusedConnect({ hostId, organizationId }: RemoteMachine, reason?: string) {
  const own = organizationId === null, ended = own && (reason === "access-revoked" || reason === "not-a-member");
  if (ended && !remoteMachines().some(row => row.hostId === hostId && !row.endedBy)) return;
  toast.error(connectRefusal(reason, own), ...(ended ? [{ id: accessNotice(hostId) }] : []));
}
async function connect(machine: RemoteMachine) {
  try {
    const result = await connectMachine(machine);
    if (result && !result.ok && result.reason !== "relay-allowance-used" && result.reason !== "relay-full") refusedConnect(machine, result.reason);
  } catch {
    toast.error(connectRefusal());
  }
}
async function disconnect(machine: RemoteMachine) {
  try {
    const result = await disconnectMachine(machine);
    if (result && !result.ok) toast.error("Couldn’t save the change. Try Disconnect again.");
  } catch {
    toast.error("Couldn’t disconnect this machine.");
  }
}

interface Shown {
  machine: RemoteMachine;
  /** An organization's computer, for its administrators. */
  administered?: ListedMachine;
  /** It belongs to this person alone. */
  own: boolean;
  /** They have another one of their own. */
  others: boolean;
  onForget(): void;
  onRemove?: (() => void) | undefined;
  surfaceActive: boolean;
}

/** The page around the list, which the drawer shares with it. */
export interface MachineDrawerPlace { area: HTMLElement; mode: SideDrawerMode }

/** Everything about one machine, beside the list or, where that is narrow, in its place. */
export function MachineDrawer({ shown, mode, scope, returnFocusTo, surfaceActive, onClose }: {
  shown: Omit<Shown, "surfaceActive"> | null; mode: SideDrawerMode; scope: RefObject<HTMLElement | null>; returnFocusTo(): HTMLElement | null; surfaceActive: boolean; onClose(): void;
}) {
  return (
    <SideDrawer open={!!shown} mode={mode} onClose={onClose} returnFocusTo={returnFocusTo} escapeScope={scope} active={surfaceActive}>
      {shown && <MachineDetails key={shown.machine.pairing} {...shown} surfaceActive={surfaceActive} />}
    </SideDrawer>
  );
}

function MachineDetails({ machine, administered, own, others, onForget, onRemove, surfaceActive }: Shown) {
  const name = machineName(machine.name), { online, line, seen } = useMachineState(machine, surfaceActive), organization = useOrganizationName(machine.organizationId);
  const [busy, setBusy] = useState(false);
  const during = (work: Promise<void>) => { setBusy(true); void work.finally(() => setBusy(false)); };
  const [signingIn, setSigningIn] = useState<HostAgentRow | null>(null), [place, setPlace] = useState<HTMLDivElement | null>(null);
  // The app keeps one on this Mac connected by itself, and main refuses to disconnect it.
  const mayDisconnect = !machine.local && !!(machine.connected || machine.reconnects);
  const ending = (what: keyof typeof ENDINGS, run: () => void) => (
    <SettingsRow label={ENDINGS[what].label} hint={ENDINGS[what].hint}>
      <Button variant="destructive-secondary" aria-label={`${ENDINGS[what].label}: ${name}`} onClick={run}>{what === "remove" ? "Remove" : ENDINGS[what].label}</Button>
    </SettingsRow>
  );
  return (
    <>
      {signingIn ? <SideDrawerHeader onBack={() => setSigningIn(null)} title={<>Sign in to {AGENT_PROVIDERS[signingIn.provider].name} on <bdi>{name}</bdi></>} /> : (
        <SideDrawerHeader
          title={<span className="flex min-w-0 items-center gap-2">{machineIcon}<bdi className="min-w-0 truncate">{name}</bdi></span>}
          status={(
            <span className="flex min-w-0 items-center gap-2">
              <Badge variant="neutral" className="font-normal">{online && <span aria-hidden className="bg-green-text size-1.5 shrink-0 rounded-full" />}{online ? "Online" : "Offline"}</Badge>
              <span className="text-fg3 min-w-0 truncate text-3xxs leading-4">{machine.local ? "This Mac" : organization}</span>
            </span>
          )}
          actions={mayDisconnect && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild><IconButton label={`More actions for ${name}`} disabled={busy}><Ellipsis /></IconButton></DropdownMenuTrigger>
              <DropdownMenuContent align="end"><DropdownMenuItem onSelect={() => during(disconnect(machine))}>Disconnect</DropdownMenuItem></DropdownMenuContent>
            </DropdownMenu>
          )}
        />
      )}
      <SideDrawerBody hidden={!!signingIn}>
        <SettingsDrawerGroups>
          {(line || !online) && (
            <SettingsGroup aria-label="Connection">
              <SettingsRow label="Connection" hint={seen ?? line ?? "Offline"}>
                {!online && !machine.takenOff && <Button variant="secondary" disabled={busy} onClick={() => during(connect(machine))}>Connect</Button>}
              </SettingsRow>
            </SettingsGroup>
          )}
          <WhoMayStart machine={machine} others={others} surfaceActive={surfaceActive} />
          {administered && <MachinePeoplePage key={administered.machineId} machine={administered} paired={machine} surfaceActive={surfaceActive} />}
          {own || administered ? <MachineAgents machine={machine} computer={name} own={own} signIn={{ place, row: signingIn, set: setSigningIn }} surfaceActive={surfaceActive} />
            : <MachineAgentStates machine={machine} surfaceActive={surfaceActive} />}
          <KeptApprovals machine={machine} surfaceActive={surfaceActive} />
          <SettingsGroup title="Machine">
            <SettingsRow label="Name" hint={<bdi>{name}</bdi>} />
            {(own || administered) && <MachineUpdate machine={machine} computer={name} surfaceActive={surfaceActive} />}
          </SettingsGroup>
          <SettingsGroup aria-label="Remove">
            {ending("forget", onForget)}
            {onRemove && ending("remove", onRemove)}
          </SettingsGroup>
        </SettingsDrawerGroups>
      </SideDrawerBody>
      {signingIn && <SideDrawerBody><div ref={setPlace} /></SideDrawerBody>}
    </>
  );
}
