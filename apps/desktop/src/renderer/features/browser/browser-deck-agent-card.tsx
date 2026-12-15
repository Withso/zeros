// An agent's page in the deck (N10, N14). The card's bars are renderer DOM
// around the live native page, so they never cover it. The status bar at the
// bottom is always there: who is working, what they are doing, and the one
// action that fits (frame 6). The front card's status bar is also its handle:
// drag it to move the deck, and hover it for Hide and Restore. A title bar
// naming the site shows only on cards tucked behind the front one, where it
// is the part that peeks out (frame 10, decision Q1). Only the deck's front
// card attaches the native page; the page parks under any overlay that
// crosses it (14A) and while the deck is dragged.

import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import {
  Check,
  CircleAlert,
  CircleStop,
  Globe2,
  Maximize2,
  Minus,
  MousePointer2,
  X,
} from "lucide-react";
import {
  browserControlBarCopy,
  type BrowserSessionState,
} from "@zeros/protocol/browser-tools";

import { nativeInvoke } from "../../platform/runtime";
import { cn } from "../../shared/ui/cn";
import { Button } from "../../shared/ui/primitives/button";
import { IconButton } from "../../shared/ui/primitives/icon-button";
import { Tooltip } from "../../shared/ui/primitives";
import { listenForNativeSurfaceOverlayIntent } from "../../shared/ui/native-surface-overlay";
import { browserAgentDisplayName } from "./agent-browser-tab-chrome";
import { browserPictureInPictureTitle } from "./browser-agent-picture-in-picture";
import {
  BROWSER_DECK_AGENT_STATE_LABEL,
  type BrowserDeckAgentState,
} from "./browser-deck";
import {
  nativeBrowserOverlayCoversSurface,
  NativeBrowserSurfaceCommandQueue,
  requestImmediateNativeBrowserSurfacePark,
} from "./native-browser-overlay";

export function browserDeckAgentSurfaceId(browserSessionId: string): string {
  return `browser-agent-pip:${browserSessionId}`;
}

/** Whether an overlay crosses the host (14A). The pre-open intent parks at
 * once; the rectangle check then reattaches if the overlay landed elsewhere. */
function useOverlayCover(
  enabled: boolean,
  browserSessionId: string,
  surfaceId: string,
  hostRef: React.RefObject<HTMLDivElement | null>,
): boolean {
  const [covered, setCovered] = useState(false);
  useEffect(() => {
    if (!enabled) {
      setCovered(false);
      return;
    }
    const measure = () => {
      const host = hostRef.current;
      return host
        ? nativeBrowserOverlayCoversSurface(
            document,
            () => host.getBoundingClientRect(),
            { width: window.innerWidth, height: window.innerHeight },
          )
        : false;
    };
    const refresh = () => setCovered(measure());
    refresh();
    const observer = new MutationObserver(refresh);
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["data-state", "role", "style"],
    });
    window.addEventListener("resize", refresh);
    const unlisten = listenForNativeSurfaceOverlayIntent((open) => {
      requestImmediateNativeBrowserSurfacePark(
        { overlayOpening: open, browserSessionId, surfaceId },
        (request) => {
          void nativeInvoke<boolean>("browser_session_park", request).catch(
            () => false,
          );
          return true;
        },
      );
      setCovered(open || measure());
    });
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", refresh);
      unlisten();
    };
  }, [browserSessionId, enabled, hostRef, surfaceId]);
  return covered;
}

/** Attaches the native page to the host while `live`, and keeps a snapshot
 * of it for the moments it is parked. */
