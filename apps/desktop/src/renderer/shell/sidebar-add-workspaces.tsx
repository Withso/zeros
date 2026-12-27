// ============================================
// COMPONENT: SidebarAddWorkspaces
// PURPOSE: "Add workspaces…" in the menu of a section the person made: every
//          workspace that isn't there yet, to search, check and move at once.
// USED IN: SidebarOwnSectionHeader
// ============================================
//
// The search field keeps the focus: ↑↓ walk the rows, ↵ checks one and ⌘↵
// adds. Tab goes on to Cancel and Add.

import { useId, useRef, useState, type KeyboardEvent, type RefObject } from "react";

import { REPOSITORY_ICON_CHIP_CLS, RepositoryIcon } from "../features/repositories/repository-icon";
import { addToSection, useShownSections } from "../state/sidebar-section-actions";
import type { OwnSection } from "../state/sidebar-sections";
import { cn } from "../shared/ui/cn";
import { getLastInputModality } from "../shared/ui/overlay-focus";
import { Button } from "../shared/ui/primitives/button";
import { CheckboxMark } from "../shared/ui/primitives/checkbox";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "../shared/ui/primitives/command";
import { isDialogSubmitKey } from "../shared/ui/primitives/dialog-submit-key";
import { Popover, PopoverAnchor, PopoverContent } from "../shared/ui/primitives/popover";
import { addWorkspaceMatches, type AddWorkspaceRow } from "./sidebar-add-workspaces-model";
import { workspaceLabel } from "./workspace-tabs";

interface AddWorkspacesProps {
  owner: string;
  section: OwnSection;
  /** The workspaces that can be added now. */
  rows: () => readonly AddWorkspaceRow[];
}

export function SidebarAddWorkspaces({ anchor, open, onOpenChange, ...props }: AddWorkspacesProps & {
  /** The section's header; the list opens beside it. */
  anchor: RefObject<HTMLElement>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const title = useId();
  const { onPage } = useShownSections();
  return (
    // Modal, as the menu it comes from: the rows under it stay still, without
    // their cards.
    <Popover modal open={open} onOpenChange={onOpenChange}>
      <PopoverAnchor virtualRef={anchor} />
      <PopoverContent
        side="right"
        align="start"
        sideOffset={8}
        padding="none"
        className="flex flex-col overflow-hidden"
        aria-labelledby={title}
        data-sidebar-add-workspaces={props.section.id}
        // ⌘K opens over it and takes the focus.
        onFocusOutside={() => onOpenChange(false)}
        onCloseAutoFocus={event => {
          // It has no trigger of its own: back to the header, unless the mouse
          // closed it or something else took the focus, like ⌘K.
          event.preventDefault();
          if (getLastInputModality() !== "keyboard" || document.activeElement !== document.body) return;
          // Home and Customize have only a peek of the sidebar, which goes now.
          (onPage ? anchor.current?.querySelector("button") : document.querySelector<HTMLElement>("[data-rail-workspaces]"))?.focus();
        }}
      >
        <AddWorkspacesList {...props} title={title} onDone={() => onOpenChange(false)} />
      </PopoverContent>
    </Popover>
  );
}

function AddWorkspacesList({ owner, section, rows: readRows, title, onDone }: AddWorkspacesProps & { title: string; onDone: () => void }) {
  // As they were when the list opened: a running agent reorders the sidebar,
  // which would move a row away from under the pointer.
  const [rows] = useState(readRows);
  const [query, setQuery] = useState("");
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const list = useRef<HTMLDivElement>(null);
  const shown = rows.filter(row => addWorkspaceMatches(row, query));
  const toggle = (id: string) => {
    setChosen(now => {
      const next = new Set(now);
      if (!next.delete(id)) next.add(id);
      return next;
    });
    // The next word typed looks for the next workspace.
    list.current?.querySelector<HTMLInputElement>('[data-slot="command-input"]')?.select();
  };
  const add = () => {
    if (chosen.size === 0) return;
    // Not the ones archived, deleted or moved here since.
    const moving = readRows().filter(row => chosen.has(row.workspace.id));
    if (moving.length === 0 || addToSection(owner, moving.map(row => row.workspace), section, moving.filter(row => row.filtered).length)) onDone();
  };
  const onKeyDownCapture = (event: KeyboardEvent) => {
    if (!isDialogSubmitKey(event)) return;
    event.preventDefault();
    event.stopPropagation();
    add();
  };
  return (
    <div ref={list} className="flex min-h-0 flex-col" onKeyDownCapture={onKeyDownCapture}>
      <h2 id={title} className="shrink-0 truncate px-3 pt-3 pb-1 text-sm font-semibold" title={section.name}>Add workspaces to {section.name}</h2>
      <Command shouldFilter={false} label="Workspaces" className="h-auto min-h-0 flex-1 rounded-none">
        <CommandInput value={query} onValueChange={setQuery} placeholder="Search workspaces…" />
        {/* A click on a row leaves the search field ready to type. */}
        <CommandList className="min-h-0" label="Workspaces" aria-multiselectable onMouseDown={event => event.preventDefault()}>
          <CommandEmpty>{rows.length ? "No workspaces match" : "No workspaces to add"}</CommandEmpty>
          <CommandGroup className={cn(shown.length === 0 && "hidden")}>
            {shown.map(row => {
              const { workspace, project, repository, place } = row;
              const checked = chosen.has(workspace.id), name = workspaceLabel(workspace);
              return (
                <CommandItem key={workspace.id} value={workspace.id} aria-checked={checked} onSelect={() => toggle(workspace.id)} aria-label={`${name}, ${repository}, in ${place}`} title={`${name} · ${repository} · ${place}`} className="group/choice">
                  <CheckboxMark checked={checked} />
                  <RepositoryIcon project={project} name={repository} className={cn(REPOSITORY_ICON_CHIP_CLS, "shrink-0")} />
                  <span className="min-w-0 flex-1 truncate">{name}</span>
                  <span className="text-fg3 max-w-[45%] shrink-0 truncate">{place}</span>
                </CommandItem>
              );
            })}
          </CommandGroup>
        </CommandList>
      </Command>
      <div className="border-border2 flex shrink-0 justify-end gap-2 border-t p-2">
        <Button type="button" variant="ghost" onClick={onDone}>Cancel</Button>
        <Button type="button" disabled={chosen.size === 0} onClick={add}>
          {chosen.size === 0 ? "Add workspaces" : `Add ${chosen.size} ${chosen.size === 1 ? "workspace" : "workspaces"}`}
        </Button>
      </div>
    </div>
  );
}
