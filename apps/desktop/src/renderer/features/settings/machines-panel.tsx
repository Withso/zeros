import { MacRemoteAccess, useMacAccess } from "./mac-remote-access";
import { ChevronDown, Ellipsis, Laptop } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import type { RemoteMachine as ListedMachine } from "@zeros/protocol/remote-machines";
import { Button } from "../../shared/ui/primitives/button";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger,
} from "../../shared/ui/primitives/dropdown-menu";
import { toast } from "../../shared/ui/primitives/elements";
import { IconButton } from "../../shared/ui/primitives/icon-button";
import type { AppDevice, DeviceChange, DeviceRemoval, HostDevice, LocalDevice } from "../../../../shared/local-devices";
import { nativeInvoke, nativeListen } from "../../platform/runtime";
import { useComputersActive } from "../remote-hosts/computers-gate";
import { AddMachine, ForgetMachine, RemoveDevice, RemoveMachine } from "./machine-pairing";
import { ENDINGS, MachineDrawer, type MachineDrawerPlace, machineIcon } from "./machine-drawer";
import { lastSeen, machineName } from "./machine-text";
import { useRemoteMachines, type RemoteMachine } from "../remote-hosts/remote-workspaces-sync";
import { setEngineAfterQuit, useQuitConfirmPreference, type EngineChoice } from "./quit-confirm";
import { AgentsElsewhere } from "./agents-elsewhere";
import { useUpdateNews } from "./machine-update";
import { useAdministeredMachines, useOrganizationName, useOwnMachines } from "./machine-people-store";
import { NOT_ADDED, useMachineState } from "../remote-hosts/connection-line";
import { OfflineChats } from "./offline-chats";
import { PairedMachines } from "./paired-machines";
import { askedForMachine, askedToAddMachine, askForMachine, askForMachineAgent, askToAddMachine, subscribeAskedMachine } from "./settings-navigation";
import { useLastSeenTick } from "./use-last-seen-tick";
import { SettingsAddRow, SettingsBesideDrawer, SettingsGroup, SettingsLinkRow, SettingsRow } from "./settings-ui";

const choices = { ask: "Ask", keep: "Keep in background", stop: "Quit completely" };

const EndingItem = ({ what, onSelect }: { what: keyof typeof ENDINGS; onSelect(): void }) => (
  <DropdownMenuItem variant="destructive" onSelect={onSelect}>
    <span className="flex min-w-0 flex-1 flex-col">
      <span className="text-xs leading-4.5">{ENDINGS[what].label}</span>
      <span className="text-fg3 text-3xxs leading-4">{ENDINGS[what].hint}</span>
    </span>
  </DropdownMenuItem>
);

const AddButton = ({ name, again, onAdd }: { name: string; again?: boolean; onAdd(): void }) => (
  <Button variant="secondary" aria-label={`Add ${name}${again ? " again" : ""}`} onClick={onAdd}>{again ? "Add again" : "Add"}</Button>
);

/** One of the person's own computers that this Mac was never added to. */
function UnaddedRow({ machine, active, onAdd, onRemove }: { machine: ListedMachine; active: boolean; onAdd(): void; onRemove(): void }) {
  const name = machineName(machine.name);
  useLastSeenTick([Date.parse(machine.lastAnsweredAt ?? "")], active);
  return (
    <SettingsRow leading={machineIcon} label={<bdi>{name}</bdi>} hint={NOT_ADDED + lastSeen(machine.lastAnsweredAt)}>
      <AddButton name={name} onAdd={onAdd} />
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <IconButton size="inline" label={`More actions for ${name}`}><Ellipsis /></IconButton>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <EndingItem what="remove" onSelect={onRemove} />
        </DropdownMenuContent>
      </DropdownMenu>
    </SettingsRow>
  );
}

