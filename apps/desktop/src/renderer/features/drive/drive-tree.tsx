import {
  useEffect,
  useRef,
  useState,
  memo,
  useReducer,
  useLayoutEffect,
  type MutableRefObject,
  type RefObject,
} from "react";
import {
  Building2,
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
import { RetryRow, ItemMenu, itemActions, DriveIcon, type DriveEntry, type Item, type Actions } from "./drive-list";
import { DriveRows, type ListItem } from "./drive-rows";
import { peekFolder, retryFolder, folderKey, moreFiles, resolveFile, useFolder, useMatches } from "./drive-data";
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
  /** Asks again after "Keep separate". */
  share?: { label: string; run: () => void };
  /** The chosen drive is gone: nothing can be added. */
  closed?: boolean;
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
      onBlur={() => {
        if (!busy) void onName(null);
      }}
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
// Subscribe once per expanded branch, independently of which rows are on screen.
function Branch({ id, path, update }: { id: string; path: string; update: () => void }) {
  const { data, error } = useFolder(id, path);
  useLayoutEffect(update, [data, error, update]);
  return null;
}

interface Node extends ListItem {
  depth: number;
  label: string;
  position: number;
  siblings: number;
  entry?: DriveEntry;
  expanded?: boolean;
  kind?: Naming["kind"];
  /** Another drive has the same name. */
  twin?: boolean;
}

function outline(tree: TreeProps, matches: ReturnType<typeof useMatches>["data"]) {
  const rows: Node[] = [];
  const branches: Item[] = [];
  const filter = !!tree.query.trim();
  const children = new Map<string, Map<string, Naming["kind"]>>();
  for (const hit of matches?.hits ?? []) {
    let path = "";
    for (const part of hit.path.split("/")) {
      const key = folderKey(hit.id, path);
      const group = children.get(key) ?? new Map();
      path = path ? path + "/" + part : part;
      group.set(path, path === hit.path ? hit.kind : "folder");
      children.set(key, group);
    }
  }
  function visit(id: string, folder: string, depth: number) {
    const key = folderKey(id, folder);
    const found = children.get(key);
    const { data, error } = peekFolder(key);
    const naming = tree.naming?.id === id ? tree.naming : null;
    const create = naming?.create && naming.path === folder;
    const count = filter
      ? (found?.size ?? 0)
      : (data?.folders.length ?? 0) + (data?.files.length ?? 0) + Number(!!create);
    let position = 0;
    function add(path: string, kind: Naming["kind"], file?: Item["file"]) {
      const key = folderKey(id, path);
      const expanded = kind === "folder" ? (filter ? children.has(key) : tree.opened.has(key)) : undefined;
      rows.push({
        id,
        path,
        key,
        file,
        depth,
        kind,
        expanded,
        label: driveFileName(path),
        position: ++position,
        siblings: count,
        naming: !naming?.create && naming?.path === path,
      });
      if (expanded) visit(id, path, depth + 1);
    }
    if (filter) {
      found?.forEach((kind, path) => add(path, kind));
      return;
    }
    branches.push({ id, path: folder });
    if (create)
      rows.push({
        id,
        path: folder + "/",
        key: key + "new",
        depth,
        kind: naming.kind,
        naming: true,
        label: naming.kind === "folder" ? "New folder" : "Untitled.md",
        position: ++position,
        siblings: count,
      });
    data?.folders.forEach(({ path }) => add(path, "folder"));
    data?.files.forEach((file) => add(file.path, "file", file));
    const { selection } = tree;
    const onRight = !selection.file && selection.id === id && selection.folder === folder;
    const failed = error && !data && !onRight;
    if (failed || data?.after)
      rows.push({
        id,
        path: folder,
        key: key + "more",
        depth,
        label: failed ? "Retry" : "Show more",
        position: 0,
        siblings: 0,
        command: failed
          ? () => retryFolder(key)
          : () => void moreFiles(id, folder).catch(() => toast.error("Couldn’t load files.")),
      });
  }
  const roots = tree.entries.filter((entry) => !filter || children.has(folderKey(entry.id, "")));
  roots.forEach((entry, i) => {
    const id = entry.id,
      key = folderKey(id, "");
    const expanded = filter || tree.opened.has(key);
    rows.push({
      id,
      key,
      path: "",
      entry,
      label: entry.name,
      depth: 0,
      expanded,
      position: i + 1,
      siblings: roots.length,
      twin: roots.some((other) => other !== entry && other.name === entry.name),
    });
    if (expanded) visit(id, "", 1);
  });
  return { rows, branches };
}

function Guides({ depth }: { depth: number }) {
  return Array.from({ length: depth }, (_, level) => (
    <span key={level} className="flex w-4 shrink-0 justify-center self-stretch" aria-hidden>
      <span className="bg-border2 w-px" />
    </span>
  ));
}

const TreeRow = memo(function TreeRow({
  id,
  path,
  file,
  entry,
  kind,
  depth,
  label,
  position,
  siblings,
  expanded,
  naming,
  selected,
  first,
  query,
  tree,
  twin,
}: Omit<Node, "key"> & {
  selected: boolean;
  first: boolean;
  query: string;
  tree: MutableRefObject<TreeProps>;
}) {
  const item = { id, path, file };
  const actions = tree.current.actions;
  const items = path && !query && !naming ? itemActions(item, actions) : undefined;
  const open = async () => {
    if (naming) return;
    if (!query && expanded !== undefined) return tree.current.onToggle(id, path, !expanded);
    if (query && kind === "file") {
      const match = await resolveFile(id, path).catch(() => undefined);
      if (tree.current.query.trim() !== query) return;
      if (!match) return toast.error("Couldn’t open this file.");
      item.file = match;
    }
    actions.open(item);
  };
  return (
    <div
      role="treeitem"
      aria-level={depth + 1}
      aria-expanded={expanded}
      aria-selected={selected}
      aria-posinset={position}
      aria-setsize={siblings}
      tabIndex={selected || first ? 0 : -1}
      data-selected={selected ? "" : undefined}
      data-tree-row={path || id}
      className={TREE_ROW}
      onClick={open}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === "F2") items?.find((i) => i.label === "Rename")?.run();
        else if (
          event.key === "Enter" ||
          event.key === " " ||
          (!query && ((event.key === "ArrowRight" && expanded === false) || (event.key === "ArrowLeft" && expanded)))
        )
          void open();
        else return;
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      <Guides depth={depth} />
      <span className="inline-flex size-4 shrink-0 items-center justify-center" aria-hidden>
        {entry ? (
          <DriveIcon entry={entry} />
        ) : kind === "folder" ? (
          expanded ? (
            <FolderOpen size={14} />
          ) : (
            <Folder size={14} />
          )
        ) : naming && !file ? (
          <FileText size={14} />
        ) : (
          <FileTypeIcon name={path} size={14} />
        )}
      </span>
      {naming ? (
        <NameInput label={label} kind={kind!} onName={(name) => tree.current.onName(name)} />
      ) : (
        <span className="ml-2 min-w-0 flex-1 truncate">
          <Hit text={label} query={query} />
          {twin ? <span className="text-fg3 ml-2">{entry?.organization ?? "This Mac"}</span> : null}
        </span>
      )}
      {items ? (
        <span
          className="flex shrink-0 opacity-0 group-hover/tree-row:opacity-100 focus-within:opacity-100 has-[[data-state=open]]:opacity-100"
          onClick={(e) => e.stopPropagation()}
        >
          <ItemMenu name={label} items={items} className={SIDEBAR_ROW_ACTION_CLS} />
        </span>
      ) : null}
    </div>
  );
});
function Outline({ tree, scroll }: { tree: TreeProps; scroll: RefObject<HTMLDivElement> }) {
  const query = tree.query.trim();
  const { data, error, refresh } = useMatches(query);
  const [, update] = useReducer((n) => n + 1, 0);
  const latest = useRef(tree);
  latest.current = tree;
  if (error && !data) return <RetryRow retry={refresh}>Couldn’t load names.</RetryRow>;
  if (query && data && !data.hits.length)
    return (
      <p role="status" className="text-fg3 m-0 px-2 pt-1 text-xs">
        No names match “{query}”.
      </p>
    );
  const { rows, branches } = outline(tree, data);
  return (
    <>
      {branches.map(({ id, path }) => (
        <Branch key={folderKey(id, path)} id={id} path={path} update={update} />
      ))}
      <DriveRows scroll={scroll} rows={rows} size={28} actions={tree.actions} search={!!query}>
        {({ key, command, ...row }, index) =>
          command ? (
            <div className="text-fg2 flex h-7 items-center pr-1 pl-2 text-xs">
              <Guides depth={row.depth} />
              {row.label === "Retry" ? <span className="text-fg3 flex-1 truncate pl-2">Couldn’t load</span> : null}
              <Button size="compact" variant="ghost" className="text-fg2 font-normal" onClick={command}>
                {row.label}
              </Button>
            </div>
          ) : (
            <TreeRow
              key={key}
              {...row}
              first={!index}
              query={query}
              tree={latest}
              selected={
                tree.selection.id === row.id && (tree.selection.file?.path ?? tree.selection.folder) === row.path
              }
            />
          )
        }
      </DriveRows>
      {data?.more && <span className="text-fg3 px-2 text-xs">And more…</span>}
    </>
  );
}
export function DriveTree(tree: TreeProps) {
  const { query, onQuery, onBin, onCreate } = tree;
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
                  disabled={tree.closed}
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
                <IconButton size="compact" className={SIDEBAR_ROW_ACTION_CLS} label="More" disabled={tree.closed}>
                  <MoreHorizontal />
                </IconButton>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {tree.share ? (
                  <DropdownMenuItem onSelect={tree.share.run}>
                    <Building2 />
                    {tree.share.label}
                  </DropdownMenuItem>
                ) : null}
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
          <Outline tree={tree} scroll={scroll} />
        </div>
      </div>
    </Surface>
  );
}
