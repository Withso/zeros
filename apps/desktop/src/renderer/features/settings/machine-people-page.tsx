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
import { Field } from "../../shared/ui/primitives/field";
import { MessageRow } from "../../shared/ui/primitives/message-row";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../shared/ui/primitives/select";
import { SkeletonLine } from "../../shared/ui/primitives/skeleton";
import { Switch } from "../../shared/ui/primitives/switch";
import { useMyUserId } from "../../platform/team-sharing-state";
import { controlPlane } from "../team/control-plane";
import {
  initials, LEVELS, levelOf, machineFailure, NOBODY, offlineChoices, personName, sameNames, termsOf, withLevel, withProjects, type Level, type MachinePerson,
} from "./machine-people-model";
import { useMachineDetail, useOrganizationMembers } from "./machine-people-store";
import { SettingsAddRow, SettingsEmpty, SettingsGroup, SettingsRow } from "./settings-ui";

type Members = ReturnType<typeof useOrganizationMembers>;
type Organization = NonNullable<RemoteMachineDetail["organization"]>;
const NO_ACCESS = "Your account no longer has access to this computer. Ask its administrator.";

/**
 * Who may use one of the organization's computers, for its administrators.
 * `manage`: also Projects… and Remove, which wait for approval of their words.
 */
export function MachinePeoplePage({ machine, surfaceActive = true, manage = false }: { machine: RemoteMachine; surfaceActive?: boolean; manage?: boolean }) {
  const read = useMachineDetail(machine.machineId, surfaceActive), me = useMyUserId();
  const members = useOrganizationMembers(machine.organizationId, surfaceActive);
  const [busy, setBusy] = useState<string | null>(null), [failure, setFailure] = useState<{ in: "people" | "rules"; text: string } | null>(null);
  const [dialog, setDialog] = useState<{ kind: "add" } | { kind: "projects" | "remove"; person: MachinePerson } | null>(null);
  const offline = useId(), chats = useId();
  const detail = read.data;

  if (detail === null) return <SettingsGroup aria-label="People"><SettingsEmpty title={NO_ACCESS} /></SettingsGroup>;
  if (!detail) return read.error
    ? <SettingsGroup aria-label="People"><MessageRow tone="error" role="alert" flush actions={<Button variant="ghost" onClick={() => read.refresh()}>Retry</Button>}>Couldn’t load who can use this computer.</MessageRow></SettingsGroup>
    : <Loading />;

  const { settings, people, organization } = detail;
  /** Shows what Zeros holds afterwards, whichever way it went: someone else may have changed it at the same time. */
  const save = async (where: "people" | "rules", what: string, change: () => Promise<void>): Promise<string | null> => {
    setBusy(what);
    setFailure(null);
    let text: string | null = null;
    try { await change(); } catch (error) { text = machineFailure(error); }
    await read.reload().catch(() => undefined);
    setBusy(null);
    if (text && where === "rules") setFailure({ in: where, text });
    return text;
  };
  const setPerson = (person: MachinePerson, next: Parameters<typeof termsOf>[0]) => save("people", person.accountId, () =>
    controlPlane.setMachinePerson(machine.machineId, person.accountId, {
      ...next, expected: termsOf(person), ...(next.trusted && !settings.trustedPeople && { allowTrust: true as const }),
    }));
  const setLevel = async (person: MachinePerson, level: Level) => {
    const text = level === levelOf(person) ? null : await setPerson(person, withLevel(person, level));
    if (text) setFailure({ in: "people", text });
  };
  const projectNames = new Map(organization?.projects.map(project => [project.projectId, project.name]));
  const twins = sameNames(people);
  const others = organization?.members.filter(member => !people.some(person => person.accountId === member.accountId)) ?? [];

  return (
    <>
      <SettingsGroup title="People" description="Limited: files and Git. Trusted: agents and terminals too.">
        {failure?.in === "people" && <MessageRow tone="error" role="alert" flush>{failure.text}</MessageRow>}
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
                    <Button variant="secondary" className="font-normal" disabled={busy !== null} aria-label={`Access for ${[name, twins.has(person.accountId) && member?.email].filter(Boolean).join(", ")}: ${LEVELS[level]}`}>
                      {LEVELS[level]}<ChevronDown className="text-fg2 size-3" aria-hidden />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuRadioGroup value={level} onValueChange={value => void setLevel(person, value as Level)}>
                      {Object.entries(LEVELS).map(([value, label]) => <DropdownMenuRadioItem key={value} value={value}>{label}</DropdownMenuRadioItem>)}
                    </DropdownMenuRadioGroup>
                    {manage && (
                      <>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem onSelect={() => setDialog({ kind: "projects", person })}>Projects…</DropdownMenuItem>
                        <DropdownMenuItem variant="destructive" onSelect={() => setDialog({ kind: "remove", person })}>Remove</DropdownMenuItem>
                      </>
                    )}
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
            </SettingsRow>
          );
        })}
        <SettingsAddRow label="Add person" disabled={busy !== null || !others.length} onClick={() => setDialog({ kind: "add" })} />
      </SettingsGroup>
      <SettingsGroup title="Rules">
        {failure?.in === "rules" && <MessageRow tone="error" role="alert" flush>{failure.text}</MessageRow>}
        <SettingsRow label="Works offline for" htmlFor={offline} hint="Then it stops until it can check who has access.">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button id={offline} variant="secondary" className="font-normal" disabled={busy !== null || settings.maxAgeMs === null}>
                {offlineChoices(settings.maxAgeMs).find(choice => choice.ms === settings.maxAgeMs)?.label}<ChevronDown className="text-fg2 size-3" aria-hidden />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuRadioGroup value={String(settings.maxAgeMs)} onValueChange={value => {
                if (Number(value) !== settings.maxAgeMs) void save("rules", "offline", () =>
                  controlPlane.setMachineRules(machine.machineId, { maxAgeMs: Number(value), expected: { maxAgeMs: settings.maxAgeMs! } }));
              }}>
                {offlineChoices(settings.maxAgeMs).map(({ ms, label }) => <DropdownMenuRadioItem key={ms} value={String(ms)}>{label}</DropdownMenuRadioItem>)}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        </SettingsRow>
        <SettingsRow label="Offline chats" htmlFor={chats} hint="Members may save this machine’s chats on their devices.">
          <Switch id={chats} checked={settings.offlineHistory === "allowed"} disabled={busy !== null} onCheckedChange={allowed => void save("rules", "chats", () =>
            controlPlane.setMachineRules(machine.machineId, { offlineHistory: allowed ? "allowed" : "prohibited", expected: { offlineHistory: settings.offlineHistory } }))} />
        </SettingsRow>
      </SettingsGroup>
      {dialog?.kind === "add" && organization && (
        <PersonDialog organization={organization} others={others} members={members} onClose={() => setDialog(null)} onSave={(accountId, projects) =>
          save("people", accountId, () => controlPlane.setMachinePerson(machine.machineId, accountId, { ...withProjects(NOBODY, projects), expected: null }))} />
      )}
      {dialog?.kind === "projects" && organization && (
        <PersonDialog organization={organization} person={people.find(person => person.accountId === dialog.person.accountId) ?? dialog.person} members={members}
          onClose={() => setDialog(null)} onSave={(_, projects, person) => setPerson(person!, withProjects(person!, projects))} />
      )}
      {dialog?.kind === "remove" && (
        <RemoveDialog name={personName(dialog.person.name)} onClose={() => setDialog(null)}
          onRemove={() => save("people", dialog.person.accountId, () => controlPlane.removeMachinePerson(machine.machineId, dialog.person.accountId))} />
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
      <SettingsGroup title="People" description="Limited: files and Git. Trusted: agents and terminals too.">{rows(3, "person")}</SettingsGroup>
      <SettingsGroup title="Rules">{rows(2, "rule")}</SettingsGroup>
    </div>
  );
}

