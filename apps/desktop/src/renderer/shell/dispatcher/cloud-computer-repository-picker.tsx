import { Plus, Settings } from "lucide-react";
import type { CloudComputerRepository } from "../../features/settings/cloud-computer-v2-create-gate";
import { GithubIcon } from "../../shared/ui";
import { DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator } from "../../shared/ui/primitives/dropdown-menu";
import { requestUserSettingsSection } from "../../features/settings/settings-navigation";
import { useWorkspaceDispatch } from "../../state/store";
import { CREATE_PICKER_SEARCH_MIN, nameMatches, sortByName, useCreatePickerQuery } from "./create-picker-search";
import { CreateProjectMenu } from "./create-project-menu";

const fullName = (repository: CloudComputerRepository) => `${repository.owner}/${repository.name}`;

export function CloudComputerRepositoryPicker({
  repositories,
  selected,
  active,
  open,
  onOpenChange,
  disabled,
  onSelect,
  warm,
  rememberedId,
  manage = false,
  organizationName,
  manageSection,
}: {
  repositories: readonly CloudComputerRepository[];
  selected: CloudComputerRepository | null;
  active: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  disabled: boolean;
  onSelect: (id: string) => void;
  warm: (repository: CloudComputerRepository) => void;
  rememberedId?: string | null;
  /** unified-workspaces: repositories are managed in Settings, never added from Create. */
  manage?: boolean;
  /** Two GitHub levels: the shared list's heading, and where Manage repositories opens. */
  organizationName?: string;
  manageSection?: "cloud-computer" | "org-github" | "integrations";
}) {
  const dispatch = useWorkspaceDispatch();
  const menuOpen = active && !disabled && open;
  const [query, setQuery] = useCreatePickerQuery(menuOpen);
  const searchable = repositories.length >= CREATE_PICKER_SEARCH_MIN;
  const shown = sortByName(searchable ? repositories.filter(repository => nameMatches(fullName(repository), query)) : repositories, fullName);
  const leveled = repositories.some(repository => repository.level);
  const groups = leveled
    ? [{ label: organizationName ?? "Organization", rows: shown.filter(repository => repository.level !== "private") },
      { label: "Only you", rows: shown.filter(repository => repository.level === "private") }].filter(group => group.rows.length)
    : [{ label: null, rows: shown }];
  const item = (repository: CloudComputerRepository) => (
    <DropdownMenuItem
      key={repository.id}
      data-selected={repository.id === selected?.id || undefined}
      onPointerEnter={() => warm(repository)}
      onFocus={() => warm(repository)}
      onSelect={() => onSelect(repository.id)}
    >
      <GithubIcon className="text-fg2 size-3.5" aria-hidden="true" />
      <span className="truncate">{fullName(repository)}</span>
    </DropdownMenuItem>
  );
  return (
    <CreateProjectMenu
      label={selected ? fullName(selected) : rememberedId ?? "Choose repository"}
      name={selected ? fullName(selected) : undefined}
      icon={<GithubIcon className="size-3.5 shrink-0" aria-hidden="true" />}
      noun="repositories"
      open={menuOpen}
      onOpenChange={onOpenChange}
      disabled={disabled}
      onIntent={() => {
        if (active && selected) warm(selected);
      }}
      count={repositories.length}
      shown={shown.length}
      query={query}
      onQuery={setQuery}
      footer={
          <DropdownMenuItem
            onSelect={() => {
              requestUserSettingsSection(manageSection ?? "cloud-computer");
              dispatch({ type: "SET_ACTIVE_PAGE", page: "settings" });
            }}
          >
            {manage ? <Settings className="text-fg2" strokeWidth={1.5} /> : <Plus className="text-fg2" strokeWidth={1.5} />}
            <span>{manage ? "Manage repositories" : "Add repository"}</span>
          </DropdownMenuItem>
      }
    >
        {repositories.length > 0 && groups.map((group, index) => (
          <div key={group.label ?? "all"} role="group" aria-label={group.label ?? undefined}>
            {index > 0 && <DropdownMenuSeparator />}
            {group.label && <DropdownMenuLabel>{group.label}</DropdownMenuLabel>}
            {group.rows.map(item)}
          </div>
        ))}
    </CreateProjectMenu>
  );
}
