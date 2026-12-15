import { ChevronDown, FolderOpen, Plus } from "lucide-react";
import { useMemo } from "react";
import { Button, GithubIcon } from "../../shared/ui";
import { Tooltip } from "../../shared/ui/primitives";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuEmpty,
  DropdownMenuItem,
  DropdownMenuSearch,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../../shared/ui/primitives/dropdown-menu";
import { CREATE_PICKER_SEARCH_MIN, nameMatches, sortByName, useCreatePickerQuery } from "./create-picker-search";
import { RepositoryIcon } from "../../features/repositories/repository-icon";
import type { Project } from "../../state/projects-store";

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
  onOpenProject: () => void;
  onOpenGithubProject: () => void;
  onQuickStart: () => void;
}) {
  const [query, setQuery] = useCreatePickerQuery(open);
  const sorted = useMemo(() => sortByName(projects, project => project.name), [projects]);
  const searchable = projects.length >= CREATE_PICKER_SEARCH_MIN;
  const rows = searchable ? sorted.filter(project => nameMatches(project.name, query)) : sorted;
  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <Tooltip label={selected?.name} disabled={open}>
      <DropdownMenuTrigger asChild>
        <Button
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
            <DropdownMenuItem onSelect={onOpenProject}>
              <FolderOpen className="text-fg2" strokeWidth={1.5} />
              <span>Open project</span>
            </DropdownMenuItem>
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