/** `onOpen`: its drawer. One that this Mac was taken off has none, and is added again or removed in its row. */
function MachineRow({ machine, active, manages, open, rowRef, onAdd, onForget, onRemove, onOpen }: {
  active: boolean; machine: RemoteMachine; manages: boolean; open: boolean; rowRef(node: HTMLButtonElement | null): void; onAdd?(): void; onForget(): void; onRemove?(): void; onOpen?(): void;
}) {
  const name = machineName(machine.name), { online, line, away, seen } = useMachineState(machine, active), organization = useOrganizationName(machine.organizationId);
  const news = useUpdateNews(machine, active && manages && machine.connected);
  const state = line && !away ? [line] : [online ? "Online" : "Offline", organization, seen, news];
  const row = { leading: machineIcon, label: <bdi>{name}</bdi>, hint: [machine.local && "This Mac", ...state].filter(Boolean).join(" · ") };
  if (onOpen) return <SettingsLinkRow {...row} rowRef={rowRef} drawer={{ open }} onClick={onOpen} />;
  return (
    <SettingsRow {...row}>
      {onAdd && <AddButton name={name} again={!!machine.endedBy} onAdd={onAdd} />}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <IconButton size="inline" label={`More actions for ${name}`}><Ellipsis /></IconButton>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <EndingItem what="forget" onSelect={onForget} />
          {onRemove && <EndingItem what="remove" onSelect={onRemove} />}
        </DropdownMenuContent>
      </DropdownMenu>
    </SettingsRow>
  );
}

function useLocalDevices(active: boolean) {
  const [devices, setDevices] = useState<LocalDevice[]>([]);
  const [busy, setBusy] = useState(false);
  const version = useRef({ id: 0, changing: false });
  useEffect(() => {
    if (!active) return;
    const sequence = version.current;
    let live = true;
    const refresh = () => {
      if (!live || sequence.changing) return;
      const at = ++sequence.id;
      void nativeInvoke<LocalDevice[]>("remote_hosts_local_devices", {}).then(
        rows => { if (live && at === sequence.id) setDevices(rows); },
        () => { if (live && at === sequence.id) setDevices([]); },
      );
    };
    refresh();
    window.addEventListener("focus", refresh);
    const stop = nativeListen<{ kind: string }>("remote-hosts", event => { if (event.kind === "hosts") refresh(); });
    const stopApp = nativeListen("mac-devices-changed", refresh);
    return () => {
      live = false;
      sequence.id++;
      sequence.changing = false;
      setDevices([]);
      setBusy(false);
      window.removeEventListener("focus", refresh);
      void stop.then(remove => remove());
      void stopApp.then(remove => remove());
    };
  }, [active]);
  const change = async (request: DeviceChange | DeviceRemoval) => {
    if (!active || version.current.changing) return false;
    const at = ++version.current.id;
    version.current.changing = true;
    setBusy(true);
    try {
      const rows = await nativeInvoke<LocalDevice[]>("remote_hosts_local_devices", { ...request });
      if (version.current.id === at) setDevices(rows);
      return true;
    } catch {
      toast.error("remove" in request ? "Couldn’t remove this device." : "Couldn't change that device. Try again.");
      return false;
    } finally {
      if (version.current.id === at) {
        version.current.changing = false;
        setBusy(false);
      }
    }
  };
  return { devices: active ? devices : [], busy, change };
}

const deviceIcon = <Laptop className="text-fg2 size-4 shrink-0" strokeWidth={1.5} aria-hidden />;
const addedOn = (at: number) => "Added " + new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });

function AppDeviceRow({ device, busy, onRemove }: { device: AppDevice; busy: boolean; onRemove(): void }) {
  const name = machineName(device.name), added = addedOn(device.addedAt);
  return (
    <SettingsRow leading={deviceIcon} label={<bdi>{name}</bdi>} hint={device.connected ? `Connected · ${added}` : added}>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <IconButton size="inline" label={`More actions for ${name}`} disabled={busy}><Ellipsis /></IconButton>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem variant="destructive" onSelect={onRemove}>Remove</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </SettingsRow>
  );
}

