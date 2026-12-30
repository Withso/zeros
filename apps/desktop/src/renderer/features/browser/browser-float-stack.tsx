// ──────────────────────────────────────────────────────────
// The Browser deck over the chat column
// ──────────────────────────────────────────────────────────
//
// Floated Browser tabs and every working agent's page share one deck in a
// corner of the chat column (12A, N10, N11, N14). A floated tab moves its
// live viewport into its card's slot (see browser-float-store.ts); an agent
// card attaches the native page itself (browser-deck-agent-card.tsx). This
// file owns the deck: order, tuck and spread, drag to a corner, and resizing
// from the free corner. Neither kind of card draws an accent border or glow;
// an agent card waiting for approval draws a yellow ring.

import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { AppWindow, PanelRightOpen, X } from "lucide-react";
import type { BrowserSessionState } from "@zeros/protocol/browser-tools";

import { openSession } from "../../state/open-session";
import { useWorkspaceDispatch, useWorkspaceStore } from "../../state/store";
import {
  workbenchScopeForFolder,
  workbenchScopeKey,
} from "../../state/workspace-store";
import { cn } from "../../shared/ui/cn";
import { toast } from "../../shared/ui/primitives/elements";
import { IconButton } from "../../shared/ui/primitives/icon-button";
import { Toolbar, Tooltip } from "../../shared/ui/primitives";
import { requestWorkbenchRestore } from "../../shell/workbench/workbench-visibility-controller";
import { beginDesignPointerGesture } from "../design-workspace/design-pointer-gesture";
import { useAgentSessions } from "../agent/sessions-hooks";
import {
  browserAgentDisplayName,
  useBrowserTakeOver,
} from "./agent-browser-tab-chrome";
import { browserFrameName } from "./browser-frame-name";
import { browserStopFailedCopy } from "./browser-notice-copy";
import {
  browserPictureInPictureShouldResetHidden,
  browserPictureInPictureSize,
  browserPictureInPictureTitle,
} from "./browser-agent-picture-in-picture";
import {
  BROWSER_DECK_BAR_PX,
  browserDeckAgentJoins,
  browserDeckAgentScale,
  browserDeckAgentState,
  browserDeckCornerSides,
  browserDeckOffsets,
  browserDeckOrder,
  browserDeckOverflow,
  nearestBrowserDeckCorner,
  nextBrowserDeckDone,
  type BrowserDeckAgentState,
  type BrowserDeckCorner,
} from "./browser-deck";
import { BrowserDeckAgentCard } from "./browser-deck-agent-card";
import {
  clampBrowserFloatViewport,
  closeBrowserFloat,
  dockBrowserTab,
  registerBrowserFloatSlot,
  setBrowserFloatResting,
  resizeBrowserFloat,
  setBrowserAgentPipSurface,
  setBrowserDeckCorner,
  useBrowserDeckCorner,
  useBrowserFloatEntries,
  type BrowserFloatEntry,
  type BrowserFloatViewport,
} from "./browser-float-store";
import { useBrowserSessionActivities } from "./browser-session-activity-store";
import {
  browserWindowUnavailableReason,
  openBrowserWindow,
} from "./browser-window-actions";

const STACK_EDGE_PX = 16;
/** Smallest float a resize makes; the action island still fits. */
const MIN_FLOAT_WIDTH = 160;
const MIN_FLOAT_HEIGHT = 100;
/** A corner resize never enlarges the page past its actual size. */
const MAX_FLOAT_SCALE = 1;

export type BrowserFloatResizeHandle =
  | "left"
  | "top"
  | "top-left"
  | "top-right"
  | "bottom-left";

/** Largest float one stack share holds, keeping the stack's edge gutters. */
export function browserFloatMaxSize(input: {
  availableWidth: number;
  availableHeight: number;
}): { width: number; height: number } {
  return {
    width: Math.max(1, input.availableWidth - 2 * STACK_EDGE_PX),
    height: Math.max(1, input.availableHeight - 2 * STACK_EDGE_PX),
  };
}

/** Fits a float to the shared picture-in-picture budget while keeping the
 * page's exact aspect ratio (the PiP minimums would otherwise crop tall,
 * phone-sized viewports). A tall page still floats at least as wide as the
 * smallest resize while the height allows. A resized float keeps its own
 * scale and shrinks only while the available area cannot hold it. */
