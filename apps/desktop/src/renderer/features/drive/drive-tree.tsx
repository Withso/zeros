import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import {
  FilePlus,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  MoreHorizontal,
  Plus,
  Search,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { FileTypeIcon } from "../agent/composer-editor/file-type-icon";
import { Button, IconButton, Input } from "../../shared/ui/primitives";
import { Surface } from "../../shared/ui/layout/surface";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../../shared/ui/primitives/dropdown-menu";
import { SIDEBAR_GROUP_HEADER_CLS } from "../../shell/sidebar-group-header";
import { SIDEBAR_ROW_ACTION_CLS } from "../../shell/sidebar-repository-header";
import { cn } from "../../shared/ui/cn";
import { toast } from "../../shared/ui/primitives/elements";
import { ItemMenu, RightClick, itemActions, DriveIcon, type DriveEntry, type Item, type Actions } from "./drive-list";
import { folderKey, moreFiles, resolveFile, useFolder, useMatches } from "./drive-data";
import { driveFileName } from "./drive-model";
import { useDriveScroll, type Selection } from "./drive-navigation";
const TREE_ROW =
  "group/tree-row relative flex h-7 w-full min-w-0 shrink-0 cursor-pointer items-center rounded-md pr-1 pl-2 text-left text-xs text-fg2 transition-none select-none hover:bg-(--surface-hover) hover:text-fg1 data-[selected]:bg-selected-bg data-[selected]:text-fg1 data-[state=open]:bg-(--surface-hover) has-[[data-state=open]]:bg-(--surface-hover) focus-visible:inset-ring focus-visible:inset-ring-accent focus-visible:outline-none";

function Hit({ text, query }: { text: string; query: string }) {
  const at = query ? text.toLowerCase().indexOf(query.toLowerCase()) : -1;
  if (at < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, at)}
      <span className="text-fg1 font-semibold">{text.slice(at, at + query.length)}</span>
      {text.slice(at + query.length)}
    </>
  );
}

