import { useId, useState } from "react";
import { ChevronDown } from "lucide-react";
import type { RemoteMachine, RemoteMachineDetail } from "@zeros/protocol/remote-machines";
import { Avatar, AvatarFallback } from "../../shared/ui/primitives/avatar";
import { Button } from "../../shared/ui/primitives/button";
import { Checkbox } from "../../shared/ui/primitives/checkbox";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../shared/ui/primitives/dialog";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "../../shared/ui/primitives/dropdown-menu";
import { toast } from "../../shared/ui/primitives/elements";
import { Field } from "../../shared/ui/primitives/field";
import { MessageRow } from "../../shared/ui/primitives/message-row";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../shared/ui/primitives/select";
import { SkeletonLine } from "../../shared/ui/primitives/skeleton";
import { Switch } from "../../shared/ui/primitives/switch";
import { activeRemoteHostBridge } from "../../platform/bridge/remote-host-bridge";
import { remoteUnavailableError } from "../../platform/bridge/remote-unavailable";
import { KeyedAsyncCache } from "../../shared/lib/keyed-async-cache";
import { useRecoveringRead } from "../../state/use-recovering-read";
import { getOrganizationStoreGeneration } from "../team/team-store";
import { useMyUserId } from "../../platform/team-sharing-state";
import { controlPlane } from "../team/control-plane";
import {
  initials, isolatedReason, levelLabel, LEVELS, levelOf, machineFailure, NOBODY, offlineChoices, personName, sameNames, termsOf, withLevel, withProjects, type Level, type MachinePerson,
} from "./machine-people-model";
import { useMachineDetail, useOrganizationMembers } from "./machine-people-store";
import { SettingsAddRow, SettingsEmpty, SettingsGroup, SettingsRow } from "./settings-ui";

type PairedMachine = { hostId: string; pairing: string | null; connected: boolean };
const spaces = new KeyedAsyncCache<{ says: string | null }>({ maxEntries: 16 });

/** Why nobody can be made Isolated on this computer now. Empty while it is asked, and null when they can. */
function useIsolatedOff(paired: PairedMachine | undefined, surfaceActive: boolean): string | null {
  const key = JSON.stringify([getOrganizationStoreGeneration(), paired?.hostId, paired?.pairing]), connected = !!paired?.connected;
  const read = useRecoveringRead(spaces, key, async () => {
    const bridge = activeRemoteHostBridge();
    if (!bridge || !paired) throw remoteUnavailableError();
    return { says: await bridge.hostSpaces(paired.hostId) };
  }, { enabled: surfaceActive && !!paired, connected, maxAgeMs: 1_000 });
  return isolatedReason(connected, read.data?.says);
}

type Members = ReturnType<typeof useOrganizationMembers>;
type Organization = NonNullable<RemoteMachineDetail["organization"]>;
const PEOPLE = "Limited: files and Git. Isolated: a terminal and scripts too, which see only their own workspace. Trusted: agents and terminals too, which can reach everything this computer’s account can. A full terminal also needs a yes on the computer itself: zeros host grants full-terminal.";
const NO_ACCESS = "Your account no longer has access to this computer. Ask its administrator.";

