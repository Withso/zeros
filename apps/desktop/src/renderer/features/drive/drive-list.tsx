import { useState, type ReactNode } from "react";
import {
  Building2,
  ChevronRight,
  CircleUser,
  Download,
  Folder,
  History,
  MoreHorizontal,
  Pencil,
  Trash2,
} from "lucide-react";
import { drive, type DriveEntry as Entry, type DriveFile } from "../../platform/drive";
import { Button, IconButton, ListRow } from "../../shared/ui/primitives";
import { warmFolder } from "./drive-data";
import { useDriveScroll } from "./drive-navigation";
import { formatCompactAge } from "../agent/format-age";
import { driveFileName, driveSize, fileCount } from "./drive-model";
import { OfflineMark } from "./drive-cloud-state";
import { BotAvatar } from "../bots/avatar/bot-avatar";
import { RepositoryIcon } from "../repositories/repository-icon";
import { cn } from "../../shared/ui/cn";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../../shared/ui/primitives/dropdown-menu";
import { MessageRow } from "../../shared/ui/primitives/message-row";
import { toast } from "../../shared/ui/primitives/elements";
import { PanelHeader } from "../../shared/ui/primitives/panel-header";
import { ProgressBar } from "../../shared/ui/primitives/progress-bar";
import type { Project } from "../../state/projects-store";

export type DriveEntry = Entry & { project?: Project };
export interface Item {
  id: string;
  path: string;
  file?: DriveFile;
}
export interface Actions {
  open: (item: Item, history?: boolean) => void;
  rename: (item: Item) => void;
  remove: (item: Item) => void;
  download: (item: Item) => void;
}

/** Where it lies, as soon as the list has a drive of an organization. */
const liesIn = (entry: DriveEntry) =>
  entry.organization
    ? entry.kind === "project"
      ? `Shared in ${entry.organization}`
      : `Only you, in ${entry.organization}`
    : "Only on this Mac";

/** Who reads it, in a few words. */
export const belongsTo = (entry: DriveEntry) =>
  ({
    project: `Every chat in ${entry.owner}`,
    private: "Only your chats",
    "project-private": `Only your chats in ${entry.owner}`,
    bot: "This Bot and its chats",
    organization: "Every chat in the organization",
  })[entry.kind];

export function DriveIcon({ entry }: { entry: DriveEntry }) {
  return (
    <span className="text-fg2 inline-flex size-4 shrink-0 items-center justify-center [&_svg]:size-4" aria-hidden>
      {entry.kind === "project" && entry.project ? (
        <span
          className={cn(
            "inline-flex size-4 items-center justify-center rounded-sm",
            entry.project.isGitRepository !== false && "bg-bg2-hover",
          )}
        >
          <RepositoryIcon project={entry.project} className="size-full rounded-sm" />
        </span>
      ) : entry.kind === "bot" ? (
        <BotAvatar avatar={{ version: 1, type: "", color: "", shading: "" }} size={16} />
      ) : entry.kind === "organization" ? (
        <Building2 strokeWidth={1.5} />
      ) : entry.kind === "project" ? (
        <Folder strokeWidth={1.5} />
      ) : (
        <CircleUser strokeWidth={1.5} />
      )}
    </span>
  );
}

