import { Check, LayoutList, Plus, X } from "lucide-react";

import type { Workspace } from "../../platform/git";
import { moveToSection, removeFromSection, startNewSection, useShownSections } from "../../state/sidebar-section-actions";
import { useArrangedOwnSections, useSectionLayout } from "../../state/sidebar-section-layout";
import { ownSectionLookup, SECTION_LIMIT, SECTION_LIMIT_REASON, sectionWorkspaceId } from "../../state/sidebar-sections";
import { useWorkspacePinned } from "../../state/cloud-workspace-creators";
import {
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
} from "./primitives/context-menu";

/** The workspace menu's "Move to section". Mounted only while the menu is open. */
export function WorkspaceSectionMenu({ workspace, afterClose }: {
  workspace: Workspace;
  /** Runs once the menu has closed, so the new name field keeps focus. */
  afterClose: (action: () => void) => void;
}) {
  // A new section is named in the sidebar, which Home and Customize don't have.
  const { owner, onPage: nameable } = useShownSections();
  const sections = useArrangedOwnSections(owner);
  const { off } = useSectionLayout(owner);
  const pinned = useWorkspacePinned(workspace);
  if (sectionWorkspaceId(workspace) === null || (!nameable && sections.length === 0)) return null;
  const placed = ownSectionLookup(sections)(workspace);
  // Pinned, or with Show sections off, it only remembers its section.
  const current = pinned || off ? undefined : sections.find(section => section.id === placed);
  return (
    <ContextMenuSub>
      <ContextMenuSubTrigger>
        <LayoutList />
        <span>Move to section</span>
      </ContextMenuSubTrigger>
      <ContextMenuSubContent className="max-w-64">
        {sections.map(section => (
          <ContextMenuItem key={section.id} onSelect={() => { if (section !== current) moveToSection(owner, workspace, section); }}>
            <span className="min-w-0 truncate" title={section.name}>{section.name}</span>
            {section === current && <Check className="text-fg1 ml-auto size-3.5" aria-label="Current section" />}
          </ContextMenuItem>
        ))}
        {sections.length > 0 && (nameable || current) && <ContextMenuSeparator />}
        {nameable && (
          <ContextMenuItem
            disabledReason={sections.length >= SECTION_LIMIT ? SECTION_LIMIT_REASON : null}
            onSelect={() => afterClose(() => startNewSection(owner, workspace))}
          >
            <Plus />
            <span>New section…</span>
          </ContextMenuItem>
        )}
        {current && (
          <ContextMenuItem onSelect={() => removeFromSection(owner, workspace, current)}>
            <X />
            <span className="min-w-0 truncate">Remove from {current.name}</span>
          </ContextMenuItem>
        )}
      </ContextMenuSubContent>
    </ContextMenuSub>
  );
}
