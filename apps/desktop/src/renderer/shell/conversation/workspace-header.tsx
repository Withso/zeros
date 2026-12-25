import { useCallback, useSyncExternalStore, type ReactNode } from "react";
import { parseRemoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { workspaceRename, type Workspace } from "../../platform/git";
import { useNativeRuntime } from "../../platform/runtime";
import { parseCloudWorkspaceKey } from "../../platform/bridge/cloud-workspace-key";
import { useRemoteMachines } from "../../features/remote-hosts/remote-workspaces-sync";
import { getOrganizationStoreGeneration } from "../../features/team/team-store";
import { cloudCatalogGeneration, cloudWorkspaceDocument, subscribeCloudWorkspaces } from "../../state/cloud-workspace-catalog";
import { isRemoteDestinationValue } from "../../state/remote-destination";
import { isLocalMainWorkspace } from "../../state/local-main-workspace";
import { selectedRepository } from "../../state/workspace-repositories";
import { useActiveWorkspace } from "../../state/use-active-workspace";
import { commitWorkspaceTitle } from "../../state/use-projects";
import { selectActiveFolder, useWorkspaceStore } from "../../state/workspace-store";
import { PanelHeader } from "../../shared/ui/primitives";
import { useWorkspaceRename } from "../use-workspace-rename";
import { workspaceLabel } from "../workspace-tabs";
import {
  cloudWorkspaceDocumentTitle,
  workspaceNumberName,
} from "../../shared/lib/workspace-name";
import { CloudWorkspaceDetails } from "./cloud-workspace-details";
import { useRemoteCheckout } from "../pr/remote-checkout";
import { LocalWorkspaceDetails } from "./local-workspace-details";
import { SessionActionsMenu, SessionSwitcher } from "./session-switcher";
import { WorkspaceIdentityLabel } from "./workspace-identity";
import { TeamSharingHeaderControls } from "./team-sharing-header-controls";

/** The branch the Local details show. A synthetic folder row keeps its
 * display name in `branch`, which is not a branch. */
export function workspaceHeaderBranch(workspace: Workspace | null): string | undefined {
  return workspace && !isLocalMainWorkspace(workspace) ? workspace.branch : undefined;
}

export function ConversationWorkspaceHeader({ workspace, ...props }: {
  workspace: Workspace | null;
  readOnly: boolean;
  trailing?: ReactNode;
  onRevealWorkbench?: () => void;
}) {
  const resolved = useActiveWorkspace();
  const current = workspace ?? resolved.workspace;
  const folder = current?.path ?? resolved.folder;
  const title = current ? workspaceLabel(current) : undefined;
  // The column names a workspace by its number (`w-310`); the sidebar by its title.
  const name = workspaceNumberName(current) ?? title ?? (folder?.split(/[\\/]/).pop() || "Workspace");
  return <WorkspaceHeader {...props} folder={folder} owner={current} name={name} title={title} branch={workspaceHeaderBranch(current)} />;
}

/** Column chrome is mounted once above the split tree. Only the cloud branch
 * subscribes to cloud catalog state; organization-owned Local stays Local. */
export function WorkspaceHeader({ folder, owner = null, ...props }: {
  folder: string | null;
  /** The workspace itself: read-only history lists all of its folders' sessions. */
  owner?: Workspace | null;
  /** What the header shows: `w-<n>` when the workspace has a number. */
  name: string;
  /** The workspace's title (its first chat's name, or "Untitled"). */
  title?: string;
  /** A Local workspace's branch, for its details. */
  branch?: string;
  readOnly?: boolean;
  trailing?: ReactNode;
  onRevealWorkbench?: () => void;
}) {
  const sessionFolder = useSessionFolder(folder, props.readOnly);
  const { ready: onHost } = useNativeRuntime();
  const managedLocalId = owner && !isLocalMainWorkspace(owner) ? owner.id : undefined;
  if (isRemoteDestinationValue(folder)) return <WorkspaceHeaderView {...props} sessionFolder={sessionFolder} identity={
    <div className="flex min-w-0 items-center gap-1">
      {owner ? <RemoteDetails key={owner.path} {...props} owner={owner} /> : <WorkspaceIdentityLabel name={props.name} title={props.title} placement="remote" />}
      {sessionFolder && <SessionSwitcher folder={sessionFolder} placement="remote" showPlacement={false} readOnly={props.readOnly} owner={owner} fallback={null} />}
    </div>
  } />;
  return folder && parseCloudWorkspaceKey(folder)
    ? <CloudHeader key={`${getOrganizationStoreGeneration()}:${cloudCatalogGeneration()}:${folder}`} {...props} folder={folder} owner={owner} />
    : <WorkspaceHeaderView {...props} sessionFolder={sessionFolder} identity={folder && sessionFolder
      ? <div className="flex min-w-0 items-center gap-1">
          <LocalWorkspaceDetails key={managedLocalId ?? folder} folder={folder} name={props.name} title={props.title} branch={props.branch} owner={owner}
            workspaceId={managedLocalId} readOnly={props.readOnly}
            onRename={onHost && !props.readOnly && managedLocalId && owner ? async name => {
              commitWorkspaceTitle(managedLocalId, owner.repoSlug, await workspaceRename(managedLocalId, name));
            } : undefined} />
          <SessionSwitcher folder={sessionFolder} placement="local" showPlacement={false} readOnly={props.readOnly} owner={owner} fallback={null} />
        </div>
      : <WorkspaceIdentityLabel name={props.name} title={props.title} placement="local" />} />;
}

function RemoteDetails({ owner, name, title, branch, readOnly }: { owner: Workspace; name: string; title?: string; branch?: string; readOnly?: boolean }) {
  const rename = useWorkspaceRename(owner), hostId = parseRemoteWorkspaceKey(owner.path)?.hostId;
  const machine = useRemoteMachines().find(row => row.hostId === hostId)?.name;
  const renames = useRemoteCheckout(owner, false)?.renames;
  return <LocalWorkspaceDetails folder={owner.path} name={name} title={title} branch={branch} machine={machine ?? "Another computer"} owner={owner} readOnly={readOnly}
    workspaceId={renames ? owner.id : undefined}
    onRename={readOnly ? undefined : rename} />;
}

/** Panes key chats by the exact folder, which may be a subdirectory of the
 * owning workspace; the session row follows the same identity. */
function useSessionFolder(folder: string | null, readOnly?: boolean): string | null {
  const active = useWorkspaceStore(selectActiveFolder);
  if (readOnly || !folder || !active || active === folder) return folder;
  return active.startsWith(`${folder}/`) || active.startsWith(`${folder}\\`) ? active : folder;
}

function CloudHeader({ folder, owner, ...props }: Parameters<typeof WorkspaceHeader>[0] & { folder: string }) {
  const active = useWorkspaceStore(state => state.activePage === "workspace");
  const target = parseCloudWorkspaceKey(folder)!;
  const subscribe = useCallback((listener: () => void) => active ? subscribeCloudWorkspaces(listener) : () => {}, [active]);
  const read = () => cloudWorkspaceDocument(target);
  const workspace = useSyncExternalStore(subscribe, read, read);
  const repository = useWorkspaceStore(state => owner ? state.currentRepositoryByWorkspace?.[owner.id] : undefined);
  const selected = owner ? selectedRepository(owner, repository) : undefined;
  const checkout = selected ? { id: selected.target, branch: selected.branch } : undefined;
  const number = workspaceNumberName(workspace);
  const title = workspace ? cloudWorkspaceDocumentTitle(workspace) : props.title;
  return <WorkspaceHeaderView {...props} sessionFolder={folder} identity={
    <div className="flex min-w-0 items-center gap-1">
      <CloudWorkspaceDetails folder={folder} name={number ?? workspace?.name ?? props.name} title={title} workspace={workspace} owner={owner}
        checkout={checkout} readOnly={props.readOnly} />
      <SessionSwitcher folder={folder} placement="cloud" showPlacement={false} readOnly={props.readOnly} owner={owner} fallback={null} />
    </div>
  } sharing={workspace?.sharing && <TeamSharingHeaderControls target={target} workspace={workspace} active={active} />} />;
}

export function WorkspaceHeaderView({ identity, sessionFolder, actions, readOnly, trailing, sharing }: {
  /** The name, then where the workspace lives. */
  identity: ReactNode;
  /** The folder whose session row gets the ⋯ menu (splits). */
  sessionFolder?: string | null;
  /** Team sharing's presence, Follow and Pin: shown to readers, too. */
  sharing?: ReactNode;
  actions?: ReactNode;
  readOnly?: boolean;
  trailing?: ReactNode;
}) {
  // No divider: the header's bg1 runs straight into the chat below; a split
  // pane's own fill and corners set it apart.
  return <PanelHeader size="window" divider={false} aria-label="Workspace header" data-workspace-header="" data-tauri-drag-region="">
    <div className="flex min-w-0 flex-1 items-center gap-1">{identity}<span className="ml-auto" />{sessionFolder && <SessionActionsMenu folder={sessionFolder} readOnly={readOnly} />}</div>
    {sharing}
    {!readOnly && <div className="flex shrink-0 items-center gap-1" data-workspace-header-actions="">{actions}{trailing}</div>}
  </PanelHeader>;
}
