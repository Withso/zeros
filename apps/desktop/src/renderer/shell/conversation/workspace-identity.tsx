import { useEffect, useState } from "react";
import { Cloud, Laptop, Server, TriangleAlert } from "lucide-react";
import { Button, Tooltip } from "../../shared/ui/primitives";
import { PopoverTrigger } from "../../shared/ui/primitives/popover";
import { ContextMenu, ContextMenuTrigger } from "../../shared/ui/primitives/context-menu";
import { hasWorkspaceLinkActions, WorkspaceNumberMenuContent, type WorkspaceLinkActions } from "./workspace-link-actions";

/** Where a workspace runs. `remote` is another computer. */
export const WORKSPACE_PLACEMENTS = {
  local: { Icon: Laptop, label: "Local" }, cloud: { Icon: Cloud, label: "Cloud" }, remote: { Icon: Server, label: "Remote" },
} as const;
export type WorkspacePlacement = keyof typeof WORKSPACE_PLACEMENTS;

/** A workspace's details are ephemeral: they close when the workspace page
 * is hidden and stay closed when it returns. */
export function useWorkspaceDetailsOpen(pageActive: boolean) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!pageActive) setOpen(false);
  }, [pageActive]);
  return [open && pageActive, setOpen] as const;
}

/** The -6px margin hangs the control's 6px padding in the header's gutter. */
const IDENTITY_CLS = "text-fg1 -ml-1.5 min-w-0 max-w-full gap-1.5";

/** The title, which is the first chat's name, stays out of sight: the session
 * crumbs beside the identity already show it. */
function IdentityContent({ name, placement }: { name: string; placement: WorkspacePlacement }) {
  const { Icon } = WORKSPACE_PLACEMENTS[placement];
  return (
    <>
      <Icon className="text-fg2 size-4 shrink-0" strokeWidth={1.5} aria-hidden="true" data-workspace-placement={placement} />
      <span className="min-w-0 truncate" data-workspace-name="">{name}</span>
    </>
  );
}

/** A title only adds to the name when it says something else. */
function describedTitle(name: string, title: string | undefined): string | undefined {
  const trimmed = title?.trim();
  return trimmed && trimmed !== name ? trimmed : undefined;
}

/** A Local folder's last segment, unless the title or name already says it. */
function describedFolder(folder: string | undefined, name: string, title: string | undefined): string | undefined {
  const last = folder?.split(/[\\/]/).filter(Boolean).pop();
  return last && last !== name && last !== title?.trim() ? last : undefined;
}

/** Where the workspace lives, then its name (`w-310`): a laptop for every
 * Local workspace (branch, folder or unpublished), a cloud for cloud, a server for another computer. One ghost
 * control inside a Popover that opens the workspace's details. Its tooltip and
 * accessible name carry the title, which matches the sidebar; a Local
 * workspace's tooltip also names its folder (`Fix login · w-310 · lupine-1a2b`). */
export function WorkspaceIdentityTrigger({ name, title, placement, open, warning, linkActions, folder }: {
  name: string;
  title?: string;
  placement: WorkspacePlacement;
  open: boolean;
  warning?: string;
  /** Right-click on the number copies the workspace's link or ID. */
  linkActions?: WorkspaceLinkActions;
  /** A Local workspace's folder on this computer. */
  folder?: string;
}) {
  const described = describedTitle(name, title);
  const tooltip = [described, name, describedFolder(folder, name, title), warning].filter(Boolean).join(" · ");
  const menu = hasWorkspaceLinkActions(linkActions) ? linkActions : null;
  const button = (
    <Button
      variant="ghost"
      // The Tooltip stamps its own data-state on this button, so the open
      // fill keys off aria-expanded, which only the popover sets.
      className={`${IDENTITY_CLS} aria-expanded:bg-selected-bg aria-expanded:text-fg1`}
      aria-label={`${name}${described ? `, ${described}` : ""}, ${WORKSPACE_PLACEMENTS[placement].label} workspace${warning ? `, ${warning}` : ""}`}
      data-workspace-identity=""
    >
      <IdentityContent name={name} placement={placement} />
      {warning && <TriangleAlert className="size-3.5 shrink-0 text-yellow-text" aria-hidden="true" />}
    </Button>
  );
  const trigger = (
    <Tooltip label={tooltip} disabled={open}>
      <PopoverTrigger asChild>
        {menu ? <ContextMenuTrigger asChild>{button}</ContextMenuTrigger> : button}
      </PopoverTrigger>
    </Tooltip>
  );
  return menu ? <ContextMenu>{trigger}<WorkspaceNumberMenuContent actions={menu} /></ContextMenu> : trigger;
}

/** The same name and placement with nothing to open, on the control's
 * geometry so the name does not move when details become available. */
export function WorkspaceIdentityLabel({ name, title, placement }: { name: string; title?: string; placement: WorkspacePlacement }) {
  const described = describedTitle(name, title);
  return (
    <Tooltip label={described ? `${described} · ${name}` : name}>
      <span
        className={`${IDENTITY_CLS} inline-flex items-center border border-transparent px-1.5 py-1 text-xs leading-4.5 font-medium`}
        data-workspace-identity=""
      >
        <IdentityContent name={name} placement={placement} />
        {described && <span className="sr-only">, {described}</span>}
      </span>
    </Tooltip>
  );
}