export function browserFloatSize(input: {
  availableWidth: number;
  availableHeight: number;
  viewport: BrowserFloatViewport;
  scale?: number;
}): { width: number; height: number; scale: number } {
  const max = browserFloatMaxSize(input);
  const fit = Math.min(
    max.width / input.viewport.width,
    max.height / input.viewport.height,
  );
  let scale: number;
  if (input.scale === undefined) {
    const budget = browserPictureInPictureSize({
      availableWidth: input.availableWidth,
      availableHeight: input.availableHeight,
      sourceViewport: input.viewport,
    });
    scale = Math.max(
      Math.min(
        budget.width / input.viewport.width,
        budget.height / input.viewport.height,
      ),
      Math.min(MIN_FLOAT_WIDTH / input.viewport.width, fit),
    );
  } else {
    scale = Math.min(input.scale, fit);
  }
  return {
    width: Math.max(1, Math.round(input.viewport.width * scale)),
    height: Math.max(1, Math.round(input.viewport.height * scale)),
    scale,
  };
}

/** One resize step from the gesture's start. The float is anchored at its
 * bottom-right corner, so the left and top edges follow the pointer and
 * reflow the page at a fixed scale. A corner keeps the page's layout and
 * scales it, following the free edge the pointer pulls furthest. Limits the
 * start size already breaks widen to it, so the first move never jumps. */
export function browserFloatResize(
  start: {
    handle: BrowserFloatResizeHandle;
    viewport: BrowserFloatViewport;
    scale: number;
    maxWidth: number;
    maxHeight: number;
  },
  dx: number,
  dy: number,
): { viewport: BrowserFloatViewport; scale: number } {
  const { handle, viewport, scale } = start;
  const width = Math.max(1, viewport.width * scale);
  const height = Math.max(1, viewport.height * scale);
  const minWidth = Math.min(MIN_FLOAT_WIDTH, width);
  const minHeight = Math.min(MIN_FLOAT_HEIGHT, height);
  const maxWidth = Math.max(start.maxWidth, width);
  const maxHeight = Math.max(start.maxHeight, height);
  const clamp = (value: number, low: number, high: number) =>
    Math.min(high, Math.max(low, value));
  if (handle === "left") {
    return {
      viewport: clampBrowserFloatViewport({
        width: clamp(width - dx, minWidth, maxWidth) / scale,
        height: viewport.height,
      }),
      scale,
    };
  }
  if (handle === "top") {
    return {
      viewport: clampBrowserFloatViewport({
        width: viewport.width,
        height: clamp(height - dy, minHeight, maxHeight) / scale,
      }),
      scale,
    };
  }
  const growX = (width - dx) / width;
  const growY = (height - dy) / height;
  const grow =
    handle === "top-left"
      ? Math.max(growX, growY)
      : handle === "top-right"
        ? growY
        : growX;
  const lowest = Math.max(minWidth / width, minHeight / height);
  const highest = Math.min(
    maxWidth / width,
    maxHeight / height,
    Math.max(1, MAX_FLOAT_SCALE / scale),
  );
  return { viewport, scale: scale * clamp(grow, lowest, highest) };
}

/** The floated site's name: its host, keeping the port that tells local dev
 * servers apart, else the page title. */
export function browserFloatTitle(
  title: string | undefined,
  url: string | undefined,
): string {
  try {
    const host = url ? new URL(url).host.replace(/^www\./, "") : "";
    if (host) return host;
  } catch {
    // Not an absolute URL; fall back to the title.
  }
  return browserPictureInPictureTitle(title, url);
}


// ── Deck ─────────────────────────────────────────────────

type DeckCard =
  | { kind: "float"; key: string; entry: BrowserFloatEntry }
  | {
      kind: "agent";
      key: string;
      activity: BrowserSessionState;
      state: BrowserDeckAgentState;
    };

/** Corner classes, written out so every one compiles. */
const DECK_CORNER_CLASS: Record<BrowserDeckCorner, string> = {
  "bottom-right": "right-4 bottom-4",
  "bottom-left": "bottom-4 left-4",
  "top-right": "top-4 right-4",
  "top-left": "top-4 left-4",
};