function DeviceRow({ device, busy, change }: { device: HostDevice; busy: boolean; change(request: DeviceChange): Promise<unknown> }) {
  const { key, fullTerminal, untrackedFiles } = device;
  const name = machineName(device.name);
  const hint = `${fullTerminal ? "Full" : "Restricted"} terminal · ${untrackedFiles ? "All" : "Tracked"} files`;
  return (
    <SettingsRow leading={deviceIcon} label={<bdi>{name}</bdi>} hint={hint}>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <IconButton size="inline" label={`More actions for ${name}`} disabled={busy}><Ellipsis /></IconButton>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem disabled={!fullTerminal && !device.canAllowFullTerminal}
            onSelect={() => void change({ key, consent: "full-terminal", allowed: !fullTerminal })}>
            {fullTerminal ? "Take away full terminal" : "Allow full terminal…"}
          </DropdownMenuItem>
          {untrackedFiles !== "always" && <DropdownMenuItem onSelect={() => void change({ key, consent: "untracked-files", allowed: !untrackedFiles })}>
            {untrackedFiles ? "Hide untracked files" : "Show untracked files…"}
          </DropdownMenuItem>}
        </DropdownMenuContent>
      </DropdownMenu>
    </SettingsRow>
  );
}

/** `openMachine`: whose drawer is open. */
export function MachinesPanel({ surfaceActive = true, openMachine = null, onOpenMachine, drawer = null }: {
  surfaceActive?: boolean; openMachine?: string | null; onOpenMachine?(hostId: string | null): void; drawer?: MachineDrawerPlace | null;
}) {
  const { engine, saving } = useQuitConfirmPreference(surfaceActive);
  const machines = useRemoteMachines();
  const [dialog, setDialog] = useState<"add" | RemoteMachine | null>(null);
  const [adding, setAdding] = useState<ListedMachine | null>(null);
  const [removing, setRemoving] = useState<{ machine: ListedMachine; paired?: RemoteMachine } | null>(null);
  const [losing, setLosing] = useState<AppDevice | null>(null);
  const close = () => setDialog(null);
  const administered = useAdministeredMachines(surfaceActive);
  const { own, known: listed, failed, refresh } = useOwnMachines(surfaceActive);
  const enabled = useComputersActive();
  const mac = useMacAccess(surfaceActive);
  const { devices, busy, change } = useLocalDevices(enabled && surfaceActive);
  const known = new Set(machines.map(row => row.hostId));
  // Without knowing which one is this Mac, it could be offered for removal as another computer.
  const thisMac = mac.view === null ? null : mac.view?.hostId;
  const unadded = thisMac === undefined ? [] : own.filter(({ hostId }) => hostId !== thisMac && !known.has(hostId));
  // The computer says whose it is once connected, and Zeros' own list also while it is off.
  const isOwn = ({ hostId, organizationId }: RemoteMachine) => organizationId === null || own.some(machine => machine.hostId === hostId);
  const opens = (row: RemoteMachine) => !row.takenOff || administered.has(row.hostId);
  const opened = openMachine ? machines.find(row => row.hostId === openMachine && opens(row)) : undefined, gone = !!openMachine && !opened;
  useEffect(() => { if (gone) onOpenMachine?.(null); }, [gone, onOpenMachine]);
  const asked = useSyncExternalStore(subscribeAskedMachine, askedForMachine, askedForMachine);
  const askedRow = machines.find(row => row.hostId === asked), mayOpenAsked = !!askedRow && opens(askedRow) && (isOwn(askedRow) || administered.has(askedRow.hostId));
  useEffect(() => {
    if (!asked || !mayOpenAsked) return;
    onOpenMachine?.(asked);
    askForMachine(null);
  }, [asked, mayOpenAsked, onOpenMachine]);
  useEffect(() => surfaceActive ? () => { askForMachineAgent(null); askForMachine(null); askToAddMachine(null); } : undefined, [surfaceActive]);
  const addition = (row: Pick<RemoteMachine, "hostId" | "takenOff" | "endedBy">) => {
    const mine = row.takenOff && own.find(({ hostId }) => hostId === row.hostId);
    // Without the account only that computer's own line adds it.
    return mine ? () => setAdding(mine) : row.endedBy ? () => setDialog("add") : undefined;
  };
  const askedToAdd = useSyncExternalStore(subscribeAskedMachine, askedToAddMachine, askedToAddMachine);
  useEffect(() => {
    if (!askedToAdd || !surfaceActive || !listed) return;
    onOpenMachine?.(null);
    addition({ hostId: askedToAdd, takenOff: true, endedBy: "computer" })?.();
    askToAddMachine(null);
  });
  const removal = (row: RemoteMachine) => { const mine = own.find(({ hostId }) => hostId === row.hostId); return mine && (() => setRemoving({ machine: mine, paired: row })); };
  const here = !!engine || devices.length > 0;
  const list = useRef<HTMLDivElement>(null), rows = useRef(new Map<string, HTMLButtonElement>()), last = useRef<string | null>(null);
  useEffect(() => { if (openMachine) last.current = openMachine; }, [openMachine]);
  return (<>
    <SettingsBesideDrawer value={!!opened && drawer?.mode === "side"}><div ref={list} className="contents">
      {here && (
        <SettingsGroup title="This Mac">
          {engine && <MacRemoteAccess {...mac} />}
          {devices.map(device => "addedAt" in device
            ? <AppDeviceRow key={device.key} device={device} busy={busy} onRemove={() => setLosing(device)} />
            : <DeviceRow key={device.key} device={device} busy={busy} change={change} />)}
          {engine && <SettingsRow label="When you quit" hint="Agents can keep working in the background.">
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
          </SettingsRow>}
        </SettingsGroup>
      )}
      <SettingsGroup title={here && "Machines"} aria-label="Machines">
        {machines.map(row => {
          const { hostId } = row;
          return <MachineRow key={row.pairing} active={surfaceActive} machine={row} manages={isOwn(row) || administered.has(hostId)} open={row === opened}
            rowRef={node => { if (node) rows.current.set(hostId, node); else rows.current.delete(hostId); }}
            onAdd={addition(row)} onForget={() => setDialog(row)} onRemove={removal(row)} onOpen={onOpenMachine && opens(row) ? () => onOpenMachine(hostId) : undefined} />;
        })}
        {unadded.map(machine => <UnaddedRow key={machine.machineId} active={surfaceActive} machine={machine} onAdd={() => setAdding(machine)} onRemove={() => setRemoving({ machine })} />)}
        {failed && <SettingsRow label={<span role="alert">Couldn’t load your other machines.</span>}>
          <Button variant="secondary" onClick={refresh}>Retry</Button>
        </SettingsRow>}
        <SettingsAddRow label="Add machine" onClick={() => setDialog("add")} />
      </SettingsGroup>
      <PairedMachines surfaceActive={surfaceActive} />
      <OfflineChats surfaceActive={surfaceActive} />
      <AgentsElsewhere machines={machines} cloud={enabled} surfaceActive={surfaceActive} />
    </div></SettingsBesideDrawer>
    {drawer && createPortal(<MachineDrawer mode={drawer.mode} scope={list} surfaceActive={surfaceActive} onClose={() => onOpenMachine?.(null)}
      returnFocusTo={() => rows.current.get(last.current ?? "") ?? list.current?.querySelector<HTMLButtonElement>("button") ?? null}
      shown={opened ? { machine: opened, administered: administered.get(opened.hostId), own: isOwn(opened), onForget: () => setDialog(opened), onRemove: removal(opened) } : null} />, drawer.area)}
    {surfaceActive && dialog === "add" && <AddMachine onClose={close} />}
    {surfaceActive && adding && <AddMachine machine={adding} onClose={() => setAdding(null)} />}
    {surfaceActive && dialog && dialog !== "add" && machines.some(item => item.pairing === dialog.pairing) &&
      <ForgetMachine machine={dialog} onClose={close} />}
    {surfaceActive && removing && <RemoveMachine machineId={removing.machine.machineId} name={removing.paired?.name ?? removing.machine.name}
      paired={removing.paired} onClose={() => setRemoving(null)} />}
    {surfaceActive && losing && <RemoveDevice name={losing.name} description="It can no longer open this Mac, and agents it started here stop. It deletes its saved chats when it next connects. You can add it again later."
        remove={() => change({ key: losing.key, remove: true })} onClose={() => setLosing(null)} />}
  </>);
}
