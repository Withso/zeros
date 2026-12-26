// ============================================
// COMPONENTS: SidebarSectionNameInput, SidebarOwnSectionHeader
// PURPOSE: The header of a section the person made: its name field, its menu
//          (⋯ on hover and focus, and right-click), its filter mark, and folding.
// USED IN: AppSidebar
// ============================================

import { useRef, useState, type ReactNode } from "react";
import { Ellipsis, ListFilter, Pencil, Trash2 } from "lucide-react";

import { renameOwnSection, SECTION_NAME_LIMIT, setOwnSectionCollapsed, type OwnSection } from "../state/sidebar-sections";
import { OWN_SECTION_VIEW_DEFAULTS, ownSectionFilterCount } from "../state/sidebar-section-view";
import { useInlineNameField } from "../shared/lib/use-inline-name-field";
import { cn } from "../shared/ui/cn";
import { getLastInputModality } from "../shared/ui/overlay-focus";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from "../shared/ui/primitives/context-menu";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "../shared/ui/primitives/dropdown-menu";
import { toast } from "../shared/ui/primitives/elements";
import { IconButton } from "../shared/ui/primitives/icon-button";
import { Input } from "../shared/ui/primitives/input";
import { Tooltip } from "../shared/ui/primitives/tooltip";
import { SidebarGroupHeader } from "./sidebar-group-header";
import { SIDEBAR_ROW_ACTION_CLS } from "./sidebar-repository-header";
import { SidebarSectionFilterItems, SidebarSectionViewItems } from "./sidebar-section-view-items";
import { ContextMenuRows } from "./sidebar-view-menu-rows";
import type { SidebarFilterCounts } from "./sidebar-view-model";

const NAME_TOAST = "sidebar-section-name";
/** A right-click menu can leave a trailing click on the header it covered. */
const PHANTOM_CLICK_WINDOW_MS = 250;

/** Enter or clicking away saves; Escape, or no name, changes nothing. A message
 * says why a name is refused: Enter then keeps the field open with its text,
 * and clicking away closes it, so it never passes for a saved section. */
export function SidebarSectionNameInput({ name, failure, onSave, onDone }: {
  name: string;
  /** What didn't work, when a name is refused: "Couldn't create section". */
  failure: string;
  /** Returns why the name was refused, or null when it is saved. */
  onSave: (name: string) => string | null;
  onDone: () => void;
}) {
  const [value, setValue] = useState(name);
  const done = useRef(false);
  const reject = (reason: string) => toast.error(failure, { id: NAME_TOAST, description: reason });
  const close = () => {
    done.current = true;
    onDone();
  };
  const finish = () => {
    toast.dismiss(NAME_TOAST);
    close();
  };
  const field = useInlineNameField({
    reject,
    cancel: finish,
    commit: (raw, by) => {
      if (done.current) return;
      const next = raw.trim();
      const refused = next && next !== name ? onSave(next) : null;
      if (refused === null) return finish();
      reject(refused);
      if (by === "blur") close();
    },
  });
  return (
    <Input
      autoFocus
      appearance="inline"
      size="inline"
      className="text-fg1 -ml-1.5 min-w-0 flex-1 text-3xxs font-medium"
      aria-label="Section name"
      placeholder="New section"
      maxLength={SECTION_NAME_LIMIT}
      value={value}
      {...field}
      onFocus={event => event.currentTarget.select()}
      onChange={event => setValue(event.target.value)}
    />
  );
}

