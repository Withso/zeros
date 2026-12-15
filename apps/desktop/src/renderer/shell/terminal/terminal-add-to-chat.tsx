import { useCallback, useEffect, useRef, useState } from "react";
import type { Terminal } from "@xterm/xterm";
import { AddToChatPopover } from "../workbench/tabs/add-to-chat-popup";
import { addTerminalSelectionToChat } from "./terminal-chat-attach";

const OFF_SCREEN = new DOMRect(-10_000, -10_000, 0, 0);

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

/** "Add to chat ⌘L" over a finished terminal selection. ⌘L itself is handled
 *  by the terminal's key handler, which keeps focus in the terminal. */
export function TerminalAddToChat({ term, sessionId, active }: {
  term: Terminal | null;
  sessionId: string;
  active: boolean;
}) {
  const [shown, setShown] = useState(false);
  const content = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setShown(false);
    const host = term?.element;
    if (!active || !term || !host) return;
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
  }, [term, active]);

  const anchorRect = useCallback(() => (term && terminalSelectionRect(term)) ?? OFF_SCREEN, [term]);
  const add = useCallback(() => {
    if (term && addTerminalSelectionToChat(sessionId, term)) setShown(false);
  }, [sessionId, term]);

  return (
    <AddToChatPopover
      open={shown && active}
      anchorRect={anchorRect}
      contentRef={content}
      onAdd={add}
      onDismiss={() => setShown(false)}
    />
  );
}
