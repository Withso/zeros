import { ChevronDown, Ellipsis, Server } from "lucide-react";
import { useState, type ComponentProps } from "react";
import { Button } from "../../shared/ui/primitives/button";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger,
} from "../../shared/ui/primitives/dropdown-menu";
import { toast } from "../../shared/ui/primitives/elements";
import { IconButton } from "../../shared/ui/primitives/icon-button";
import { connectMachine, useRemoteMachines, type RemoteMachine } from "../remote-hosts/remote-workspaces-sync";
import { setEngineAfterQuit, useQuitConfirmPreference, type EngineChoice } from "./quit-confirm";
import { MachinePeoplePage } from "./machine-people-page";
import { useAdministeredMachines } from "./machine-people-store";
import { OfflineChats } from "./offline-chats";
import { SettingsAddRow, SettingsGroup, SettingsLinkRow, SettingsRow } from "./settings-ui";

/** `name`: what this Mac calls it. */
export type OpenMachine = { machine: ComponentProps<typeof MachinePeoplePage>["machine"]; name: string };

const choices = { ask: "Ask", keep: "Keep in background", stop: "Quit completely" };

function MachineRow({ machine, onOpen }: { machine: RemoteMachine; onOpen?(): void }) {
  const [connecting, setConnecting] = useState(false);
  const connect = async () => {
    setConnecting(true);
    try {
      await connectMachine(machine);
    } finally {
      setConnecting(false);
    }
  };
  const row = {
    leading: <Server className="text-fg2 size-4 shrink-0" strokeWidth={1.5} aria-hidden />,
    label: machine.name, hint: machine.connected ? "Online" : "Offline",
  };
  const menu = !machine.connected && (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <IconButton size="inline" label={`More actions for ${machine.name}`} disabled={connecting}>
          <Ellipsis />
        </IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onSelect={() => void connect().catch(() => {})}>Connect</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
  return onOpen ? <SettingsLinkRow {...row} action={menu || undefined} onClick={onOpen} /> : <SettingsRow {...row}>{menu}</SettingsRow>;
}

/** `openMachine`: whose people and rules show instead of the list. */
export function MachinesPanel({ surfaceActive = true, openMachine = null, onOpenMachine }: {
  surfaceActive?: boolean; openMachine?: OpenMachine | null; onOpenMachine?(machine: OpenMachine): void;
}) {
  const { engine, saving } = useQuitConfirmPreference(surfaceActive);
  const machines = useRemoteMachines();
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
          return <MachineRow key={row.pairing} machine={row} onOpen={machine && onOpenMachine && (() => onOpenMachine({ machine, name: row.name }))} />;
        })}
        <SettingsAddRow label="Add machine" disabled onClick={() => {}} />
      </SettingsGroup>
      <OfflineChats surfaceActive={surfaceActive} />
    </>
  );
}
