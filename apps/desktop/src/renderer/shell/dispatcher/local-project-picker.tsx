import { ChevronDown, Folder, FolderOpen, Plus } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, GithubIcon } from "../../shared/ui";
import { Tooltip } from "../../shared/ui/primitives";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuEmpty,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSearch,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "../../shared/ui/primitives/dropdown-menu";
import { CREATE_PICKER_SEARCH_MIN, nameMatches, sortByName, useCreatePickerQuery } from "./create-picker-search";
import { RepositoryIcon } from "../../features/repositories/repository-icon";
import { normalizeProjectRoot, type Project } from "../../state/projects-store";
import {
  unregisteredRecentFolders,
  type RecentProject,
} from "../../platform/recent-projects";
import { nativeExistingFolders } from "../../platform/runtime";

const RECENT_FOLDER_LIMIT = 5;

/** Recently opened folders that are not projects now and still exist. Read on
 *  intent, so the menu opens with them already known. */
export function useRecentProjectFolders(projects: readonly Project[]): {
  folders: readonly RecentProject[];
  warm: () => void;
} {
  const registered = useMemo(
    () => new Set(projects.map((p) => normalizeProjectRoot(p.repoRoot))),
    [projects],
  );
  const [found, setFound] = useState<readonly RecentProject[]>([]);
  const readSeq = useRef(0);
  const warm = useCallback(() => {
    const candidates = unregisteredRecentFolders(registered, normalizeProjectRoot);
    const seq = ++readSeq.current;
    if (candidates.length === 0) {
      setFound([]);
      return;
    }
    void nativeExistingFolders(candidates.map((c) => c.path))
      .then((present) => {
        if (seq !== readSeq.current) return;
        const keep = new Set(present);
        setFound(candidates.filter((c) => keep.has(c.path)));
      })
      .catch(() => {});
  }, [registered]);
  const folders = useMemo(
    () =>
      found
        .filter((f) => !registered.has(normalizeProjectRoot(f.path)))
        .slice(0, RECENT_FOLDER_LIMIT),
    [found, registered],
  );
  return { folders, warm };
}

export function LocalProjectPicker({
  projects,
  selected,
  open,
  onOpenChange,
  disabled,
  onSelect,
  warm,
  onOpenProject,
  onOpenGithubProject,
  onQuickStart,
}: {
  projects: readonly Project[];
  selected: Project | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  disabled: boolean;
  onSelect: (id: string) => void;
  warm: (project: Project) => void;
  /** Without a path, Browse… opens the folder picker. */
  onOpenProject: (path?: string) => void;
  onOpenGithubProject: () => void;
  onQuickStart: () => void;
}) {
  const [query, setQuery] = useCreatePickerQuery(open);
  const sorted = useMemo(() => sortByName(projects, project => project.name), [projects]);
  const searchable = projects.length >= CREATE_PICKER_SEARCH_MIN;
  const rows = searchable ? sorted.filter(project => nameMatches(project.name, query)) : sorted;
  const recent = useRecentProjectFolders(projects);
  const { warm: warmRecent } = recent;
  useEffect(() => {
    if (open) warmRecent();
  }, [open, warmRecent]);
  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <Tooltip label={selected?.name} disabled={open}>
      <DropdownMenuTrigger asChild>
        <Button
          onPointerEnter={warmRecent}
          onFocus={warmRecent}
          type="button"
          variant="ghost"
          aria-label="Choose project"
          disabled={disabled}
          className="text-fg2 h-7 min-w-0 gap-1.5 px-2 text-sm font-normal hover:bg-transparent"
        >
          <span className="max-w-[180px] truncate">
            {selected?.name ?? "Choose project"}
          </span>
          <ChevronDown size={12} className="text-fg2 opacity-70" />
        </Button>
      </DropdownMenuTrigger>
      </Tooltip>
      <DropdownMenuContent
        align="start"
        sideOffset={4}
        className="min-w-[220px]"
        header={searchable ? <DropdownMenuSearch value={query} onValueChange={setQuery} placeholder="Search projects" aria-label="Search projects" /> : undefined}
        footer={
          <>
            {recent.folders.length > 0 ? (
              <DropdownMenuSub>
                <DropdownMenuSubTrigger>
                  <FolderOpen className="text-fg2" strokeWidth={1.5} />
                  <span>Open project</span>
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="max-w-[280px] min-w-[200px]">
                  <DropdownMenuLabel>Recent</DropdownMenuLabel>
                  {recent.folders.map((folder) => (
                    <DropdownMenuItem
                      key={folder.path}
                      title={folder.path}
                      onSelect={() => onOpenProject(folder.path)}
                    >
                      <Folder className="text-fg2" strokeWidth={1.5} />
                      <span className="truncate">{folder.name}</span>
                    </DropdownMenuItem>
                  ))}
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onSelect={() => onOpenProject()}>
                    <span>Browse…</span>
                  </DropdownMenuItem>
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            ) : (
              <DropdownMenuItem onSelect={() => onOpenProject()}>
                <FolderOpen className="text-fg2" strokeWidth={1.5} />
                <span>Open project</span>
              </DropdownMenuItem>
            )}
            <DropdownMenuItem onSelect={onOpenGithubProject}>
              <GithubIcon className="text-fg2" strokeWidth={1.5} />
              <span>Open GitHub project</span>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={onQuickStart}>
              <Plus className="text-fg2" strokeWidth={1.5} />
              <span>Start from scratch</span>
            </DropdownMenuItem>
          </>
        }
      >
        {rows.map((p) => (
          <DropdownMenuItem
            key={p.id}
            data-selected={p.id === selected?.id || undefined}
            onPointerEnter={() => warm(p)}
            onFocus={() => warm(p)}
            onSelect={() => onSelect(p.id)}
          >
            <span className="bg-bg2-hover inline-flex size-3.5 items-center justify-center rounded-sm text-xs">
              <RepositoryIcon project={p} className="size-full rounded-sm" />
            </span>
            <span className="truncate">{p.name}</span>
          </DropdownMenuItem>
        ))}
        {searchable && rows.length === 0 && <DropdownMenuEmpty>No projects match</DropdownMenuEmpty>}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
