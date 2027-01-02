import { useEffect, useState, type ReactNode } from "react";
import { IconButton } from "@/renderer/shared/ui/primitives/icon-button";
import { Activity, ArrowUpRight, CircleDollarSign, Clock, Cloud, Cpu, FolderGit2, GitBranch, HardDrive, MemoryStick, RotateCw, UserRound, Users, Wrench, type LucideIcon } from "lucide-react";
import type { CloudWorkspaceResources } from "@zeros/protocol/cloud-v2-relay";
import { Button, Tooltip } from "../../shared/ui/primitives";
import { openReassignDialog } from "../../platform/reassign-dialog-signal";
import { Popover, PopoverContent } from "../../shared/ui/primitives/popover";
import { toast } from "../../shared/ui/primitives/elements";
import { shellOpenUrl } from "../../platform/app";
import type { CloudWorkspaceDocument } from "../../platform/cloud-workspaces";
import type { Workspace } from "../../platform/git";
import { describeWorkspaceRuntimeStatus, type WorkspaceAvailability } from "../workbench/tab-status-model";
import { formatCompactAge } from "../../features/agent/format-age";
import { useCloudWorkspaceSurfaceActive } from "./use-cloud-workspace-surface";
import { manageCloudWorkspace } from "../../state/cloud-workspace-catalog";
import { parseCloudScopedId, parseCloudWorkspaceKey } from "../../platform/bridge/cloud-workspace-key";
import { useWorkspaceStore } from "../../state/workspace-store";
import { useCloudWorkspaceAccountAccess, useSignedInUserName } from "../../features/team/cloud-workspace-account-access";
import { useWorkbenchAvailability } from "../../state/workbench-availability";
import { useCloudWorkspaceResources } from "../../platform/cloud-workspace-resources";
import { AddWorkspaceMachine } from "./add-workspace-machine";
import { ConnectedMacs } from "./connected-macs";
import { useWorkspaceMacs } from "./use-workspace-macs";
import { cloudStartOperation, cloudWorkspaceCanStop, cloudWorkspaceRunsAsViewer as runsAsViewer, toastCloudLifecycleFailure, type CloudLifecycleChange as LifecycleChange } from "../cloud-workspace-stop";
import { useStopWorkspace } from "../stop-agent-dialog";
import { useMyUserId } from "../../platform/team-sharing-state";
import { renameSharedCloudWorkspace } from "../../state/team-sharing-actions";
import { memberName, useOrganizationRoster } from "../../state/organization-roster";
import { formatAgentCost } from "../../shared/lib/format-agent-cost";
import { workspaceNumberName } from "../../shared/lib/workspace-name";
import { WorkspaceIdentityLabel, WorkspaceIdentityTrigger, useWorkspaceDetailsOpen } from "./workspace-identity";
import { WorkspaceTitle } from "./workspace-title";
import { useWorkspaceLinkActions } from "./workspace-link-actions";
import { renameCheckedOutBranch, useCheckedOutBranch, WorkspaceBranchLabel } from "./workspace-branch-label";
import { openWorkbenchTerminal } from "../workbench/open-terminal";
import { LinkedFiles, LinkedFilesDialog } from "../file-links/linked-files";
import { useFileLinks } from "../file-links/use-file-links";

/** With this desktop's engine connection, Running waits until agents can run. */
export function cloudStatusLabel(status: string, availability?: WorkspaceAvailability): string {
  return describeWorkspaceRuntimeStatus({ connection: "connected", since: 0, ...availability, cloud: true, state: status }, Date.now());
}

const formatBytes = (bytes: number) => `${(bytes / 2 ** 30).toFixed(bytes < 10 * 2 ** 30 ? 1 : 0).replace(/\.0$/, "")} GB`;
const formatPercent = (value: number) => `${Math.round(value)}% used`;
const DISK_WARNING = "Disk almost full";
const isDiskAlmostFull = (resources: CloudWorkspaceResources | null) => resources !== null && resources.disk.usedPercent >= 90;
const SETUP_LABELS = { running: "Running", succeeded: "Succeeded", failed: "Failed", interrupted: "Interrupted" } as const;
function setupLabel(setup: NonNullable<CloudWorkspaceDocument["setup"]>): string {
  return setup.state === "failed" && setup.reason === "timed_out" ? "Failed · timed out" : SETUP_LABELS[setup.state];
}

