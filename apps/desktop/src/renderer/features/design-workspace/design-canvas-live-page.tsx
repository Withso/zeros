// ============================================
// COMPONENT: DesignCanvasLivePage
// PURPOSE: A running page on the Design canvas (the Browser tab's Canvas
//          mode, moved here): the live page in a Browser frame, so the
//          picker works in it; Pick chooses a part, and Make frame turns that
//          part (or the whole page) into an editable Design frame.
//          The address check covers the first load only: the page may
//          navigate or redirect anywhere after that, like any Browser tab.
// USED IN: DesignCanvasItemsLayer
// ============================================

import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { MousePointerClick, RotateCw, Sparkles, SquarePlus, Unplug } from "lucide-react";
import type { DesignCanvasLiveItem } from "@zeros/protocol/design-canvas-items";

import { describeBrowserLoadFailure, type IframeLoadFailure } from "../browser/browser-load-failure";
import { useIframeWebview, type SelectedElement } from "../browser/use-iframe-webview";
import { cn } from "../../shared/ui/cn";
import { IconButton, Button, Tooltip, toast } from "../../shared/ui/primitives";
import { DESIGN_CANVAS_INVERSE_ZOOM, designCanvasScreenPixels } from "./design-canvas-camera";
import { designLiveCaptureHtml } from "./design-live-capture";
import { errorMessage } from "./design-workspace-error";

/** What Make frame hands the canvas: a checked fragment and its size. */
export interface DesignLiveCapture {
  html: string;
  title: string;
  width: number;
  height: number;
}

/** A Browser frame name, so main gives the page the picker and its
 *  navigation events; one per workspace and item. */
export function designLivePageFrameName(workspaceId: string, itemId: string): string {
  let hash = 0;
  for (let index = 0; index < workspaceId.length; index++) hash = (hash * 31 + workspaceId.charCodeAt(index)) | 0;
  return `zeros-browser-design-${(hash >>> 0).toString(36)}-${itemId}`;
}

const FORK_ERRORS: Readonly<Record<string, string>> = {
  "element-not-found": "That part is no longer on the page. Pick it again.",
  timeout: "The page took too long to answer. Reload it and try again.",
};

/** Ask agent on a pick: stages it in the active chat's composer on the
 * canvas, true once it is there. A reason disables it and says why. */
export interface DesignLiveAskAgent {
  disabledReason: string | null;
  ask: (elements: readonly SelectedElement[], url: string) => boolean;
}

interface DesignCanvasLivePageProps {
  workspaceId: string;
  item: DesignCanvasLiveItem;
  /** The canvas is visible and owns input; a hidden canvas keeps the page inert. */
  active: boolean;
  selected: boolean;
  editable: boolean;
  /** Resolves true once the frame exists. */
  onMakeFrame: (item: DesignCanvasLiveItem, capture: DesignLiveCapture) => Promise<boolean>;
  askAgent: DesignLiveAskAgent;
  /** Opens the address field for this page; the same address reloads it. */
  onEditAddress: (item: DesignCanvasLiveItem, reload: () => void) => void;
}

