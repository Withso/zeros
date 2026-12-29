import { CircleUser, Download, Files, FolderOpen, MoreHorizontal, RotateCcw, Trash2 } from "lucide-react";

import type { DriveFile } from "../../platform/drive";
import { cn } from "../../shared/ui/cn";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "../../shared/ui/primitives/context-menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../../shared/ui/primitives/dropdown-menu";
import { IconButton } from "../../shared/ui/primitives/icon-button";
import { Tooltip } from "../../shared/ui/primitives/tooltip";
import { AgentIcon } from "../agent/agent-icon";
import { FileTypeIcon } from "../agent/composer-editor/file-type-icon";
import { formatCompactAge } from "../agent/format-age";
import { deletionTitle, driveFileFolder, driveFileName, driveSize, writerName, type DriveDeletion } from "./drive-model";

const ROW =
  "flex min-w-0 cursor-pointer items-center gap-3 rounded-md px-3 py-2 transition-colors duration-fast select-none";
/** The row's own action, over its age on hover, as an archived workspace row. */
const ROW_ACTION =
  "bg-bg2 pointer-events-none absolute inset-y-0 right-0 flex items-center rounded-r-md px-2 opacity-0 group-hover/drive-row:opacity-100 focus-within:opacity-100 has-[[data-state=open]]:opacity-100";

export function DriveWriterLabel({ who, className }: { who: string; className?: string }) {
  return (
    <span className={cn("flex min-w-0 items-center gap-1.5", className)}>
      {who === "person" ? (
        <CircleUser className="text-fg3 size-3.5 shrink-0" aria-hidden />
      ) : who === "app" ? null : (
        <AgentIcon agentId={who} iconUrl={null} size={14} className="shrink-0" />
      )}
      <span className="min-w-0 truncate">{writerName(who)}</span>
    </span>
  );
}

function RowDetails({ who, bytes, when }: { who: string; bytes?: number; when: number }) {
  return (
    <span className="text-fg2 ml-auto flex shrink-0 items-center gap-4 text-xs tabular-nums">
      <DriveWriterLabel who={who} className="w-24 @max-xl/drive:w-auto @max-xl/drive:[&>span]:sr-only" />
      <span className="w-14 text-right @max-md/drive:hidden">{bytes === undefined ? null : driveSize(bytes)}</span>
      <time dateTime={new Date(when).toISOString()} title={new Date(when).toLocaleString()} className="w-8 text-right">
        {formatCompactAge(when)}
      </time>
    </span>
  );
}

export interface DriveFileActions {
  onOpen: () => void;
  onReveal?: () => void;
  onDownload: () => void;
  onDelete: () => void;
}

export function DriveFileRow({ file, actions }: { file: DriveFile; actions: DriveFileActions }) {
  const name = driveFileName(file.path);
  const folder = driveFileFolder(file.path);
  const items = [
    ...(actions.onReveal ? [{ label: "Show in Finder", icon: FolderOpen, run: actions.onReveal }] : []),
    { label: "Download", icon: Download, run: actions.onDownload },
    { label: "Delete", icon: Trash2, run: actions.onDelete, destructive: true },
  ];
  return (
    <div className="group/drive-row relative" data-drive-file={file.fileId}>
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div
            role="button"
            tabIndex={0}
            onClick={actions.onOpen}
            onKeyDown={(event) => {
              if (event.key !== "Enter" && event.key !== " ") return;
              event.preventDefault();
              actions.onOpen();
            }}
            className={cn(ROW, "group-hover/drive-row:bg-bg2 data-[state=open]:bg-bg2")}
          >
            <FileTypeIcon name={file.path} />
            <span className="flex min-w-0 flex-col">
              <span className="flex min-w-0 items-baseline gap-3">
                <span className="text-fg1 min-w-0 truncate text-sm font-medium">{name}</span>
                {folder ? <span className="text-fg3 min-w-0 shrink-2 truncate text-xs">{folder}</span> : null}
              </span>
              {file.text ? <span className="text-fg3 min-w-0 truncate text-xs">{file.text}</span> : null}
            </span>
            <RowDetails who={file.who} bytes={file.bytes} when={file.when} />
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent>
          {items.map(({ label, icon: Icon, run, destructive }) => (
            <ContextMenuItem key={label} onSelect={run} variant={destructive ? "destructive" : undefined}>
              <Icon />
              {label}
            </ContextMenuItem>
          ))}
        </ContextMenuContent>
      </ContextMenu>
      <span className={ROW_ACTION}>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <IconButton size="compact" className="pointer-events-auto" label={`Actions for ${name}`}>
              <MoreHorizontal />
            </IconButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {items.map(({ label, icon: Icon, run, destructive }) => (
              <DropdownMenuItem key={label} onSelect={run} variant={destructive ? "destructive" : undefined}>
                <Icon />
                {label}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </span>
    </div>
  );
}

export function DriveDeletionRow({ deletion, onRestore }: {
  deletion: DriveDeletion;
  onRestore: () => void;
}) {
  const title = deletionTitle(deletion);
  const [first] = deletion.files;
  const one = deletion.count === 1;
  const folder = one ? driveFileFolder(first!.path) : "";
  return (
    <div className="group/drive-row relative" data-drive-deletion={deletion.groupId}>
      <div className={cn(ROW, "cursor-default group-hover/drive-row:bg-bg2")}>
        {one ? <FileTypeIcon name={first!.path} /> : <Files className="text-fg3 size-3.5 shrink-0" aria-hidden />}
        <span className="flex min-w-0 items-baseline gap-3">
          <span className="text-fg2 min-w-0 truncate text-sm font-medium">{title}</span>
          {folder ? <span className="text-fg3 min-w-0 shrink-2 truncate text-xs">{folder}</span> : null}
        </span>
        <RowDetails
          who={first!.who}
          bytes={one ? first!.bytes : undefined}
          when={first!.when}
        />
      </div>
      <span className={ROW_ACTION}>
        <Tooltip label="Restore">
          <IconButton size="compact" className="pointer-events-auto" label={`Restore ${title}`} onClick={onRestore}>
            <RotateCcw />
          </IconButton>
        </Tooltip>
      </span>
    </div>
  );
}
