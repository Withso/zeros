// ⌘F in a chat: the shared find bar at the top right of the transcript column,
// and the keys that open it and step from anywhere in the chat's pane.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";

import { navigationShortcutBlocked } from "@/renderer/shared/lib/navigation-shortcuts";
import { FindBar, findStepShortcut, NO_FIND_RESULT } from "@/renderer/shared/ui/find-bar";
import { layoutScrollHeight } from "@/renderer/shared/ui/motion/soft-motion";
import { findBarKey } from "@/renderer/state/find-bar-key";
import { useShortcut } from "@/renderer/state/shortcuts";
import { useWorkspaceStore } from "@/renderer/state/store";
import { chatOwnsKey } from "../chat-key-owner";
import { beginChatScrollNavigation } from "../chat-scroll-navigation";
import type { LiveAgentTextSource } from "../local-live-text";
import { hasShortcutPriorityClaim } from "../shortcut-priority";
import { useFindSteps } from "../next/chat/steps/use-find-steps";
import type { AgentMessage } from "../use-agent-session";
import { ChatFind, type ChatFindTranscript } from "./chat-find";
import type { FindFolds } from "./find-folds";
import type { FindHistoryHost } from "./find-history";

/** Within this of its end, a chat goes on following the agent once find closes. */
const AT_END_PX = 32;

interface ChatFindBarProps extends Omit<ChatFindTranscript, "readLive" | "steps"> {
  /** This chat is on screen and owns the keyboard. */
  active: boolean;
  scroller: HTMLElement | null;
  /** The chat's composer while the Design canvas shows it. */
  composerSlotRef: RefObject<HTMLElement | null>;
  folds: FindFolds;
  /** A permission or question above the composer takes the keys. */
  cardHoldsKeyboard: boolean;
  liveTextSource?: LiveAgentTextSource;
  hasOlder: boolean;
  history: FindHistoryHost;
  onOpenChange: (open: boolean) => void;
}

export function ChatFindBar(props: ChatFindBarProps) {
  const { active, scroller, composerSlotRef, cardHoldsKeyboard, onOpenChange } = props;
  /** Counts each ⌘F while the bar is open; 0 is closed. */
  const [request, setRequest] = useState(0);
  const find = useRef<ChatFind | null>(null);
  const returnFocus = useRef<Element | null>(null);
  if (!active && request) setRequest(0);
  const open = active && request > 0 && !!scroller;
  useEffect(() => onOpenChange(open), [open, onOpenChange]);

  const owns = useCallback((event: KeyboardEvent) =>
    !hasShortcutPriorityClaim() && !navigationShortcutBlocked(event) && useWorkspaceStore.getState().activePage === "workspace" &&
    !!scroller && event.target instanceof Element && ownsKey(event.target, scroller, composerSlotRef.current), [scroller, composerSlotRef]);
  useShortcut("find", () => {
    if (!open) {
      returnFocus.current = document.activeElement;
      cardArrived.current = false;
    }
    setRequest((count) => count + 1);
  }, { enabled: active, capture: true, when: owns });
  useEffect(() => {
    if (!open) return;
    const handler = (event: KeyboardEvent) => {
      const step = findStepShortcut(event);
      if (!step || !owns(event)) return;
      event.preventDefault();
      event.stopPropagation();
      find.current?.step(step);
    };
    window.addEventListener("keydown", handler, true);
    return () => window.removeEventListener("keydown", handler, true);
  }, [open, owns]);

  // Such a card takes the cursor from the composer when it arrives, so closing
  // find does not give it back while the card waits.
  const cardArrived = useRef(false);
  useEffect(() => {
    cardArrived.current = cardHoldsKeyboard;
  }, [cardHoldsKeyboard]);

  const close = useCallback(() => {
    setRequest(0);
    const back = returnFocus.current;
    returnFocus.current = null;
    if (!(back instanceof HTMLElement) || !back.isConnected || (back.isContentEditable && cardArrived.current)) return;
    back.focus({ preventScroll: true });
  }, []);

  return open ? <OpenBar {...props} scroller={scroller} find={find} focusRequest={request} onClose={close} /> : null;
}

/** ⌘F goes to what holds the cursor. A file or a terminal finds in itself. */
function ownsKey(target: Element, scroller: HTMLElement, composerSlot: HTMLElement | null): boolean {
  if (target.closest(".cm-editor, .xterm, [data-find-bar]")) return false;
  return chatOwnsKey(target, scroller, composerSlot) || !!target.closest("[data-sidebar-column]");
}

function OpenBar({
  scroller,
  folds,
  messages,
  turns,
  subagentChildren,
  editBaselines,
  live,
  liveTextSource,
  hasOlder,
  history,
  find,
  focusRequest,
  onClose,
}: ChatFindBarProps & {
  scroller: HTMLElement;
  find: { current: ChatFind | null };
  focusRequest: number;
  onClose: () => void;
}) {
  const [result, setResult] = useState(NO_FIND_RESULT);
  const frame = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const own = new ChatFind({
      scroller,
      folds,
      history,
      onResult: setResult,
      covered: () => {
        const bar = frame.current?.querySelector("[data-find-bar]");
        return bar ? bar.getBoundingClientRect().bottom - scroller.getBoundingClientRect().top + 8 : 0;
      },
    });
    find.current = own;
    return () => {
      own.dispose();
      find.current = null;
      const atEnd = layoutScrollHeight(scroller) - scroller.scrollTop - scroller.clientHeight <= AT_END_PX;
      if (atEnd) beginChatScrollNavigation(scroller, { follow: true });
    };
  }, [scroller, folds, history, find]);

  const readLive = useMemo(() => liveTextSource && ((message: AgentMessage) =>
    message.kind === "text" ? liveTextSource.read(message)
      : message.kind === "tool" ? liveTextSource.readTool?.(message) ?? message : message), [liveTextSource]);
  const steps = useFindSteps();
  const update = useCallback(
    () => find.current?.update({ messages, turns, subagentChildren, editBaselines, live, readLive, steps }, hasOlder),
    [find, messages, turns, subagentChildren, editBaselines, live, readLive, steps, hasOlder],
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
          onQueryChange={(next) => find.current?.find(next)}
          result={result}
          onStep={(direction) => find.current?.step(direction)}
          onClose={onClose}
          keyAction={findBarKey}
          focusRequest={focusRequest}
        />
      </div>
    </div>
  );
}
