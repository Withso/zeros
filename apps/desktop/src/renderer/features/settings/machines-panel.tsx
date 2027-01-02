import { MacRemoteAccess, useMacAccess } from "./mac-remote-access";
import { ChevronDown, Ellipsis, Laptop, Server } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore, type ComponentProps } from "react";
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
import { lastSeen, machineName } from "./machine-text";
import { connectMachine, disconnectMachine, remoteMachines, useRemoteMachines, type RemoteMachine } from "../remote-hosts/remote-workspaces-sync";
import { setEngineAfterQuit, useQuitConfirmPreference, type EngineChoice } from "./quit-confirm";
import { accessNotice } from "../remote-hosts/access-notice";
import { AgentsElsewhere } from "./agents-elsewhere";
import { KeptApprovals } from "./kept-approvals";
import { MachineAgents } from "./machine-agents";
import { MachineUpdate } from "./machine-update";
import { MachinePeoplePage } from "./machine-people-page";
import { useAdministeredMachines, useOwnMachines } from "./machine-people-store";
import { connectRefusal, NOT_ADDED, useConnectionLine } from "../remote-hosts/connection-line";
import { OfflineChats } from "./offline-chats";
import { PairedMachines } from "./paired-machines";
import { askedForMachine, askedToAddMachine, askForMachine, askForMachineAgent, askToAddMachine, subscribeAskedMachine } from "./settings-navigation";
import { useLastSeenTick } from "./use-last-seen-tick";
import { SettingsAddRow, SettingsGroup, SettingsLinkRow, SettingsRow } from "./settings-ui";

type ListedMachine = ComponentProps<typeof MachinePeoplePage>["machine"];
/** `name`: what this Mac calls it. `machine`: an organization's computer, for its administrators. Null: their own. */
export type OpenMachine = { machine: ListedMachine | null; hostId: string; name: string };

const choices = { ask: "Ask", keep: "Keep in background", stop: "Quit completely" };

/** What each way of ending it does, in the menu and on the computer's own page. */
const ENDINGS = {
  disconnect: { label: "Disconnect", hint: "Until you connect again" },
  forget: { label: "Forget", hint: "Removes it from this Mac only" },
  remove: { label: "Remove from account", hint: "Removes it from all your devices" },
} as const;
const EndingItem = ({ what, onSelect }: { what: keyof typeof ENDINGS; onSelect(): void }) => (
  <DropdownMenuItem variant={what === "disconnect" ? "default" : "destructive"} onSelect={onSelect}>
    <span className="flex min-w-0 flex-1 flex-col">
      <span className="text-xs leading-4.5">{ENDINGS[what].label}</span>
      <span className="text-fg3 text-3xxs leading-4">{ENDINGS[what].hint}</span>
    </span>
  </DropdownMenuItem>
);
/** The app keeps one on this Mac connected by itself, and main refuses to disconnect it. */
const mayDisconnect = (machine: RemoteMachine) => !machine.local && !!(machine.connected || machine.reconnects);
async function disconnect(machine: RemoteMachine, setBusy: (busy: boolean) => void) {
  setBusy(true);
  try {
    const result = await disconnectMachine(machine);
    if (result && !result.ok) toast.error("Couldn’t save the change. Try Disconnect again.");
  } catch {
    toast.error("Couldn’t disconnect this machine.");
  } finally {
    setBusy(false);
  }
}

/** The same three as in the list's menu, on the computer's own page. */
function MachineEndings({ machine, onForget, onRemove }: { machine: RemoteMachine; onForget(): void; onRemove?: (() => void) | undefined }) {
  const [busy, setBusy] = useState(false);
  const row = (what: keyof typeof ENDINGS, run: () => void) => (
    <SettingsRow label={ENDINGS[what].label} hint={ENDINGS[what].hint}>
      <Button variant={what === "disconnect" ? "secondary" : "destructive-secondary"} disabled={busy} aria-label={`${ENDINGS[what].label}: ${machineName(machine.name)}`} onClick={run}>{what === "remove" ? "Remove" : ENDINGS[what].label}</Button>
    </SettingsRow>
  );
  return <SettingsGroup title="Access">
    {mayDisconnect(machine) && row("disconnect", () => void disconnect(machine, setBusy))}
    {row("forget", onForget)}
    {onRemove && row("remove", onRemove)}
  </SettingsGroup>;
}

const machineIcon = <Server className="text-fg2 size-4 shrink-0" strokeWidth={1.5} aria-hidden />;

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

/** How its access ended, main may say beside this answer. That notice then stands in its place. */
function refusedConnect({ hostId, organizationId }: RemoteMachine, reason?: string) {
  const own = organizationId === null, ended = own && (reason === "access-revoked" || reason === "not-a-member");
  if (ended && !remoteMachines().some(row => row.hostId === hostId && !row.endedBy)) return;
  toast.error(connectRefusal(reason, own), ...(ended ? [{ id: accessNotice(hostId) }] : []));
}

