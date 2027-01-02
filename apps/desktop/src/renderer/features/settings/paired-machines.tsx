import { Ellipsis, Server } from "lucide-react";
import { useState } from "react";
import { askEachTime, listPairedMachines, removePairedMachine, type DeviceMachine } from "../../platform/paired-machines";
import { KeyedAsyncCache } from "../../shared/lib/keyed-async-cache";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../../shared/ui/primitives/dropdown-menu";
import { toast } from "../../shared/ui/primitives/elements";
import { IconButton } from "../../shared/ui/primitives/icon-button";
import { useRecoveringRead } from "../../state/use-recovering-read";
import { CONTROL_PLANE_URL } from "../team/control-plane";
import { getOrganizationStoreGeneration } from "../team/team-store";
import { RemoveDevice } from "./machine-pairing";
import { MACHINE_OFFLINE, lastSeen, machineName } from "./machine-text";
import { useLastSeenTick } from "./use-last-seen-tick";
import { SettingsGroup, SettingsRow } from "./settings-ui";

const paired = new KeyedAsyncCache<readonly DeviceMachine[]>({ maxEntries: 4 });
const CONFIRMED_WITHIN = [500, 1_500, 3_000, 5_000];
const PLATFORM = { darwin: "macOS", linux: "Linux", win32: "Windows" };

/** The person's computers that agents in Cloud chats may ask to run commands on. */
export function PairedMachines({ surfaceActive }: { surfaceActive: boolean }) {
  // The generation moves with the account, so one account's computers never show for another.
  const key = JSON.stringify([CONTROL_PLANE_URL, getOrganizationStoreGeneration()]);
  const { data = [] } = useRecoveringRead(paired, CONTROL_PLANE_URL ? key : null, listPairedMachines, { enabled: surfaceActive, maxAgeMs: 30_000 });
  const [removing, setRemoving] = useState<DeviceMachine | null>(null);
  const remove = async ({ machineId }: DeviceMachine) => {
    try {
      await removePairedMachine(machineId);
      paired.setData(key, (paired.getSnapshot(key).data ?? []).filter(row => row.machineId !== machineId));
      return true;
    } catch {
      toast.error("Couldn’t remove this machine.");
      return false;
    }
  };
  const endAlways = async ({ machineId }: DeviceMachine) => {
    try { await askEachTime(machineId); } catch { toast.error("Couldn’t change this machine."); }
    // The computer confirms it itself, so the row follows the list and never the press.
    for (const delay of CONFIRMED_WITHIN) {
      await new Promise(resolve => setTimeout(resolve, delay));
      const rows = await listPairedMachines().catch(() => null);
      if (rows) paired.setData(key, rows);
      if (rows && !rows.some(row => row.machineId === machineId && row.alwaysAllowed && row.online)) return;
    }
  };
  useLastSeenTick(data.map(({ lastSeenAt }) => Date.parse(lastSeenAt ?? "")), surfaceActive);
  if (!data.length) return null;
  return (
    <>
      <SettingsGroup title="Used by Cloud chats">
        {data.map(machine => {
          const name = machineName(machine.name);
          return (
            <SettingsRow key={machine.machineId} leading={<Server className="text-fg2 size-4 shrink-0" strokeWidth={1.5} aria-hidden />} label={<bdi>{name}</bdi>}
              hint={PLATFORM[machine.platform] + lastSeen(machine.lastSeenAt, machine.online) + (machine.alwaysAllowed ? " · Always allowed" : "")}>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <IconButton size="inline" label={`More actions for ${name}`}><Ellipsis /></IconButton>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {machine.alwaysAllowed && <DropdownMenuItem disabledReason={machine.online ? null : MACHINE_OFFLINE} onSelect={() => void endAlways(machine)}>Ask each time</DropdownMenuItem>}
                  <DropdownMenuItem variant="destructive" onSelect={() => setRemoving(machine)}>Remove</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </SettingsRow>
          );
        })}
      </SettingsGroup>
      {surfaceActive && removing && <RemoveDevice name={removing.name} description="Cloud chats can no longer run commands on it. You can add it again later."
        remove={() => remove(removing)} onClose={() => setRemoving(null)} />}
    </>
  );
}
