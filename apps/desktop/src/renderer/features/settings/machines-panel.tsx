import { REMOTE_AUTHORITY_REFUSALS, type RemoteAuthorityRefusal } from "@zeros/protocol/remote-authority";
import { ChevronDown, Ellipsis, Server } from "lucide-react";
import { useState, type ComponentProps } from "react";
import { Button } from "../../shared/ui/primitives/button";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger,
} from "../../shared/ui/primitives/dropdown-menu";
import { toast } from "../../shared/ui/primitives/elements";
import { IconButton } from "../../shared/ui/primitives/icon-button";
import { AddMachine, ForgetMachine, machineName } from "./machine-pairing";
import { connectMachine, disconnectMachine, useRemoteMachines, type RemoteMachine } from "../remote-hosts/remote-workspaces-sync";
import { setEngineAfterQuit, useQuitConfirmPreference, type EngineChoice } from "./quit-confirm";
import { MachinePeoplePage } from "./machine-people-page";
import { useAdministeredMachines } from "./machine-people-store";
import { OfflineChats } from "./offline-chats";
import { SettingsAddRow, SettingsGroup, SettingsLinkRow, SettingsRow } from "./settings-ui";

/** `name`: what this Mac calls it. */
export type OpenMachine = { machine: ComponentProps<typeof MachinePeoplePage>["machine"]; name: string };

const choices = { ask: "Ask", keep: "Keep in background", stop: "Quit completely" };

const REFUSED: Record<string, string> = {
  "ssh-key-changed": "This computer’s SSH key changed. Check that it’s the same computer, then add it again.",
  "device-key-changed": "This computer no longer has the identity you added. Check that it’s the same computer, then add it again.",
  "relay-allowance-used": "This computer used its connection allowance for today. Zeros connects again after midnight UTC.",
};

const connectRefusal = (reason = "") => Object.hasOwn(REMOTE_AUTHORITY_REFUSALS, reason) ? REMOTE_AUTHORITY_REFUSALS[reason as RemoteAuthorityRefusal]
  : reason === "access-revoked" || reason === "access-expired" ? "This Mac’s access to that computer has ended. Add it again."
    : Object.hasOwn(REFUSED, reason) ? REFUSED[reason]! : "Couldn’t connect to this machine.";

function MachineRow({ machine, onForget, onOpen }: { machine: RemoteMachine; onForget(): void; onOpen?(): void }) {
  const [busy, setBusy] = useState(false);
  const name = machineName(machine.name);
  const disconnect = async () => {
    setBusy(true);
    try {
      const result = await disconnectMachine(machine);
      if (result && !result.ok) toast.error("Couldn’t save the change. Try Disconnect again.");
    } catch {
      toast.error("Couldn’t disconnect this machine.");
    } finally {
      setBusy(false);
    }
  };
  const row = {
    leading: <Server className="text-fg2 size-4 shrink-0" strokeWidth={1.5} aria-hidden />,
    label: <bdi>{name}</bdi>, hint: machine.connected ? "Online" : "Offline",
  };
  const menu = (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <IconButton size="inline" label={`More actions for ${name}`} disabled={busy}>
          <Ellipsis />
        </IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {!machine.connected && <DropdownMenuItem onSelect={() => {
          setBusy(true);
          void connectMachine(machine).then(result => { if (result && !result.ok) toast.error(connectRefusal(result.reason)); }, () => toast.error(connectRefusal()))
            .finally(() => setBusy(false));
        }}>Connect</DropdownMenuItem>}
        {(machine.connected || machine.reconnects) && <DropdownMenuItem onSelect={() => void disconnect()}>Disconnect</DropdownMenuItem>}
        <DropdownMenuItem variant="destructive" onSelect={onForget}>Forget</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
  return onOpen ? <SettingsLinkRow {...row} action={menu} onClick={onOpen} /> : <SettingsRow {...row}>{menu}</SettingsRow>;
}

/** `openMachine`: whose people and rules show instead of the list. */
export function MachinesPanel({ surfaceActive = true, openMachine = null, onOpenMachine }: {
  surfaceActive?: boolean; openMachine?: OpenMachine | null; onOpenMachine?(machine: OpenMachine): void;
}) {
  const { engine, saving } = useQuitConfirmPreference(surfaceActive);
  const machines = useRemoteMachines();
  const [dialog, setDialog] = useState<"add" | RemoteMachine | null>(null);
  const close = () => setDialog(null);
  const administered = useAdministeredMachines(surfaceActive);
  if (openMachine) return <MachinePeoplePage key={openMachine.machine.machineId} machine={openMachine.machine} surfaceActive={surfaceActive} />;
  return (
    <>
      {engine && (
        <SettingsGroup title="This Mac">
          <SettingsRow label="When you quit" hint="Agents can keep working in the background.">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="secondary" className="font-normal" disabled={saving}>
                  {choices[engine]}<ChevronDown className="text-fg2 size-3" aria-hidden />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuRadioGroup value={engine} onValueChange={value => {
                  void setEngineAfterQuit(value as EngineChoice).catch(() => toast.error("Couldn't update the quit setting."));
                }}>
                  {Object.entries(choices).map(([value, label]) => (
                    <DropdownMenuRadioItem key={value} value={value}>{label}</DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          </SettingsRow>
        </SettingsGroup>
      )}
      <SettingsGroup title="Machines" aria-label="Machines">
        {machines.map(row => {
          const machine = administered.get(row.hostId);
          return <MachineRow key={row.pairing} machine={row} onForget={() => setDialog(row)}
            onOpen={machine && onOpenMachine && (() => onOpenMachine({ machine, name: machineName(row.name) }))} />;
        })}
        <SettingsAddRow label="Add machine" onClick={() => setDialog("add")} />
      </SettingsGroup>
      <OfflineChats surfaceActive={surfaceActive} />
      {surfaceActive && dialog === "add" && <AddMachine onClose={close} />}
      {surfaceActive && dialog && dialog !== "add" && machines.some(item => item.pairing === dialog.pairing) &&
        <ForgetMachine machine={dialog} onClose={close} />}
    </>
  );
}
