import React, { useEffect, useMemo, useState } from "react";
import { OpenAppIcon } from "@/renderer/features/agent/open-app-icon";
import { canOpenPathLocally } from "@/renderer/platform/app";
import { isRemoteDestinationValue } from "@/renderer/state/remote-destination";
import { nativeInvoke } from "@/renderer/platform/runtime";
import { isCloudWorkspace, parseCloudWorkspaceKey } from "@/renderer/platform/bridge/cloud-workspace-key";
import {
  FINDER_APP_ID,
  TERMINAL_APP_ID,
  detectedIdeApps,
  findOpenApp,
  openItemWithApp,
  refreshDetectedOpenApps,
  useDetectedOpenApps,
  type OpenItemTarget,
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
import { openAppFailure } from "../open-app-actions";
import { Kbd } from "@/renderer/shared/ui/primitives/kbd";
import { cn } from "@/renderer/shared/ui/cn";
import { openLinkFiles } from "@/renderer/platform/link-files-signal";
import { useMyUserId } from "@/renderer/platform/team-sharing-state";
import { getCloudWorkspaceDocuments } from "@/renderer/state/cloud-workspace-catalog";
import { peekWorkspaceFileRead } from "../workspace-file-data-cache";
import { canDownloadWorkspaceFile, isFileGone, saveWorkspaceFile } from "./file-download";
import { fileLinkTargets, linkFilesRequest } from "../file-links/file-link-model";
import { availableWorkspaceSyncFolder } from "../../../../shared/workspace-sync";

interface FileItemProps {
  cwd?: string;
  path: string;
  folder?: boolean;
  /** The list this item is in shows it as deleted. */
  deleted?: boolean;
  onCopyPath?: (path: string) => void;
  itemClassName?: string;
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

function OpenItemSubmenu({ target, itemClassName, folder }: { target: OpenItemTarget; itemClassName?: string; folder?: boolean }) {
  const detected = useDetectedOpenApps();
  useEffect(() => {
    void refreshDetectedOpenApps();
  }, []);
  const apps = [
    findOpenApp(detected, FINDER_APP_ID)!,
    ...detectedIdeApps(detected),
    findOpenApp(detected, TERMINAL_APP_ID)!,
  ];
  return (
    <ContextMenuSub>
      <ContextMenuSubTrigger className={itemClassName}>Open in</ContextMenuSubTrigger>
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
            className={itemClassName}
            data-app-shortcut={index < 9 ? index + 1 : undefined}
            onSelect={() => {
              void openItemWithApp(app.id, target).catch(error => {
                openAppFailure(app, folder ? "folder" : "file", error);
              });
            }}
          >
            <OpenAppIcon app={app} />
            <span title={app.name} className="max-w-60 truncate">{app.name}</span>
            {index < 9 && <Kbd className="ml-auto">{index + 1}</Kbd>}
          </ContextMenuItem>
        ))}
      </ContextMenuSubContent>
    </ContextMenuSub>
  );
}

// Mounted only inside the open context menu, and keyed by its exact target.
function AvailableItemSubmenu({ target, itemClassName, folder }: { target: OpenItemTarget; itemClassName?: string; folder?: boolean }) {
  const [available, setAvailable] = useState<boolean | null>(null);
  useEffect(() => {
    let current = true;
    void nativeInvoke<string | null>("resolve_open_item", target).then(
      (resolved) => {
        if (current) setAvailable(!!resolved);
      },
      () => {
        if (current) setAvailable(false);
      },
    );
    return () => {
      current = false;
    };
  }, [target]);
  if (available === null) {
    return (
      <ContextMenuItem disabled aria-hidden="true" className={cn("invisible", itemClassName)}>
        Open in
      </ContextMenuItem>
    );
  }
  return available ? <OpenItemSubmenu folder={folder} target={target} itemClassName={itemClassName} /> : null;
}

export function FileItemMenuItems({ cwd, path, folder = false, deleted = false, onCopyPath, itemClassName }: FileItemProps) {
  const cloud = cloudFolder(cwd);
  const workspaceId = cloud?.workspaceId ?? null;
  const relativePath = cloud?.relativePath ?? "";
  const cloudCwd = isCloudWorkspace(cwd);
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
  const replica = availableWorkspaceSyncFolder(sync);
  const localRoot = cloudCwd
    ? replica &&
      (relativePath ? joinItemPath(replica, relativePath) : replica)
    : cwd;
  const localPath =
    localRoot &&
    (localRoot.startsWith("/") ||
      (!cloudCwd && (localRoot === "~" || localRoot.startsWith("~/")))) &&
    safeItem
    ? joinItemPath(localRoot, path)
    : null;
  const target = useMemo<OpenItemTarget | null>(() => {
    if (workspaceId) return { path, root: { kind: "cloud", workspaceId, relativePath } };
    return cwd && !cloudCwd ? { path, root: { kind: "local", folder: cwd } } : null;
  }, [workspaceId, relativePath, cwd, path, cloudCwd]);
  // Another computer's folder has only an id here, which is no path to copy.
  const copyPath = localPath ?? (!cloudCwd && cwd && !isRemoteDestinationValue(cwd) ? joinItemPath(cwd, path) : null);
  // Read once, for the moment this menu is open.
  const me = useMyUserId();
  const link = useMemo(() => {
    const docs = getCloudWorkspaceDocuments();
    const request = workspaceId && safeItem ? linkFilesRequest(docs.find((doc) => doc.id === workspaceId), relativePath, path, folder) : null;
    return request && fileLinkTargets(docs, me, request).length > 0 ? request : null;
  }, [workspaceId, relativePath, path, folder, safeItem, me]);
  // A Local file is already on this Mac. A list can name a folder by its closing slash alone.
  const download = cloudCwd && !folder && !path.endsWith("/") && canDownloadWorkspaceFile(cwd) &&
    !deleted && !isFileGone(peekWorkspaceFileRead({ cwd, path })) ? cwd : null;
  const copy =
    onCopyPath ??
    ((value: string) => {
      void navigator.clipboard?.writeText(value).catch(() => {});
    });
  return (
    <>
      {target && localPath && canOpenPathLocally(localPath) && (
        <AvailableItemSubmenu folder={folder || path.endsWith("/")} key={JSON.stringify([target, localRoot])} target={target} itemClassName={itemClassName} />
      )}
      {copyPath && (
        <ContextMenuItem
          className={itemClassName}
          onSelect={() => copy(copyPath)}
        >
          Copy path
        </ContextMenuItem>
      )}
      <ContextMenuItem className={itemClassName} onSelect={() => copy(path)}>
        Copy relative path
      </ContextMenuItem>
      {download && (
        <ContextMenuItem className={itemClassName} onSelect={() => { void saveWorkspaceFile(download, path); }}>
          Download
        </ContextMenuItem>
      )}
      {link && (
        <ContextMenuItem className={itemClassName} onSelect={() => openLinkFiles(link)}>
          Link to workspace…
        </ContextMenuItem>
      )}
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
