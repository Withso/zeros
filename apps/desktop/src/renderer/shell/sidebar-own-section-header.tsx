// ============================================
// COMPONENTS: SidebarSectionNameInput, SidebarOwnSectionHeader
// PURPOSE: The header of a section the person made: its name field, its menu
//          (⋯ on hover and focus, and right-click), + and folding.
// USED IN: AppSidebar
// ============================================

import { useEffect, useRef, useState, type ReactNode } from "react";
import { Ellipsis, ListPlus, Pencil, Plus, Trash2 } from "lucide-react";

import { useShownSections } from "../state/sidebar-section-actions";
import { renameOwnSection, SECTION_NAME_LIMIT, setOwnSectionCollapsed, type OwnSection } from "../state/sidebar-sections";
import { useInlineNameField } from "../shared/lib/use-inline-name-field";
import { cn } from "../shared/ui/cn";
import { getLastInputModality } from "../shared/ui/overlay-focus";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from "../shared/ui/primitives/context-menu";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "../shared/ui/primitives/dropdown-menu";
import { toast } from "../shared/ui/primitives/elements";
import { IconButton } from "../shared/ui/primitives/icon-button";
import { Input } from "../shared/ui/primitives/input";
import { SidebarAddWorkspaces } from "./sidebar-add-workspaces";
import type { AddWorkspaceRow } from "./sidebar-add-workspaces-model";
import { setSidebarCollapsed } from "./sidebar-collapsed";
import { SidebarGroupHeader } from "./sidebar-group-header";
import { dockSidebarPeek, holdSidebarPeek } from "./sidebar-peek";
import { SIDEBAR_ROW_ACTION_CLS } from "./sidebar-repository-header";

const NAME_TOAST = "sidebar-section-name";
/** A right-click menu can leave a trailing click on the header it covered. */
const PHANTOM_CLICK_WINDOW_MS = 250;
const ACTION_CLS = cn(SIDEBAR_ROW_ACTION_CLS, "opacity-0 group-hover/header:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100 group-has-focus-visible/header:opacity-100");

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

const DROPDOWN = { Item: DropdownMenuItem, Separator: DropdownMenuSeparator };
const CONTEXT = { Item: ContextMenuItem, Separator: ContextMenuSeparator };

export function SidebarOwnSectionHeader({ owner, section, count, controls, actions, className, addable, onCreate, onDelete }: {
  owner: string;
  section: OwnSection;
  count: number;
  /** Id of the element holding the section's rows. */
  controls: string;
  /** The filter menu, while this is the first header in the list. */
  actions?: ReactNode;
  className?: string;
  /** The workspaces "Add workspaces…" offers, read when it opens. */
  addable: () => readonly AddWorkspaceRow[];
  /** Open Create for this section. */
  onCreate: () => void;
  onDelete: () => void;
}) {
  const [renaming, setRenaming] = useState(false);
  const [adding, setAdding] = useState(false);
  const header = useRef<HTMLDivElement>(null);
  const { onPage, onScreen } = useShownSections();
  // Settings and the pages without a list leave nothing for it to stand beside.
  useEffect(() => { if (!onScreen) setAdding(false); }, [onScreen]);
  const [menuOpen, setMenuOpen] = useState(false);
  const [contextOpen, setContextOpen] = useState(false);
  // A sidebar that only peeks out would slide away from under them.
  const covered = menuOpen || contextOpen || renaming || adding;
  useEffect(() => covered ? holdSidebarPeek() : undefined, [covered]);
  const menuClosedAt = useRef(0);
  // Rename and Add workspaces… wait for the menu to close and give up focus; Delete leaves nothing to return it to.
  const afterClose = useRef<(() => void) | null>(null);
  const rename = () => { afterClose.current = () => setRenaming(true); };
  const addWorkspaces = () => {
    afterClose.current = () => {
      // The list stands beside the sidebar for longer than a peek; Home and Customize have only that.
      if (onPage && !dockSidebarPeek()) setSidebarCollapsed(false, { instant: true });
      setAdding(true);
    };
  };
  const remove = () => {
    afterClose.current = () => {};
    onDelete();
  };
  /** The same rows under ⋯ and on right-click. */
  const rows = ({ Item, Separator }: typeof DROPDOWN | typeof CONTEXT) => (
    <>
      <Item onSelect={rename}><Pencil /><span>Rename…</span></Item>
      <Item onSelect={addWorkspaces}><ListPlus /><span>Add workspaces…</span></Item>
      <Separator />
      <Item variant="destructive" onSelect={remove}><Trash2 /><span>Delete section</span></Item>
    </>
  );
  const closeFocus = (event: Event) => {
    const action = afterClose.current;
    if (!action) return;
    afterClose.current = null;
    event.preventDefault();
    action();
  };
  return (
    <ContextMenu
      onOpenChange={open => {
        setContextOpen(open);
        if (!open && getLastInputModality() === "pointer") menuClosedAt.current = Date.now();
      }}
    >
      <ContextMenuTrigger asChild disabled={renaming}>
        <div ref={header} className={cn("min-w-0", className)}>
          <SidebarGroupHeader
            level="section"
            label={section.name}
            titled
            count={count}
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
                  <>
                    <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
                      <DropdownMenuTrigger asChild>
                        <IconButton type="button" size="compact" className={ACTION_CLS} label={`More actions for ${section.name}`}>
                          <Ellipsis strokeWidth={1.5} />
                        </IconButton>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="start" className="w-52" onContextMenu={event => event.stopPropagation()} onCloseAutoFocus={closeFocus}>
                        {rows(DROPDOWN)}
                      </DropdownMenuContent>
                    </DropdownMenu>
                    <IconButton type="button" size="compact" className={ACTION_CLS} label={`Create workspace in ${section.name}`} onClick={onCreate}>
                      <Plus strokeWidth={1.5} />
                    </IconButton>
                  </>
                )}
                {actions}
              </>
            )}
            data-sidebar-section={section.id}
          />
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent onCloseAutoFocus={closeFocus}>
        {rows(CONTEXT)}
      </ContextMenuContent>
      <SidebarAddWorkspaces owner={owner} section={section} rows={addable} anchor={header} open={adding} onOpenChange={setAdding} />
    </ContextMenu>
  );
}