/** Who may use one of the organization's computers, for its administrators. */
export function MachinePeoplePage({ machine, paired, surfaceActive = true }: { machine: RemoteMachine; paired?: PairedMachine; surfaceActive?: boolean }) {
  const isolatedOff = useIsolatedOff(paired, surfaceActive);
  const read = useMachineDetail(machine.machineId, surfaceActive), me = useMyUserId();
  const members = useOrganizationMembers(machine.organizationId, surfaceActive);
  const [busy, setBusy] = useState<string | null>(null);
  const [dialog, setDialog] = useState<{ kind: "add" } | { kind: "projects" | "remove"; person: MachinePerson } | null>(null);
  const offline = useId(), chats = useId(), updates = useId(), elsewhere = useId();
  const detail = read.data;

  if (detail === null) return <SettingsGroup aria-label="People"><SettingsEmpty title={NO_ACCESS} /></SettingsGroup>;
  if (!detail) return read.error
    ? <SettingsGroup aria-label="People"><MessageRow tone="error" role="alert" flush actions={<Button variant="ghost" onClick={() => read.refresh()}>Retry</Button>}>Couldn’t load who can use this computer.</MessageRow></SettingsGroup>
    : <Loading />;

  const { settings, people, organization } = detail;
  /** Shows what Zeros holds afterwards, whichever way it went: someone else may have changed it at the same time. */
  const save = async (what: string, change: () => Promise<void>): Promise<boolean> => {
    setBusy(what);
    let refused: string | null = null;
    try { await change(); } catch (error) { refused = machineFailure(error); }
    await read.reload().catch(() => undefined);
    setBusy(null);
    if (refused) toast.error(refused);
    return !refused;
  };
  const setPerson = (person: MachinePerson, next: Parameters<typeof termsOf>[0]) => save(person.accountId, () =>
    controlPlane.setMachinePerson(machine.machineId, person.accountId, {
      ...next, expected: termsOf(person), ...(next.trusted && !settings.trustedPeople && { allowTrust: true as const }),
    }));
  const setLevel = (person: MachinePerson, level: Level) => { if (level === "isolated" && isolatedOff !== null) return; if (level !== levelOf(person)) void setPerson(person, withLevel(person, level)); };
  const projectNames = new Map(organization?.projects.map(project => [project.projectId, project.name]));
  const twins = sameNames(people);
  const noProjects = organization?.projects.length ? null : "This organization has no projects yet.";
  const others = organization?.members.filter(member => !people.some(person => person.accountId === member.accountId)) ?? [];

  return (
    <>
      <SettingsGroup title="People" description={PEOPLE}>
        {people.map(person => {
          const name = personName(person.name), member = members?.get(person.accountId), level = levelOf(person), owner = member?.role === "owner";
          const projects = person.projects.map(project => projectNames.get(project.projectId)).filter(Boolean).join(", ");
          const line = [twins.has(person.accountId) && member?.email, owner ? "Owner" : projects || "No projects"].filter(Boolean).join(" · ");
          return (
            <SettingsRow key={person.accountId} label={person.accountId === me ? `${name} (you)` : name} hint={line}
              leading={<Avatar size="xs" aria-hidden><AvatarFallback>{initials(name)}</AvatarFallback></Avatar>}>
              {owner && level === "full" ? <span className="text-fg3 text-xs">Full access</span> : (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button variant="secondary" className="font-normal" disabled={busy !== null} aria-label={`Access for ${[name, twins.has(person.accountId) && member?.email].filter(Boolean).join(", ")}: ${levelLabel(person)}`}>
                      {levelLabel(person)}<ChevronDown className="text-fg2 size-3" aria-hidden />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuRadioGroup value={level} onValueChange={value => setLevel(person, value as Level)}>
                      {Object.entries(LEVELS).map(([value, label]) => (
                        <DropdownMenuRadioItem key={value} value={value} disabled={value === "isolated" && isolatedOff === ""} disabledReason={value === "isolated" ? isolatedOff : null}>{label}</DropdownMenuRadioItem>
                      ))}
                    </DropdownMenuRadioGroup>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem disabledReason={noProjects} onSelect={() => setDialog({ kind: "projects", person })}>Projects…</DropdownMenuItem>
                    <DropdownMenuItem variant="destructive" onSelect={() => setDialog({ kind: "remove", person })}>Remove</DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
            </SettingsRow>
          );
        })}
        <SettingsAddRow label="Add person" disabled={busy !== null} onClick={() => setDialog({ kind: "add" })}
          disabledReason={noProjects ?? (others.length ? null : "Everyone in this organization is already here.")} />
      </SettingsGroup>
      <SettingsGroup title="Rules">
        <SettingsRow label="Works offline for" htmlFor={offline} hint="Then it stops until it can check who has access.">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button id={offline} variant="secondary" className="font-normal" disabled={busy !== null || settings.maxAgeMs === null}>
                {offlineChoices(settings.maxAgeMs).find(choice => choice.ms === settings.maxAgeMs)?.label}<ChevronDown className="text-fg2 size-3" aria-hidden />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuRadioGroup value={String(settings.maxAgeMs)} onValueChange={value => {
                if (Number(value) !== settings.maxAgeMs) void save("offline", () =>
                  controlPlane.setMachineRules(machine.machineId, { maxAgeMs: Number(value), expected: { maxAgeMs: settings.maxAgeMs! } }));
              }}>
                {offlineChoices(settings.maxAgeMs).map(({ ms, label }) => <DropdownMenuRadioItem key={ms} value={String(ms)}>{label}</DropdownMenuRadioItem>)}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        </SettingsRow>
        <SettingsRow label="Offline chats" htmlFor={chats} hint="Members may save this machine’s chats on their devices.">
          <Switch id={chats} checked={settings.offlineHistory === "allowed"} disabled={busy !== null} onCheckedChange={allowed => void save("chats", () =>
            controlPlane.setMachineRules(machine.machineId, { offlineHistory: allowed ? "allowed" : "prohibited", expected: { offlineHistory: settings.offlineHistory } }))} />
        </SettingsRow>
        {settings.agentsFromElsewhere !== undefined && (
          <SettingsRow label="Agents from elsewhere" htmlFor={elsewhere} hint="Members’ agents on other machines and in Cloud can hand work to agents here.">
            <Switch id={elsewhere} checked={settings.agentsFromElsewhere} disabled={busy !== null} onCheckedChange={agentsFromElsewhere => void save("elsewhere", () =>
              controlPlane.setMachineRules(machine.machineId, { agentsFromElsewhere, expected: { agentsFromElsewhere: !agentsFromElsewhere } }))} />
          </SettingsRow>
        )}
        {settings.automaticUpdates !== undefined && (
          <SettingsRow label="Update automatically" htmlFor={updates} hint="At night, when nothing runs.">
            <Switch id={updates} checked={settings.automaticUpdates} disabled={busy !== null} onCheckedChange={automaticUpdates => void save("updates", () =>
              controlPlane.setMachineRules(machine.machineId, { automaticUpdates, expected: { automaticUpdates: !automaticUpdates } }))} />
          </SettingsRow>
        )}
      </SettingsGroup>
      {dialog?.kind === "add" && organization && (
        <PersonDialog organization={organization} others={others} members={members} onClose={() => setDialog(null)} onSave={(accountId, projects) =>
          save(accountId, () => controlPlane.setMachinePerson(machine.machineId, accountId, { ...withProjects(NOBODY, projects), expected: null }))} />
      )}
      {dialog?.kind === "projects" && organization && (
        <PersonDialog organization={organization} person={people.find(person => person.accountId === dialog.person.accountId) ?? dialog.person} members={members}
          onClose={() => setDialog(null)} onSave={(_, projects, person) => setPerson(person!, withProjects(person!, projects))} />
      )}
      {dialog?.kind === "remove" && (
        <RemoveDialog name={personName(dialog.person.name)} onClose={() => setDialog(null)}
          onRemove={() => save(dialog.person.accountId, () => controlPlane.removeMachinePerson(machine.machineId, dialog.person.accountId))} />
      )}
    </>
  );
}

function Loading() {
  const rows = (count: number, prefix: string) => Array.from({ length: count }, (_, index) => (
    <div key={prefix + index} className="flex min-h-13 items-center gap-3"><SkeletonLine className="w-40" /></div>
  ));
  return (
    <div aria-busy="true" aria-label="People and rules" className="flex flex-col gap-8">
      <SettingsGroup title="People" description={PEOPLE}>{rows(3, "person")}</SettingsGroup>
      <SettingsGroup title="Rules">{rows(2, "rule")}</SettingsGroup>
    </div>
  );
}

/** Adds someone, or changes the projects of `person`. What was chosen stays when saving is refused. */
function PersonDialog({ organization, others = [], person, members, onSave, onClose }: {
  organization: Organization; others?: Organization["members"]; person?: MachinePerson; members: Members;
  onSave(accountId: string, projectIds: string[], person?: MachinePerson): Promise<boolean>; onClose(): void;
}) {
  const [accountId, setAccountId] = useState(person?.accountId ?? "");
  const [chosen, setChosen] = useState<readonly string[]>(() => person?.projects.map(project => project.projectId) ?? []);
  const [saving, setSaving] = useState(false);
  const twins = sameNames(others);
  const submit = async () => {
    setSaving(true);
    const saved = await onSave(accountId, organization.projects.map(project => project.projectId).filter(id => chosen.includes(id)), person);
    setSaving(false);
    if (saved) onClose();
  };
  return (
    <Dialog open onOpenChange={open => { if (!open && !saving) onClose(); }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{person ? `Projects for ${personName(person.name)}` : "Add person"}</DialogTitle>
          <DialogDescription>{person ? "They see workspaces in these projects only." : "They start as Limited: files and Git."}</DialogDescription>
        </DialogHeader>
        <DialogBody>
          {!person && (
            <Field label="Person">
              <Select value={accountId} onValueChange={setAccountId} disabled={saving}>
                <SelectTrigger aria-label="Person"><SelectValue placeholder="Choose a person" /></SelectTrigger>
                <SelectContent>
                  {others.map(other => {
                    const email = members?.get(other.accountId)?.email;
                    // Nothing else would say which of the two this is.
                    return (
                      <SelectItem key={other.accountId} value={other.accountId} disabled={twins.has(other.accountId) && !email}>
                        <span className="flex min-w-0 flex-col items-start">
                          <span>{personName(other.name)}</span>
                          {email && <span className="text-fg3 text-3xxs">{email}</span>}
                        </span>
                      </SelectItem>
                    );
                  })}
                </SelectContent>
              </Select>
            </Field>
          )}
          <fieldset className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0">
            <legend className="text-fg1 mb-2 p-0 text-xs leading-4.5 font-medium">Projects</legend>
            <div className="flex max-h-60 flex-col gap-2 overflow-y-auto">
              {organization.projects.map(({ projectId, name }) => (
                <Checkbox key={projectId} label={name} checked={chosen.includes(projectId)} disabled={saving}
                  onChange={() => setChosen(now => now.includes(projectId) ? now.filter(id => id !== projectId) : [...now, projectId])} />
              ))}
            </div>
          </fieldset>
        </DialogBody>
        <DialogFooter>
          <Button variant="secondary" disabled={saving} onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={saving} disabled={!accountId || !chosen.length} onClick={() => void submit()}>{person ? "Save" : "Add"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function RemoveDialog({ name, onRemove, onClose }: { name: string; onRemove(): Promise<boolean>; onClose(): void }) {
  const [removing, setRemoving] = useState(false);
  const remove = async () => {
    setRemoving(true);
    const removed = await onRemove();
    setRemoving(false);
    if (removed) onClose();
  };
  return (
    <Dialog open onOpenChange={open => { if (!open && !removing) onClose(); }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Remove {name}?</DialogTitle>
          <DialogDescription>They lose access to this computer now. Their workspaces stay, for you to give to someone else.</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="secondary" disabled={removing} onClick={onClose}>Cancel</Button>
          <Button variant="destructive" loading={removing} onClick={() => void remove()}>Remove</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
