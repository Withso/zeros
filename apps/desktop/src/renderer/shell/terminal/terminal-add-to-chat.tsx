import { useCallback, useEffect, useRef, useState } from "react";
import type { Terminal } from "@xterm/xterm";
import { useAddsToChat } from "../../features/remote-hosts/adds-to-chat";
import { useShortcut } from "../../state/shortcuts";
import { useWorkspaceStore } from "../../state/store";
import { offerTerminalSelection } from "../file-search/selected-words";
import { AddToChatPopover, offScreenRect } from "../workbench/tabs/add-to-chat-popup";
import { addTerminalSelectionToChat } from "./terminal-chat-attach";

/** The selection's first visible cell, or null once it scrolls out of view. */
export function terminalSelectionRect(term: Terminal): DOMRect | null {
  const range = term.getSelectionPosition();
  const screen = term.element?.querySelector(".xterm-screen");
  if (!range || !screen || term.rows < 1 || term.cols < 1) return null;
  const top = term.buffer.active.viewportY;
  const row = Math.max(range.start.y, top);
  if (row > range.end.y || row >= top + term.rows) return null;
  const rect = screen.getBoundingClientRect();
  const width = rect.width / term.cols;
  const height = rect.height / term.rows;
  const column = row === range.start.y ? range.start.x : 0;
  return new DOMRect(rect.left + column * width, rect.top + (row - top) * height, width, height);
}

/** "Add to chat ⌘L" over a finished terminal selection. The keys keep focus in
 *  the terminal; without a selection they reach the shell (⌃L clears the screen). */
export function TerminalAddToChat({ term, sessionId, active, finding }: {
  term: Terminal | null;
  sessionId: string;
  active: boolean;
  /** Each match is a selection: the popup stays away, the keys still work. */
  finding: boolean;
}) {
  const [shown, setShown] = useState(false);
  const content = useRef<HTMLDivElement | null>(null);
  const offered = useAddsToChat(useWorkspaceStore(state => state.activeChatId), "file", active) && active;

  useEffect(() => {
    setShown(false);
    const host = term?.element;
    if (!offered || finding || !term || !host) return;
    // The popup waits for the drag to finish instead of chasing the pointer.
    let pointerDown = false;
    const update = () => setShown(!pointerDown && term.hasSelection());
    const selection = term.onSelectionChange(update);
    const down = (event: PointerEvent) => {
      if (content.current?.contains(event.target as Node)) return;
      pointerDown = true;
      setShown(false);
    };
    const up = () => {
      if (!pointerDown) return;
      pointerDown = false;
      update();
    };
    host.addEventListener("pointerdown", down, true);
    document.addEventListener("pointerup", up, true);
    return () => {
      selection.dispose();
      host.removeEventListener("pointerdown", down, true);
      document.removeEventListener("pointerup", up, true);
    };
  }, [term, offered, finding]);

  useEffect(() => {
    if (term?.element) return offerTerminalSelection(term.element, () => term.getSelection());
  }, [term]);

  const anchorRect = useCallback(() => (term && terminalSelectionRect(term)) ?? offScreenRect(), [term]);
  const add = useCallback(() => {
    if (term && addTerminalSelectionToChat(sessionId, term)) setShown(false);
  }, [sessionId, term]);
  useShortcut("add-selection-to-chat", () => add(), {
    enabled: offered && !!term,
    capture: true,
    when: ({ target }) => !!term?.hasSelection() && target instanceof Node && !!term.element?.contains(target),
  });

  return (
    <AddToChatPopover
      open={shown && offered && !finding}
      anchorRect={anchorRect}
      contentRef={content}
      onAdd={add}
      onDismiss={() => setShown(false)}
    />
  );
}
