import { useCallback, useEffect, useMemo, useRef, useState, type Ref } from "react";
import { Button, ButtonShortcut } from "@/renderer/shared/ui/primitives";
import { MessageSquarePlus } from "lucide-react";
import { Popover, PopoverAnchor, PopoverContent } from "@/renderer/shared/ui/primitives/popover";
import { Toolbar } from "@/renderer/shared/ui/primitives/toolbar";
import { toast } from "@/renderer/shared/ui/primitives/elements";
import { useShortcut, useShortcutAriaKeys, useShortcutText } from "@/renderer/state/shortcuts";
import { useWorkspaceDispatch, useWorkspaceStore } from "@/renderer/state/store";
import { formatLineReference, readCodeSelection, type CodeSelection } from "./code-selection";

let appendCounter = 0;
let offScreen: DOMRect | undefined;
/** The anchor for a selection scrolled out of view. Built on first use: views
 *  that import this load in tests without a DOM. */
export const offScreenRect = () => (offScreen ??= new DOMRect(-10_000, -10_000, 0, 0));

const sameLines = (a: CodeSelection | null, b: CodeSelection | null) =>
  a === b || (!!a && !!b && a.start === b.start && a.end === b.end && a.removed === b.removed);

/** "Add to chat ⌘L" above a code selection in `root`: the source editor or a
 *  rendered diff. Adds a `path:L20-22` reference to the active chat's
 *  composer. */
export function AddToChatPopup({
  root,
  active,
  path,
}: {
  root: HTMLElement | null;
  active: boolean;
  path: string;
}) {
  const dispatch = useWorkspaceDispatch();
  const [selection, setSelection] = useState<CodeSelection | null>(null);
  // Added or dismissed lines stay hidden only until that selection ends.
  const [dismissed, setDismissed] = useState<{ path: string; lines: CodeSelection } | null>(null);
  const shown =
    selection && !(dismissed?.path === path && sameLines(selection, dismissed.lines)) ? selection : null;
  const latest = useRef({ shown, path, root });
  latest.current = { shown, path, root };
  const content = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!active || !root) {
      setSelection(null);
      return;
    }
    let frame = 0;
    let pointerDown = false;
    const read = () => {
      frame = 0;
      if (pointerDown) return;
      const next = readCodeSelection(root);
      if (!next) setDismissed(null);
      setSelection((current) => (sameLines(current, next) ? current : next));
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(read);
    };
    // The popup waits for the drag to finish instead of chasing the pointer.
    const down = (event: PointerEvent) => {
      if (content.current?.contains(event.target as Node)) return;
      pointerDown = true;
      setSelection(null);
      setDismissed(null);
    };
    const up = () => {
      if (!pointerDown) return;
      pointerDown = false;
      schedule();
    };
    document.addEventListener("selectionchange", schedule);
    // The editable diff draws a keyboard selection itself.
    root.addEventListener("keyup", schedule);
    root.addEventListener("pointerdown", down, true);
    root.addEventListener("focusout", schedule);
    document.addEventListener("pointerup", up, true);
    schedule();
    return () => {
      if (frame) cancelAnimationFrame(frame);
      document.removeEventListener("selectionchange", schedule);
      root.removeEventListener("keyup", schedule);
      root.removeEventListener("pointerdown", down, true);
      root.removeEventListener("focusout", schedule);
      document.removeEventListener("pointerup", up, true);
    };
  }, [active, root]);

  const add = useCallback(() => {
    const { shown: current, path: file } = latest.current;
    if (!current) return;
    setDismissed({ path: file, lines: current });
    const chatId = useWorkspaceStore.getState().activeChatId;
    if (!chatId) {
      toast.error("No active chat to add this to.", { description: "Open or create a chat first." });
      return;
    }
    appendCounter += 1;
    dispatch({
      type: "ENQUEUE_COMPOSER_APPEND",
      append: {
        id: `code-reference-${appendCounter}`,
        text: formatLineReference(file, current),
        chatId,
        source: "manual",
        preserveFocus: true,
      },
    });
  }, [dispatch]);

  // Off screen once the selection scrolls out of the viewer, so
  // hideWhenDetached hides the popup instead of leaving it behind.
  const anchorRect = useCallback(() => {
    const rect = latest.current.shown?.rect();
    const bounds = latest.current.root?.getBoundingClientRect();
    return rect && bounds &&
      rect.bottom > bounds.top && rect.top < bounds.bottom &&
      rect.right > bounds.left && rect.left < bounds.right
      ? rect
      : offScreenRect();
  }, []);

  // Capture so the editors' own Mod-L (CodeMirror selects a line) never runs.
  // A selection scrolled out of view leaves ⌘L to the editor.
  useShortcut("add-selection-to-chat", () => add(), {
    enabled: active && !!shown,
    capture: true,
    when: (event) => !!root && event.target instanceof Node && root.contains(event.target) && anchorRect() !== offScreenRect(),
  });

  return (
    <AddToChatPopover
      open={!!shown}
      anchorRect={anchorRect}
      contentRef={content}
      onAdd={add}
      onDismiss={() => { if (selection) setDismissed({ path, lines: selection }); }}
    />
  );
}

/** The floating "Add to chat ⌘L" action over a selection: code in a file or
 *  diff, or text in a terminal. The selection's owner keeps focus and handles
 *  ⌘L itself; `anchorRect` returns an off-screen rect once the selection
 *  scrolls away, so the popup hides instead of being left behind. */
export function AddToChatPopover({
  open,
  anchorRect,
  contentRef,
  onAdd,
  onDismiss,
}: {
  open: boolean;
  anchorRect: () => DOMRect;
  contentRef?: Ref<HTMLDivElement>;
  onAdd: () => void;
  onDismiss: () => void;
}) {
  const anchor = useMemo(() => ({ current: { getBoundingClientRect: anchorRect } }), [anchorRect]);
  const keys = useShortcutText("add-selection-to-chat");
  const ariaKeys = useShortcutAriaKeys("add-selection-to-chat");

  return (
    <Popover open={open} onOpenChange={(next) => { if (!next) onDismiss(); }}>
      <PopoverAnchor virtualRef={anchor} />
      <PopoverContent
        ref={contentRef}
        side="top"
        align="start"
        size="fit"
        // The action is an inline floating group that draws its own surface.
        surface="bare"
        hideWhenDetached
        updatePositionStrategy="always"
        data-add-to-chat=""
        // The selection's editor keeps focus, so ⌘L and typing still reach it.
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => event.preventDefault()}
        onFocusOutside={(event) => event.preventDefault()}
      >
        <Toolbar size="inline" aria-label="Selection actions">
          <Button
            variant="ghost"
            size="inline"
            aria-keyshortcuts={ariaKeys}
            onPointerDown={(event) => event.preventDefault()}
            onClick={onAdd}
          >
            <MessageSquarePlus />
            Add to chat
            {keys && <ButtonShortcut keys={keys} />}
          </Button>
        </Toolbar>
      </PopoverContent>
    </Popover>
  );
}
