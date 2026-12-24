import type { DesignLiveInput, DesignPreviewImage } from "@zeros/protocol/cloud-design";
import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Play, Pause, MousePointerClick, RotateCw, Sparkles, SquarePlus, Unplug } from "./design-icons";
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
function DesignLivePageChrome({ width, children, extra = 0 }: { width: number; children: React.ReactNode; extra?: number }) {
  return (
    <div
      data-design-controls=""
      data-design-live-chrome=""
      className="absolute bottom-full flex origin-bottom-left items-center gap-0.5"
      style={{
        // Right-aligned over the page, but never over "● Live".
        left: `max(calc(${LIVE_LABEL_MIN}px * var(--design-canvas-inverse-zoom)), calc(${width}px - ${LIVE_CHROME_WIDTH + extra - 4}px * var(--design-canvas-inverse-zoom)))`,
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

type LiveRead = (item: DesignCanvasLiveItem, signal: AbortSignal, input?: DesignLiveInput) => Promise<DesignPreviewImage | undefined>;
const DesignLiveReader = React.createContext<{
  interactive: boolean;
  liveApp: boolean;
  watch: boolean;
  read: LiveRead;
  current?: string;
  claim: (id: string) => void;
} | null>(null);

// Only the last explicitly loaded VM page retains a decoded picture. Local
// pages continue to own their webviews and navigation state independently.
export function DesignVmLivePages({ read, children, interactive, select, liveApp, watch = false }: React.PropsWithChildren<{ watch?: boolean; liveApp: boolean; read: LiveRead; interactive: boolean; select(id: string): void }>) {
  const [current, setCurrent] = useState<string>();
  const claim = useCallback((id: string) => { setCurrent(id); if (interactive) select(id); }, [interactive, select]);
  const value = React.useMemo(() => ({ read, current, claim, interactive, liveApp, watch }), [read, current, interactive, claim, liveApp, watch]);
  return <DesignLiveReader.Provider value={value}>{children}</DesignLiveReader.Provider>;
}

type Command = DesignLiveInput extends infer T ? T extends { session: string } ? Omit<T, "session"> : T : never;
type Point = { x: number; y: number };

function VmLivePage({ item, active, selected, editable, onEditAddress, onMakeFrame, askAgent }: DesignCanvasLivePageProps) {
  const [watching, setWatching] = useState(false);
  const { read, current, claim, interactive, liveApp, watch } = React.useContext(DesignLiveReader)!;
  const [png, setPng] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [picking, setPicking] = useState(false);
  const [picked, setPicked] = useState<{ rect: NonNullable<DesignPreviewImage["pick"]>; point: Point }>();
  const token = useRef<string>();
  const stream = useRef<AbortController>();
  const pending = useRef<AbortController>();
  const queue = useRef<Command[]>([]);
  const retained = active && current === item.id;
  const release = useCallback(() => {
    stream.current?.abort();
    queue.current = [];
    pending.current?.abort();
    pending.current = undefined;
    const session = token.current;
    token.current = undefined;
    if (session) void read(item, AbortSignal.timeout(2000), { kind: "close", session }).catch(() => {});
  }, [read, item]);
  useEffect(() => {
    setBusy(false);
    setWatching(false);
    setPicking(false);
    setPicked(undefined);
    setPng(undefined);
    return release;
  }, [release]);
  useEffect(() => {
    if (retained && (!watching || selected)) return;
    setWatching(false);
    release();
    setBusy(false);
    setPng(undefined);
  }, [release, retained, watching, selected]);
  useEffect(() => {
    if (!selected || !retained) { setPicking(false); setPicked(undefined); }
  }, [selected, retained]);

  // The worker holds one read until the compositor has new pixels. Its
  // idle response ends the stream; only another user action can restart it.
  const follow = async (session: string) => {
    const controller = stream.current = new AbortController();
    try {
      while (!controller.signal.aborted && token.current === session) {
        const picture = await read(item, controller.signal, { kind: "next", session });
        if (!picture || controller.signal.aborted || token.current !== session) break;
        setPng(picture.png);
      }
    } catch {
      // A lost picture must not replay an app input or clear the last image.
    } finally {
      if (stream.current === controller) {
        stream.current = undefined;
        if (!controller.signal.aborted) setWatching(false);
      }
    }
  };

  const send = async (command: Command) => {
    if (!active || (command.kind !== "open" && !token.current)) return;
    if (pending.current) {
      const previous = queue.current.at(-1);
      if (command.kind === "scroll" && previous?.kind === "scroll") {
        previous.dx = Math.max(-4096, Math.min(4096, previous.dx + command.dx));
        previous.dy = Math.max(-4096, Math.min(4096, previous.dy + command.dy));
      } else if (command.kind === "key" && command.key.length === 1 && previous?.kind === "type" && previous.text.length < 256) {
        previous.text += command.key;
      } else if (queue.current.length < 64 && (command.kind === "key" || command.kind === "scroll")) {
        queue.current.push(command.kind === "key" && command.key.length === 1 ? { kind: "type", text: command.key } : command);
      }
      return;
    }
    stream.current?.abort();
    claim(item.id);
    const controller = pending.current = new AbortController();
    setBusy(true);
    setFailed(false);
    try {
      let next: Command | undefined = command;
      do {
        const input: DesignLiveInput | undefined = !interactive ? undefined
          : next.kind === "open" ? next : { ...next, session: token.current! };
        const result = await read(item, controller.signal, input);
        controller.signal.throwIfAborted();
        if (!result) throw new Error("Missing page preview.");
        token.current = result.session;
        if (next.kind === "watch") setWatching(next.enabled);
        if (next.kind === "open" || next.kind === "pick" || next.kind === "capture") setWatching(false);
        setPng(result.png);
        setPicked(next.kind === "pick" && result.pick ? { rect: result.pick, point: { x: next.x, y: next.y } } : undefined);
        if (next.kind === "capture" && result.fragment && result.pick) {
          await onMakeFrame(item, { title: "Captured page", html: result.fragment, width: result.pick.width, height: result.pick.height });
        }
        next = queue.current.shift();
      } while (next && !controller.signal.aborted);
      if (liveApp && !controller.signal.aborted && token.current && command.kind !== "capture" && command.kind !== "pick")
        void follow(token.current);
    } catch {
      if (!controller.signal.aborted) {
        token.current = undefined;
        setWatching(false);
        queue.current = [];
        setPicked(undefined);
        setFailed(true);
      }
    } finally {
      if (controller === pending.current) { pending.current = undefined; setBusy(false); }
    }
  };

  const load = () => void send(liveApp ? { kind: "open", app: true } : { kind: "open" });
  const point = (event: React.MouseEvent) => {
    const bounds = event.currentTarget.getBoundingClientRect();
    return { x: (event.clientX - bounds.left) * item.width / bounds.width, y: (event.clientY - bounds.top) * item.height / bounds.height };
  };
  const makeFrame = () => void send({ kind: "capture", ...(picked ? { point: picked.point } : {}) });
  const makeDisabled = !editable || !active || busy || failed;
  const controls = interactive && !!png && selected && retained;
  const ask = () => {
    if (!picked) return;
    const { rect, point } = picked;
    const url = new URL(item.url);
    url.search = url.hash = "";
    if (askAgent.ask([{ tag: rect.tag, selector: rect.selector ?? rect.tag, rect, click: point, altKey: false,
      hasShadowRoot: false, href: url.href }], url.href)) setPicked(undefined);
  };
  return (
    <>
      <DesignLivePageLabel item={item} status={failed ? "down" : png ? "running" : "waiting"} selected={selected}
        reserve={controls ? LIVE_CHROME_WIDTH + (watch ? 28 : 0) : 0} />
      {controls && <LiveControls watch={watch ? { watching, toggle: () => void send({ kind: "watch", enabled: !watching }) } : undefined} item={item} picking={picking} picked={!!picked} active={active && !busy}
        blocked={failed} reload={load} setDesignMode={value => { setPicking(value); setPicked(undefined); }}
        makeDisabled={makeDisabled} makeFrame={makeFrame} />}
      <div data-design-live-body="" className="zd-canvas-live-body">
        {png && <img alt={item.title || "VM page"} draggable={false} className="size-full object-contain" src={`data:image/png;base64,${png}`} />}
        {controls && !failed && (
          <div role="application" aria-label="Interact with VM page" tabIndex={0}
            className={cn("absolute inset-0 outline-none", picking && "cursor-crosshair")}
            onPointerDown={event => { event.stopPropagation(); event.currentTarget.focus({ preventScroll: true }); }}
            onDoubleClick={event => event.stopPropagation()}
            onClick={event => { event.stopPropagation(); void send({ kind: picking ? "pick" : "click", ...point(event) }); }}
            onWheel={event => {
              if (event.ctrlKey || event.metaKey) return;
              event.stopPropagation();
              void send({ kind: "scroll", ...point(event), dx: Math.max(-4096, Math.min(4096, event.deltaX)),
                dy: Math.max(-4096, Math.min(4096, event.deltaY)) });
            }}
            onKeyDown={event => {
              if (event.metaKey || event.ctrlKey || event.altKey || event.nativeEvent.isComposing) return;
              if (event.key.length !== 1 && !["Backspace", "Enter", "Delete", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Escape"].includes(event.key)) return;
              event.stopPropagation();
              event.preventDefault();
              void send({ kind: "key", key: event.key });
            }}
          />
        )}
        {picked && controls && <div className="pointer-events-none absolute border-2 border-[var(--design-selection-stroke)]"
          style={{ left: picked.rect.x, top: picked.rect.y, width: picked.rect.width, height: picked.rect.height }} />}
        {(!interactive || !png || failed) && <div className="absolute inset-x-0 bottom-0 flex justify-center" onPointerDown={event => event.stopPropagation()}>
          <div className="flex shrink-0 origin-bottom flex-col items-center gap-1 bg-bg1 p-2"
            style={{ width: `calc(${item.width}px * var(--design-canvas-zoom))`, transform: `scale(${DESIGN_CANVAS_INVERSE_ZOOM})` }}>
            <div className="flex gap-2">
              <Button size="compact" variant="secondary" disabled={!active || busy} loading={busy} onClick={load}>
                {png ? "Refresh preview" : "Preview in VM"}
              </Button>
              <Button size="compact" variant="ghost" disabled={!editable} onClick={() => onEditAddress(item, load)}>Edit address</Button>
            </div>
            <span className="text-fg3 text-xs">{failed ? "Check the VM server and reload." : liveApp ? "Runs this app with read and write access to its server" : interactive ? "Runs this app in the VM" : "Static HTML preview"}</span>
          </div>
        </div>}
      </div>
      {picked && controls && <PickedControls item={item} rect={picked.rect} makeDisabled={makeDisabled}
        makeFrame={makeFrame} active={active && !busy} disabledReason={askAgent.disabledReason} ask={ask} />}
    </>
  );
}

export const DesignCanvasLivePage = React.memo(function DesignCanvasLivePage(props: DesignCanvasLivePageProps) {
  const { workspaceId, item, active } = props;
  const key = loadedKey(workspaceId, item.id, item.url);
  const loaded = useSyncExternalStore(subscribeLoaded, () => loadedLivePages.has(key));
  const appOrigin = isAppOrigin(item.url);
  const vm = React.useContext(DesignLiveReader);
  if (vm) return <VmLivePage key={key} {...props} />;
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
  return (
    <>
      <DesignLivePageLabel item={item} status={problem ? "down" : "running"} selected={selected} reserve={selected ? LIVE_CHROME_WIDTH : 0} />
      {selected && <LiveControls item={item} picking={picking} picked={!!picked} active={active} blocked={problem !== null}
        reload={webview.reload} setDesignMode={setDesignMode} makeDisabled={makeDisabled} makeFrame={makeFrame} />}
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
      {picked && selected && !problem && <PickedControls item={item} rect={picked.rect} makeDisabled={makeDisabled}
        makeFrame={makeFrame} active={active} disabledReason={askAgent.disabledReason} ask={ask} />}
    </>
  );
}

function LiveControls({ item, active, watch, picking, picked, setDesignMode, blocked, reload, makeDisabled, makeFrame }: {
  watch?: { watching: boolean; toggle(): void };
  item: DesignCanvasLiveItem; active: boolean; picking: boolean; picked: boolean; setDesignMode(value: boolean): void;
  blocked: boolean; reload(): void; makeDisabled: boolean; makeFrame(): void;
}) {
  return (
    <DesignLivePageChrome width={item.width} extra={watch ? 28 : 0}>
      {watch && <Tooltip label={watch.watching ? "Pause live updates" : "Keep live while selected"} side="top">
        <IconButton label={watch.watching ? "Pause live updates" : "Keep live while selected"} size="compact"
          disabled={!active || blocked || picking || picked} onClick={watch.toggle}>
          {watch.watching ? <Pause /> : <Play />}
        </IconButton>
      </Tooltip>}
      <Tooltip label={picking ? "Stop picking" : "Pick a part"} side="top">
        <IconButton
          label="Pick a part"
          size="compact"
          aria-pressed={picking}
          data-design-live-pick=""
          disabled={!active || blocked}
          onClick={() => setDesignMode(!picking)}
        >
          <MousePointerClick />
        </IconButton>
      </Tooltip>
      <Tooltip label="Reload" side="top">
        <IconButton label="Reload page" size="compact" disabled={!active} onClick={reload}>
          <RotateCw />
        </IconButton>
      </Tooltip>
      {picked ? null : (
        <Tooltip label="Make a frame of the whole page" side="top">
          <IconButton
            label="Make frame of page"
            size="compact"
            data-design-live-make-frame=""
            disabled={makeDisabled || blocked}
            onClick={() => void makeFrame()}
          >
            <SquarePlus />
          </IconButton>
        </Tooltip>
      )}
    </DesignLivePageChrome>
  );
}

function PickedControls({ item, rect, makeDisabled, makeFrame, active, disabledReason, ask }: {
  item: DesignCanvasLiveItem; rect: SelectedElement["rect"]; makeDisabled: boolean; makeFrame(): void;
  active: boolean; disabledReason: string | null; ask(): void;
}) {
  const pickedBarTop = Math.min(item.height, Math.max(0, rect.y + rect.height));
  const pickedBarLeft = Math.min(item.width, Math.max(0, rect.x));
  return (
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
      <Tooltip label={disabledReason ?? "Send this part to the agent"} side="bottom">
        <span className="inline-flex">
          <Button
            size="compact"
            variant="ghost"
            data-design-live-ask=""
            disabled={!active || disabledReason !== null}
            className="disabled:pointer-events-none"
            onClick={ask}
          >
            <Sparkles />
            Ask agent
          </Button>
        </span>
      </Tooltip>
    </div>
  );
}