function MachineRow({ machine, active, onAdd, onForget, onRemove, onOpen }: { active: boolean; machine: RemoteMachine; onAdd?(): void; onForget(): void; onRemove?(): void; onOpen?(): void }) {
  const [busy, setBusy] = useState(false);
  const name = machineName(machine.name);
  const explanation = useConnectionLine(machine, active);
  const state = explanation ?? (machine.connected || machine.recovering ? "Online" : "Offline");
  const row = { leading: machineIcon, label: <bdi>{name}</bdi>, hint: machine.local ? `This Mac · ${state}` : state };
  const menu = (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <IconButton size="inline" label={`More actions for ${name}`} disabled={busy}>
          <Ellipsis />
        </IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {!machine.connected && !machine.takenOff && <DropdownMenuItem onSelect={() => {
          setBusy(true);
          void connectMachine(machine).then(result => { if (result && !result.ok && result.reason !== "relay-allowance-used" && result.reason !== "relay-full") refusedConnect(machine, result.reason); }, () => toast.error(connectRefusal()))
            .finally(() => setBusy(false));
        }}>Connect</DropdownMenuItem>}
        {mayDisconnect(machine) && <EndingItem what="disconnect" onSelect={() => void disconnect(machine, setBusy)} />}
        <EndingItem what="forget" onSelect={onForget} />
        {onRemove && <EndingItem what="remove" onSelect={onRemove} />}
      </DropdownMenuContent>
    </DropdownMenu>
  );
  return onOpen ? <SettingsLinkRow {...row} action={menu} onClick={onOpen} /> : <SettingsRow {...row}>{onAdd && <AddButton name={name} again={!!machine.endedBy} onAdd={onAdd} />}{menu}</SettingsRow>;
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

/** `openMachine`: whose page shows instead of the list. */
export function MachinesPanel({ surfaceActive = true, openMachine = null, onOpenMachine }: {
  surfaceActive?: boolean; openMachine?: OpenMachine | null; onOpenMachine?(machine: OpenMachine | null): void;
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
  const mac = useMacAccess(surfaceActive && !openMachine);
  const { devices, busy, change } = useLocalDevices(enabled && surfaceActive && !openMachine);
  const known = new Set(machines.map(row => row.hostId));
  // Without knowing which one is this Mac, it could be offered for removal as another computer.
  const thisMac = mac.view === null ? null : mac.view?.hostId;
  const unadded = thisMac === undefined ? [] : own.filter(({ hostId }) => hostId !== thisMac && !known.has(hostId));
  // The computer says whose it is once connected, and Zeros' own list also while it is off.
  const mayOpen = ({ hostId, organizationId }: RemoteMachine) => organizationId === null || administered.has(hostId) || own.some(machine => machine.hostId === hostId);
  const opened = openMachine && machines.find(row => row.hostId === openMachine.hostId);
  const gone = !!openMachine && !opened && !openMachine.machine;
  useEffect(() => { if (gone) onOpenMachine?.(null); }, [gone, onOpenMachine]);
  const asked = useSyncExternalStore(subscribeAskedMachine, askedForMachine, askedForMachine);
  const askedRow = machines.find(row => row.hostId === asked), askedFor = askedRow && administered.get(askedRow.hostId), mayOpenAsked = !!askedRow && mayOpen(askedRow);
  useEffect(() => {
    if (!askedRow || !mayOpenAsked) return;
    onOpenMachine?.({ machine: askedFor ?? null, hostId: askedRow.hostId, name: machineName(askedRow.name) });
    askForMachine(null);
  }, [askedRow, askedFor, mayOpenAsked, onOpenMachine]);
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
  const endings = <>
    {surfaceActive && dialog && dialog !== "add" && machines.some(item => item.pairing === dialog.pairing) &&
      <ForgetMachine machine={dialog} onClose={close} />}
    {surfaceActive && removing && <RemoveMachine machineId={removing.machine.machineId} name={removing.paired?.name ?? removing.machine.name}
      paired={removing.paired} onClose={() => setRemoving(null)} />}
  </>;
  if (openMachine && !gone) return (
    <>
      {opened && <MachineUpdate key={`update ${opened.pairing}`} machine={opened} computer={openMachine.name} surfaceActive={surfaceActive} />}
      {opened && <MachineAgents key={opened.pairing} machine={opened} computer={openMachine.name} own={!openMachine.machine} surfaceActive={surfaceActive} />}
      {opened && <KeptApprovals key={`approvals ${opened.pairing}`} machines={[opened]} onPage surfaceActive={surfaceActive} />}
      {openMachine.machine && <MachinePeoplePage key={openMachine.machine.machineId} machine={openMachine.machine} paired={opened ?? undefined} surfaceActive={surfaceActive} />}
      {opened && <MachineEndings key={`endings ${opened.pairing}`} machine={opened} onForget={() => setDialog(opened)} onRemove={removal(opened)} />}
      {endings}
    </>
  );
  return (
    <>
      {(engine || devices.length > 0) && (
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
      <SettingsGroup title="Machines" aria-label="Machines">
        {machines.map(row => {
          const machine = administered.get(row.hostId);
          return <MachineRow key={row.pairing} active={surfaceActive} machine={row} onAdd={addition(row)} onForget={() => setDialog(row)}
            onRemove={removal(row)}
            onOpen={onOpenMachine && mayOpen(row) && (machine || !row.takenOff) ? () => onOpenMachine({ machine: machine ?? null, hostId: row.hostId, name: machineName(row.name) }) : undefined} />;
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
      {surfaceActive && dialog === "add" && <AddMachine onClose={close} />}
      {surfaceActive && adding && <AddMachine machine={adding} onClose={() => setAdding(null)} />}
      {/* The others have it on their page. */}
      <KeptApprovals machines={machines.filter(row => !mayOpen(row))} surfaceActive={surfaceActive} />
      {endings}
      {surfaceActive && losing && <RemoveDevice name={losing.name} description="It can no longer open this Mac, and agents it started here stop. It deletes its saved chats when it next connects. You can add it again later."
        remove={() => change({ key: losing.key, remove: true })} onClose={() => setLosing(null)} />}
    </>
  );
}
