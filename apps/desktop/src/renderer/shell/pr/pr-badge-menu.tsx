import * as React from "react";
import { ExternalLink, Hash, Link } from "lucide-react";

import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "../../shared/ui/primitives/context-menu";
import { shellOpenUrl } from "../../platform/app";
import { toast } from "../../shared/ui/primitives/elements";
import { copyWithToast } from "./copy-with-toast";

export interface PrBadgeTarget {
  number: number;
  url: string | null;
  /** Names the pull request when one badge holds several. */
  repository?: string | null;
}

export function openPrOnGithub(url: string) {
  void shellOpenUrl(url).catch(() => toast.error("Couldn’t open the pull request"));
}

function PrBadgeItems({ pull }: { pull: PrBadgeTarget }) {
  const url = pull.url;
  return (
    <>
      <ContextMenuItem disabled={!url} onSelect={() => url && copyWithToast(url, "link")}>
        <Link />
        <span>Copy link</span>
      </ContextMenuItem>
      <ContextMenuItem onSelect={() => copyWithToast(`#${pull.number}`, "PR number")}>
        <Hash />
        <span>Copy PR number</span>
      </ContextMenuItem>
      <ContextMenuItem disabled={!url} onSelect={() => url && openPrOnGithub(url)}>
        <ExternalLink />
        <span>Open on GitHub</span>
      </ContextMenuItem>
    </>
  );
}

/** The one right-click menu every PR badge shares: Copy link, Copy PR number
 * and Open on GitHub. A badge for several pull requests lists each as a
 * submenu. The child is the trigger; the surrounding row's own menu never
 * opens for it. Extra props (a Tooltip's trigger props) pass to the child. */
export const PrBadgeMenu = React.forwardRef<
  HTMLSpanElement,
  React.ComponentPropsWithoutRef<"span"> & {
    pulls: readonly PrBadgeTarget[];
    onOpenChange?: (open: boolean) => void;
  }
>(function PrBadgeMenu({ pulls, onOpenChange, children, onContextMenu, ...props }, ref) {
  if (pulls.length === 0) return <>{children}</>;
  return (
    <ContextMenu onOpenChange={onOpenChange}>
      <ContextMenuTrigger
        asChild
        ref={ref}
        {...props}
        onContextMenu={(event) => {
          onContextMenu?.(event);
          event.stopPropagation();
        }}
      >
        {children}
      </ContextMenuTrigger>
      <ContextMenuContent className="w-52" data-pr-badge-menu="" onClick={(event) => event.stopPropagation()}>
        {pulls.length === 1 ? (
          <PrBadgeItems pull={pulls[0]!} />
        ) : (
          pulls.map((pull) => (
            <ContextMenuSub key={`${pull.repository ?? ""}#${pull.number}`}>
              <ContextMenuSubTrigger>
                <span className="min-w-0 flex-1 truncate">
                  {pull.repository ? `${pull.repository} #${pull.number}` : `#${pull.number}`}
                </span>
              </ContextMenuSubTrigger>
              <ContextMenuSubContent className="w-52">
                <PrBadgeItems pull={pull} />
              </ContextMenuSubContent>
            </ContextMenuSub>
          ))
        )}
      </ContextMenuContent>
    </ContextMenu>
  );
});
