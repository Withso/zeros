import { memo, useEffect, useState } from "react";
import { IconButton } from "@/renderer/shared/ui/primitives/icon-button";
import { FolderInput, MessageSquareText, Paperclip, Plus } from "lucide-react";

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "../../shared/ui/primitives/dropdown-menu";
import { useShortcutAriaKeys, useShortcutText } from "../../state/shortcuts";

interface ComposerAttachmentMenuProps {
  concealed: boolean;
  onAttachFiles: () => void;
  /** Left out where the chat's place has none of these. */
  onAttachTranscript?: () => void;
  onLinkWorkspace?: () => void;
  /** Pointer/focus intent warms the transcript catalog without changing the
   *  parent AgentChat's render state. */
  onIntent?: () => void;
}

/**
 * The composer's small, latency-sensitive "+" island. Its open state lives
 * here so clicking the trigger renders only Radix's three-row overlay instead
 * of re-running the full transcript-owning AgentChat component.
 */
export const ComposerAttachmentMenu = memo(function ComposerAttachmentMenu({
  concealed,
  onAttachFiles,
  onAttachTranscript,
  onLinkWorkspace,
  onIntent,
}: ComposerAttachmentMenuProps) {
  const [open, setOpen] = useState(false);
  const keys = useShortcutText("attach-files"), ariaKeys = useShortcutAriaKeys("attach-files");

  // Derived closure happens in the same parent render that conceals the card;
  // syncing local state prevents the menu from springing open when it returns.
  useEffect(() => {
    if (concealed && open) setOpen(false);
  }, [concealed, open]);

  // A tooltip finishing its exit can briefly consume Radix's first Escape.
  // This controlled menu closes at the capture boundary so the visible overlay
  // always honors the key while Radix still owns focus restoration.
  useEffect(() => {
    if (!open || concealed) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [concealed, open]);

  return (
    <DropdownMenu open={open && !concealed} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <IconButton
          size="standard"
          type="button"
          label={onLinkWorkspace ? "Add attachment or link a workspace" : "Add attachment"}
          onPointerEnter={onIntent}
          onFocus={onIntent}
        >
          <Plus size={14} />
        </IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        data-composer-attachment-menu=""
        align="start"
        side="top"
      >
        {/* The menu opens upward: the usual action sits next to the button
            and starts highlighted. */}
        {onLinkWorkspace && (
          <DropdownMenuItem
            onSelect={() => window.setTimeout(onLinkWorkspace, 0)}
          >
            <FolderInput size={14} />
            Link workspaces
          </DropdownMenuItem>
        )}
        {onAttachTranscript && (
          <DropdownMenuItem
            onSelect={() => window.setTimeout(onAttachTranscript, 0)}
          >
            <MessageSquareText size={14} />
            Attach chat transcript
          </DropdownMenuItem>
        )}
        <DropdownMenuItem
          data-initial-focus=""
          aria-keyshortcuts={ariaKeys}
          onSelect={() => window.setTimeout(onAttachFiles, 0)}
        >
          <Paperclip size={14} />
          Add attachment
          {keys && <DropdownMenuShortcut aria-hidden="true">{keys}</DropdownMenuShortcut>}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
});
