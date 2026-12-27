import { useCallback, useState, type KeyboardEvent, type MouseEvent } from "react";
import { ContextMenu, ContextMenuContent } from "@/renderer/shared/ui/primitives/context-menu";
import { createMenuAnchor, type MenuAnchor } from "@/renderer/shared/ui/menu-anchor";
import { FileItemMenuItems } from "@/renderer/shell/workbench/file-item-menu";
import { peekWorkspaceFiles } from "@/renderer/shell/workspace-files-cache";
import { chatMarkdownPathTarget } from "./chat-markdown-path";

interface MenuTarget { path: string; folder: boolean; anchor: MenuAnchor }

/** The Files tree's item menu for a file named in the transcript. Only a path
 * the click would open in this workspace gets it; anything else keeps the
 * app's default menu. */
export function useChatFileLinkMenu(cwd: string | null | undefined, active: boolean) {
  const [target, setTarget] = useState<MenuTarget | null>(null);
  const open = useCallback((event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>, path: string | null | undefined, element?: HTMLElement) => {
    if (!active || !cwd || !path) return false;
    const resolved = chatMarkdownPathTarget(path, cwd, false);
    if (resolved?.kind !== "workspace") return false;
    const owner = element ?? event.currentTarget;
    event.preventDefault();
    event.stopPropagation();
    const point = "clientX" in event ? { x: event.clientX, y: event.clientY } : undefined;
    // A reply or a tool row can name a folder too; the path alone rarely says so.
    const folder = path.endsWith("/") || !!peekWorkspaceFiles(cwd)?.some(file => file.startsWith(`${resolved.path}/`));
    setTarget({ path: resolved.path, folder, anchor: createMenuAnchor(owner, point) });
    return true;
  }, [active, cwd]);
  const shown = active && !!cwd && !!target;
  const menu = shown ? (
    <ContextMenu open anchor={target.anchor} onOpenChange={next => { if (!next) setTarget(null); }}>
      <ContextMenuContent aria-label="File actions">
        <FileItemMenuItems cwd={cwd} path={target.path} folder={target.folder} />
      </ContextMenuContent>
    </ContextMenu>
  ) : null;
  return { open, menu };
}

export function isContextMenuKey(event: KeyboardEvent): boolean {
  return event.key === "ContextMenu" || (event.shiftKey && event.key === "F10");
}
