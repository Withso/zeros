// A drawing of the tab "Drive": our components, made-up drives, no engine.
import { useMemo, useState, type ReactNode } from "react";
import {
  Building2, ChevronRight, CircleUser, Code, Download, Eye, FilePlus, FileText, Folder, FolderOpen, FolderPlus, HardDrive, History, MoreHorizontal, Pencil, Plus, Search, Trash2, Upload, X,
} from "lucide-react";

import { AgentIcon } from "../features/agent/agent-icon";
import { FileTypeIcon } from "../features/agent/composer-editor/file-type-icon";
import { formatCompactAge } from "../features/agent/format-age";
import { BotAvatar } from "../features/bots/avatar/bot-avatar";
import { useDriveHistory, useDrivePreview } from "../features/drive/drive-data";
import { DriveHistory, DrivePreviewBody, PreviewSkeleton } from "../features/drive/drive-file-page";
import { driveSize, fileCount, writerName } from "../features/drive/drive-model";
import { RepositoryIcon } from "../features/repositories/repository-icon";
import { cn } from "../shared/ui/cn";
import { EmptyState } from "../shared/ui/layout/empty-state";
import { Surface } from "../shared/ui/layout/surface";
import { Button, IconButton, Input, Tooltip } from "../shared/ui/primitives";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "../shared/ui/primitives/context-menu";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../shared/ui/primitives/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../shared/ui/primitives/dropdown-menu";
import { toast } from "../shared/ui/primitives/elements";
import { PanelHeader } from "../shared/ui/primitives/panel-header";
import { ProgressBar } from "../shared/ui/primitives/progress-bar";
import { SegmentedControl } from "../shared/ui/primitives/segmented-control";
import { CodeEditor } from "../shell/workbench/tabs/code-editor/code-editor";
import { useFileEditorPreferences } from "../shell/workbench/tabs/code-editor/editor-preferences";
import { SIDEBAR_GROUP_HEADER_CLS } from "../shell/sidebar-group-header";
import { SIDEBAR_ROW_ACTION_CLS } from "../shell/sidebar-repository-header";
import { useChats } from "../state/store";
import type { Project } from "../state/projects-store";

export type DriveKind = "project" | "private" | "private-project" | "bot" | "organization";
export interface DriveEntry { id: string; kind: DriveKind; name: string; owner: string; files: DrawnFile[]; project?: Project }
export interface DrawnFile { path: string; bytes: number; when: number; who: string; content?: string }
/** What was deleted together. */
export interface DrawnDeletion { path: string; count: number; when: number }
export interface Place { drive: string; path: string; history?: boolean; write?: boolean }

const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const folderOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));

/** Who reads it, in a few words. */
const belongsTo = (entry: DriveEntry) => ({
  "project": `Every chat in ${entry.owner}`,
  "private": "Only your chats",
  "private-project": `Only your chats in ${entry.owner}`,
  "bot": "This Bot and its chats",
  "organization": "Every chat in the organization",
})[entry.kind];

function DriveIcon({ entry }: { entry: DriveEntry }) {
  return (
    <span className="text-fg2 inline-flex size-4 shrink-0 items-center justify-center [&_svg]:size-4" aria-hidden>
      {entry.kind === "project" && entry.project ? (
          <span className={cn("inline-flex size-4 items-center justify-center rounded-sm", entry.project.isGitRepository !== false && "bg-bg2-hover")}>
            <RepositoryIcon project={entry.project} className="size-full rounded-sm" />
          </span>
        )
        : entry.kind === "bot" ? <BotAvatar avatar={{ version: 1, type: "", color: "", shading: "" }} size={16} />
        : entry.kind === "organization" ? <Building2 strokeWidth={1.5} />
        : <CircleUser strokeWidth={1.5} />}
    </span>
  );
}

function children(entry: DriveEntry, folder: string) {
  const inside = entry.files.filter((file) => !folder || file.path.startsWith(`${folder}/`));
  const rest = (file: DrawnFile) => (folder ? file.path.slice(folder.length + 1) : file.path);
  const folders = [...new Set(inside.filter((file) => rest(file).includes("/")).map((file) => rest(file).split("/")[0]!))].sort();
  return {
    folders: folders.map((name) => {
      const path = folder ? `${folder}/${name}` : name;
      return { name, path, count: entry.files.filter((file) => file.path.startsWith(`${path}/`)).length };
    }),
    files: inside.filter((file) => !rest(file).includes("/")).sort((a, b) => a.path.localeCompare(b.path)),
  };
}