/** Adds someone, or changes the projects of `person`. What was chosen stays when saving is refused. */
function PersonDialog({ organization, others = [], person, members, onSave, onClose }: {
  organization: Organization; others?: Organization["members"]; person?: MachinePerson; members: Members;
  onSave(accountId: string, projectIds: string[], person?: MachinePerson): Promise<string | null>; onClose(): void;
}) {
  const [accountId, setAccountId] = useState(person?.accountId ?? "");
  const [chosen, setChosen] = useState<readonly string[]>(() => person?.projects.map(project => project.projectId) ?? []);
  const [saving, setSaving] = useState(false), [message, setMessage] = useState<string | null>(null);
  const twins = sameNames(others);
  const submit = async () => {
    setSaving(true);
    setMessage(null);
    const refused = await onSave(accountId, organization.projects.map(project => project.projectId).filter(id => chosen.includes(id)), person);
    setSaving(false);
    if (refused) setMessage(refused);
    else onClose();
  };
  return (
    <Dialog open onOpenChange={open => { if (!open && !saving) onClose(); }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{person ? `Projects for ${personName(person.name)}` : "Add person"}</DialogTitle>
          <DialogDescription>{person ? "They see workspaces in these projects only." : "They start as Limited: files and Git."}</DialogDescription>
        </DialogHeader>
        <DialogBody>
          {message && <MessageRow tone="error" role="alert" flush>{message}</MessageRow>}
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
            {!organization.projects.length && <p className="text-fg3 m-0 text-xs">This organization has no projects yet.</p>}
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

function RemoveDialog({ name, onRemove, onClose }: { name: string; onRemove(): Promise<string | null>; onClose(): void }) {
  const [removing, setRemoving] = useState(false), [message, setMessage] = useState<string | null>(null);
  const remove = async () => {
    setRemoving(true);
    const refused = await onRemove();
    setRemoving(false);
    if (refused) setMessage(refused);
    else onClose();
  };
  return (
    <Dialog open onOpenChange={open => { if (!open && !removing) onClose(); }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Remove {name}?</DialogTitle>
          <DialogDescription>They lose access to this computer now. Their workspaces stay, for you to give to someone else.</DialogDescription>
        </DialogHeader>
        {message && <DialogBody><MessageRow tone="error" role="alert" flush>{message}</MessageRow></DialogBody>}
        <DialogFooter>
          <Button variant="secondary" disabled={removing} onClick={onClose}>Cancel</Button>
          <Button variant="destructive" loading={removing} onClick={() => void remove()}>Remove</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
