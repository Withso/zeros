// Create's "Section": the own sidebar section the new workspace goes to.
// Metadata only until Create is pressed. Shown once the person has a section.
import { ChevronDown, LayoutList } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "../../shared/ui";
import { cn } from "../../shared/ui/cn";
import { Tooltip } from "../../shared/ui/primitives";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuEmpty, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSearch, DropdownMenuSeparator, DropdownMenuTrigger,
} from "../../shared/ui/primitives/dropdown-menu";
import type { OwnSectionId } from "../../state/sidebar-sections";
import { CREATE_PICKER_SEARCH_MIN, nameMatches, useCreatePickerQuery } from "./create-picker-search";
import { chooseCreateSection, type CreateSectionChoice } from "./create-section";

const NONE = "none";

export function CreateSectionPicker({ choice: { sections, value }, active, disabled }: {
  choice: CreateSectionChoice;
  active: boolean;
  disabled: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useCreatePickerQuery(open);
  useEffect(() => {
    if (!active || disabled) setOpen(false);
  }, [active, disabled]);
  if (sections.length === 0) return null;
  const searchable = sections.length >= CREATE_PICKER_SEARCH_MIN;
  const rows = searchable ? sections.filter(section => nameMatches(section.name, query)) : sections;
  const name = value?.name ?? "None", label = `Section: ${name}`;
  return (
    <DropdownMenu open={active && !disabled && open} onOpenChange={setOpen}>
      <Tooltip label={label} disabled={open}>
        <DropdownMenuTrigger asChild>
          <Button type="button" variant="ghost" disabled={disabled} aria-label={label} data-create-section-trigger=""
            className="text-fg2 h-7 min-w-32 shrink-[99999] gap-1.5 px-2 text-sm font-normal hover:bg-transparent @max-[600px]/create-context:min-w-14">
            {/* It gives way before the project and the branches: an icon for the word, then a shorter name. */}
            <LayoutList className={cn("hidden size-3.5 shrink-0 @max-[600px]/create-context:block", value && "text-fg1")} />
            <span className="text-fg3 shrink-0 @max-[600px]/create-context:hidden">Section</span>
            {/* A name with no room for a few letters wraps out of sight. */}
            <span className="flex h-5 min-w-0 flex-wrap overflow-hidden leading-5">
              <span className="h-5" />
              <span className="max-w-[140px] flex-[1_0_36px] truncate text-left">{name}</span>
            </span>
            <ChevronDown className="text-fg2 size-3 shrink-0" />
          </Button>
        </DropdownMenuTrigger>
      </Tooltip>
      <DropdownMenuContent
        align="start"
        sideOffset={4}
        className="max-w-[280px] min-w-[200px]"
        header={searchable ? <DropdownMenuSearch value={query} onValueChange={setQuery} placeholder="Search sections" aria-label="Search sections" /> : undefined}
      >
        <DropdownMenuRadioGroup value={value?.id ?? NONE} onValueChange={id => chooseCreateSection(id === NONE ? null : id as OwnSectionId)} aria-label="Section">
          {!query.trim() && (
            <>
              <DropdownMenuRadioItem indicator="selected" value={NONE}>None</DropdownMenuRadioItem>
              <DropdownMenuSeparator />
            </>
          )}
          {rows.map(section => (
            <DropdownMenuRadioItem key={section.id} indicator="selected" value={section.id} title={section.name}>
              <span className="truncate">{section.name}</span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        {rows.length === 0 && <DropdownMenuEmpty>No sections match</DropdownMenuEmpty>}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