/** The address as the label shows it: host and path, no scheme or query. */
export function designLivePageAddress(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.host}${parsed.pathname}`;
  } catch {
    return url;
  }
}

/** What the page shows when its server did not answer, or null while it is
 * fine. A dev server that is not running gets the frame's own words. */
export function designLivePageProblem(failure: IframeLoadFailure | null | undefined): { title: string; detail: string } | null {
  const copy = describeBrowserLoadFailure(failure, { fallback: true });
  if (!copy || !failure) return null;
  if (copy.kind === "not-responding") {
    return { title: `Nothing is running at ${designLivePageAddress(failure.url).replace(/\/$/, "")}`, detail: copy.detail };
  }
  return { title: copy.title, detail: copy.detail };
}

type LiveStatus = "running" | "down" | "waiting";

/** Up to three compact controls and their gaps, plus a little air. */
const LIVE_CHROME_WIDTH = 84;
/** The dot and "Live", in screen pixels. */
const LIVE_LABEL_MIN = 44;
/** The picked bar's two buttons, in screen pixels. */
const LIVE_PICKED_BAR_WIDTH = 190;

/** A state's words inside the page box, at screen size like the canvas chrome. */
function DesignLivePageState({ width, children, ...rest }: React.HTMLAttributes<HTMLDivElement> & { width: number }) {
  return (
    <div {...rest} className={cn("absolute inset-0 flex items-center justify-center overflow-hidden", rest.className)}>
      <div
        className="flex shrink-0 flex-col items-center gap-1.5 p-3 text-center"
        // As wide as the page looks on screen, up to a readable measure.
        style={{ width: `min(18rem, calc(${width}px * var(--design-canvas-zoom)))`, transform: `scale(${DESIGN_CANVAS_INVERSE_ZOOM})` }}
      >
        {children}
      </div>
    </div>
  );
}

/** "● Live host/path" above the page at screen size, like a frame's name.
 * It is the page's handle: a press here moves the item. */
function DesignLivePageLabel({ item, status, selected = false, reserve = 0 }: {
  item: DesignCanvasLiveItem;
  status: LiveStatus;
  selected?: boolean;
  /** Screen pixels kept free at the right for the selected page's controls. */
  reserve?: number;
}) {
  return (
    <div
      data-design-controls=""
      data-design-live-label=""
      className={cn(
        "text-2xxs absolute bottom-full left-0 flex h-4 origin-bottom-left items-center gap-1.5 overflow-hidden leading-4 font-medium whitespace-nowrap",
        selected ? "text-[var(--design-selection-stroke)]" : "text-fg2",
      )}
      style={{
        // "● Live" always stays: on a selected page it is the only handle.
        maxWidth: `max(${LIVE_LABEL_MIN}px, calc(${item.width}px * var(--design-canvas-zoom) - ${reserve}px))`,
        transform: `translateY(${designCanvasScreenPixels(-4)}) scale(${DESIGN_CANVAS_INVERSE_ZOOM})`,
      }}
    >
      <span
        data-design-live-status={status}
        aria-hidden="true"
        className={cn("size-1.5 shrink-0 rounded-full", status === "running" ? "bg-green-text" : status === "down" ? "bg-red-text" : "bg-fg3")}
      />
      <span className="shrink-0">Live</span>
      <Tooltip label={item.url} side="top" align="start">
        <span data-design-live-address="" className={cn("min-w-0 truncate font-normal", !selected && "text-fg3")}>{designLivePageAddress(item.url)}</span>
      </Tooltip>
    </div>
  );
}

/** Screen-size controls above the page's right edge, for a selected page. */
function DesignLivePageChrome({ width, children }: { width: number; children: React.ReactNode }) {
  return (
    <div
      data-design-controls=""
      data-design-live-chrome=""
      className="absolute bottom-full flex origin-bottom-left items-center gap-0.5"
      style={{
        // Right-aligned over the page, but never over "● Live".
        left: `max(calc(${LIVE_LABEL_MIN}px * var(--design-canvas-inverse-zoom)), calc(${width}px - ${LIVE_CHROME_WIDTH - 4}px * var(--design-canvas-inverse-zoom)))`,
        transform: `translateY(${designCanvasScreenPixels(-2)}) scale(${DESIGN_CANVAS_INVERSE_ZOOM})`,
      }}
      onPointerDown={(event) => event.stopPropagation()}
    >
      {children}
    </div>
  );
}

/** Pages this window placed or someone chose to load. A canvas file can come
 *  from anyone, so its live pages wait for a click before they reach a local
 *  server. */
const loadedLivePages = new Set<string>();
const loadedKey = (workspaceId: string, itemId: string, url: string) => `${workspaceId}\n${itemId}\n${url}`;

const loadedListeners = new Set<() => void>();
const subscribeLoaded = (listener: () => void) => {
  loadedListeners.add(listener);
  return () => { loadedListeners.delete(listener); };
};

export function markDesignLivePageLoaded(workspaceId: string, itemId: string, url: string): void {
  const key = loadedKey(workspaceId, itemId, url);
  if (loadedLivePages.has(key)) return;
  loadedLivePages.add(key);
  for (const listener of loadedListeners) listener();
}

/** In development the app itself is served from localhost; framing it with
 *  same-origin access would hand the page the app's own window. */
function isAppOrigin(url: string): boolean {
  try {
    return new URL(url).origin === window.location.origin;
  } catch {
    return false;
  }
}

export const DesignCanvasLivePage = React.memo(function DesignCanvasLivePage(props: DesignCanvasLivePageProps) {
  const { workspaceId, item, active } = props;
  const key = loadedKey(workspaceId, item.id, item.url);
  const loaded = useSyncExternalStore(subscribeLoaded, () => loadedLivePages.has(key));
  const appOrigin = isAppOrigin(item.url);
  if (loaded && !appOrigin) return <DesignCanvasLivePageLoaded {...props} />;
  return (
    <>
      <DesignLivePageLabel item={item} status={appOrigin ? "down" : "waiting"} selected={props.selected} />
      <div data-design-live-body="" className="zd-canvas-live-body">
        <DesignLivePageState width={item.width}>
          {appOrigin ? (
            <p className="text-fg3 m-0 text-xs">Zeros can't show itself here.</p>
          ) : (
            <>
              <p className="text-fg3 m-0 max-w-full truncate font-mono text-xs">{designLivePageAddress(item.url)}</p>
              <span onPointerDown={(event) => event.stopPropagation()}>
                <Button
                  size="compact"
                  variant="secondary"
                  data-design-live-load=""
                  disabled={!active}
                  onClick={() => markDesignLivePageLoaded(workspaceId, item.id, item.url)}
                >
                  Load page
                </Button>
              </span>
              <p className="text-fg3 m-0 text-xs">Pages from a shared canvas file load when you ask.</p>
            </>
          )}
        </DesignLivePageState>
      </div>
    </>
  );
});

function DesignCanvasLivePageLoaded({ workspaceId, item, active, selected, editable, onMakeFrame, askAgent, onEditAddress }: DesignCanvasLivePageProps) {
  const frameName = designLivePageFrameName(workspaceId, item.id);
  const webview = useIframeWebview({ initialUrl: item.url, active, frameName });
  const [making, setMaking] = useState(false);
  const navigate = webview.navigate;
  const shownUrl = useRef(item.url);
  // The canvas file names the page; a new address there loads it once the
  // canvas is visible.
  useEffect(() => {
    if (!active || shownUrl.current === item.url) return;
    shownUrl.current = item.url;
    navigate(item.url);
  }, [active, item.url, navigate]);
  // Picking belongs to a selected, visible page.
  const setDesignMode = webview.setDesignMode;
  const picking = webview.designModeActive;
  useEffect(() => {
    if (picking && (!selected || !active)) setDesignMode(false);
  }, [active, picking, selected, setDesignMode]);
  const problem = designLivePageProblem(webview.state.loadFailure);
  const retrying = webview.state.loadFailure?.retrying === true;

  const picked = webview.selectedElements.at(-1) ?? null;
  const makeFrame = useCallback(async () => {
    if (making) return;
    setMaking(true);
    try {
      const index = webview.selectedElements.length - 1;
      const result = await webview.requestForkSnapshot(picked?.selector ?? "body", picked ? index : undefined);
      const snapshot = result.snapshot;
      if (!snapshot) {
        if (result.error === "cancelled" || result.error === "superseded") return;
        toast.error("Couldn’t make a frame", { description: FORK_ERRORS[result.error ?? ""] ?? "The page didn't send that part. Reload it and try again." });
        return;
      }
      const title = `${snapshot.componentName || picked?.tag || webview.state.title || "Page"} — captured`.slice(0, 120);
      const html = designLiveCaptureHtml({ html: snapshot.html, css: snapshot.css, url: webview.state.currentUrl || item.url, name: title });
      const made = await onMakeFrame(item, {
        html,
        title,
        width: Math.round(snapshot.contentWidth || picked?.rect.width || item.width),
        height: Math.round(snapshot.contentHeight || picked?.rect.height || item.height),
      });
      // A failed create has said why; keep the pick for another try.
      if (!made) return;
      setDesignMode(false);
      webview.clearSelectedElements();
    } catch (error) {
      toast.error("Couldn’t make a frame", { description: errorMessage(error) });
    } finally {
      setMaking(false);
    }
  }, [item, making, onMakeFrame, picked, setDesignMode, webview]);
  const ask = () => {
    if (!picked || askAgent.disabledReason) return;
    if (askAgent.ask(webview.selectedElements, webview.state.currentUrl || item.url)) webview.clearSelectedElements();
  };
  const makeDisabled = !active || !editable || making || webview.forkPending;
  // The bar sits under the pick, inside the page and at screen size.
  const pickedBarTop = picked ? Math.min(item.height, Math.max(0, picked.rect.y + picked.rect.height)) : 0;
  const pickedBarLeft = picked ? Math.min(item.width, Math.max(0, picked.rect.x)) : 0;

  return (
    <>
      <DesignLivePageLabel item={item} status={problem ? "down" : "running"} selected={selected} reserve={selected ? LIVE_CHROME_WIDTH : 0} />
      {selected ? (
        <DesignLivePageChrome width={item.width}>
          <Tooltip label={picking ? "Stop picking" : "Pick a part"} side="top">
            <IconButton
              label="Pick a part"
              size="compact"
              aria-pressed={picking}
              data-design-live-pick=""
              disabled={!active || problem !== null}
              onClick={() => setDesignMode(!picking)}
            >
              <MousePointerClick />
            </IconButton>
          </Tooltip>
          <Tooltip label="Reload" side="top">
            <IconButton label="Reload page" size="compact" disabled={!active} onClick={webview.reload}>
              <RotateCw />
            </IconButton>
          </Tooltip>
          {picked ? null : (
            <Tooltip label="Make a frame of the whole page" side="top">
              <IconButton
                label="Make frame of page"
                size="compact"
                data-design-live-make-frame=""
                disabled={makeDisabled || problem !== null}
                onClick={() => void makeFrame()}
              >
                <SquarePlus />
              </IconButton>
            </Tooltip>
          )}
        </DesignLivePageChrome>
      ) : null}
      <div data-design-live-body="" className="zd-canvas-live-body">
        <iframe
          key={webview.frameNavigationKey}
          ref={webview.ref}
          name={frameName}
          src={webview.frameSrc || item.url}
          title={item.title || item.url}
          data-design-canvas-live-frame=""
          className="bg-bg1 block size-full border-0"
          // A press on an unselected page selects and moves the item; once
          // selected, the page takes clicks, scrolling and picks.
          style={{ pointerEvents: selected && active && !problem ? "auto" : "none" }}
          sandbox="allow-same-origin allow-scripts allow-forms allow-popups allow-modals"
          allow="clipboard-write"
          // Under a problem the browser's own error page stays out of reach.
          {...(active && !problem ? {} : { inert: "" })}
        />
        {problem ? (
          <DesignLivePageState width={item.width} data-design-live-problem="" role="status" className="bg-bg2">
            <Unplug className="text-fg3 size-4" aria-hidden="true" />
            <p className="text-fg1 m-0 text-xs font-medium">{problem.title}</p>
            <p className="text-fg3 m-0 text-xs">{problem.detail}</p>
            <span className="mt-1 flex flex-wrap items-center justify-center gap-1" onPointerDown={(event) => event.stopPropagation()}>
              <Button size="compact" variant="secondary" disabled={!active || retrying} onClick={webview.reload}>
                <RotateCw className={cn(retrying && "animate-spin motion-reduce:animate-none")} />
                {retrying ? "Trying again" : "Try again"}
              </Button>
              <Button size="compact" variant="ghost" disabled={!active || !editable} onClick={() => onEditAddress(item, webview.reload)}>
                Edit address
              </Button>
            </span>
          </DesignLivePageState>
        ) : null}
      </div>
      {picked && selected && !problem ? (
        <div
          data-design-controls=""
          data-design-live-picked=""
          className="bg-bg2 border-border1 absolute flex origin-top-left items-center gap-0.5 rounded-md border p-0.5 shadow-[var(--shadow-dropdown)]"
          style={{
            // Under the pick, kept inside the page's right edge.
            left: `max(0px, min(${pickedBarLeft}px, calc(${item.width}px - ${LIVE_PICKED_BAR_WIDTH}px * var(--design-canvas-inverse-zoom))))`,
            top: pickedBarTop,
            transform: `translateY(${designCanvasScreenPixels(4)}) scale(${DESIGN_CANVAS_INVERSE_ZOOM})`,
          }}
          onPointerDown={(event) => event.stopPropagation()}
        >
          <Button size="compact" variant="ghost" data-design-live-make-frame="" disabled={makeDisabled} onClick={() => void makeFrame()}>
            <SquarePlus />
            Make frame
          </Button>
          <Tooltip label={askAgent.disabledReason ?? "Send this part to the agent"} side="bottom">
            <span className="inline-flex">
              <Button
                size="compact"
                variant="ghost"
                data-design-live-ask=""
                disabled={!active || askAgent.disabledReason !== null}
                className="disabled:pointer-events-none"
                onClick={ask}
              >
                <Sparkles />
                Ask agent
              </Button>
            </span>
          </Tooltip>
        </div>
      ) : null}
    </>
  );
}
