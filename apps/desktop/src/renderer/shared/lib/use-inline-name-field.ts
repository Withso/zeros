// ============================================
// HOOK: useInlineNameField
// PURPOSE: What every inline name field does the same way: Enter and leaving
//          the field commit, Escape cancels, an IME's own Enter does neither,
//          and text with characters a name can't hold is refused when it is
//          pasted or dropped.
// USED IN: WorkspaceNameInput, SidebarSectionNameInput
// ============================================

import type { ClipboardEvent, DragEvent, FocusEvent, KeyboardEvent } from "react";
import { hasUnsupportedWorkspaceNameCharacters, UNSUPPORTED_WORKSPACE_NAME } from "@zeros/protocol/workspace-display-name";
import { useImeEnterGuard } from "./use-ime-enter-guard";

export function useInlineNameField({ commit, cancel, reject }: {
  commit: (raw: string, by: "enter" | "blur") => void;
  cancel: () => void;
  reject: (reason: string) => void;
}) {
  const { shouldIgnoreKeyDown, isComposing, ...imeEvents } = useImeEnterGuard();
  // A single-line input strips pasted CR and LF before input fires.
  const refuse = (event: ClipboardEvent | DragEvent, data: DataTransfer) => {
    if (!hasUnsupportedWorkspaceNameCharacters(data.getData("text/plain"))) return;
    event.preventDefault();
    reject(UNSUPPORTED_WORKSPACE_NAME);
  };
  return {
    ...imeEvents,
    onBlur: (event: FocusEvent<HTMLInputElement>) => {
      if (!isComposing()) commit(event.currentTarget.value, "blur");
    },
    onPaste: (event: ClipboardEvent<HTMLInputElement>) => refuse(event, event.clipboardData),
    onDrop: (event: DragEvent<HTMLInputElement>) => refuse(event, event.dataTransfer),
    onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => {
      if (shouldIgnoreKeyDown(event)) return;
      if (event.key === "Enter") {
        event.preventDefault();
        if (!isComposing()) commit(event.currentTarget.value, "enter");
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        cancel();
      }
    },
  };
}