export type Naming = { id: string; path: string; kind: "folder" | "file"; create?: boolean; fileId?: string };
interface TreeProps {
  entries: DriveEntry[];
  selection: Selection;
  opened: Set<string>;
  naming: Naming | null;
  query: string;
  actions: Actions;
  onToggle: (id: string, folder: string, expand: boolean) => void;
  onCreate: (kind: Naming["kind"]) => void;
  onName: (name: string | null) => Promise<void>;
  onQuery: (query: string) => void;
  onBin: () => void;
  onUpload: () => void;
}
function NameInput({ label, kind, onName }: { label: string; kind: string; onName: TreeProps["onName"] }) {
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    ref.current?.scrollIntoView({ block: "nearest" });
    ref.current?.focus();
  }, []);
  return (
    <Input
      size="compact"
      ref={ref}
      readOnly={busy}
      autoFocus
      defaultValue={label}
      aria-label="Name"
      className="ml-px min-w-0 flex-1 px-1.5"
      onFocus={(e) =>
        e.target.setSelectionRange(0, kind === "file" && label.includes(".") ? label.lastIndexOf(".") : label.length)
      }
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.nativeEvent.isComposing || busy) return;
        if (event.key === "Escape") void onName(null);
        if (event.key === "Enter") {
          event.preventDefault();
          setBusy(true);
          void onName(event.currentTarget.value).finally(() => {
            setBusy(false);
            ref.current?.focus();
          });
        }
      }}
    />
  );
}
function rowKeys(event: KeyboardEvent<HTMLDivElement>, onOpen: () => void, onRename?: () => void) {
  if (event.target !== event.currentTarget) return;
  const row = event.currentTarget,
    tree = row.closest('[role="tree"]');
  const rows = Array.from(tree?.querySelectorAll<HTMLElement>('[role="treeitem"]') ?? []);
  const index = rows.indexOf(row);
  const expanded = row.getAttribute("aria-expanded");
  switch (event.key) {
    case "ArrowUp":
      rows[index - 1]?.focus();
      break;
    case "ArrowDown":
      rows[index + 1]?.focus();
      break;
    case "ArrowRight":
      if (expanded === "false") onOpen();
      else if (expanded === "true") rows[index + 1]?.focus();
      break;
    case "ArrowLeft":
      if (expanded === "true") onOpen();
      else
        rows
          .slice(0, index)
          .reverse()
          .find((r) => Number(r.ariaLevel) < Number(row.ariaLevel))
          ?.focus();
      break;
    case "Enter":
    case " ":
      onOpen();
      break;
    case "F2":
      onRename?.();
      break;
    default:
      return;
  }
  event.preventDefault();
  event.stopPropagation();
}
function TreeRow({
  tree,
  depth,
  icon,
  label,
  id,
  path,
  expanded,
  onOpen,
  item,
  naming,
  first,
}: {
  tree: TreeProps;
  depth: number;
  icon: ReactNode;
  label: string;
  id: string;
  path: string;
  expanded?: boolean;
  onOpen: () => void;
  item?: Item;
  naming?: boolean;
  first?: boolean;
}) {
  const items = item && itemActions(item, tree.actions);
  const selected = tree.selection.id === id && (tree.selection.file?.path ?? tree.selection.folder) === path;
  const row = (
    <div
      role="treeitem"
      aria-level={depth + 1}
      aria-expanded={expanded}
      aria-selected={selected}
      tabIndex={selected || first ? 0 : -1}
      data-selected={selected ? "" : undefined}
      data-tree-row={path || id}
      className={TREE_ROW}
      onClick={naming ? undefined : onOpen}
      onKeyDown={(e) => rowKeys(e, onOpen, items?.find((i) => i.label === "Rename")?.run)}
    >
      {Array.from({ length: depth }, (_, level) => (
        <span key={level} className="flex w-4 shrink-0 justify-center self-stretch" aria-hidden>
          <span className="bg-border2 w-px" />
        </span>
      ))}
      <span className="inline-flex size-4 shrink-0 items-center justify-center" aria-hidden>
        {icon}
      </span>
      {naming ? (
        <NameInput label={label} kind={tree.naming!.kind} onName={tree.onName} />
      ) : (
        <span className="ml-2 min-w-0 flex-1 truncate">
          <Hit text={label} query={tree.query} />
        </span>
      )}
      {items && !naming ? (
        <span
          className="flex shrink-0 opacity-0 group-hover/tree-row:opacity-100 focus-within:opacity-100 has-[[data-state=open]]:opacity-100"
          onClick={(e) => e.stopPropagation()}
        >
          <ItemMenu name={label} items={items} className={SIDEBAR_ROW_ACTION_CLS} />
        </span>
      ) : null}
    </div>
  );
  return items && !naming ? <RightClick items={items}>{row}</RightClick> : row;
}
function Branch({ tree, id, folder, depth }: { tree: TreeProps; id: string; folder: string; depth: number }) {
  const { data, error, refresh } = useFolder(id, folder);
  const naming = tree.naming?.id === id ? tree.naming : null;
  const editing = (path: string) => !naming?.create && naming?.path === path;
  const create = naming?.create && naming.path === folder;
  return (
    <>
      {create ? (
        <TreeRow
          tree={tree}
          depth={depth}
          icon={naming.kind === "folder" ? <Folder size={14} /> : <FileText size={14} />}
          id={id}
          path={folder + "/"}
          label={naming.kind === "folder" ? "New folder" : "Untitled.txt"}
          naming
          onOpen={() => {}}
        />
      ) : null}
      {error ? (
        <Button variant="ghost" onClick={refresh}>
          Retry
        </Button>
      ) : null}
      {data?.folders.map(({ path }) => {
        const open = tree.opened.has(folderKey(id, path));
        return (
          <div role="group" key={path}>
            <TreeRow
              tree={tree}
              depth={depth}
              id={id}
              path={path}
              label={driveFileName(path)}
              expanded={open}
              naming={editing(path)}
              item={{ id, path }}
              icon={open ? <FolderOpen size={14} /> : <Folder size={14} />}
              onOpen={() => tree.onToggle(id, path, !open)}
            />
            {open ? <Branch tree={tree} id={id} folder={path} depth={depth + 1} /> : null}
          </div>
        );
      })}
      {data?.files.map((file) => {
        const item = { id, path: file.path, file };
        return (
          <TreeRow
            key={file.fileId}
            tree={tree}
            depth={depth}
            id={id}
            path={file.path}
            label={driveFileName(file.path)}
            item={item}
            naming={editing(file.path)}
            icon={<FileTypeIcon name={file.path} size={14} />}
            onOpen={() => tree.actions.open(item)}
          />
        );
      })}
      {data?.after ? (
        <Button
          variant="ghost"
          onClick={() => void moreFiles(id, folder).catch(() => toast.error("Couldn’t load files."))}
        >
          Show more
        </Button>
      ) : null}
    </>
  );
}
function Matches({ tree }: { tree: TreeProps }) {
  const { data, error, refresh } = useMatches(tree.query.trim());
  if (error) return <Button onClick={refresh}>Retry</Button>;
  if (!data) return null;
  if (!data.hits.length)
    return (
      <p role="status" className="text-fg3 m-0 px-2 pt-1 text-xs">
        No names match “{tree.query}”.
      </p>
    );
  return (
    <>
      {tree.entries.map((entry) => {
        const { id } = entry;
        const hits = data.hits.filter((hit) => hit.id === id);
        if (!hits.length) return null;
        return (
          <div key={id} role="group">
            <TreeRow
              first
              tree={tree}
              id={id}
              path=""
              label={entry.name}
              depth={0}
              icon={<DriveIcon entry={entry} />}
              onOpen={() => tree.actions.open({ id, path: "" })}
            />
            {hits.map(({ path, kind }) => (
              <TreeRow
                key={path}
                tree={tree}
                depth={1}
                id={id}
                path={path}
                label={path}
                icon={kind === "folder" ? <Folder size={14} /> : <FileTypeIcon name={path} size={14} />}
                onOpen={async () => {
                  if (kind === "folder") return tree.actions.open({ id, path });
                  const file = await resolveFile(id, path).catch(() => undefined);
                  if (file) tree.actions.open({ id, path, file });
                  else toast.error("Couldn’t open this file.");
                }}
              />
            ))}
          </div>
        );
      })}
      {data.more ? <span className="text-fg3 px-2 text-xs">And more…</span> : null}
    </>
  );
}
export function DriveTree(tree: TreeProps) {
  const { entries, query, onQuery, onBin, onCreate } = tree;
  const scroll = useDriveScroll("tree");
  return (
    <Surface
      as="nav"
      kind="sidebar"
      aria-label="Drives"
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
      data-drive-sidebar=""
    >
      <div className="flex shrink-0 flex-col gap-1 px-2 pt-1 pb-2">
        <div className={cn(SIDEBAR_GROUP_HEADER_CLS, "text-fg3 hover:text-fg3 pl-2 hover:bg-transparent")}>
          <h2 className="text-3xxs m-0 min-w-0 flex-1 truncate leading-4 font-medium">Drives</h2>
          <span className="flex shrink-0 items-center gap-0.5">
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="compact"
                  className="text-fg2 hover:bg-selected-bg data-[state=open]:bg-selected-bg px-1.5"
                >
                  <Plus />
                  New
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" onCloseAutoFocus={(event) => event.preventDefault()}>
                <DropdownMenuItem onSelect={() => onCreate("folder")}>
                  <FolderPlus />
                  Folder
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => onCreate("file")}>
                  <FilePlus />
                  File
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={tree.onUpload}>
                  <Upload />
                  Upload
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger asChild>
                <IconButton size="compact" className={SIDEBAR_ROW_ACTION_CLS} label="More">
                  <MoreHorizontal />
                </IconButton>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={onBin}>
                  <Trash2 />
                  Deleted files
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </span>
        </div>
        <div className="relative">
          <Search
            className="text-fg3 pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2"
            aria-hidden
          />
          <Input
            aria-label="Filter names"
            placeholder="Filter names…"
            value={query}
            onChange={(event) => onQuery(event.target.value)}
            className="pr-7 pl-7"
          />
          {query ? (
            <IconButton label="Clear" size="compact" className="absolute top-0.5 right-0.5" onClick={() => onQuery("")}>
              <X />
            </IconButton>
          ) : null}
        </div>
      </div>
      <div role="tree" aria-label="All drives" className="min-h-0 flex-1 overflow-y-auto px-2 pb-2" ref={scroll}>
        <div>
          {query.trim() ? (
            <Matches tree={tree} />
          ) : (
            entries.map((entry, i) => {
              const open = tree.opened.has(folderKey(entry.id, ""));
              return (
                <div key={entry.id} role="group">
                  <TreeRow
                    tree={tree}
                    id={entry.id}
                    path=""
                    label={entry.name}
                    depth={0}
                    expanded={open}
                    first={!i}
                    icon={<DriveIcon entry={entry} />}
                    onOpen={() => tree.onToggle(entry.id, "", !open)}
                  />
                  {open ? <Branch tree={tree} id={entry.id} folder="" depth={1} /> : null}
                </div>
              );
            })
          )}
        </div>
      </div>
    </Surface>
  );
}
