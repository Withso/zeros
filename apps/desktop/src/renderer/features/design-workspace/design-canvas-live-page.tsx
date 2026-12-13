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
import { Globe, MousePointerClick, RotateCw, SquarePlus } from "lucide-react";
import type { DesignCanvasLiveItem } from "@zeros/protocol/design-canvas-items";

import { useIframeWebview } from "../browser/use-iframe-webview";
import { IconButton, Button, Tooltip, toast } from "../../shared/ui/primitives";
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

interface DesignCanvasLivePageProps {
  workspaceId: string;
  item: DesignCanvasLiveItem;
  /** The canvas is visible and owns input; a hidden canvas keeps the page inert. */
  active: boolean;
  selected: boolean;
  editable: boolean;
  /** Resolves true once the frame exists. */
  onMakeFrame: (item: DesignCanvasLiveItem, capture: DesignLiveCapture) => Promise<boolean>;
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
      <div data-design-canvas-live-bar="" className="zd-canvas-live-bar">
        <Globe className="zd-canvas-live-icon" aria-hidden="true" />
        <span className="zd-canvas-live-title" title={item.url}>{item.title || item.url}</span>
      </div>
      <div className="zd-canvas-live-body flex flex-col items-center justify-center gap-2 p-4">
        {appOrigin ? (
          <p className="text-fg3 m-0 text-xs">Zeros can't show itself here.</p>
        ) : (
          <>
            <p className="text-fg3 m-0 max-w-full truncate text-xs">{item.url}</p>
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
          </>
        )}
      </div>
    </>
  );
});

function DesignCanvasLivePageLoaded({ workspaceId, item, active, selected, editable, onMakeFrame }: DesignCanvasLivePageProps) {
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
        toast.error("Couldn't make a frame", { description: FORK_ERRORS[result.error ?? ""] ?? "The page didn't send that part. Reload it and try again." });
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
      toast.error("Couldn't make a frame", { description: errorMessage(error) });
    } finally {
      setMaking(false);
    }
  }, [item, making, onMakeFrame, picked, setDesignMode, webview]);

  return (
    <>
      <div
        data-design-canvas-live-bar=""
        className="zd-canvas-live-bar"
        // The bar is the page's handle: a press here moves the item.
      >
        <Globe className="zd-canvas-live-icon" aria-hidden="true" />
        <span className="zd-canvas-live-title" title={item.url}>{item.title || webview.state.title || item.url}</span>
        {selected ? (
          <span className="flex shrink-0 items-center gap-0.5" onPointerDown={(event) => event.stopPropagation()}>
            <Tooltip label={picking ? "Stop picking" : "Pick a part"} side="top">
              <IconButton
                label="Pick a part"
                size="compact"
                aria-pressed={picking}
                data-design-live-pick=""
                disabled={!active}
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
            <Button
              size="compact"
              variant="ghost"
              data-design-live-make-frame=""
              disabled={!active || !editable || making || webview.forkPending}
              onClick={() => void makeFrame()}
            >
              <SquarePlus />
              {picked ? "Make frame" : "Make frame of page"}
            </Button>
          </span>
        ) : null}
      </div>
      <div className="zd-canvas-live-body">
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
          style={{ pointerEvents: selected && active ? "auto" : "none" }}
          sandbox="allow-same-origin allow-scripts allow-forms allow-popups allow-modals"
          allow="clipboard-write"
          {...(active ? {} : { inert: "" })}
        />
      </div>
    </>
  );
}