/** Over what was there before this Mac's drive was shared. */
export function HereHeading() {
  return <h3 className="text-fg3 text-3xxs m-0 flex h-7 items-center px-2 font-medium">Only on this Mac</h3>;
}
export async function download(request: ReturnType<typeof drive.export | typeof drive.downloadFolder>) {
  const result = await request;
  if (!result.available) toast.error("Couldn’t download", { description: result.message });
  else if (result.saved) toast("Downloaded " + driveFileName(result.saved));
}
export function itemActions(item: Item, actions: Actions) {
  const fixed = item.file && /^(memory|agents)\.md$/i.test(item.path);
  return [
    ...(fixed ? [] : [{ label: "Rename", icon: Pencil, run: () => actions.rename(item) }]),
    { label: "Download", icon: Download, run: () => actions.download(item) },
    ...(item.file ? [{ label: "History", icon: History, run: () => actions.open(item, true) }] : []),
    { label: "Delete", icon: Trash2, destructive: true, run: () => actions.remove(item) },
  ];
}
export function ItemMenu({
  name,
  items,
  className,
}: {
  name: string;
  items: ReturnType<typeof itemActions>;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  if (!open)
    return (
      <IconButton
        size="compact"
        className={className}
        label={`Actions for ${name}`}
        aria-haspopup="menu"
        onClick={() => setOpen(true)}
      >
        <MoreHorizontal />
      </IconButton>
    );
  return (
    <DropdownMenu modal={false} open onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <IconButton size="compact" className={className} label={`Actions for ${name}`}>
          <MoreHorizontal />
        </IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" onCloseAutoFocus={(event) => event.preventDefault()}>
        {items.map(({ label, icon: Icon, run, destructive }) => (
          <DropdownMenuItem key={label} onSelect={run} variant={destructive ? "destructive" : undefined}>
            <Icon />
            {label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

// ── The path on top ─────────────────────────────────────────────────

export function RetryRow({ children, retry }: { children: string; retry: () => void }) {
  return (
    <MessageRow
      tone="error"
      role="alert"
      actions={
        <Button variant="ghost" size="compact" onClick={retry}>
          Retry
        </Button>
      }
    >
      {children}
    </MessageRow>
  );
}

export function PathHeader({
  parts,
  file = false,
  children: actions,
}: {
  parts: { label: string; onOpen?: () => void }[];
  file?: boolean;
  children?: ReactNode;
}) {
  const lastFolder = parts.length - (file ? 2 : 1);
  return (
    <PanelHeader as="header" size="window">
      <nav aria-label="Path" className="flex min-w-0 flex-1 items-center">
        {parts.map(({ label, onOpen }, index) => {
          const last = index === parts.length - 1;
          return (
            <span
              key={index}
              className={cn(
                "flex min-w-0 items-center",
                index === 0 && "shrink-0",
                index > 1 && index < lastFolder && "@max-lg/drive-file:hidden",
              )}
            >
              {index === lastFolder && lastFolder > 2 ? (
                <span className="text-fg3 flex shrink-0 items-center gap-2 pr-2 text-xs @lg/drive-file:hidden">
                  <ChevronRight className="size-3" aria-hidden />…
                </span>
              ) : null}
              {index > 0 ? <ChevronRight className="text-fg3 size-3 shrink-0" aria-hidden /> : null}
              {last ? (
                <span aria-current="page" className="text-fg1 min-w-0 truncate px-2 text-xs font-medium">
                  {label}
                </span>
              ) : (
                <Button
                  variant="ghost"
                  size="compact"
                  className="text-fg2 min-w-0 px-2 text-xs font-normal"
                  onClick={onOpen}
                >
                  <span className="min-w-0 truncate">{label}</span>
                </Button>
              )}
            </span>
          );
        })}
      </nav>
      <div className="flex shrink-0 items-center gap-2 empty:hidden">
        <OfflineMark short={file} />
        {actions}
      </div>
    </PanelHeader>
  );
}

// ── 1. All drives ───────────────────────────────────────────────────

export const ROW =
  "group/drive-row relative flex h-9 w-full min-w-0 cursor-pointer items-center gap-3 rounded-md px-3 text-left transition-colors duration-fast select-none hover:bg-bg1-hover data-[state=open]:bg-bg1-hover has-[[data-state=open]]:bg-bg1-hover focus-visible:inset-ring focus-visible:inset-ring-accent focus-visible:outline-none";

export function DriveList({ entries, onOpen }: { entries: DriveEntry[]; onOpen: (item: Item) => void }) {
  const scroll = useDriveScroll("list");
  const capacity = entries.find((e) => e.limit)?.limit;
  const shared = entries.some((e) => e.organization);
  const used = entries.reduce((sum, entry) => sum + (entry.limit ? entry.bytes : 0), 0);
  return (
    <div className="@container/drive min-h-0 flex-1 overflow-y-auto p-2" data-drive-list="" ref={scroll}>
      <div>
        {entries.map((entry) => {
          const bytes = entry.bytes;
          const changed = entry.files ? entry.changed : null;
          return (
            <ListRow
              variant="panel"
              key={entry.id}
              onPointerEnter={() => warmFolder(entry.id, "")}
              onFocus={() => warmFolder(entry.id, "")}
              className={ROW}
              data-drive-entry={entry.id}
              onClick={() => onOpen({ id: entry.id, path: "" })}
            >
              <DriveIcon entry={entry} />
              <span className="flex min-w-0 items-baseline gap-3">
                <span className="text-fg1 min-w-0 truncate text-sm font-medium">{entry.name}</span>
                <span className="text-fg3 min-w-0 shrink-2 truncate text-xs @max-md/drive:hidden">
                  {shared ? liesIn(entry) : belongsTo(entry)}
                </span>
              </span>
              <span className="text-fg2 ml-auto flex shrink-0 items-center gap-4 text-xs tabular-nums">
                <span className={cn("text-right", !entry.files && "text-fg3")}>
                  {entry.files ? fileCount(entry.files) : "No files"}
                </span>
                <span className="w-14 text-right">{entry.files ? driveSize(bytes) : null}</span>
                <span className="w-8 text-right">{changed ? formatCompactAge(changed) : null}</span>
              </span>
            </ListRow>
          );
        })}
      </div>
      {capacity ? (
        <div className="text-fg3 flex h-9 items-center justify-end gap-3 px-3 text-xs tabular-nums" data-drive-limit="">
          <ProgressBar
            value={Math.max(1, (used / capacity) * 100)}
            tone={used >= capacity ? "over" : "default"}
            aria-label="Storage used"
            className="w-24"
          />
          {driveSize(used)} of {driveSize(capacity)}
        </div>
      ) : null}
    </div>
  );
}