function useDeckNativeSurface(input: {
  browserSessionId: string;
  url: string;
  live: boolean;
  front: boolean;
  hostRef: React.RefObject<HTMLDivElement | null>;
}): { parked: boolean; capture: string | null } {
  const { browserSessionId, live, front, hostRef } = input;
  const surfaceId = browserDeckAgentSurfaceId(browserSessionId);
  const [commands] = useState(() => new NativeBrowserSurfaceCommandQueue());
  const covered = useOverlayCover(front, browserSessionId, surfaceId, hostRef);
  const attached = live && front && !covered;
  const [capture, setCapture] = useState<string | null>(null);
  const captureUrlRef = useRef<string | null>(null);

  // A snapshot per address, refreshed whenever the page parks.
  useEffect(() => {
    if (!front) return;
    if (attached && captureUrlRef.current === input.url) return;
    let disposed = false;
    void nativeInvoke<{ dataUrl?: string | null }>("browser_session_capture", {
      browserSessionId,
    })
      .then((result) => {
        if (disposed || !result?.dataUrl) return;
        captureUrlRef.current = input.url;
        setCapture(result.dataUrl);
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
    };
  }, [attached, browserSessionId, front, input.url]);

  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!attached || !host) return;
    let disposed = false;
    let frame = 0;
    const attach = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (disposed || !host.isConnected) return;
        const rect = host.getBoundingClientRect();
        if (rect.width < 1 || rect.height < 1) return;
        void commands
          .enqueue(() =>
            nativeInvoke("browser_session_attach", {
              browserSessionId,
              surfaceId,
              bounds: {
                x: Math.round(rect.left),
                y: Math.round(rect.top),
                width: Math.round(rect.width),
                height: Math.round(rect.height),
              },
            }),
          )
          .catch(() => undefined);
      });
    };
    // The card moves without resizing: it slides forward when brought to the
    // front, and the chat column it sits in narrows or widens. Measure again
    // once the slide ends and whenever the deck's area changes, or the native
    // page stays where the card was.
    const card = host.parentElement;
    const area = host.closest<HTMLElement>("[data-browser-deck-area]");
    // Only the card's own slide: its bar's fading buttons end transitions too.
    const settled = (event: Event) => {
      if (event.target === card) attach();
    };
    const observer = new ResizeObserver(attach);
    observer.observe(host);
    if (area) observer.observe(area);
    card?.addEventListener("transitionend", settled);
    card?.addEventListener("transitioncancel", settled);
    window.addEventListener("resize", attach);
    attach();
    return () => {
      disposed = true;
      cancelAnimationFrame(frame);
      observer.disconnect();
      card?.removeEventListener("transitionend", settled);
      card?.removeEventListener("transitioncancel", settled);
      window.removeEventListener("resize", attach);
      void commands
        .enqueue(() =>
          nativeInvoke("browser_session_detach", { browserSessionId, surfaceId }),
        )
        .catch(() => undefined);
    };
  }, [attached, browserSessionId, commands, hostRef, surfaceId]);

  return { parked: !attached, capture };
}

export interface BrowserDeckAgentCardProps {
  activity: BrowserSessionState;
  state: BrowserDeckAgentState;
  front: boolean;
  /** The deck is being dragged: the page parks until it lands. */
  moving: boolean;
  body: { width: number; height: number };
  /** Title-bar actions on the front card; resize handles and the like. */
  children?: ReactNode;
  className?: string;
  style?: CSSProperties;
  onBringToFront: () => void;
  onTitlePointerDown?: (event: React.PointerEvent<HTMLElement>) => void;
  onHide: () => void;
  onOpen: () => void;
  onOpenChat: () => void;
  onStop: () => void;
  stopping: boolean;
  /** Stop failed: the status bar shows it with Try again (frame 6). */
  stopFailed?: { title: string; description?: string; onDismiss: () => void } | null;
  onResume: () => void;
  resuming: boolean;
}

