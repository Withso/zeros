import React, { useEffect, useState } from "react";
import { OpenAppIcon } from "@/renderer/features/agent/open-app-icon";
import { canOpenPathLocally } from "@/renderer/platform/app";
import { nativeInvoke } from "@/renderer/platform/runtime";
import { parseCloudWorkspaceKey } from "@/renderer/platform/bridge/cloud-workspace-key";
import {
  FINDER_APP_ID,
  TERMINAL_APP_ID,
  detectedIdeApps,
  findOpenApp,
  getDetectedOpenApps,
  openPathWithApp,
  refreshDetectedOpenApps,
  useDetectedOpenApps,
} from "@/renderer/platform/open-apps";
import {
  startWorkspaceSyncStatus,
  useWorkspaceSyncStatus,
} from "@/renderer/platform/workspace-sync";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "@/renderer/shared/ui/primitives/context-menu";
import { toast } from "@/renderer/shared/ui/primitives/elements";
import { Kbd } from "@/renderer/shared/ui/primitives/kbd";

interface FileItemProps {
  cwd?: string;
  path: string;
  onCopyPath?: (path: string) => void;
}

function joinItemPath(folder: string, path: string): string {
  return `${folder.replace(/\/+$/, "")}/${path}`;
}

function cloudFolder(cwd?: string) {
  try {
    return parseCloudWorkspaceKey(cwd);
  } catch {
    return null;
  }
}

function OpenItemSubmenu({ path }: { path: string }) {
  const detected = useDetectedOpenApps();
  useEffect(() => {
    if (!getDetectedOpenApps()) void refreshDetectedOpenApps();
  }, []);
  const apps = [
    findOpenApp(detected, FINDER_APP_ID)!,
    ...detectedIdeApps(detected),
    findOpenApp(detected, TERMINAL_APP_ID)!,
  ];
  return (
    <ContextMenuSub>
      <ContextMenuSubTrigger>Open in</ContextMenuSubTrigger>
      <ContextMenuSubContent
        onKeyDown={(event) => {
          if (
            event.defaultPrevented ||
            event.repeat ||
            event.nativeEvent.isComposing ||
            event.metaKey ||
            event.ctrlKey ||
            event.altKey ||
            event.shiftKey ||
            !/^[1-9]$/.test(event.key)
          )
            return;
          const row = event.currentTarget.querySelector<HTMLElement>(
            `[data-app-shortcut="${event.key}"]`,
          );
          if (!row) return;
          event.preventDefault();
          event.stopPropagation();
          row.click();
        }}
      >
        {apps.map((app, index) => (
          <ContextMenuItem
            key={app.id}
            data-app-shortcut={index + 1}
            onSelect={() => {
              void openPathWithApp(app.id, path, "item").catch(() => {
                toast.error(`Couldn't open in ${app.name}.`);
                void refreshDetectedOpenApps();
              });
            }}
          >
            <OpenAppIcon app={app} />
            <span>{app.name}</span>
            <Kbd className="ml-auto">{index + 1}</Kbd>
          </ContextMenuItem>
        ))}
      </ContextMenuSubContent>
    </ContextMenuSub>
  );
}

// Mounted only inside the open context menu, and keyed by its exact target.
function AvailableItemSubmenu({ path }: { path: string }) {
  const [resolvedPath, setResolvedPath] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    void nativeInvoke<string | null>("resolve_open_item", { path }).then(
      (resolved) => {
        if (current) setResolvedPath(resolved);
      },
      () => {},
    );
    return () => {
      current = false;
    };
  }, [path]);
  return resolvedPath ? <OpenItemSubmenu path={resolvedPath} /> : null;
}

export function FileItemMenuItems({ cwd, path, onCopyPath }: FileItemProps) {
  const cloud = cloudFolder(cwd);
  const workspaceId = cloud?.workspaceId ?? null;
  const sync = useWorkspaceSyncStatus(workspaceId);
  useEffect(
    () => (workspaceId ? startWorkspaceSyncStatus() : undefined),
    [workspaceId],
  );
  const safeItem =
    path &&
    !path.startsWith("/") &&
    !/^[A-Za-z]:/.test(path) &&
    !path.split("/").some((part) => part === "." || part === "..");
  const replica =
    typeof sync?.folder === "string" &&
    !sync.reason?.startsWith("folder_") &&
    sync.reason !== "access_revoked"
      ? sync.folder
      : null;
  const localRoot = cloud
    ? replica &&
      (cloud.relativePath ? joinItemPath(replica, cloud.relativePath) : replica)
    : cwd;
  const localPath =
    localRoot &&
    (localRoot.startsWith("/") ||
      (!cloud && (localRoot === "~" || localRoot.startsWith("~/")))) &&
    safeItem
      ? joinItemPath(localRoot, path)
      : null;
  const copy =
    onCopyPath ??
    ((value: string) => {
      void navigator.clipboard?.writeText(value).catch(() => {});
    });
  return (
    <>
      {localPath && canOpenPathLocally(localPath) && (
        <AvailableItemSubmenu key={localPath} path={localPath} />
      )}
      {cwd && (
        <ContextMenuItem
          onSelect={() => copy(localPath ?? joinItemPath(cwd, path))}
        >
          Copy path
        </ContextMenuItem>
      )}
      <ContextMenuItem onSelect={() => copy(path)}>
        Copy relative path
      </ContextMenuItem>
    </>
  );
}

export function FileItemContextMenu({
  children,
  ...item
}: FileItemProps & { children: React.ReactElement }) {
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent aria-label="File actions">
        <FileItemMenuItems {...item} />
      </ContextMenuContent>
    </ContextMenu>
  );
}
