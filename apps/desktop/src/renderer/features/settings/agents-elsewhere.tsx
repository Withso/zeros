import { ChevronDown, Cloud } from "lucide-react";
import { useId, useState, type ReactNode } from "react";
import { z } from "zod";
import type { RemoteAutomation } from "@zeros/protocol/agent-handover";
import type { HostAutomation } from "@zeros/protocol/remote-host-automation";
import { activeRemoteHostBridge } from "../../platform/bridge/remote-host-bridge";
import { cloudAccountRequest } from "../../platform/cloud-workspaces";
import { remoteUnavailableError } from "../../platform/bridge/remote-unavailable";
import { KeyedAsyncCache } from "../../shared/lib/keyed-async-cache";
import { Button } from "../../shared/ui/primitives/button";
import { Checkbox } from "../../shared/ui/primitives/checkbox";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../shared/ui/primitives/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "../../shared/ui/primitives/dropdown-menu";
import { toast } from "../../shared/ui/primitives/elements";
import { SkeletonLine } from "../../shared/ui/primitives/skeleton";
import { Switch } from "../../shared/ui/primitives/switch";
import { Tooltip } from "../../shared/ui/primitives/tooltip";
import { useRecoveringRead } from "../../state/use-recovering-read";
import { NOT_CONNECTED } from "../remote-hosts/remote-chat-words";
import type { RemoteMachine } from "../remote-hosts/remote-workspaces-sync";
import { getOrganizationStoreGeneration } from "../team/team-store";
import { agentsRefusalText } from "./machine-agents-model";
import { machineName } from "./machine-text";
import { SettingsGroup, SettingsRow } from "./settings-ui";

const settings = new KeyedAsyncCache<HostAutomation | "none">({ maxEntries: 32 });
type Always = Extract<RemoteAutomation, { agents: "always" }>;
const same = (a: { projectId: string; revision: number | null }, b: typeof a) => a.projectId === b.projectId && a.revision === b.revision;
const sameSetting = (a: RemoteAutomation, b: RemoteAutomation | null) => a.agents === "always" && b?.agents === "always"
  ? a.cloud === b.cloud && a.computers === b.computers && a.projects.length === b.projects.length && a.projects.every(row => b.projects.some(other => same(row, other))) : a.agents === (b?.agents ?? "ask");

const ASK = "Always ask";
export function automationLabel(setting: RemoteAutomation | null, { kind, projects }: Pick<HostAutomation, "kind" | "projects">): string {
  if (setting?.agents === "disabled") return "Off";
  if (setting?.agents !== "always") return ASK;
  const only = setting.projects.length === 1 ? projects.find(row => same(row, setting.projects[0]!)) : undefined;
  if (only) return `Always in ${only.name}`;
  return `Always in ${setting.projects.length} ${setting.projects.length === 1 ? kind === "projects" ? "project" : "repository" : kind}`;
}