/** What a cloud workspace is and whether it runs: where, its repository, age
 * and status (with Start, Stop and Restart), its setup and agent cost when the
 * document carries them, then the VM's usage when its worker reports it.
 * Older servers and workers report none, and those rows stay out. */
export function CloudWorkspaceDetailsCard({ workspace, title, statusLabel, resources, changing, onChange, creatorName, runnerName, followers, onRename, ownership, branch, checkedOutBranch, onRenameBranch, onCopyLink, onViewSetupLog }: {
  onCopyLink?: () => void;
  /** Opens the Setup tab, which reads the worker's saved setup output. */
  onViewSetupLog?: () => void;
  workspace: CloudWorkspaceDocument;
  /** Team sharing 3B: the current Creator's name (null: none), and Reassign for the Creator or an admin. Replaces "Runs it". */
  ownership?: { creatorName: string | null; onReassign?: () => void } | null;
  title?: string;
  /** Team sharing: who runs it now, when that is not who created it. */
  runnerName?: string | null;
  /** Team sharing: the followers' names and how many follow. */
  followers?: { names: string[]; count: number } | null;
  /** Team sharing: rename through the control plane (the Creator and admins). */
  onRename?: (name: string) => Promise<void>;
  branch?: string;
  checkedOutBranch?: string | null;
  onRenameBranch?: (name: string) => Promise<void>;
  /** Known only when the signed-in account created it (cloud access is creator-only). */
  creatorName?: string | null;
  statusLabel: string;
  resources: CloudWorkspaceResources | null;
  changing: boolean;
  onChange(operation: LifecycleChange): void;
}) {
  const running = ["ready", "busy"].includes(workspace.status);
  const repositoryName = `${workspace.repository.owner}/${workspace.repository.name}`;
  const repositoryUrl = /^[\w.-]+$/.test(workspace.repository.owner) && /^[\w.-]+$/.test(workspace.repository.name)
    ? `https://github.com/${encodeURIComponent(workspace.repository.owner)}/${encodeURIComponent(workspace.repository.name)}` : null;
  const createdAge = formatCompactAge(Date.parse(workspace.createdAt), Date.now());
  const diskAlmostFull = isDiskAlmostFull(resources);
  const rows: Array<{ Icon: LucideIcon; label: string; value: ReactNode }> = [
    { Icon: Cloud, label: "Environment", value: "Zeros Cloud" },
    { Icon: FolderGit2, label: "Repository", value: <span className="inline-flex min-w-0 items-center justify-end gap-1">
      <Tooltip label={repositoryName}><span className="min-w-0 truncate">{repositoryName}</span></Tooltip>
      {repositoryUrl && <Tooltip label="Open repository"><IconButton size="compact" label="Open repository"
        onClick={() => { void shellOpenUrl(repositoryUrl).catch(() => toast.error("Couldn't open repository")); }}><ArrowUpRight /></IconButton></Tooltip>}
    </span> },
    ...(branch || checkedOutBranch !== undefined ? [{ Icon: GitBranch, label: "Branch",
      value: <WorkspaceBranchLabel key={checkedOutBranch ?? ""} branch={branch} checkedOutBranch={checkedOutBranch}
        onRename={onRenameBranch} className="block truncate" /> }] : []),
    { Icon: Clock, label: "Created", value: <Tooltip label={new Date(workspace.createdAt).toLocaleString()}>
      <span>{creatorName ? `${creatorName} · ` : ""}{createdAge === "now" ? "Just now" : `${createdAge} ago`}</span></Tooltip> },
    ...(ownership ? [{ Icon: UserRound, label: "Creator", value: <span className="inline-flex min-w-0 items-center justify-end gap-1">
      <span className="min-w-0 truncate">{ownership.creatorName ?? (ownership.onReassign ? "None" : "None · An admin can reassign it.")}</span>
      {ownership.onReassign && <Button type="button" variant="ghost" size="compact" onClick={ownership.onReassign}>Reassign…</Button>}
    </span> }]
      : runnerName ? [{ Icon: UserRound, label: "Runs it", value: <span className="min-w-0 truncate">{runnerName}</span> }] : []),
    ...(followers ? [{ Icon: Users, label: "Followers", value: followers.count === 0 ? "None" : (
      <Tooltip label={followers.names.join(", ") + (followers.count > followers.names.length ? ` and ${followers.count - followers.names.length} more` : "")}>
        <span className="min-w-0 truncate">{followers.count === 1 ? followers.names[0] ?? "1 person" : `${followers.count} people`}</span>
      </Tooltip>
    ) }] : []),
    { Icon: Activity, label: "Status", value: (
      <span className="grid justify-items-start text-left">
        <span className="inline-flex min-w-0 items-center gap-1">
          <span role="status">{statusLabel}</span>
          {/* Restart is the Creator's, or (team writing) any member it executes for: an admin may stop a teammate's workspace, never restart it. */}
          {runsAsViewer(workspace) && running && <Tooltip label="Restart workspace"><IconButton size="compact" label="Restart workspace"
            disabled={changing} onClick={() => onChange("restart")}><RotateCw /></IconButton></Tooltip>}
        </span>
        {/* A failed workspace does not sleep: say why it failed instead. */}
        {workspace.status === "failed"
          ? workspace.error?.message && <span className="text-fg2">{workspace.error.message}</span>
          : <span className="text-fg3">Sleeps after 5 minutes without activity. Waiting servers and terminals stop.</span>}
      </span>
    ) },
    ...(workspace.setup ? [{ Icon: Wrench, label: "Setup", value: onViewSetupLog ? <span className="inline-flex min-w-0 items-center justify-end gap-1">
      <span className="min-w-0 truncate">{setupLabel(workspace.setup)}</span>
      <Button type="button" variant="ghost" size="compact" onClick={onViewSetupLog}>View setup log</Button>
    </span> : setupLabel(workspace.setup) }] : []),
    // Same rounding as a turn's usage card.
    ...(workspace.agentCost ? [{ Icon: CircleDollarSign, label: "Agent cost",
      value: `${formatAgentCost(workspace.agentCost.totalUsd)}${workspace.agentCost.estimated ? " · estimated" : ""}` }] : []),
    ...(resources ? [
      { Icon: Cpu, label: "CPU", value: `${resources.cpu.cores} ${resources.cpu.cores === 1 ? "core" : "cores"} · ${formatPercent(resources.cpu.usedPercent)}` },
      { Icon: MemoryStick, label: "Memory", value: `${formatBytes(resources.memory.totalBytes)} · ${formatPercent(resources.memory.usedPercent)}` },
      { Icon: HardDrive, label: "Disk", value: <span className={diskAlmostFull ? "text-yellow-text" : undefined}>
        {formatBytes(resources.disk.totalBytes)} · {formatPercent(resources.disk.usedPercent)}
      </span> },
    ] : []),
  ];
  return (
    <>
      <WorkspaceTitle title={title?.trim() || workspace.name} onRename={onRename} onCopyLink={onCopyLink} />
      <dl className="space-y-2">
        {rows.map(({ Icon, label, value }) => (
          <div key={label} className="flex min-w-0 items-center gap-2">
            <dt className="text-fg2 flex shrink-0 items-center gap-2 text-xs"><Icon size={14} strokeWidth={1.5} />{label}</dt>
            <dd className="text-fg1 ml-auto min-w-0 text-right text-xs">{value}</dd>
          </div>
        ))}
      </dl>
      {diskAlmostFull && <p className="mt-2 text-xs text-yellow-text">{DISK_WARNING}. Agents may fail soon.</p>}
      {workspace.capabilities.canStart && ["stopped", "failed"].includes(workspace.status) && (
        <Button className="mt-3" disabled={changing} onClick={() => onChange(cloudStartOperation(workspace))}>
          {changing ? "Starting…" : workspace.wakesOnUseUntil !== undefined ? "Wake workspace" : "Start workspace"}
        </Button>
      )}
      {cloudWorkspaceCanStop(workspace) && (
        <Button variant="secondary" className="mt-3" disabled={changing} onClick={() => onChange("stop")}>
          {changing ? "Stopping…" : "Stop workspace"}
        </Button>
      )}
    </>
  );
}

