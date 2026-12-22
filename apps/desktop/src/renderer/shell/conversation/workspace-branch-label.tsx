import { activeRemoteHostBridge } from "../../platform/bridge/remote-host-bridge";
import { isRemoteDestinationValue } from "../../state/remote-destination";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Pencil } from "lucide-react";
import { gitListBranches, gitRenameBranch, isGitErrorShape, workspaceInspectFolder } from "../../platform/git";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import { Button, IconButton, Input, Tooltip } from "../../shared/ui/primitives";
import { toast } from "../../shared/ui/primitives/elements";
import { KeyedAsyncCache } from "../../shared/lib/keyed-async-cache";
import { useImeEnterGuard } from "../../shared/lib/use-ime-enter-guard";
import { notifyWorkspacesChangedForIds } from "../../state/use-projects";
import { triggerGitRefresh, useGitRefreshKey } from "../use-git-refresh-key";

const detachedReason = "Not on a branch. Check out a branch to rename it.";
const checkoutCache = new KeyedAsyncCache<string | null>(32);

async function readCheckedOutBranch(folder: string, workspaceId: string): Promise<string | null> {
  if (isRemoteDestinationValue(folder) || isRemoteDestinationValue(workspaceId)) {
    const bridge = activeRemoteHostBridge();
    if (!bridge || folder !== workspaceId) throw new Error("Connect to the other computer first.");
    return (await bridge.workspace(workspaceId)).branch || null;
  }
  if (isCloudWorkspace(folder)) {
    const branches = await gitListBranches(workspaceId);
    return branches.find(branch => branch.isCheckedOut)?.name ?? null;
  }
  const result = await workspaceInspectFolder(folder);
  if (!result.isRepo || !result.hasCommits) throw new Error("Checkout has no Git commits");
  return result.branch;
}

export function useCheckedOutBranch(folder: string | undefined, workspaceId: string | undefined, active: boolean) {
  const key = folder && workspaceId && JSON.stringify([folder, workspaceId]);
  const refreshKey = useGitRefreshKey(folder, workspaceId, active);
  const subscribe = useCallback((listener: () => void) =>
    active && key ? checkoutCache.subscribe(key, listener) : () => {}, [active, key]);
  const read = useCallback(() => key && active ? checkoutCache.peekSnapshot(key) : undefined, [active, key]);
  const snapshot = useSyncExternalStore(subscribe, read, read);
  useEffect(() => {
    if (!active || !key || !folder || !workspaceId) return;
    void checkoutCache.load(key, () => readCheckedOutBranch(folder, workspaceId), { force: true }).catch(() => {});
  }, [active, folder, key, refreshKey, workspaceId]);
  return snapshot;
}

export function WorkspaceBranchLabel({ branch, checkedOutBranch, onRename, className }: {
  branch?: string;
  checkedOutBranch?: string | null;
  onRename?: (name: string) => Promise<void>;
  className?: string;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const pending = useRef(false);
  const { shouldIgnoreKeyDown, isComposing, ...imeEvents } = useImeEnterGuard();
  const value = checkedOutBranch ?? branch ?? "Detached HEAD";
  const detached = checkedOutBranch === null;
  const canRename = checkedOutBranch && onRename;
  const commit = async (next: string) => {
    if (!canRename || pending.current || isComposing()) return;
    const name = next.trim();
    if (!name || name === value.slice(value.lastIndexOf("/") + 1)) {
      setEditing(null);
      return;
    }
    pending.current = true;
    setEditing(null);
    try {
      await onRename(name);
    } catch (error) {
      if (isGitErrorShape(error)) {
        toast.error(`Couldn't rename branch: ${error.message}`, { description: error.remediation ?? undefined });
      } else {
        toast.error("Couldn't rename branch", { description: error instanceof Error ? error.message : "Try again." });
      }
    } finally {
      pending.current = false;
    }
  };
  if (canRename && editing !== null) return (
    <Input autoFocus appearance="inline" size="inline" aria-label="Branch name" value={editing}
      {...imeEvents}
      onChange={event => setEditing(event.target.value)}
      onBlur={event => { void commit(event.currentTarget.value); }}
      onKeyDown={event => {
        if (shouldIgnoreKeyDown(event)) return;
        if (event.key === "Enter") {
          event.preventDefault();
          void commit(event.currentTarget.value);
        } else if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          setEditing(null);
        }
      }} />
  );
  if (canRename) return (
    <div className="flex min-w-0 items-center gap-1">
      <span className={className}>{value}</span>
      <Tooltip label="Rename branch"><IconButton label="Rename branch" size="inline"
        onClick={() => { if (!pending.current) setEditing(value.slice(value.lastIndexOf("/") + 1)); }}><Pencil /></IconButton></Tooltip>
    </div>
  );
  if (detached) return (
    <Tooltip label={detachedReason}>
      <Button variant="ghost" size="inline" className={className} aria-disabled aria-label={`${value}. ${detachedReason}`}>{value}</Button>
    </Tooltip>
  );
  return <Tooltip label={value}><span className={className}>{value}</span></Tooltip>;
}

export async function renameCheckedOutBranch(folder: string, workspaceId: string, expectedBranch: string, name: string) {
  const key = JSON.stringify([folder, workspaceId]);
  const current = await readCheckedOutBranch(folder, workspaceId);
  if (current !== expectedBranch) {
    checkoutCache.setData(key, current);
    toast.error("Couldn't rename branch", { description: current === null ? detachedReason : "The checked-out branch changed." });
    return;
  }
  const renamed = await gitRenameBranch({ workspaceId, newName: name, expectedBranch });
  if (renamed) checkoutCache.setData(key, renamed);
  triggerGitRefresh(folder);
  if (!isRemoteDestinationValue(folder) && !isCloudWorkspace(folder)) notifyWorkspacesChangedForIds([workspaceId]);
}