/** The free corner's resize grip: opposite the corner the deck holds. */
const DECK_RESIZE_GRIP: Record<BrowserDeckCorner, { className: string; cursor: string }> = {
  "bottom-right": { className: "-top-1 -left-1 cursor-nwse-resize", cursor: "nwse-resize" },
  "bottom-left": { className: "-top-1 -right-1 cursor-nesw-resize", cursor: "nesw-resize" },
  "top-right": { className: "-bottom-1 -left-1 cursor-nesw-resize", cursor: "nesw-resize" },
  "top-left": { className: "-right-1 -bottom-1 cursor-nwse-resize", cursor: "nwse-resize" },
};

const DECK_COUNT_CLASS: Record<BrowserDeckCorner, string> = {
  "bottom-right": "-top-6 right-0",
  "bottom-left": "-top-6 left-0",
  "top-right": "right-0 -bottom-6",
  "top-left": "-bottom-6 left-0",
};

function agentKey(browserSessionId: string): string {
  return `agent:${browserSessionId}`;
}

/** The agents' pages that join the deck: every one the agent has, or just
 * finished, whose tab is not on screen (N14). */
function useDeckAgentCards(workbenchCollapsed: boolean): {
  cards: Extract<DeckCard, { kind: "agent" }>[];
  hide: (browserSessionId: string) => void;
} {
  const activities = useBrowserSessionActivities();
  // The chat column stays mounted, invisible, behind Home and Settings, but a
  // native page ignores CSS visibility: agent cards join only while the
  // workspace is on screen.
  const workspaceShown = useWorkspaceStore(
    (state) => state.activePage === "workspace",
  );
  const visibleConversation = useWorkspaceStore((state) => {
    if (workbenchCollapsed || state.activePage !== "workspace") return null;
    const scoped = state.workbenchByScope[workbenchScopeKey(state)];
    const active = scoped?.tabs.find((tab) => tab.id === scoped.activeId);
    return active?.type === "browser"
      ? (active.browserConversationId ?? null)
      : null;
  });
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set());
  const [done, setDone] = useState<ReadonlyMap<string, number>>(
    () => new Map(),
  );
  const hiddenRef = useRef(hidden);
  hiddenRef.current = hidden;
  const previousRef = useRef<{
    agent: Set<string>;
    active: Map<string, boolean>;
  }>({ agent: new Set(), active: new Map() });

  // Done cards linger, then leave; a card the person hid comes back when the
  // agent takes its page again.
  useEffect(() => {
    const previous = previousRef.current;
    const now = Date.now();
    setDone((current) => {
      const next = nextBrowserDeckDone({
        previousAgentSessions: previous.agent,
        activities,
        done: current,
        now,
      });
      return next.size === current.size &&
        [...next].every(([id, until]) => current.get(id) === until)
        ? current
        : next;
    });
    setHidden((current) => {
      let changed = false;
      const next = new Set(current);
      for (const activity of activities) {
        const active = activity.actor === "agent" && activity.status !== "closed";
        if (
          browserPictureInPictureShouldResetHidden({
            previousAgentActive:
              previous.active.get(activity.browserSessionId) ?? false,
            currentAgentActive: active,
            previousSessionId: activity.browserSessionId,
            currentSessionId: activity.browserSessionId,
          }) &&
          next.delete(activity.browserSessionId)
        ) {
          changed = true;
        }
      }
      return changed ? next : current;
    });
    previousRef.current = {
      agent: new Set(
        activities
          .filter(
            (activity) =>
              activity.status !== "closed" &&
              (activity.actor === "agent" || activity.paused) &&
              activity.conversationId !== visibleConversation &&
              !hiddenRef.current.has(activity.browserSessionId),
          )
          .map((activity) => activity.browserSessionId),
      ),
      active: new Map(
        activities.map((activity) => [
          activity.browserSessionId,
          activity.actor === "agent" && activity.status !== "closed",
        ]),
      ),
    };
  }, [activities, visibleConversation]);

  useEffect(() => {
    if (done.size === 0) return;
    const soonest = Math.min(...done.values());
    const timer = window.setTimeout(
      () =>
        setDone((current) => {
          const now = Date.now();
          const next = new Map(
            [...current].filter(([, until]) => until > now),
          );
          return next.size === current.size ? current : next;
        }),
      Math.max(0, soonest - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [done]);

  const cards = useMemo(() => {
    if (!workspaceShown) return [];
    return activities.flatMap((activity) => {
      const state = browserDeckAgentState(
        activity,
        done.has(activity.browserSessionId),
      );
      return browserDeckAgentJoins({
        state,
        tabVisible: activity.conversationId === visibleConversation,
        hidden: hidden.has(activity.browserSessionId),
      }) && state
        ? [
            {
              kind: "agent" as const,
              key: agentKey(activity.browserSessionId),
              activity,
              state,
            },
          ]
        : [];
    });
  }, [activities, done, hidden, visibleConversation, workspaceShown]);
  const hide = useCallback(
    (browserSessionId: string) =>
      setHidden((current) => new Set(current).add(browserSessionId)),
    [],
  );
  return { cards, hide };
}

export function BrowserFloatStack({
  onRevealWorkbench,
  workbenchCollapsed = false,
}: {
  onRevealWorkbench: () => void;
  /** An agent's page joins the deck while its tab is off screen. */
  workbenchCollapsed?: boolean;
}) {
  const scope = useWorkspaceStore(workbenchScopeKey);
  const entries = useBrowserFloatEntries(scope);
  const agents = useDeckAgentCards(workbenchCollapsed);
  const corner = useBrowserDeckCorner();
  const sides = browserDeckCornerSides(corner);
  const overlayRef = useRef<HTMLDivElement>(null);
  const [bounds, setBounds] = useState({ width: 0, height: 0 });
  const [front, setFront] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [drag, setDrag] = useState<{ x: number; y: number } | null>(null);
  const [agentScale, setAgentScale] = useState<ReadonlyMap<string, number>>(
    () => new Map(),
  );
  const [joinOrderState, setJoinOrder] = useState<readonly string[]>([]);
  const seenRef = useRef<ReadonlySet<string>>(new Set());

  const cards = useMemo<DeckCard[]>(
    () => [
      ...entries.map((entry) => ({
        kind: "float" as const,
        key: entry.key,
        entry,
      })),
      ...agents.cards,
    ],
    [agents.cards, entries],
  );
  const cardKeys = cards.map((card) => card.key);
  const cardKeyList = cardKeys.join("\u0000");
  // Oldest first, by when each card joined.
  const known = joinOrderState.filter((key) => cardKeys.includes(key));
  const joinOrder = [
    ...known,
    ...cardKeys.filter((key) => !known.includes(key)),
  ];

  // A tab floated just now comes to the front; an agent joining waits behind
  // the card the person is looking at.
  useEffect(() => {
    const keys = cardKeyList ? cardKeyList.split("\u0000") : [];
    const seen = seenRef.current;
    seenRef.current = new Set(keys);
    const newestFloat = [...keys]
      .reverse()
      .find((key) => !seen.has(key) && !key.startsWith("agent:"));
    if (newestFloat) setFront(newestFloat);
    else {
      // Keep the card on top that was there before anything joined.
      const settled = [...keys].reverse().find((key) => seen.has(key));
      setFront((current) =>
        current && keys.includes(current) ? current : (settled ?? keys.at(-1) ?? null),
      );
    }
    setJoinOrder((current) => {
      const kept = current.filter((key) => keys.includes(key));
      const next = [...kept, ...keys.filter((key) => !kept.includes(key))];
      return next.length === current.length &&
        next.every((key, index) => current[index] === key)
        ? current
        : next;
    });
  }, [cardKeyList]);

  const hasCards = cards.length > 0;
  useLayoutEffect(() => {
    const overlay = overlayRef.current;
    if (!hasCards || !overlay) return;
    const update = () => {
      const rect = overlay.getBoundingClientRect();
      setBounds((current) =>
        current.width === Math.round(rect.width) &&
        current.height === Math.round(rect.height)
          ? current
          : { width: Math.round(rect.width), height: Math.round(rect.height) },
      );
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(overlay);
    return () => observer.disconnect();
  }, [hasCards]);

  const deckRef = useCallback(
    (element: HTMLDivElement | null) =>
      setBrowserAgentPipSurface(
        element && corner === "bottom-right" ? element : null,
      ),
    [corner],
  );

  if (!hasCards) return null;
  const effectiveFront =
    front && cardKeys.includes(front) ? front : null;
  const order = browserDeckOrder(joinOrder, effectiveFront);
  const offsets = browserDeckOffsets(order.length, expanded);
  const overflow = browserDeckOverflow(order.length);
  const available = {
    availableWidth: bounds.width,
    availableHeight: Math.max(1, bounds.height - 2 * BROWSER_DECK_BAR_PX),
  };
  const maxBody = browserFloatMaxSize(available);
  const bodyOf = (card: DeckCard) => {
    if (card.kind === "float") {
      return browserFloatSize({
        ...available,
        viewport: card.entry.viewport,
        scale: card.entry.scale,
      });
    }
    const auto = browserPictureInPictureSize({
      ...available,
      sourceViewport: card.activity.sourceViewport,
    });
    const scale = agentScale.get(card.key) ?? 1;
    const width = Math.min(maxBody.width, Math.round(auto.width * scale));
    const height = Math.min(maxBody.height, Math.round(auto.height * scale));
    return { width, height, scale };
  };
  const frontCard = cards.find((card) => card.key === order[0])!;
  const frontBody = bodyOf(frontCard);
  // One bar each: a float's title bar, or an agent's status bar (the agent's
  // title bar shows only while its card is tucked behind, Q1).
  const box = {
    width: frontBody.width,
    height: frontBody.height + BROWSER_DECK_BAR_PX,
  };

  const startDrag = (event: React.PointerEvent<HTMLElement>) => {
    if (!event.isPrimary || event.button !== 0) return;
    if ((event.target as HTMLElement).closest("button")) return;
    event.preventDefault();
    const startX = event.clientX;
    const startY = event.clientY;
    let last = { x: startX, y: startY };
    setDrag({ x: 0, y: 0 });
    beginDesignPointerGesture({
      target: event.currentTarget,
      pointerId: event.pointerId,
      cursor: "grabbing",
      onMove: (move) => {
        last = { x: move.clientX, y: move.clientY };
        setDrag({ x: move.clientX - startX, y: move.clientY - startY });
      },
      onFinish: () => {
        const area = overlayRef.current?.getBoundingClientRect();
        if (area) setBrowserDeckCorner(nearestBrowserDeckCorner(last, area));
        setDrag(null);
      },
      onCancel: () => setDrag(null),
    });
  };

  const startResize = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!event.isPrimary || event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    const startX = event.clientX;
    const startY = event.clientY;
    // Pulling away from the held corner grows the card.
    const signX = sides.right ? 1 : -1;
    const signY = sides.bottom ? 1 : -1;
    const card = frontCard;
    const restoreFloat =
      card.kind === "float"
        ? { viewport: card.entry.viewport, scale: card.entry.scale }
        : null;
    const restoreScale = agentScale.get(card.key);
    beginDesignPointerGesture({
      target: event.currentTarget,
      pointerId: event.pointerId,
      cursor: DECK_RESIZE_GRIP[corner].cursor,
      onMove: (move) => {
        const dx = (move.clientX - startX) * signX;
        const dy = (move.clientY - startY) * signY;
        if (card.kind === "float") {
          resizeBrowserFloat(
            card.key,
            browserFloatResize(
              {
                handle: "top-left",
                viewport: card.entry.viewport,
                scale: frontBody.scale,
                maxWidth: maxBody.width,
                maxHeight: maxBody.height,
              },
              dx,
              dy,
            ),
          );
          return;
        }
        const next = browserDeckAgentScale(
          {
            scale: restoreScale ?? 1,
            width: frontBody.width,
            height: frontBody.height,
          },
          -dx,
          -dy,
          maxBody,
        );
        setAgentScale((current) => new Map(current).set(card.key, next));
      },
      onFinish: () => undefined,
      onCancel: () => {
        if (restoreFloat) resizeBrowserFloat(card.key, restoreFloat);
        else
          setAgentScale((current) => {
            const next = new Map(current);
            if (restoreScale === undefined) next.delete(card.key);
            else next.set(card.key, restoreScale);
            return next;
          });
      },
    });
  };

  return (
    <div
      ref={overlayRef}
      className="z-chrome pointer-events-none absolute inset-0"
      data-testid="browser-float-stack"
      data-browser-deck-area=""
    >
      <div
        ref={deckRef}
        className={cn("absolute", DECK_CORNER_CLASS[corner])}
        style={{
          width: box.width,
          height: box.height,
          transform: drag ? `translate(${drag.x}px, ${drag.y}px)` : undefined,
        }}
        data-testid="browser-deck"
        data-corner={corner}
        data-expanded={expanded || undefined}
        onPointerEnter={() => setExpanded(true)}
        onPointerLeave={() => setExpanded(false)}
        onFocusCapture={() => setExpanded(true)}
        onBlurCapture={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) {
            setExpanded(false);
          }
        }}
      >
        {order.map((key, index) => {
          const card = cards.find((candidate) => candidate.key === key)!;
          const placement = offsets[index]!;
          if (!placement.visible) return null;
          const isFront = index === 0;
          const style: React.CSSProperties = {
            inset: 0,
            zIndex: order.length - index,
            transform: placement.offset
              ? `translateY(${sides.bottom ? -placement.offset : placement.offset}px)`
              : undefined,
          };
          const motion =
            "transition-transform duration-slow ease-move motion-reduce:transition-none";
          return card.kind === "float" ? (
            <BrowserFloatBox
              key={key}
              entry={card.entry}
              size={isFront ? frontBody : bodyOf(card)}
              front={isFront}
              moving={drag !== null}
              className={motion}
              style={style}
              onBringToFront={() => setFront(key)}
              onTitlePointerDown={startDrag}
              onRevealWorkbench={onRevealWorkbench}
            />
          ) : (
            <DeckAgentCard
              key={key}
              card={card}
              front={isFront}
              moving={drag !== null}
              body={isFront ? frontBody : bodyOf(card)}
              className={motion}
              style={style}
              onBringToFront={() => setFront(key)}
              onTitlePointerDown={startDrag}
              onHide={() => agents.hide(card.activity.browserSessionId)}
              onRevealWorkbench={onRevealWorkbench}
            />
          );
        })}
        <div
          aria-hidden="true"
          data-deck-resize={corner}
          className={cn(
            "pointer-events-auto absolute z-chrome size-3 touch-none",
            DECK_RESIZE_GRIP[corner].className,
          )}
          onPointerDown={startResize}
        />
        {overflow > 0 ? (
          <span
            className={cn(
              "bg-bg2 border-border2 text-fg2 absolute rounded-full border px-1.5 text-3xxs leading-4",
              DECK_COUNT_CLASS[corner],
            )}
            aria-label={`${overflow} more in the deck`}
          >
            +{overflow}
          </span>
        ) : null}
      </div>
    </div>
  );
}