export function SidebarOwnSectionHeader({ owner, section, count, total, filterCounts, controls, actions, className, onDelete }: {
  owner: string;
  section: OwnSection;
  count: number;
  /** Its workspaces, when a filter hides some of them. */
  total?: number;
  /** What each choice of its own filter would show. */
  filterCounts: () => SidebarFilterCounts;
  /** Id of the element holding the section's rows. */
  controls: string;
  /** The filter menu, while this is the first header in the list. */
  actions?: ReactNode;
  className?: string;
  onDelete: () => void;
}) {
  const [renaming, setRenaming] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [filterOpen, setFilterOpen] = useState(false);
  const menuRef = useRef<HTMLButtonElement | null>(null);
  const markRef = useRef<HTMLButtonElement | null>(null);
  const openedOnMark = useRef(false);
  const filtered = ownSectionFilterCount(section.view ?? OWN_SECTION_VIEW_DEFAULTS) > 0;
  // The mark comes and goes once its menu, or ⋯, has closed: earlier would move the open menu.
  const [markedAtOpen, setMarkedAtOpen] = useState(filtered);
  const marked = menuOpen ? markedAtOpen : filtered || filterOpen;
  const viewItems = <SidebarSectionViewItems owner={owner} section={section} counts={filterCounts} />;
  const menuClosedAt = useRef(0);
  // Rename waits for the menu to close and give up focus; Delete leaves nothing to return it to.
  const afterClose = useRef<(() => void) | null>(null);
  const rename = () => { afterClose.current = () => setRenaming(true); };
  const remove = () => {
    afterClose.current = () => {};
    onDelete();
  };
  const closeFocus = (event: Event) => {
    const action = afterClose.current;
    if (!action) return;
    afterClose.current = null;
    event.preventDefault();
    action();
  };
  /** The mark goes with its filter, and focus then moves on to ⋯. */
  const focusMark = (event: Event) => {
    if (event.defaultPrevented) return;
    event.preventDefault();
    (filtered ? markRef : menuRef).current?.focus();
  };
  return (
    <ContextMenu onOpenChange={open => {
      if (open) openedOnMark.current = document.activeElement === markRef.current;
      else if (getLastInputModality() === "pointer") menuClosedAt.current = Date.now();
    }}>
      <ContextMenuTrigger asChild disabled={renaming}>
        <div className={cn("min-w-0", className)}>
          <SidebarGroupHeader
            level="section"
            label={section.name}
            titled
            count={count}
            total={total}
            expanded={!section.collapsed}
            controls={controls}
            onToggle={() => {
              const closedAt = menuClosedAt.current;
              menuClosedAt.current = 0;
              if (Date.now() - closedAt >= PHANTOM_CLICK_WINDOW_MS) setOwnSectionCollapsed(owner, section.id, !section.collapsed);
            }}
            editor={renaming ? (
              <SidebarSectionNameInput
                name={section.name}
                failure="Couldn't rename section"
                onSave={name => {
                  const renamed = renameOwnSection(owner, section.id, name);
                  return renamed.ok ? null : renamed.reason;
                }}
                onDone={() => setRenaming(false)}
              />
            ) : undefined}
            actions={(
              <>
                {!renaming && (
                  <DropdownMenu open={menuOpen} onOpenChange={open => { setMarkedAtOpen(marked); setMenuOpen(open); }}>
                    <DropdownMenuTrigger asChild>
                      <IconButton
                        ref={menuRef}
                        type="button"
                        size="compact"
                        className={cn(SIDEBAR_ROW_ACTION_CLS, "opacity-0 group-hover/header:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100 group-has-focus-visible/header:opacity-100")}
                        label={`More actions for ${section.name}`}
                      >
                        <Ellipsis strokeWidth={1.5} />
                      </IconButton>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="start" className="w-56" onContextMenu={event => event.stopPropagation()} onCloseAutoFocus={closeFocus}>
                      <DropdownMenuItem onSelect={rename}><Pencil /><span>Rename…</span></DropdownMenuItem>
                      <DropdownMenuSeparator />
                      {viewItems}
                      <DropdownMenuSeparator />
                      <DropdownMenuItem variant="destructive" onSelect={remove}><Trash2 /><span>Delete section</span></DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                )}
                {!renaming && marked && (
                  <DropdownMenu open={filterOpen} onOpenChange={setFilterOpen}>
                    <Tooltip label={`Filter ${section.name}`} side="bottom" disabled={filterOpen}>
                      <DropdownMenuTrigger asChild>
                        <IconButton
                          ref={markRef}
                          type="button"
                          size="compact"
                          className={cn(SIDEBAR_ROW_ACTION_CLS, filtered && "text-accent-text hover:text-accent-text data-[state=open]:text-accent-text")}
                          label={`Filter ${section.name}`}
                          data-sidebar-section-filter=""
                        >
                          <ListFilter strokeWidth={1.5} />
                        </IconButton>
                      </DropdownMenuTrigger>
                    </Tooltip>
                    <DropdownMenuContent
                      align="start"
                      className="w-56"
                      onContextMenu={event => event.stopPropagation()}
                      onCloseAutoFocus={focusMark}
                    >
                      <SidebarSectionFilterItems owner={owner} section={section} counts={filterCounts} />
                    </DropdownMenuContent>
                  </DropdownMenu>
                )}
                {actions}
              </>
            )}
            data-sidebar-section={section.id}
          />
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-56" onCloseAutoFocus={event => {
        closeFocus(event);
        if (openedOnMark.current) focusMark(event);
      }}>
        <ContextMenuItem onSelect={rename}><Pencil /><span>Rename…</span></ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuRows>{viewItems}</ContextMenuRows>
        <ContextMenuSeparator />
        <ContextMenuItem variant="destructive" onSelect={remove}><Trash2 /><span>Delete section</span></ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}