export function BrowserDeckAgentCard({
  activity,
  state,
  front,
  moving,
  body,
  children,
  className,
  style,
  onBringToFront,
  onTitlePointerDown,
  onHide,
  onOpen,
  onOpenChat,
  onStop,
  stopping,
  stopFailed = null,
  onResume,
  resuming,
}: BrowserDeckAgentCardProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const { parked, capture } = useDeckNativeSurface({
    browserSessionId: activity.browserSessionId,
    url: activity.url,
    live: !moving,
    front,
    hostRef,
  });
  const title = browserPictureInPictureTitle(activity.title, activity.url);
  const agentName = browserAgentDisplayName(activity);
  const waiting = state === "waiting";
  const copy = browserControlBarCopy({
    agentName,
    state: activity,
    paused: activity.paused === true,
  });
  const detail =
    state === "done"
      ? title
      : activity.loadError
        ? "Couldn’t load the page"
        : copy.mode === "paused"
          ? "Paused"
          : copy.detail;
  return (
    <section
      className={cn(
        "bg-bg1 pointer-events-auto absolute flex flex-col overflow-hidden rounded-lg shadow-[var(--shadow-dropdown)] ring-1",
        // No accent border, even while working; yellow only while waiting.
        waiting ? "ring-yellow-text" : "ring-border2",
        className,
      )}
      style={style}
      aria-label={`${agentName} browser: ${title}`}
      data-testid="browser-deck-agent-card"
      data-state={state}
      onPointerDown={front ? undefined : onBringToFront}
    >
      {front ? null : (
        <header className="border-border1 bg-bg2 flex h-7 shrink-0 items-center gap-1.5 border-b px-2">
          {activity.faviconDataUrl ? (
            <img
              src={activity.faviconDataUrl}
              alt=""
              className="size-3 shrink-0 rounded-sm"
            />
          ) : (
            <Globe2 className="text-fg2 size-3 shrink-0" aria-hidden="true" />
          )}
          <span className="text-fg1 min-w-0 flex-1 truncate text-3xxs">
            {title}
          </span>
          <span
            className={cn(
              "shrink-0 text-3xxs",
              waiting ? "text-yellow-text" : "text-fg3",
            )}
          >
            {BROWSER_DECK_AGENT_STATE_LABEL[state]}
          </span>
        </header>
      )}
      <div
        ref={hostRef}
        className="bg-bg1 relative shrink-0"
        style={{ width: body.width, height: body.height }}
      >
        {parked && capture ? (
          <img
            src={capture}
            alt="Current browser page"
            className="absolute inset-0 size-full object-fill"
            draggable={false}
          />
        ) : null}
      </div>
      <footer
        className={cn(
          "group/deck-bar border-border1 bg-bg2 flex h-7 shrink-0 items-center gap-1.5 border-t pr-1 pl-2 text-3xxs",
          front && "cursor-grab active:cursor-grabbing",
        )}
        data-testid="browser-deck-agent-status"
        onPointerDown={front ? onTitlePointerDown : undefined}
      >
        {stopFailed ? (
          <>
            <Tooltip label={stopFailed.description ?? stopFailed.title}>
              <CircleAlert className="text-red-text size-3 shrink-0" aria-hidden="true" />
            </Tooltip>
            <span className="text-fg1 min-w-0 flex-1 truncate font-medium" role="alert">
              {stopFailed.title}
              {stopFailed.description ? (
                <span className="sr-only">. {stopFailed.description}</span>
              ) : null}
            </span>
            <Button size="compact" variant="ghost" loading={stopping} onClick={onStop}>
              Try again
            </Button>
            <IconButton size="compact" label="Dismiss" onClick={stopFailed.onDismiss}>
              <X aria-hidden="true" />
            </IconButton>
          </>
        ) : (
          <>
            {state === "done" ? (
              <Check className="text-fg2 size-3 shrink-0" aria-hidden="true" />
            ) : waiting ? (
              <span aria-hidden="true" className="bg-yellow-text size-1.5 shrink-0 rounded-full" />
            ) : (
              <MousePointer2 className="text-fg2 size-3 shrink-0" aria-hidden="true" />
            )}
            <span className="text-fg1 shrink-0 font-medium">
              {state === "done" ? "Done" : agentName}
            </span>
            <span className="text-fg2 min-w-0 flex-1 truncate">{detail}</span>
            {front ? (
              // Hide and Restore show while the bar is hovered or focused.
              <span className="flex shrink-0 items-center opacity-0 transition-opacity duration-fast group-focus-within/deck-bar:opacity-100 group-hover/deck-bar:opacity-100 motion-reduce:transition-none">
                <Tooltip label="Hide">
                  <IconButton size="compact" onClick={onHide} label="Hide browser picture in picture">
                    <Minus aria-hidden="true" />
                  </IconButton>
                </Tooltip>
                <Tooltip label="Restore browser column">
                  <IconButton size="compact" onClick={onOpen} label="Restore browser column">
                    <Maximize2 aria-hidden="true" />
                  </IconButton>
                </Tooltip>
              </span>
            ) : null}
            {state === "done" ? (
              <Button size="compact" variant="ghost" onClick={onOpen}>
                Open
              </Button>
            ) : waiting ? (
              <Button size="compact" variant="ghost" onClick={onOpenChat}>
                Open chat
              </Button>
            ) : state === "paused" ? (
              <Button size="compact" variant="ghost" loading={resuming} onClick={onResume}>
                Resume
              </Button>
            ) : null}
            {state !== "done" && state !== "paused" ? (
              <Tooltip label="Stop">
                <IconButton
                  size="compact"
                  label={`Stop ${agentName}`}
                  disabled={stopping}
                  onClick={onStop}
                >
                  <CircleStop aria-hidden="true" />
                </IconButton>
              </Tooltip>
            ) : null}
          </>
        )}
      </footer>
      {children}
    </section>
  );
}