function DeckAgentCard({
  card,
  onRevealWorkbench,
  ...props
}: {
  card: Extract<DeckCard, { kind: "agent" }>;
  front: boolean;
  moving: boolean;
  body: { width: number; height: number };
  className?: string;
  style?: React.CSSProperties;
  onBringToFront: () => void;
  onTitlePointerDown: (event: React.PointerEvent<HTMLElement>) => void;
  onHide: () => void;
  onRevealWorkbench: () => void;
}) {
  const dispatch = useWorkspaceDispatch();
  const sessions = useAgentSessions();
  const { activity } = card;
  const conversationId = activity.conversationId;
  const chatFolder = useWorkspaceStore(
    (state) =>
      state.chats.find((chat) => chat.id === conversationId)?.folder ?? null,
  );
  const tabId = useWorkspaceStore((state) => {
    const scoped = state.workbenchByScope[workbenchScopeForFolder(chatFolder)];
    return scoped?.tabs.find(
      (tab) =>
        tab.type === "browser" && tab.browserConversationId === conversationId,
    )?.id;
  });
  const { pending, resume } = useBrowserTakeOver(activity.browserSessionId);
  const [stopping, setStopping] = useState(false);
  const [stopFailed, setStopFailed] = useState(false);
  const openChat = () => openSession(dispatch, conversationId);
  const open = () => {
    openChat();
    if (tabId) {
      dispatch({
        type: "ACTIVATE_WORKBENCH_TAB",
        id: tabId,
        scope: workbenchScopeForFolder(chatFolder),
      });
    }
    onRevealWorkbench();
  };
  return (
    <BrowserDeckAgentCard
      {...props}
      activity={activity}
      state={card.state}
      onOpen={open}
      onOpenChat={openChat}
      stopping={stopping}
      stopFailed={
        // A page that finished or was handed back has nothing left to stop.
        stopFailed && card.state !== "done" && card.state !== "paused"
          ? {
              ...browserStopFailedCopy(browserAgentDisplayName(activity)),
              onDismiss: () => setStopFailed(false),
            }
          : null
      }
      onStop={() => {
        setStopping(true);
        void sessions
          .stopBrowserUse(conversationId, activity.browserSessionId)
          .then(
            () => setStopFailed(false),
            () => setStopFailed(true),
          )
          .finally(() => setStopping(false));
      }}
      onResume={resume}
      resuming={pending}
    />
  );
}