/** The same choice for a computer and for Cloud. `more`: what stands below the projects. */
function ProjectChoice({ title, description, legend, projects, before, others = 0, busy, onSave, onClose, children }: {
  title: ReactNode; description: string; legend: string; projects: readonly { projectId: string; name: string }[]; before: readonly string[]; others?: number; busy: boolean;
  onSave(chosen: ReadonlySet<string>): void; onClose(): void; children?: ReactNode;
}) {
  const [chosen, setChosen] = useState<ReadonlySet<string>>(() => new Set(before));
  const save = () => onSave(chosen);
  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
      <DialogContent className="max-w-md" onSubmitShortcut={save} submitDisabled={busy}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <DialogBody>
          <fieldset className="m-0 min-w-0 border-0 p-0">
            <legend className="text-fg1 mb-2 text-xs font-medium">{legend}</legend>
            <div className="flex max-h-64 flex-col gap-2 overflow-y-auto">
              {projects.map(({ projectId, name }) => (
                <Checkbox key={projectId} label={<bdi>{name}</bdi>} checked={chosen.has(projectId)} disabled={busy} onChange={() => setChosen(previous => {
                  const next = new Set(previous);
                  if (!next.delete(projectId)) next.add(projectId);
                  return next;
                })} />
              ))}
            </div>
            {others > 0 && <p className="text-fg3 text-3xxs mt-2 mb-0">And {others} more, chosen on another device.</p>}
          </fieldset>
          {children}
        </DialogBody>
        <DialogFooter>
          <Button variant="secondary" disabled={busy} onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={busy} onClick={save}>Save</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function AlwaysAllow({ computer, shown, others: otherComputers, busy, onSave, onClose }: {
  computer: string; shown: HostAutomation; others: boolean; busy: boolean; onSave(setting: RemoteAutomation): void; onClose(): void;
}) {
  const { kind, projects, setting } = shown, before = setting?.agents === "always" ? setting : null, cloudId = useId(), cloudHint = useId(), computersId = useId(), computersHint = useId();
  const [cloud, setCloud] = useState(before?.cloud ?? false), [computers, setComputers] = useState(before?.computers ?? false);
  // Chosen on another device, for something that this one can't choose. They stay.
  const others = (before?.projects ?? []).filter(row => !projects.some(other => same(row, other)));
  return (
    <ProjectChoice title={<>Always allow on <bdi>{computer}</bdi></>} description={`Agents on your other machines start work in these ${kind} without asking. In Full access they still ask. The chat that asked goes on by itself when the work is done.`}
      legend={kind === "projects" ? "Projects" : "Repositories"} projects={projects} others={others.length} busy={busy} onClose={onClose}
      before={projects.filter(row => before?.projects.some(other => same(row, other))).map(row => row.projectId)}
      onSave={chosen => {
        const rows: Always["projects"] = [...others, ...projects.filter(row => chosen.has(row.projectId)).map(({ projectId, revision }) => ({ projectId, revision }))];
        onSave(rows.length ? { agents: "always", cloud, computers, projects: rows } : { agents: "ask" });
      }}>
      {shown.fromServer && <SettingsRow label="Also from Cloud" htmlFor={cloudId} hint={<span id={cloudHint}>Zeros’ server passes this on without your app confirming it.</span>}>
        <Switch id={cloudId} aria-describedby={cloudHint} checked={cloud} disabled={busy} onCheckedChange={setCloud} />
      </SettingsRow>}
      {shown.fromComputers && (otherComputers || before?.computers) && <SettingsRow label="Also from your other computers" htmlFor={computersId} hint={<span id={computersHint}>They start work here without your app confirming it. An organization’s computer always asks.</span>}>
        <Switch id={computersId} aria-describedby={computersHint} checked={computers} disabled={busy} onCheckedChange={setComputers} />
      </SettingsRow>}
    </ProjectChoice>
  );
}

const WHO = "Who may start work here";
/** Whose agents may start work on a computer, in its drawer. Nothing at all on one that takes no such work. `others`: the person has another
 * computer of their own whose agents could hand work on. */
export function WhoMayStart({ machine, others, surfaceActive }: { machine: RemoteMachine; others: boolean; surfaceActive: boolean }) {
  const { hostId, pairing, connected } = machine, key = JSON.stringify([getOrganizationStoreGeneration(), hostId, pairing]);
  const ask = async () => {
    const bridge = activeRemoteHostBridge();
    if (!bridge) throw remoteUnavailableError();
    return bridge.hostAutomation.show(hostId);
  };
  const read = useRecoveringRead(settings, key, ask, { enabled: surfaceActive, connected, maxAgeMs: 1_000 });
  const shown = typeof read.data === "object" ? read.data : undefined;
  /** Chosen here and on its way. */
  const [asked, setAsked] = useState<RemoteAutomation | null>(null);
  const [choosing, setChoosing] = useState(false);
  if (!shown) return !read.loading || !connected ? null
    : <SettingsGroup title={WHO}><div aria-busy="true" aria-label={WHO} className="flex min-h-13 items-center"><SkeletonLine className="w-40" /></div></SettingsGroup>;
  if (shown.administrator === "disabled") return <SettingsGroup title={WHO}><SettingsRow label="Off" hint="An administrator turned this off." /></SettingsGroup>;

  const name = machineName(machine.name), now = asked ?? shown.setting, label = automationLabel(now, shown);
  const save = async (setting: RemoteAutomation) => {
    setAsked(setting);
    const failed = await activeRemoteHostBridge()!.hostAutomation.set(hostId, setting).then(() => undefined, (error: unknown) => ({ error }));
    const after = await settings.load(key, ask, { force: true }).catch(() => undefined);
    setAsked(null);
    // An answer that was lost on its way changed it all the same.
    if (!failed || (typeof after === "object" && sameSetting(setting, after.setting))) setChoosing(false);
    else toast.error((failed.error as { reason?: string }).reason === "capability-not-granted" && typeof after === "object" ? "Your access there changed. Choose again." : agentsRefusalText(failed.error));
  };
  const button = (
    <Button variant="secondary" className="font-normal" aria-label={`Who may start work on ${name}: ${label}`} disabled={!!asked} aria-disabled={!connected || undefined}>
      {label}<ChevronDown className="text-fg2 size-3" aria-hidden />
    </Button>
  );
  return (
    <SettingsGroup title={WHO}>
      <SettingsRow label={shown.fromServer ? "Your other machines and Cloud" : "Your other machines"}
        hint={now?.agents === "always" ? `In other ${shown.kind} they ask you first` : now?.agents === "disabled" ? "Their agents can’t start work here" : "Their agents ask you first"}>
        {!connected ? <Tooltip label={NOT_CONNECTED}>{button}</Tooltip> : (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>{button}</DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuRadioGroup value={shown.setting?.agents ?? "ask"}>
                <DropdownMenuRadioItem value="disabled" onSelect={() => void save({ agents: "disabled" })}>Off</DropdownMenuRadioItem>
                <DropdownMenuRadioItem value="ask" onSelect={() => void save({ agents: "ask" })}>{ASK}</DropdownMenuRadioItem>
                <DropdownMenuRadioItem value="always" onSelect={() => setChoosing(true)}>Always allow in…</DropdownMenuRadioItem>
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        {surfaceActive && choosing && <AlwaysAllow computer={name} shown={shown} others={others} busy={!!asked} onSave={setting => void save(setting)} onClose={() => setChoosing(false)} />}
      </SettingsRow>
    </SettingsGroup>
  );
}

const CLOUD = "/v1/cloud-v2/agent-handovers";
/** An older server doesn't say which projects are chosen, and offers no choice then. */
const cloudPlaces = z.object({ organizations: z.array(z.object({ name: z.string(), projects: z.array(z.object({ projectId: z.string(), name: z.string(), always: z.boolean().optional() })) })) });
type CloudProject = { projectId: string; name: string; always: boolean };
const inCloud = new KeyedAsyncCache<readonly CloudProject[]>({ maxEntries: 4 });
/** None for whoever can't hand work to Cloud. */
async function cloudProjects(): Promise<readonly CloudProject[]> {
  const { organizations } = await cloudAccountRequest(`${CLOUD}/places`, cloudPlaces), found = organizations.filter(row => row.projects.length);
  return found.flatMap(({ name: owner, projects }) => projects.flatMap(({ projectId, name, always }) => always === undefined ? [] : [{ projectId, name: found.length > 1 ? `${name} (${owner})` : name, always }]));
}

/** The same for Cloud, which the person's own chats on their Macs hand work to. Zeros keeps the choice, so it holds on each of them.
 * `cloud`: whether this person may hand work on at all. Nobody else's app asks Zeros. */
export function AgentsElsewhere({ cloud, surfaceActive }: { cloud: boolean; surfaceActive: boolean }) {
  const key = String(getOrganizationStoreGeneration()), read = useRecoveringRead(inCloud, key, cloudProjects, { enabled: cloud && surfaceActive, connected: true, maxAgeMs: 1_000 });
  const projects = cloud && read.data || [], chosen = projects.filter(row => row.always);
  const [busy, setBusy] = useState(false), [choosing, setChoosing] = useState(false);
  if (!projects.length) return null;
  const save = async (wanted: ReadonlySet<string>) => {
    setBusy(true);
    const failed = await cloudAccountRequest(`${CLOUD}/always`, z.object({ saved: z.literal(true) }), { method: "PUT", idempotencyKey: crypto.randomUUID(), body: { projects: [...wanted] } }).then(() => undefined, (error: unknown) => ({ error }));
    const now = await inCloud.load(key, cloudProjects, { force: true }).catch(() => undefined);
    setBusy(false);
    // An answer that was lost on its way changed it all the same.
    if (!failed || now?.every(row => row.always === wanted.has(row.projectId))) setChoosing(false);
    else toast.error((failed.error as { code?: string }).code === "project_unavailable" ? "Your projects in Cloud changed. Choose again." : "Couldn’t save the change. Try again.");
  };
  const label = !chosen.length ? ASK : chosen.length === 1 ? `Always in ${chosen[0]!.name}` : `Always in ${chosen.length} projects`;
  return (
    <SettingsGroup title="Agents from elsewhere" description="Agents on one machine can hand work to agents on another. You choose what each one accepts.">
      <SettingsRow leading={<Cloud className="text-fg2 size-4 shrink-0" strokeWidth={1.5} aria-hidden />} label="Cloud">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="secondary" className="font-normal" aria-label={`Agents from elsewhere in Cloud: ${label}`} disabled={busy}>{label}<ChevronDown className="text-fg2 size-3" aria-hidden /></Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuRadioGroup value={chosen.length ? "always" : "ask"}>
              <DropdownMenuRadioItem value="ask" onSelect={() => void save(new Set())}>{ASK}</DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="always" onSelect={() => setChoosing(true)}>Always allow in…</DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
        {surfaceActive && choosing && <ProjectChoice title="Always allow in Cloud" legend="Projects" projects={projects} before={chosen.map(row => row.projectId)} busy={busy} onSave={wanted => void save(wanted)} onClose={() => setChoosing(false)}
          description="Agents on your Macs start work in these projects without asking. In Cloud they have full access to their own machine. After ten new workspaces in an hour they ask again. The chat that asked goes on by itself when the work is done." />}
      </SettingsRow>
    </SettingsGroup>
  );
}