export { cloudStartOperation } from "../cloud-workspace-stop";

/** A control plane without sync-repositories-v1 refuses a sync grant for several repositories (sync_unsupported); the
 * person reads why where they would turn it on. */
export const SEVERAL_REPOSITORIES_SYNC_UNAVAILABLE = "Syncing to this Mac is not available for projects with several repositories yet.";
/** Why this workspace cannot sync to a Mac, if it cannot: several repositories on a control plane that does not sync each. */
export const workspaceSyncUnavailable = (workspace: { repositories?: readonly unknown[]; capabilities: { syncRepositories?: 1 } }): string | undefined =>
  (workspace.repositories?.length ?? 0) > 1 && workspace.capabilities.syncRepositories !== 1 ? SEVERAL_REPOSITORIES_SYNC_UNAVAILABLE : undefined;

/** A cloud workspace's name and cloud in its header, opening its details.
 * Everything else is the Local workspace UI. The header owns the document's
 * subscription. */
export function CloudWorkspaceDetails({ folder, name, title, workspace, checkout, readOnly, owner = null }: {
  /** The workspace row, for Copy link and Copy ID. */
  owner?: Workspace | null;
  folder: string;
  /** `w-<n>` when the workspace has a number. */
  name: string;
  /** Its title: the first chat's name, or "Untitled". */
  title?: string;
  workspace: CloudWorkspaceDocument | undefined;
  checkout?: { id: string; branch: string };
  readOnly?: boolean;
}) {
  const target = parseCloudWorkspaceKey(folder);
  const allowed = useCloudWorkspaceAccountAccess(target?.organizationId);
  const signedInCreatorName = useSignedInUserName(workspace?.createdBy);
  const linkActions = useWorkspaceLinkActions(owner);
  const sharing = workspace?.sharing;
  const me = useMyUserId();
  const pageActive = useWorkspaceStore(state => state.activePage === "workspace");
  const roster = useOrganizationRoster(sharing ? target?.organizationId : null, pageActive && !!sharing);
  const nameOf = (id: string | null | undefined) => (id && id === me ? "You" : memberName(roster, id));
  const creatorName = sharing ? nameOf(sharing.createdByUserId) : signedInCreatorName;
  const runnerName = sharing && workspace?.ownerUserId && workspace.ownerUserId !== sharing.createdByUserId ? nameOf(workspace.ownerUserId) : null;
  const followers = sharing ? { names: sharing.followerIds.slice(0, 10).map(nameOf), count: sharing.followerCount } : null;
  // A reader never reads the worker's usage or the Creator's connected Macs.
  const reader = sharing?.readOnly === true;
  const surfaceActive = useCloudWorkspaceSurfaceActive(pageActive);
  const { availability } = useWorkbenchAvailability(folder, surfaceActive);
  const [open, setOpen] = useWorkspaceDetailsOpen(pageActive);
  const shown = open && surfaceActive;
  const [changing, setChanging] = useState(false);
  /** The chat it was opened from. */
  const [addingFor, setAddingFor] = useState<string | null>(null);
  /** The link whose files are listed. */
  const [showing, setShowing] = useState<string | null>(null);
  const running = !!workspace && ["ready", "busy"].includes(workspace.status);
  const checkedOut = useCheckedOutBranch(folder, checkout?.id,
    shown && running && !readOnly && !reader && availability.connection === "connected");
  const checkedOutBranch = checkedOut?.data;
  const resourcesActive = surfaceActive && running && availability.connection === "connected";
  const resources = useCloudWorkspaceResources(
    target && allowed && !reader && running ? target : null,
    !resourcesActive ? "off" : shown ? "details" : "header",
    workspace?.generation?.number,
  );
  const macs = useWorkspaceMacs(target && allowed && !reader ? target.workspaceId : null, shown,
    workspace ? { repository: workspace.repository.name, workspace: workspaceNumberName(workspace) ?? workspace.name } : undefined);
  const files = useFileLinks(target && allowed && !reader && workspace?.capabilities.fileLinks === 1 ? target.workspaceId : null, shown || showing !== null);
  const shownLink = showing === null ? undefined : files.links.find(link => link.id === showing);
  // Its last file was removed, or the link ended elsewhere.
  const ended = showing !== null && files.read && !shownLink;
  useEffect(() => { if (ended) { setShowing(null); setOpen(true); } }, [ended, setOpen]);
  const change = (operation: LifecycleChange) => {
    if (!target) return;
    setChanging(true);
    void manageCloudWorkspace(target, operation)
      .catch(error => toastCloudLifecycleFailure(operation, error))
      .finally(() => setChanging(false));
  };
  const stop = useStopWorkspace({ folder, name: title?.trim() || name, stop: workspace && cloudWorkspaceCanStop(workspace) ? () => change("stop") : undefined,
    onAsk: () => setOpen(false), onAnswered: () => setOpen(true) });
  if (!target || !allowed) return <WorkspaceIdentityLabel name={name} title={title} placement="cloud" />;
  const addMachine = () => {
    const chat = parseCloudScopedId(useWorkspaceStore.getState().activeChatId);
    setOpen(false);
    setAddingFor(chat?.workspaceId === target.workspaceId ? chat.id : target.workspaceId);
  };
  return (
    <>
    <Popover open={shown} onOpenChange={setOpen}>
      <WorkspaceIdentityTrigger name={name} title={title} placement="cloud" open={shown} linkActions={linkActions}
        warning={resourcesActive && !reader && isDiskAlmostFull(resources) ? DISK_WARNING : undefined} />
      <PopoverContent align="start" sideOffset={6} className="w-[320px]" aria-label="Cloud workspace details">
        {workspace ? (
          <CloudWorkspaceDetailsCard workspace={workspace} title={title} creatorName={creatorName} runnerName={runnerName} followers={followers}
            ownership={sharing?.ownership ? { creatorName: workspace.ownerUserId ? nameOf(workspace.ownerUserId) : null,
              ...(sharing.ownership.canReassign ? { onReassign: () => openReassignDialog(target) } : {}) } : null}
            onRename={workspace.capabilities.canManage ? name => renameSharedCloudWorkspace(target, name) : undefined}
            branch={checkout?.branch ?? workspace.github?.branch ?? undefined} checkedOutBranch={checkedOutBranch}
            onRenameBranch={!readOnly && !reader && checkout && checkedOutBranch && !checkedOut.error
              ? name => renameCheckedOutBranch(folder, checkout.id, checkedOutBranch, name) : undefined}
            onCopyLink={linkActions.copyLink}
            // The running worker serves the log. A reader socket answers only the fixed direct reads, which exclude it.
            onViewSetupLog={running && !reader ? () => { setOpen(false); openWorkbenchTerminal(folder, { terminalId: "setup", title: "Setup" }); } : undefined}
            statusLabel={cloudStatusLabel(workspace.status, availability)}
            resources={running ? resources : null} changing={changing} onChange={operation => (operation === "stop" ? stop.request?.() : change(operation))} />
        ) : <p className="text-fg2 text-xs">Loading workspace details…</p>}
        {workspace && !reader && macs.macs && <ConnectedMacs macs={macs.macs} now={Date.now()} busyDeviceId={macs.busyDeviceId} onConnect={macs.connect} onDisconnect={macs.disconnect} sync={macs.sync} onSetWanted={macs.setWanted}
          {...(macs.machines ? { paired: { machines: macs.machines, onAdd: addMachine, onConnect: macs.connectMachine, onDisconnect: macs.disconnectMachine } } : {})}
          {...(workspaceSyncUnavailable(workspace) ? { syncUnavailable: workspaceSyncUnavailable(workspace) } : {})} />}
        {workspace && !reader && <LinkedFiles workspaceId={target.workspaceId} files={files} onShow={id => { setOpen(false); setShowing(id); }} />}
      </PopoverContent>
    </Popover>
    {surfaceActive && stop.dialog}
    {surfaceActive && shownLink && <LinkedFilesDialog link={shownLink} files={files} onClose={() => { setShowing(null); setOpen(true); }} />}
    {surfaceActive && addingFor && <AddWorkspaceMachine workspaceId={target.workspaceId} chatId={addingFor} onClose={() => { setAddingFor(null); setOpen(true); }} />}
    </>
  );
}