const FLOAT_ACTIONS_HIDDEN =
  "opacity-0 transition-opacity duration-fast motion-reduce:transition-none group-hover/deck-bar:opacity-100 group-focus-within/deck-bar:opacity-100";

function BrowserFloatBox({
  entry,
  size,
  front,
  moving,
  className,
  style,
  onBringToFront,
  onTitlePointerDown,
  onRevealWorkbench,
}: {
  entry: BrowserFloatEntry;
  size: { width: number; height: number; scale: number };
  front: boolean;
  /** The deck is being dragged. */
  moving: boolean;
  className?: string;
  style?: React.CSSProperties;
  onBringToFront: () => void;
  onTitlePointerDown: (event: React.PointerEvent<HTMLElement>) => void;
  onRevealWorkbench: () => void;
}) {
  const dispatch = useWorkspaceDispatch();
  const tab = useWorkspaceStore((state) =>
    state.workbenchByScope[entry.scope]?.tabs.find(
      (candidate) => candidate.id === entry.tabId,
    ),
  );
  const slotRef = useCallback(
    (element: HTMLDivElement | null) => registerBrowserFloatSlot(entry.key, element),
    [entry.key],
  );
  const rests = front && !moving;
  useLayoutEffect(() => {
    setBrowserFloatResting(entry.key, rests);
    return () => setBrowserFloatResting(entry.key, false);
  }, [entry.key, rests]);
  const title = browserFloatTitle(tab?.title, tab?.url);
  const windowInput = {
    frameName: browserFrameName(entry.tabId, entry.scope),
    url: tab?.url ?? "",
    scope: entry.scope,
    agentPreview: Boolean(tab?.previewSource),
    title: tab?.title,
  };
  const windowUnavailable = browserWindowUnavailableReason(windowInput);
  const openInPanel = () => {
    dockBrowserTab(entry.key);
    dispatch({ type: "ACTIVATE_WORKBENCH_TAB", id: entry.tabId, scope: entry.scope });
    onRevealWorkbench();
  };
  const closeFloat = () => {
    if (closeBrowserFloat(entry.key)) requestWorkbenchRestore();
  };

  return (
    <section
      className={cn(
        // A ring, unlike a border, leaves the whole box to the page. Never an
        // accent: the bar says what the page is.
        "ring-border2 bg-bg1 pointer-events-auto absolute isolate flex flex-col overflow-hidden rounded-lg shadow-[var(--shadow-dropdown)] ring-1",
        className,
      )}
      style={style}
      aria-label={`Floating preview: ${title}`}
      data-testid="browser-tab-float"
      onPointerDown={front ? undefined : onBringToFront}
    >
      <header
        className="group/deck-bar border-border1 bg-bg2 flex h-7 shrink-0 items-center gap-1.5 border-b pr-1 pl-2.5"
        onPointerDown={front ? onTitlePointerDown : undefined}
      >
        <Tooltip label={tab?.url || title} side="bottom" align="start">
          <span className="text-fg1 min-w-0 flex-1 truncate text-3xxs">{title}</span>
        </Tooltip>
        {front ? (
          <Toolbar
            aria-label="Floating preview actions"
            className={cn("shrink-0", FLOAT_ACTIONS_HIDDEN)}
          >
            <Tooltip label="Dock preview">
              <IconButton size="compact" onClick={openInPanel} label="Open in right panel">
                <PanelRightOpen aria-hidden="true" />
              </IconButton>
            </Tooltip>
            <Tooltip label={windowUnavailable ?? "Preview window"}>
              <IconButton
                size="compact"
                disabled={windowUnavailable !== null}
                onClick={() => {
                  void openBrowserWindow(windowInput).then((result) => {
                    if (!result.ok) toast.error(result.message);
                  });
                }}
                label="Open in preview window"
              >
                <AppWindow aria-hidden="true" />
              </IconButton>
            </Tooltip>
            <IconButton size="compact" onClick={closeFloat} label="Close floating preview">
              <X aria-hidden="true" />
            </IconButton>
          </Toolbar>
        ) : null}
      </header>
      <div
        className="relative shrink-0"
        style={
          {
            width: size.width,
            height: size.height,
            "--zeros-browser-float-scale": String(size.scale),
          } as React.CSSProperties
        }
      >
        {/* Receives the tab's live viewport host; React never renders into it. */}
        <div ref={slotRef} className="absolute inset-0" />
      </div>
    </section>
  );
}
