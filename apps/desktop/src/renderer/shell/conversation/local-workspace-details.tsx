import { Folder, GitBranch, Server, type LucideIcon } from "lucide-react";
import { Tooltip } from "../../shared/ui/primitives";
import { Popover, PopoverContent } from "../../shared/ui/primitives/popover";
import { useWorkspaceStore } from "../../state/workspace-store";
import { WorkspaceIdentityTrigger, useWorkspaceDetailsOpen } from "./workspace-identity";
import { WorkspaceTitle } from "./workspace-title";
import { useWorkspaceLinkActions } from "./workspace-link-actions";
import type { Workspace } from "../../platform/git";
import { renameCheckedOutBranch, useCheckedOutBranch, WorkspaceBranchLabel } from "./workspace-branch-label";

/** A home folder reads as `~`: `/Users/<name>` on macOS, `/home/<name>` on
 * Linux and `C:\Users\<name>` on Windows. The renderer is not told the home
 * folder, so a path anywhere else, macOS's Shared folder included, is shown
 * in full; the full path is always the row's tooltip. */
export function displayFolderPath(path: string): string {
  const home = /^(?:\/Users\/(?!Shared(?:\/|$))[^/]+|\/home\/[^/]+|[A-Za-z]:\\Users\\[^\\]+)(?=[\\/]|$)/.exec(path);
  return home ? `~${path.slice(home[0].length)}` : path;
}

function DetailRow({ Icon, label, value, tooltip, note }: {
  Icon: LucideIcon;
  label: string;
  value: string;
  tooltip?: string;
  note?: string;
}) {
  // The icon sits on the first 18px line; a note lines up under the value.
  return (
    <div className="flex min-w-0 items-start gap-2">
      <dt className="text-fg2 shrink-0 py-0.5">
        <Icon size={14} strokeWidth={1.5} className="block" aria-hidden="true" />
        <span className="sr-only">{label}</span>
      </dt>
      <dd className="min-w-0 flex-1 text-xs">
        <Tooltip label={tooltip ?? value}><span className="text-fg2 block truncate">{value}</span></Tooltip>
        {note && <span className="text-fg3 block">{note}</span>}
      </dd>
    </div>
  );
}

/** What a workspace on a person's own computers is: its title (else its name), its branch when it
 * has one, and the folder it lives in here, or the other computer it is on. */
export function LocalWorkspaceDetailsCard({ name, title, branch, checkedOutBranch, folder, machine, onRename, onRenameBranch, onCopyLink }: {
  name: string; title?: string; branch?: string; checkedOutBranch?: string | null; folder: string;
  /** The other computer's name. */
  machine?: string;
  onRename?: (name: string) => Promise<void>;
  onRenameBranch?: (name: string) => Promise<void>;
  onCopyLink?: () => void;
}) {
  return (
    <>
      <WorkspaceTitle title={title?.trim() || name} onRename={onRename} onCopyLink={onCopyLink} />
      <dl className="space-y-2">
        {(branch || checkedOutBranch !== undefined) && (
          <div className="flex min-w-0 items-start gap-2">
            <dt className="text-fg2 shrink-0 py-0.5">
              <GitBranch size={14} strokeWidth={1.5} className="block" aria-hidden="true" />
              <span className="sr-only">Branch</span>
            </dt>
            <dd className="min-w-0 flex-1 text-xs">
              <WorkspaceBranchLabel key={checkedOutBranch ?? ""} branch={branch} checkedOutBranch={checkedOutBranch}
                onRename={onRenameBranch} className="text-fg2 block truncate" />
            </dd>
          </div>
        )}
        {machine !== undefined
          ? <DetailRow Icon={Server} label="Computer" value={machine} note="Remote" />
          : <DetailRow Icon={Folder} label="Folder" value={displayFolderPath(folder)} tooltip={folder} note="Local" />}
      </dl>
    </>
  );
}

/** The header's name and laptop, or another computer's icon, opening the details. Mount it keyed by
 * folder so a switch closes the popup. */
export function LocalWorkspaceDetails({ folder, name, title, branch, machine, workspaceId, readOnly, onRename, owner = null }: {
  folder: string; name: string; title?: string; branch?: string; workspaceId?: string; readOnly?: boolean;
  machine?: string;
  onRename?: (name: string) => Promise<void>;
  /** The workspace itself, for Copy link and Copy ID. */
  owner?: Workspace | null;
}) {
  const linkActions = useWorkspaceLinkActions(owner);
  const [shown, setOpen] = useWorkspaceDetailsOpen(useWorkspaceStore(state => state.activePage === "workspace"));
  const checkout = useCheckedOutBranch(folder, workspaceId, shown && !!branch && !readOnly);
  const checkedOutBranch = checkout?.data;
  return (
    <Popover open={shown} onOpenChange={setOpen}>
      <WorkspaceIdentityTrigger name={name} title={title} placement={machine === undefined ? "local" : "remote"} open={shown} linkActions={linkActions}
        folder={machine === undefined ? folder : undefined} />
      <PopoverContent align="start" sideOffset={6} aria-label={machine === undefined ? "Local workspace details" : "Remote workspace details"}>
        <LocalWorkspaceDetailsCard name={name} title={title} branch={branch} checkedOutBranch={checkedOutBranch} folder={folder} machine={machine} onRename={onRename}
          onCopyLink={linkActions.copyLink}
          onRenameBranch={!readOnly && workspaceId && checkedOutBranch && !checkout.error
            ? name => renameCheckedOutBranch(folder, workspaceId, checkedOutBranch, name) : undefined} />
      </PopoverContent>
    </Popover>
  );
}
