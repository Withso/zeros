// ⌘F in a chat: the shared find bar at the top right of the transcript column,
// and the keys that open it and step from anywhere in the chat's pane.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";

import { navigationShortcutBlocked } from "@/renderer/shared/lib/navigation-shortcuts";
import { FindBar, findStepShortcut, isFindShortcut, NO_FIND_RESULT } from "@/renderer/shared/ui/find-bar";
import { layoutScrollHeight } from "@/renderer/shared/ui/motion/soft-motion";
import { useWorkspaceStore } from "@/renderer/state/store";
import { beginChatScrollNavigation } from "../chat-scroll-navigation";
import type { LiveAgentTextSource } from "../local-live-text";
import { hasShortcutPriorityClaim } from "../shortcut-priority";
import type { AgentMessage } from "../use-agent-session";
import { ChatFind, type ChatFindHost } from "./chat-find";
import type { FindFolds } from "./find-folds";
import type { FindTranscript } from "./find-rows";

/** Within this of its end, a chat goes on following the agent once find closes. */
const AT_END_PX = 32;

interface ChatFindBarProps extends Omit<FindTranscript, "readLive"> {
  /** This chat is on screen and owns the keyboard. */
  active: boolean;
  scroller: HTMLElement | null;
  /** The chat's composer while the Design canvas shows it. */
  composerSlotRef: RefObject<HTMLElement | null>;
  folds: FindFolds;
  liveTextSource?: LiveAgentTextSource;
  hasOlder: boolean;
  loadOlder: ChatFindHost["loadOlder"];
  onOpenChange: (open: boolean) => void;
}

export function ChatFindBar(props: ChatFindBarProps) {
  const { active, scroller, composerSlotRef, onOpenChange } = props;
  /** Counts each ⌘F while the bar is open; 0 is closed. */
  const [request, setRequest] = useState(0);
  const find = useRef<ChatFind | null>(null);
  const returnFocus = useRef<Element | null>(null);
  if (!active && request) setRequest(0);
  const open = active && request > 0 && !!scroller;
  useEffect(() => onOpenChange(open), [open, onOpenChange]);

  useEffect(() => {
    if (!active || !scroller) return;
    const handler = (event: KeyboardEvent) => {
      const step = open ? findStepShortcut(event) : null;
      if (!step && !isFindShortcut(event)) return;
      if (hasShortcutPriorityClaim() || navigationShortcutBlocked(event)) return;
      if (useWorkspaceStore.getState().activePage !== "workspace") return;
      const { target } = event;
      if (!(target instanceof Element) || !ownsKey(target, scroller, composerSlotRef.current)) return;
      event.preventDefault();
      event.stopPropagation();
      if (step) return find.current?.step(step);
      if (!open) returnFocus.current = document.activeElement;
      setRequest((count) => count + 1);
    };
    window.addEventListener("keydown", handler, true);
    return () => window.removeEventListener("keydown", handler, true);
  }, [active, scroller, composerSlotRef, open]);

  const close = useCallback(() => {
    setRequest(0);
    const back = returnFocus.current;
    returnFocus.current = null;
    if (back instanceof HTMLElement && back.isConnected) back.focus({ preventScroll: true });
  }, []);

  return open ? <OpenBar {...props} scroller={scroller} find={find} focusRequest={request} onClose={close} /> : null;
}

/** ⌘F goes to what holds the cursor. A file or a terminal finds in itself. */
function ownsKey(target: Element, scroller: HTMLElement, composerSlot: HTMLElement | null): boolean {
  if (target.closest(".cm-editor, .xterm, [data-find-bar]")) return false;
  const pane = scroller.closest("[data-pane-root]") ?? scroller.closest(".zeros-agent-surface");
  return target === document.body || target === document.documentElement || !!pane?.contains(target) ||
    !!composerSlot?.contains(target) || !!target.closest("[data-sidebar-column]");
}

function OpenBar({
  scroller,
  folds,
  turns,
  subagentChildren,
  editBaselines,
  live,
  liveTextSource,
  hasOlder,
  loadOlder,
  find,
  focusRequest,
  onClose,
}: ChatFindBarProps & {
  scroller: HTMLElement;
  find: { current: ChatFind | null };
  focusRequest: number;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [result, setResult] = useState(NO_FIND_RESULT);
  const frame = useRef<HTMLDivElement>(null);
  const load = useRef(loadOlder);
  useLayoutEffect(() => {
    load.current = loadOlder;
  });

  useLayoutEffect(() => {
    const own = new ChatFind({
      scroller,
      folds,
      onResult: setResult,
      covered: () => {
        const bar = frame.current?.querySelector("[data-find-bar]");
        return bar ? bar.getBoundingClientRect().bottom - scroller.getBoundingClientRect().top + 8 : 0;
      },
      loadOlder: (...read) => load.current(...read),
    });
    find.current = own;
    return () => {
      own.dispose();
      find.current = null;
      const atEnd = layoutScrollHeight(scroller) - scroller.scrollTop - scroller.clientHeight <= AT_END_PX;
      if (atEnd) beginChatScrollNavigation(scroller, { follow: true });
    };
  }, [scroller, folds, find]);

  const readLive = useMemo(() => liveTextSource && ((message: AgentMessage) =>
    message.kind === "text" ? liveTextSource.read(message)
      : message.kind === "tool" ? liveTextSource.readTool?.(message) ?? message : message), [liveTextSource]);
  const update = useCallback(
    () => find.current?.update({ turns, subagentChildren, editBaselines, live, readLive }, hasOlder),
    [find, turns, subagentChildren, editBaselines, live, readLive, hasOlder],
  );
  useLayoutEffect(update, [update]);
  // Text that streams outside React is counted as it grows.
  useEffect(() => (live ? liveTextSource?.subscribe(update) : undefined), [live, liveTextSource, update]);

  return (
    <div ref={frame} className="pointer-events-none absolute top-3 right-[var(--chat-aside-inset,0px)] left-0 z-2">
      <div className="mx-auto flex w-full max-w-(--chat-column) justify-end px-7">
        <FindBar
          className="pointer-events-auto"
          label="Find in chat"
          query={query}
          onQueryChange={(next) => {
            setQuery(next);
            find.current?.find(next);
          }}
          result={result}
          onStep={(direction) => find.current?.step(direction)}
          onClose={onClose}
          focusRequest={focusRequest}
        />
      </div>
    </div>
  );
}
