import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
  type RefObject,
} from "react";
import type { Terminal } from "@xterm/xterm";
import { cn } from "@/renderer/shared/ui/cn";
import { FindBar, NO_FIND_RESULT, findStepShortcut } from "@/renderer/shared/ui/find-bar";
import { findBarKey } from "../../state/find-bar-key";
import { useShortcut } from "../../state/shortcuts";
import { isEditableHotkeyTarget } from "../editable-target";
import { TerminalSearch } from "./terminal-search";
import "./terminal-find.css";

/** `top-2` and `bottom-2` below. */
const BAR_INSET = 8;
const PANEL = "[data-terminal-panel], [data-terminal-workbench]";

/** A key belongs to a terminal from inside it, and from around it: its toolbar,
 * or the tab a click leaves the cursor on. A field keeps its keys. */
function ownsKey(target: EventTarget | null, terminal: Terminal | null): boolean {
  const element = terminal?.element;
  if (!element || !(target instanceof Element) || target.closest("[data-find-bar]")) return false;
  if (element.contains(target)) return true;
  const panel = element.closest(PANEL);
  if (!panel || isEditableHotkeyTarget(target)) return false;
  return target.closest(PANEL) === panel ||
    (panel.matches("[data-terminal-workbench]") && !!target.closest('[data-workbench-tab][aria-selected="true"]'));
}

/** `active` is false while the terminal is hidden, which closes the bar. Before
 * a log has a line `empty` is true: no bar opens then, but one that is open
 * stays, because a new run starts with an empty log. */
export function useTerminalFind(terminal: RefObject<Terminal | null>, active: boolean, empty = false): {
  open: boolean;
  bar: ReactNode;
} {
  /** Counts each ⌘F while the bar is open; 0 is closed. */
  const [request, setRequest] = useState(0);
  const search = useRef<TerminalSearch | null>(null);
  if (!active && request) setRequest(0);
  const open = active && request > 0;
  const usable = active && (open || !empty);
  // Before the shell.
  useShortcut("find", () => setRequest((count) => count + 1), {
    enabled: usable,
    capture: true,
    when: (event) => ownsKey(event.target, terminal.current),
  });
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const step = findStepShortcut(event);
      if (!step || !ownsKey(event.target, terminal.current)) return;
      event.preventDefault();
      event.stopPropagation();
      search.current?.step(step);
    };
    // Before ⇧⌘G reaches Git, and before the shell.
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, terminal]);
  return {
    open,
    bar: open && terminal.current && (
      <TerminalFindBar
        terminal={terminal.current}
        search={search}
        focusRequest={request}
        onClose={() => {
          setRequest(0);
          terminal.current?.focus();
        }}
      />
    ),
  };
}

function TerminalFindBar({ terminal, search, focusRequest, onClose }: {
  terminal: Terminal;
  search: MutableRefObject<TerminalSearch | null>;
  focusRequest: number;
  onClose: () => void;
}) {
  const frame = useRef<HTMLDivElement>(null);
  const [result, setResult] = useState(NO_FIND_RESULT);
  const [aside, setAside] = useState(false);
  const wantsAside = useRef(false);
  /** The mouse is on the bar and may click the same arrow again, so it stays. */
  const clicking = useRef(false);
  useLayoutEffect(() => {
    const own = new TerminalSearch(terminal, setResult, {
      covers(screenRow, endCell) {
        const bar = frame.current?.firstElementChild?.getBoundingClientRect();
        const around = frame.current?.parentElement?.getBoundingClientRect();
        const screen = terminal.element?.querySelector(".xterm-screen")?.getBoundingClientRect();
        return !!bar && !!around && !!screen &&
          screen.top + screenRow * (screen.height / terminal.rows) < around.top + BAR_INSET + bar.height &&
          screen.left + endCell * (screen.width / terminal.cols) > bar.left;
      },
      moveAside(next) {
        wantsAside.current = next;
        if (!clicking.current) setAside(next);
      },
    });
    search.current = own;
    return () => {
      own.dispose();
      search.current = null;
    };
  }, [terminal, search]);
  return (
    // Beside the thumb of the scroll bar, and never wider than the terminal. In
    // the narrowest pane the count gives its room to the field.
    <div
      ref={frame}
      onMouseDown={() => {
        clicking.current = true;
      }}
      onKeyDownCapture={() => {
        clicking.current = false;
      }}
      onMouseLeave={() => {
        clicking.current = false;
        setAside(wantsAside.current);
      }}
      className={cn(
        "@container/find pointer-events-none absolute inset-x-2 z-1 flex justify-end",
        aside ? "bottom-2" : "top-2",
      )}
    >
      <FindBar
        className="pointer-events-auto @max-[15rem]/find:[&>[data-find-count]]:hidden"
        label="Find in terminal"
        onQueryChange={(query) => search.current?.find(query)}
        result={result}
        onStep={(direction) => search.current?.step(direction)}
        onClose={onClose}
        keyAction={findBarKey}
        focusRequest={focusRequest}
      />
    </div>
  );
}