// ── The "…" menus ───────────────────────────────────────────────────

interface Actions { open: (place: Place) => void; rename: (place: Place) => void; remove: (place: Place) => void }

function itemActions(entry: DriveEntry, path: string, folder: boolean, actions: Actions) {
  const fixed = path === "MEMORY.md" || path === "AGENTS.md";
  return [
    ...(fixed ? [] : [{ label: "Rename", icon: Pencil, run: () => actions.rename({ drive: entry.id, path }) }]),
    { label: "Download", icon: Download, run: () => {} },
    ...(folder ? [] : [{ label: "History", icon: History, run: () => actions.open({ drive: entry.id, path, history: true }) }]),
    { label: "Delete", icon: Trash2, destructive: true, run: () => { actions.remove({ drive: entry.id, path }); toast(`Deleted ${nameOf(path)}`, { action: { label: "Undo", onClick: () => {} } }); } },
  ];
}

function ItemMenu({ name, items, className }: { name: string; items: ReturnType<typeof itemActions>; className?: string }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <IconButton size="compact" className={className} label={`Actions for ${name}`}><MoreHorizontal /></IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {items.map(({ label, icon: Icon, run, destructive }) => (
          <DropdownMenuItem key={label} onSelect={run} variant={destructive ? "destructive" : undefined}><Icon />{label}</DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function RightClick({ items, children: row }: { items: ReturnType<typeof itemActions>; children: ReactNode }) {
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{row}</ContextMenuTrigger>
      <ContextMenuContent>
        {items.map(({ label, icon: Icon, run, destructive }) => (
          <ContextMenuItem key={label} onSelect={run} variant={destructive ? "destructive" : undefined}><Icon />{label}</ContextMenuItem>
        ))}
      </ContextMenuContent>
    </ContextMenu>
  );
}

// ── The path on top ─────────────────────────────────────────────────

function PathHeader({ parts, children: actions }: { parts: { label: string; onOpen?: () => void }[]; children?: ReactNode }) {
  return (
    <PanelHeader as="header" size="window">
      <nav aria-label="Path" className="flex min-w-0 flex-1 items-center">
        {parts.map(({ label, onOpen }, index) => {
          const last = index === parts.length - 1;
          return (
            <span key={index} className={cn("flex min-w-0 items-center", index === 0 && "shrink-0")}>
              {index > 0 ? <ChevronRight className="text-fg3 size-3 shrink-0" aria-hidden /> : null}
              {last ? (
                <span aria-current="page" className="text-fg1 min-w-0 truncate px-2 text-xs font-medium">{label}</span>
              ) : (
                <Button variant="ghost" size="compact" className="text-fg2 min-w-0 px-2 text-xs font-normal" onClick={onOpen}>
                  <span className="min-w-0 truncate">{label}</span>
                </Button>
              )}
            </span>
          );
        })}
      </nav>
      {actions ? <div className="flex shrink-0 items-center gap-2">{actions}</div> : null}
    </PanelHeader>
  );
}

// ── 1. All drives ───────────────────────────────────────────────────

const ROW = "group/drive-row relative flex h-9 w-full min-w-0 cursor-pointer items-center gap-3 rounded-md px-3 text-left transition-colors duration-fast select-none hover:bg-bg1-hover data-[state=open]:bg-bg1-hover has-[[data-state=open]]:bg-bg1-hover focus-visible:inset-ring focus-visible:inset-ring-accent focus-visible:outline-none";

function DriveList({ entries, limit, onOpen }: { entries: DriveEntry[]; limit?: { used: number; bytes: number; label: string }; onOpen: (place: Place) => void }) {
  return (
    <div className="@container/drive min-h-0 flex-1 overflow-y-auto p-2" data-drive-list="">
      {entries.map((entry) => {
        const bytes = entry.files.reduce((sum, file) => sum + file.bytes, 0);
        const changed = Math.max(0, ...entry.files.map((file) => file.when));
        return (
          <button key={entry.id} type="button" className={ROW} data-drive-entry={entry.id} onClick={() => onOpen({ drive: entry.id, path: "" })}>
            <DriveIcon entry={entry} />
            <span className="flex min-w-0 items-baseline gap-3">
              <span className="text-fg1 min-w-0 truncate text-sm font-medium">{entry.name}</span>
              <span className="text-fg3 min-w-0 shrink-2 truncate text-xs @max-md/drive:hidden">{belongsTo(entry)}</span>
            </span>
            <span className="text-fg2 ml-auto flex shrink-0 items-center gap-4 text-xs tabular-nums">
              <span className={cn("text-right", !entry.files.length && "text-fg3")}>{entry.files.length ? fileCount(entry.files.length) : "No files"}</span>
              <span className="w-14 text-right">{entry.files.length ? driveSize(bytes) : null}</span>
              <span className="w-8 text-right">{changed ? formatCompactAge(changed) : null}</span>
            </span>
          </button>
        );
      })}
      {limit ? (
        <div className="text-fg3 flex h-9 items-center justify-end gap-3 px-3 text-xs tabular-nums" data-drive-limit="">
          <ProgressBar value={Math.max(1, (limit.used / limit.bytes) * 100)} aria-label="Storage used" className="w-24" />
          {limit.label}
        </div>
      ) : null}
    </div>
  );
}

// ── 2. The tree of all drives ───────────────────────────────────────

const TREE_ROW = "group/tree-row relative flex h-7 w-full min-w-0 shrink-0 cursor-pointer items-center rounded-md pr-1 pl-2 text-left text-xs text-fg2 transition-none select-none hover:bg-(--surface-hover) hover:text-fg1 data-[selected]:bg-selected-bg data-[selected]:text-fg1 data-[state=open]:bg-(--surface-hover) has-[[data-state=open]]:bg-(--surface-hover) focus-visible:inset-ring focus-visible:inset-ring-accent focus-visible:outline-none";

function Hit({ text, query }: { text: string; query: string }) {
  const at = query ? text.toLowerCase().indexOf(query.toLowerCase()) : -1;
  if (at < 0) return <>{text}</>;
  return <>{text.slice(0, at)}<span className="text-fg1 font-semibold">{text.slice(at, at + query.length)}</span>{text.slice(at + query.length)}</>;
}

function TreeRow({ depth, icon, label, query, selected, naming, onNamed, items, name, expanded, onOpen }: {
  depth: number; icon: ReactNode; label: string; query: string; selected?: boolean; naming?: boolean; onNamed?: (name: string) => void;
  items?: ReturnType<typeof itemActions>; name: string; expanded?: boolean; onOpen: () => void;
}) {
  const row = (
    <div role="treeitem" aria-level={depth + 1} aria-expanded={expanded} aria-selected={!!selected} tabIndex={selected ? 0 : -1}
      data-selected={selected ? "" : undefined} data-tree-row={name} className={TREE_ROW} onClick={onOpen}>
      {Array.from({ length: depth }, (_, level) => (
        <span key={level} className="flex w-4 shrink-0 justify-center self-stretch" aria-hidden><span className="bg-border2 w-px" /></span>
      ))}
      <span className="inline-flex size-4 shrink-0 items-center justify-center" aria-hidden>{icon}</span>
      {naming ? (
        <Input size="compact" autoFocus defaultValue={label} aria-label="Name" className="ml-px min-w-0 flex-1 px-1.5"
          onKeyDown={(event) => {
            if (event.key !== "Enter") return;
            // The editor takes the focus at once and would get this Enter too.
            event.preventDefault();
            onNamed?.(event.currentTarget.value);
          }}
          onFocus={(event) => event.target.setSelectionRange(0, label.includes(".") ? label.lastIndexOf(".") : label.length)} />
      ) : (
        <span className="ml-2 min-w-0 flex-1 truncate"><Hit text={label} query={query} /></span>
      )}
      {items && !naming ? (
        <span className="flex shrink-0 opacity-0 group-hover/tree-row:opacity-100 focus-within:opacity-100 has-[[data-state=open]]:opacity-100" onClick={(event) => event.stopPropagation()}>
          <ItemMenu name={label} items={items} className={SIDEBAR_ROW_ACTION_CLS} />
        </span>
      ) : null}
    </div>
  );
  return items && !naming ? <RightClick items={items}>{row}</RightClick> : row;
}

function DriveColumn({ entries, place, query, naming, creating, opened, onNamed, onQuery, onOpen, onRemove, onToggle, onRename, onCreate, onBin }: {
  entries: DriveEntry[]; place: Place; query: string; naming: Place | null; creating: "folder" | "file" | null; opened: ReadonlySet<string>; onNamed: (path: string) => void;
  onQuery: (query: string) => void; onOpen: (place: Place) => void; onRemove: (place: Place) => void; onToggle: (key: string) => void; onRename: (place: Place) => void;
  onCreate: (kind: "folder" | "file") => void; onBin: () => void;
}) {
  const actions = { open: onOpen, rename: onRename, remove: onRemove };
  const filtered = useMemo(() => !query ? entries : entries.flatMap((entry) => {
    const files = entry.files.filter((file) => file.path.toLowerCase().includes(query.toLowerCase()));
    return files.length ? [{ ...entry, files }] : [];
  }), [entries, query]);
  const branch = (entry: DriveEntry, folder: string, depth: number): ReactNode => {
    const inside = children(entry, folder);
    return (
      <>
        {inside.folders.map(({ name, path }) => {
          const key = `${entry.id}:${path}`;
          const open = !!query || opened.has(key);
          return (
            <div key={path} role="group">
              <TreeRow depth={depth} name={path} label={name} query={query} expanded={open} selected={place.drive === entry.id && place.path === path}
                naming={naming?.drive === entry.id && naming.path === path} items={itemActions(entry, path, true, actions)}
                icon={open ? <FolderOpen className="size-3.5" /> : <Folder className="size-3.5" />}
                onOpen={() => { onToggle(key); onOpen({ drive: entry.id, path }); }} />
              {open && creating && place.drive === entry.id && place.path === path ? (
                <TreeRow depth={depth + 1} name="new" label={creating === "folder" ? "New folder" : "New file.md"} query="" naming onOpen={() => {}} onNamed={(name) => onNamed(`${path}/${name}`)}
                  icon={creating === "folder" ? <Folder className="size-3.5" /> : <FileText className="size-3.5" />} />
              ) : null}
              {open ? branch(entry, path, depth + 1) : null}
            </div>
          );
        })}
        {inside.files.map((file) => (
          <TreeRow key={file.path} depth={depth} name={file.path} label={nameOf(file.path)} query={query}
            selected={place.drive === entry.id && place.path === file.path} naming={naming?.drive === entry.id && naming.path === file.path}
            items={itemActions(entry, file.path, false, actions)} icon={<FileTypeIcon name={file.path} size={14} />}
            onOpen={() => onOpen({ drive: entry.id, path: file.path })} />
        ))}
      </>
    );
  };
  return (
    <Surface as="nav" kind="sidebar" aria-label="Drives" className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden" data-drive-sidebar="">
      <div className="flex shrink-0 flex-col gap-1 px-2 pt-1 pb-2">
        <div className={cn(SIDEBAR_GROUP_HEADER_CLS, "text-fg3 hover:text-fg3 pl-2 hover:bg-transparent")}>
          <h2 className="text-3xxs m-0 min-w-0 flex-1 truncate leading-4 font-medium">Drives</h2>
          <span className="flex shrink-0 items-center gap-0.5">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="compact" className="text-fg2 hover:bg-selected-bg data-[state=open]:bg-selected-bg px-1.5"><Plus />New</Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" onCloseAutoFocus={(event) => event.preventDefault()}>
                <DropdownMenuItem onSelect={() => onCreate("folder")}><FolderPlus />Folder</DropdownMenuItem>
                <DropdownMenuItem onSelect={() => onCreate("file")}><FilePlus />File</DropdownMenuItem>
                <DropdownMenuItem><Upload />Upload</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <IconButton size="compact" className={SIDEBAR_ROW_ACTION_CLS} label="More"><MoreHorizontal /></IconButton>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={onBin}><Trash2 />Deleted files</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </span>
        </div>
        <div className="relative">
          <Search className="text-fg3 pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2" aria-hidden />
          <Input aria-label="Filter names" placeholder="Filter names…" value={query} onChange={(event) => onQuery(event.target.value)} className="pr-7 pl-7" />
          {query ? <IconButton label="Clear" size="compact" className="absolute top-0.5 right-0.5" onClick={() => onQuery("")}><X /></IconButton> : null}
        </div>
      </div>
      <div role="tree" aria-label="All drives" className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {filtered.map((entry) => {
          const open = !!query || opened.has(entry.id);
          return (
            <div key={entry.id} role="group">
              <TreeRow depth={0} name={entry.id} label={entry.name} query={query} expanded={open} selected={place.drive === entry.id && !place.path}
                icon={<DriveIcon entry={entry} />} onOpen={() => { onToggle(entry.id); onOpen({ drive: entry.id, path: "" }); }} />
              {open ? branch(entry, "", 1) : null}
            </div>
          );
        })}
        {query && !filtered.length ? <p role="status" className="text-fg3 m-0 px-2 pt-1 text-xs">No names match “{query}”.</p> : null}
      </div>
    </Surface>
  );
}

// ── What is in the chosen folder ────────────────────────────────────

function DriveFolder({ entry, folder, onOpen, onRemove, onRename }: { entry: DriveEntry; folder: string } & { onOpen: (place: Place) => void; onRemove: (place: Place) => void; onRename: (place: Place) => void }) {
  const inside = children(entry, folder);
  const row = (path: string, name: string, icon: ReactNode, detail: string, isFolder: boolean) => {
    const items = itemActions(entry, path, isFolder, { open: onOpen, rename: onRename, remove: onRemove });
    return (
      <RightClick key={path} items={items}>
        <div role="button" tabIndex={0} className={ROW} data-drive-item={path} onClick={() => onOpen({ drive: entry.id, path })}>
          {icon}
          <span className="text-fg1 min-w-0 truncate text-sm">{name}</span>
          <span className="text-fg2 relative ml-auto flex shrink-0 items-center justify-end text-xs tabular-nums">
            <span className="group-hover/drive-row:opacity-0 group-has-[[data-state=open]]/drive-row:opacity-0">{detail}</span>
            <span className="absolute -right-1 flex opacity-0 group-hover/drive-row:opacity-100 focus-within:opacity-100 has-[[data-state=open]]:opacity-100" onClick={(event) => event.stopPropagation()}>
              <ItemMenu name={name} items={items} />
            </span>
          </span>
        </div>
      </RightClick>
    );
  };
  if (!inside.folders.length && !inside.files.length) return (
    <div className="flex flex-1 items-center justify-center pb-12">
      <EmptyState icon={HardDrive} title="No files yet" action={<Button variant="secondary"><Upload />Upload</Button>}>
        {`Files here are for ${belongsTo(entry).replace("Every", "every").replace("Only", "only")}.`}
      </EmptyState>
    </div>
  );
  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-2" data-drive-folder="">
      {inside.folders.map(({ name, path, count }) => row(path, name, <Folder className="text-fg2 size-3.5 shrink-0" aria-hidden />, fileCount(count), true))}
      {inside.files.map((file) => row(file.path, nameOf(file.path), <FileTypeIcon name={file.path} size={14} />, driveSize(file.bytes), false))}
    </div>
  );
}

// ── A file ──────────────────────────────────────────────────────────

function DriveFile({ entry, file, parts, history: showHistory, write, onOpen, onRemove, onRename }: {
  entry: DriveEntry; file: DrawnFile; parts: { label: string; onOpen?: () => void }[]; history: boolean; write?: boolean; onOpen: (place: Place) => void; onRemove: (place: Place) => void; onRename: (place: Place) => void;
}) {
  const reference = { fileId: `file:${file.path}`, versionId: `version:${file.path}`, path: file.path };
  const history = useDriveHistory(reference);
  const chats = useChats();
  const versions = history.data?.versions ?? [];
  const [picked, setPicked] = useState<string | null>(null);
  const index = showHistory ? Math.max(0, versions.findIndex((version) => version.versionId === picked)) : 0;
  const version = versions[index];
  const preview = useDrivePreview(version?.versionId ?? reference.versionId);
  const [media, setMedia] = useState<HTMLElement | null>(null);
  const markdown = /\.(md|mdx|markdown)$/i.test(file.path);
  const older = showHistory && index > 0;
  const content = file.content ?? (preview.data?.kind === "text" ? preview.data.content ?? "" : null);
  const [writing, setWriting] = useState(!!write);
  const [draft, setDraft] = useState<string | null>(null);
  const editor = useFileEditorPreferences();
  const editing = !older && content !== null && (writing || !markdown);
  return (
    <>
      <PathHeader parts={parts}>
        <span ref={setMedia} className="contents" />
        {older ? (
          <>
            <SegmentedControl aria-label="Show" value="file" onValueChange={() => {}} options={[{ value: "file", label: "File" }, { value: "changes", label: "Changes" }]} />
            <Button size="compact">Restore</Button>
          </>
        ) : (
          <span className="text-fg3 flex items-center gap-1.5 text-xs tabular-nums @max-lg/drive-file:hidden">
            {draft !== null || file.who === "person" ? null : <AgentIcon agentId={file.who} iconUrl={null} size={14} />}
            {draft !== null ? "You · now" : `${writerName(file.who)} · ${formatCompactAge(file.when)}`}
          </span>
        )}
        {markdown && content !== null && !older ? (
          <Tooltip label={writing ? "Show preview" : "Show code"}>
            <IconButton label={writing ? "Show preview" : "Show code"} onClick={() => setWriting(!writing)}>{writing ? <Eye /> : <Code />}</IconButton>
          </Tooltip>
        ) : null}
        <ItemMenu name={nameOf(file.path)} items={itemActions(entry, file.path, false, { open: onOpen, rename: onRename, remove: onRemove })} />
      </PathHeader>
      <div className="flex min-h-0 flex-1">
        <div className="min-h-0 min-w-0 flex-1 overflow-y-auto">
          {editing ? (
            <CodeEditor value={draft ?? content} filePath={file.path} onChange={setDraft} lineNumbers={editor.lineNumbers} lineWrapping={editor.wordWrap}
              keybindings={editor.keybindings} ariaLabel={`Editor for ${nameOf(file.path)}`} onCreateView={(view) => { if (write) view.focus(); }} />
          ) : preview.data ? <DrivePreviewBody key={preview.data.versionId} preview={preview.data} active actions={media} /> : <PreviewSkeleton />}
        </div>
        {showHistory ? (
          <DriveHistory listRef={null} fileId={reference.fileId} versions={versions} more={false} failed={false} onRetry={() => {}}
            shown={version?.versionId ?? ""} titles={new Map(chats.map((chat) => [chat.id, chat.title]))} onPick={setPicked} onRestore={() => {}}
            onClose={() => onOpen({ drive: entry.id, path: file.path })} />
        ) : null}
      </div>
    </>
  );
}

// ── The bin ─────────────────────────────────────────────────────────

function DriveBin({ entry, deletions, onClose }: { entry: DriveEntry; deletions: DrawnDeletion[]; onClose: () => void }) {
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent dismissable>
        <DialogHeader>
          <DialogTitle>Deleted files</DialogTitle>
          <DialogDescription>{entry.name} keeps them for 30 days.</DialogDescription>
        </DialogHeader>
        <DialogBody>
          <div className="-mx-2 flex flex-col">
            {deletions.map(({ path, count, when }) => (
              <div key={path} className="flex h-9 min-w-0 items-center gap-3 px-2">
                {count > 1 ? <Folder className="text-fg2 size-3.5 shrink-0" aria-hidden /> : <FileTypeIcon name={path} size={14} />}
                <span className="flex min-w-0 items-baseline gap-3">
                  <span className="text-fg1 min-w-0 truncate text-xs">{nameOf(path)}</span>
                  <span className="text-fg3 min-w-0 shrink-2 truncate text-xs">{count > 1 ? fileCount(count) : folderOf(path)}</span>
                </span>
                <span className="text-fg3 ml-auto shrink-0 text-xs tabular-nums">{formatCompactAge(when)}</span>
                <Button variant="secondary" size="compact">Restore</Button>
              </div>
            ))}
          </div>
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}

// ── The page ────────────────────────────────────────────────────────

export interface DriveDrawing { entries: DriveEntry[]; bin: DrawnDeletion[]; limit?: { used: number; bytes: number; label: string }; note?: string; place?: Place; query?: string; opened?: string[] }

export function useDriveDrawing(drawn: DriveDrawing): { column: ReactNode; page: ReactNode } {
  const [gone, setGone] = useState<readonly Place[]>([]);
  const remove = (item: Place) => setGone((now) => [...now, item]);
  const [added, setAdded] = useState<readonly (Place & { file: DrawnFile })[]>([]);
  const entries = drawn.entries.map((entry) => ({ ...entry, files: [...entry.files, ...added.filter((item) => item.drive === entry.id).map((item) => item.file)].filter((file) =>
    !gone.some((item) => item.drive === entry.id && (file.path === item.path || file.path.startsWith(`${item.path}/`)))) }));
  const [place, setPlace] = useState<Place | null>(drawn.place ?? null);
  const [query, setQuery] = useState(drawn.query ?? "");
  const [naming, setNaming] = useState<Place | null>(null);
  const [creating, setCreating] = useState<"folder" | "file" | null>(null);
  const [bin, setBin] = useState(false);
  const [opened, setOpened] = useState<ReadonlySet<string>>(() => new Set(drawn.opened ?? []));
  const open = (next: Place | null) => {
    setPlace(next); setNaming(null); setCreating(null);
    if (!next) return;
    const parents = [next.drive, ...folderOf(next.path).split("/").filter(Boolean).map((_, index, all) => `${next.drive}:${all.slice(0, index + 1).join("/")}`)];
    setOpened((now) => new Set([...now, ...parents]));
  };
  const named = (path: string) => {
    if (!place) return;
    setAdded((now) => [...now, { drive: place.drive, path, file: { path, bytes: 0, when: Date.now(), who: "person", content: "" } }]);
    open({ drive: place.drive, path, write: true });
  };
  const toggle = (key: string) => setOpened((now) => {
    const next = new Set(now);
    const here = place && key === (place.path ? `${place.drive}:${place.path}` : place.drive);
    if (next.has(key) && here) next.delete(key); else next.add(key);
    return next;
  });
  const entry = place ? entries.find((candidate) => candidate.id === place.drive) : undefined;
  if (!place || !entry) return {
    column: null,
    page: (
      <div className="bg-bg1 flex min-h-0 min-w-0 flex-1 flex-col">
        <PathHeader parts={[{ label: "Drive" }]} />
        {drawn.note ? <div className="flex flex-1 items-center justify-center pb-12"><EmptyState icon={HardDrive}>{drawn.note}</EmptyState></div>
          : entries.length ? <DriveList entries={entries} limit={drawn.limit} onOpen={open} />
          : <div className="flex flex-1 items-center justify-center pb-12"><EmptyState icon={HardDrive} title="No drives yet" action={<Button variant="secondary"><Plus />Add project</Button>}>Every project gets its own drive.</EmptyState></div>}
      </div>
    ),
  };
  const file = entry.files.find((candidate) => candidate.path === place.path);
  const steps = place.path.split("/").filter(Boolean);
  const parts = [
    { label: "Drive", onOpen: () => open(null) },
    { label: entry.name, onOpen: () => open({ drive: entry.id, path: "" }) },
    ...steps.map((label, index) => ({ label, onOpen: () => open({ drive: entry.id, path: steps.slice(0, index + 1).join("/") }) })),
  ];
  return {
    column: (
      <DriveColumn entries={entries} place={place} query={query} naming={naming} creating={creating} opened={opened} onNamed={named} onQuery={setQuery} onOpen={open} onRemove={remove} onToggle={toggle}
        onRename={(target) => { open(target.path === place.path ? target : { drive: target.drive, path: folderOf(target.path) }); setNaming(target); }} onCreate={(kind) => window.setTimeout(() => setCreating(kind), 250)} onBin={() => setBin(true)} />
    ),
    page: (
      <div className="bg-bg1 @container/drive-file flex min-h-0 min-w-0 flex-1 flex-col">
        {file ? <DriveFile key={file.path} entry={entry} file={file} parts={parts} history={!!place.history} write={place.write} onOpen={open} onRemove={remove} onRename={setNaming} /> : (
          <>
            <PathHeader parts={parts} />
            <DriveFolder entry={entry} folder={place.path} onOpen={open} onRemove={remove} onRename={setNaming} />
          </>
        )}
        {bin ? <DriveBin entry={entry} deletions={drawn.bin} onClose={() => setBin(false)} /> : null}
      </div>
    ),
  };
}
