import React, { useEffect, useRef, useState } from "react";
import { ChevronDown, Check, Folder } from "./design-icons";
import type { Workspace } from "../../platform/git";
import { getActiveBridge } from "../../platform/bridge/active-bridge";
import { bridgeDesignListDirectories } from "../../platform/bridge/design-bridge";
import { workspaceOp } from "../../platform/bridge/workspace-bridge";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import { useRecoveringRead } from "../../state/use-recovering-read";
import { useBridgeStatus } from "../../platform/bridge/use-bridge";
import {
  designDirectoryListingCache,
  invalidateDesignDirectoryTargetReadCache,
} from "../../state/read-caches";
import { Button } from "../../shared/ui/primitives";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../../shared/ui/primitives/dropdown-menu";
import {
  invalidateDesignWorkspaceSnapshot,
  waitForPendingDesignEdits,
} from "./state/design-workspace-cache";
import { focusDesignCanvas } from "./design-canvas-controls";
import { useOfferedDesignCommands } from "./state/design-offered-commands";
import { triggerGitRefresh } from "../../shell/use-git-refresh-key";
import { useDesignDirectoryChanges } from "./design-directory-changes";
import { reportDesignDirectoryFailure } from "./design-directory-failure";

/** Make a registered directory this workspace's active one, as the directory
 * menu does. Returns whether the pointer changed. */
export async function activateDesignDirectory(
  workspace: Pick<Workspace, "id" | "path">,
  directory: string,
  directoryId?: string,
): Promise<boolean> {
  const bridge = getActiveBridge();
  if (!bridge) return false;
  try {
    await waitForPendingDesignEdits(workspace.id);
    // A cloud checkout's personal pointer lives on its VM, whose Design engine makes the same switch.
    if (isCloudWorkspace(workspace.id))
      await workspaceOp(bridge, "design.directory.activate", {
        workspaceId: workspace.id,
        ...(directoryId ? { directoryId } : { directory }),
      });
    else
      await workspaceOp(bridge, "settings.write", {
        layer: "workspace-local",
        repoRoot: workspace.path,
        patch: {
          design: directoryId
            ? { directory_id: directoryId, directory: null }
            : { directory, directory_id: null },
        },
        confirmDesignDirectoryChange: true,
      });
    invalidateDesignWorkspaceSnapshot(workspace.id);
    invalidateDesignDirectoryTargetReadCache();
    triggerGitRefresh(workspace.path);
    return true;
  } catch (error) {
    reportDesignDirectoryFailure(workspace.id, "open", error);
    return false;
  }
}

/** Selecting a directory changes only this workspace's personal pointer.
 * The trigger lives in Design's secondary workbench toolbar. */
export function DesignDirectoryMenu({
  workspace,
  active,
  name,
  changeable = false,
}: {
  workspace: Workspace;
  active: boolean;
  name: string;
  /** The new Design tab: folders can be made, renamed, hidden and shown again here. */
  changeable?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const connected = useBridgeStatus(workspace.path) === "connected";
  const listing = useRecoveringRead(
    designDirectoryListingCache,
    workspace.id,
    async (id) => {
      const bridge = getActiveBridge();
      if (!bridge) throw new Error("Not connected to the Zeros engine yet.");
      return bridgeDesignListDirectories(bridge, id);
    },
    { enabled: active && open, maxAgeMs: 10_000, connected, folder: workspace.path },
  );
  const choose = async (directory: string, directoryId?: string) => {
    if (!active || !connected || busy || directory === name || !listing.data || listing.readError) return;
    if (!getActiveBridge()) return;
    setBusy(true);
    try {
      await activateDesignDirectory(workspace, directory, directoryId);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };
  const changes = useDesignDirectoryChanges({
    workspace, name, active: active && connected && changeable, listing: listing.data,
    open: (directory, id) => activateDesignDirectory(workspace, directory, id),
  });
  return changes.field || (
    <DesignDirectoryPicker
      active={active} name={name} open={open} setOpen={setOpen} busy={busy || changes.pending}
      disabled={!connected || !!listing.readError} loading={listing.loading}
      retry={listing.error ? listing.refresh : undefined}
      directories={listing.data?.directories ?? []}
      choose={directory => void choose(directory, listing.data?.directoryIds?.[directory])}
      triggerRef={changes.triggerRef} lines={changes.lines}
    />
  );
}

export function DesignDirectoryPicker({
  active, name, open, setOpen, busy, disabled, loading, retry, directories, choose, triggerRef, lines,
}: {
  active: boolean;
  name: string;
  open: boolean;
  setOpen: (open: boolean) => void;
  busy?: boolean;
  disabled?: boolean;
  loading?: boolean;
  retry?: (() => void) | undefined;
  directories: readonly string[];
  choose: (directory: string) => void;
  triggerRef?: React.Ref<HTMLButtonElement>;
  /** What else can be done with the folders. */
  lines?: React.ReactNode;
}) {
  const nameRef = useRef<HTMLSpanElement>(null), chosen = useRef(false);
  useOfferedDesignCommands(active, () =>
    [{ id: "folder", label: "Switch Design folder", keywords: ["directory", "project", "open", "change"], run: () => setOpen(true) }]);
  return (
    <DropdownMenu open={active && open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <Button
          ref={triggerRef}
          type="button"
          variant="ghost"
          disabled={!active || busy}
          className="zd-design-directory-trigger"
          aria-label="Choose Design directory"
          data-design-directory-trigger=""
        >
          <Folder aria-hidden="true" />
          <span ref={nameRef} data-design-directory-name="" className="min-w-0 truncate">
            {name}
          </span>
          <ChevronDown aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-w-sm" onKeyDown={(event) => {
        // First-focus Escape can precede Radix's document listener setup.
        if (event.key !== "Escape" || event.defaultPrevented) return;
        event.preventDefault();
        setOpen(false);
      }} onCloseAutoFocus={(event) => {
        if (!chosen.current) return;
        chosen.current = false;
        event.preventDefault();
        focusDesignCanvas(nameRef.current);
      }}>
        {retry && (
          <DropdownMenuItem onSelect={retry}>
            Couldn’t load directories — Retry
          </DropdownMenuItem>
        )}
        {loading && (
          <DropdownMenuItem disabled>Loading directories…</DropdownMenuItem>
        )}
        {directories.map((directory) => (
          <DropdownMenuItem
            key={directory}
            disabled={busy || disabled}
            onSelect={() => {
              chosen.current = true;
              choose(directory);
            }}
          >
            <span className="truncate">{directory}</span>
            {directory === name && <Check className="size-3" />}
          </DropdownMenuItem>
        ))}
        {lines}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
