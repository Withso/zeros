// The iframe-backed Browser tab hook. The iframe is a DOM element, so CSS
// positions it, canvas transforms apply naturally and DOM popovers stack above
// it; the bounded Browser deck keeps inactive tabs mounted and inert, which
// preserves history, JS heap, scroll and form input. Main is needed only for
// session-wide cache and cookie clears (electron/ipc/iframe-session.ts) and for
// cross-origin observation: it reports frame navigation and favicons through
// trusted, frame-name-scoped events. Picker postMessages come from the page's
// own world, so picker-message-guard.ts validates, clamps and rate-limits them.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  isElectron,
  nativeInvoke,
  nativeListen,
  useNativeRuntime,
} from "../../platform/runtime";
import { shortcutPress } from "../../../../shared/shortcut-keys";
import { useShortcutStates } from "../../state/shortcuts";
import type { ForkSnapshotPayload } from "./variant-types";
import { sanitizeForkBehavior } from "./fork-behavior-policy";
import {
  capturePickerSelection,
  captureRegionShot,
  reusePickerScreenshots,
  type FrameCaptureShot,
} from "./picker-capture";
import {
  computePickerCaptureBox,
  createPickerRateLimiter,
  createPickerToggleGate,
  isLocalDevelopmentPickerOrigin,
  isPickerPageUrl,
  isPickerSenderOrigin,
  pickerPageKeyAllowed,
  sanitizePickerBatch,
  sanitizePickerCaptureReady,
  sanitizePickerPicks,
  sanitizePickerPinEvent,
  sanitizePickerPinRect,
  sanitizePickerPinsStatus,
  pickerPageAddress,
  type PickerPinStatus,
  sanitizePickerRegionDrag,
  sanitizePickerRegionKey,
  sanitizePickerScroll,
  sanitizePickerSelection,
  sanitizePickerSpaceHeld,
  type PickerCaptureRect,
  type PickerRegionDrag,
  type PickerRegionElement,
  type PickerRegionKey,
  type PickerViewport,
} from "./picker-message-guard";
import { annotatePageKey, maybeSameMark } from "./annotate-model";
import {
  onlyHistoryStep,
  reconcileObservedIframeHistory,
  snapshotIframeHistory,
  type IframeHistorySnapshot,
} from "./iframe-history";
import {
  nextIframeLoadFailure,
  type IframeLoadFailure,
  type IframeLoadFailureEvent,
} from "./browser-load-failure";
import {
  beginBrowserTabFaviconNavigation,
  publishBrowserTabFavicon,
  useBrowserTabFavicon,
} from "./browser-tab-favicon-store";
import { parseFrameLeaveAsk, type BrowserFrameLeaveAsk } from "./browser-frame-leave";

export interface IframeWebviewState {
  currentUrl: string;
  title: string;
  faviconDataUrl: string | null;
  canGoBack: boolean;
  canGoForward: boolean;
  isLoading: boolean;
  loadError?: string | null;
  /** The current address's failed load, shown as a Zeros state when it has
   * one (browser-load-failure.ts). */
  loadFailure?: IframeLoadFailure | null;
  loadedUrl?: string;
}

export function patchIframeWebviewState(
  previous: IframeWebviewState,
  patch: Partial<IframeWebviewState>,
): IframeWebviewState {
  return {
    ...previous,
    ...(patch.currentUrl !== undefined && patch.currentUrl !== previous.currentUrl
      ? { loadError: null }
      : {}),
    ...patch,
  };
}

/** Payload from the in-iframe element picker, delivered by postMessage. */
export interface SelectedElement {
  selector: string;
  tag: string;
  componentName?: string | null;
  rect: { x: number; y: number; width: number; height: number };
  click: { x: number; y: number };
  styles?: Record<string, string>;
  altKey: boolean;
  hasShadowRoot: boolean;
  href: string;
  screenshot?: string;
  /** Picker-supplied DPR — useful for downstream renderers that
   *  need to scale screenshots back to CSS px. */
  devicePixelRatio?: number;
  /** Annotate pick colour (index into ANNOTATE_PICK_COLORS). */
  colorIndex?: number;
  /** The picker's own number for it, which stays with it. */
  mark?: number;
  /** Leading page text, used to find the element again after a reload. */
  text?: string;
  /** What tells it from parts that read the same; empty when none did. For the picker only, never for the agent. */
  around?: string;
  /** The page no longer has this element (reload, code change). */
  missing?: boolean;
  /** Its page wasn't open to be asked where it stands now. */
  unchecked?: boolean;
}

// Parent ↔ iframe main-world messages are all typed "zeros:picker:<op>".

const MSG_PREFIX = "zeros:picker:";

type PickerInbound =
  | { type: "zeros:picker:ready" }
  | { type: "zeros:picker:exited" }
  | { type: "zeros:picker:toggle-request" }
  | {
      type: "zeros:picker:single-selected";
      payload: Omit<SelectedElement, "screenshot">;
    }
  | {
      type: "zeros:picker:batch-selected";
      elements: Omit<SelectedElement, "screenshot">[];
      click: { x: number; y: number };
    }
  | {
      type: "zeros:picker:picks-changed";
      picks: Omit<SelectedElement, "screenshot">[];
      reason: string;
      active: number;
    }
  | {
      type: "zeros:picker:fork-result";
      requestId?: string;
      ok: boolean;
      error?: string;
      snapshot?: ForkSnapshotPayload;
    };

function isPickerMessage(data: unknown): data is PickerInbound {
  if (!data || typeof data !== "object") return false;
  const t = (data as { type?: unknown }).type;
  return typeof t === "string" && t.startsWith(MSG_PREFIX);
}

interface UseIframeWebviewOptions extends PagePickerOptions {
  /** Initial URL to load. Empty string = blank iframe. */
  initialUrl?: string;
  /** Stable iframe `name`, used to route trusted main-process navigation events
   *  to the correct Browser tab when several iframes are mounted. */
  frameName?: string;
  /** Volatile engine-authorized cloud preview origin. It is never persisted.
   * Like a loopback origin, it may use ⌥+click direct-to-composer picks;
   * other http(s) pages get the reviewed chip flow only. */
  trustedPreviewOrigin?: string;
  /** Committed navigation from Electron's exact named-frame event channel. */
  onNavigation?: (url: string) => void;
  /** The page held back an action; the frame's own address and history are
   * already what they were before it. */
  onLeaveAsk?: (ask: BrowserFrameLeaveAsk) => void;
}

/** What a page's picker tells the surface around it. */
export interface PagePickerOptions {
  active?: boolean;
  /** Annotate keeps its note in step with every pick the page makes, so page
   *  pick changes are mirrored even before a selection message opens a
   *  review. Canvas's chip leaves this off. */
  livePicks?: boolean;
  /** The pointer entered (`id`) or left (null) a pin, or clicked one. */
  onPinEvent?: (event: AnnotatePinEvent) => void;
  /** Which pins the page can find. `page`: the web page that this is about, which can be the next one already. */
  onPinsStatus?: (pins: PickerPinStatus[], page?: string) => void;
  /** A drag on the page drawing a region box, or its end. */
  onRegionDrag?: (drag: PickerRegionDrag) => void;
  /** The page scrolled (Annotate draws regions in page coordinates). */
  onPageScroll?: (scroll: { x: number; y: number }) => void;
  /** Escape in the page with regions drawn on it. */
  onRegionsEscape?: () => void;
  /** A drawing tool's key, or ⌘Z, pressed in the page. */
  onRegionKey?: (key: PickerRegionKey) => void;
}

/** A region screenshot: the picture of the part that was on screen, that part
 *  in iframe-viewport CSS px, and the elements the page found under it. */
export interface RegionCaptureResult {
  screenshot?: string;
  box?: PickerCaptureRect;
  /** Null when the page did not answer; keep what was known. */
  elements: PickerRegionElement[] | null;
}

/** How long a region capture waits for the page to hide its overlays. */
export const REGION_CAPTURE_READY_MS = 400;

/** Why the pick list last changed: the page's own `picks-changed` reasons,
 *  or a selection message, or the parent's own removal. "sought": the page
 *  loaded again and hasn't said yet where they stand. */
export type PicksChangeReason =
  | "click"
  | "toggle"
  | "move"
  | "add-related"
  | "escape"
  | "resolved"
  | "sought"
  | "single"
  | "batch"
  | "remove"
  | "clear"
  | "reset";

export interface PickerPicksMeta {
  reason: PicksChangeReason;
  /** The pick ↑/↓ act on, or -1. */
  activeIndex: number;
}

export interface AnnotatePinEvent {
  type: "hover" | "click";
  id: string | null;
  /** The pin's box in iframe-viewport CSS px, when the page named it. */
  rect: PickerCaptureRect | null;
}

/** What the page draws for one saved note: a numbered pin on its elements. */
export interface AnnotatePinSpec {
  id: string;
  number: number;
  targets: Array<{ selector: string; tag: string; text: string; around?: string }>;
  /** A region's box in page document CSS px, for a note without elements. */
  rect?: { x: number; y: number; width: number; height: number };
  /** Only asked for: the page draws nothing. */
  quiet?: true;
}

export interface ForkSnapshotRequestResult {
  snapshot: ForkSnapshotPayload | null;
  error: string | null;
}

export interface UseIframeWebviewResult {
  /** Callback ref to attach to the <iframe> element — wires the
   *  load/error listeners the instant the node mounts. */
  ref: React.RefCallback<HTMLIFrameElement>;
  /** Last renderer-requested iframe src. Observed internal navigation updates
   *  `state.currentUrl`, not this value, so React never reloads SPA/link moves. */
  frameSrc: string;
  /** Incremented only for the browser-only fallback navigation path. Electron
   *  controls the existing named frame, so its node and history stay intact. */
  frameNavigationKey: number;
  /** Latest known state. Updated on iframe load events. */
  state: IframeWebviewState;
  navigate: (url: string) => void;
  /** Replace history; native admission must preserve its exact owned frame. */
  replace: (url: string, options?: { preserveFrame?: boolean }) => void | Promise<void>;
  back: () => void;
  forward: () => void;
  reload: () => void;
  /** End the current load; a pending navigation keeps the committed page. */
  stop: () => void;
  /** The page may have unsaved changes and held back this action. */
  leaveAsk: BrowserFrameLeaveAsk | null;
  /** Repeats the held action past the page's question ("close" is the tab's
   * own to repeat). */
  leave: () => void;
  stay: () => void;
  reloadAndWait: () => Promise<void>;
  /** Clear the shared iframe HTTP cache, then reload the current page. */
  hardReload: () => void;
  /** Clear HTTP cache for the iframe session (main-process call). */
  clearCache: () => Promise<void>;
  /** Clear cookies (only) for the iframe session. */
  clearCookies: () => Promise<void>;

  // Main injects the picker into every http(s) Browser frame; it posts
  // SelectedElement payloads back through the scoped listener below.
  designModeActive: boolean;
  selectedElements: SelectedElement[];
  altClickedElement: SelectedElement | null;
  setDesignMode: (active: boolean) => void;
  clearSelectedElements: () => void;
  removeSelectedElementAt: (index: number) => void;
  /** Look for picks from before the page loaded again. */
  findPicks: (picks: readonly SelectedElement[]) => void;
  clearAltClickedElement: () => void;
  /** Whether what the person types goes to the page. */
  pageHasKeys: () => boolean;
  /** Why `selectedElements` last changed. */
  picksMeta: PickerPicksMeta;
  /** Space is handing the page its clicks (held in the page or the chrome). */
  pageSpaceHeld: boolean;
  /** ↑/↓ from the app chrome: move the active pick, or with `add` keep it
   *  and add its parent or child. */
  movePick: (direction: "up" | "down", add: boolean) => void;
  /** Space pressed or released in the app chrome. */
  holdSpace: (held: boolean) => void;
  /** Light one pick while its pill is hovered or selected; null clears. */
  lightPick: (index: number | null) => void;
  /** The pins this page should draw; kept and redrawn after each load. */
  /** `told`: only the places differ, and those are what the page itself said. */
  setPins: (pins: readonly AnnotatePinSpec[], told?: boolean) => void;
  highlightPin: (id: string | null) => void;
  /** How many regions Annotate draws on this page, and the colours its note's
   *  regions take; kept and resent after each load. */
  setRegions: (live: number, colors: readonly number[]) => void;
  /** Screenshot a region (iframe-viewport CSS px) with the page's own Zeros
   *  overlays hidden. Null when the page changed or Annotate ended meanwhile. */
  captureRegion: (rect: PickerCaptureRect) => Promise<RegionCaptureResult | null>;
  /** Ask the in-iframe picker to capture HTML+CSS for a selected element. */
  lastForkError: string | null;
  requestForkSnapshot: (
    selector: string,
    targetIndex?: number,
  ) => Promise<ForkSnapshotRequestResult>;
  forkPending: boolean;
}

const EMPTY_STATE: IframeWebviewState = {
  currentUrl: "",
  title: "",
  faviconDataUrl: null,
  canGoBack: false,
  canGoForward: false,
  isLoading: false,
};

/** Bound and validate main-world fork output before it reaches tab persistence.
 *  Local dev pages share that world and can forge postMessages, so TypeScript's
 *  compile-time payload type is not a runtime trust boundary. */
export function sanitizeForkSnapshot(value: unknown): ForkSnapshotPayload | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Partial<ForkSnapshotPayload>;
  const bounded = (input: unknown, max: number): input is string =>
    typeof input === "string" && input.length <= max;
  if (
    !bounded(raw.html, 4 * 1024 * 1024) ||
    !bounded(raw.css, 2_200_000) ||
    !bounded(raw.sourceSelector, 8192) ||
    typeof raw.contentHeight !== "number" ||
    !Number.isFinite(raw.contentHeight) ||
    typeof raw.contentWidth !== "number" ||
    !Number.isFinite(raw.contentWidth)
  )
    return null;

  const mock = raw.mockData;
  const images = Array.isArray(mock?.images)
    ? mock.images.slice(0, 200)
        .filter((item): item is string => bounded(item, 8192))
    : [];
  const texts = Array.isArray(mock?.texts)
    ? mock.texts.slice(0, 500)
        .filter((item): item is string => bounded(item, 8192))
    : [];

  const behaviorManifest = sanitizeForkBehavior(raw.behaviorManifest);

  return {
    html: raw.html,
    css: raw.css,
    sourceSelector: raw.sourceSelector,
    sourceOuterHTML:
      typeof raw.sourceOuterHTML === "string"
        ? raw.sourceOuterHTML.slice(0, 1_000_000)
        : "",
    contentHeight: Math.max(0, Math.min(raw.contentHeight, 10_000_000)),
    contentWidth: Math.max(0, Math.min(raw.contentWidth, 10_000_000)),
    mockData: { images, texts },
    componentName:
      typeof raw.componentName === "string"
        ? raw.componentName.slice(0, 512)
        : null,
    cssTruncated: raw.cssTruncated === true,
    extractionMode:
      raw.extractionMode === "precision-local" ||
      raw.extractionMode === "matched"
        ? raw.extractionMode
        : undefined,
    behaviorManifest,
  };
}

export function useIframeWebview(
  opts: UseIframeWebviewOptions = {},
): UseIframeWebviewResult {
  const { initialUrl = "", frameName, trustedPreviewOrigin } = opts;
  const nativeReady = useNativeRuntime().ready;
  const onNavigationRef = useRef(opts.onNavigation);
  onNavigationRef.current = opts.onNavigation;
  const onLeaveAskRef = useRef(opts.onLeaveAsk);
  onLeaveAskRef.current = opts.onLeaveAsk;

  // Typed nullable so the callback ref (setIframeNode) can assign
  // `ref.current` — an object ref initialized with null is otherwise
  // inferred as a read-only RefObject.
  const ref = useRef<HTMLIFrameElement | null>(null);
  // Local history stack — we maintain our own because we can't
  // read `iframe.contentWindow.history` across origins. Each
  // entry is a URL; `index` points at the current entry.
  // back/forward index into this; navigate() truncates the forward arm and
  // appends. Electron's trusted frame events push internal links and redirects,
  // including cross-origin navigations renderer DOM cannot inspect.
  const historyRef = useRef<string[]>(initialUrl ? [initialUrl] : []);
  const indexRef = useRef<number>(initialUrl ? 0 : -1);
  // A renderer-requested address load already owns a history entry; live-frame
  // Back/Forward identify their expected destination through the same slot. If
  // either redirects, replace that entry with the committed destination instead
  // of appending both URLs (which traps Back in a redirect loop).
  const pendingFrameNavigationRef = useRef<{
    requestedUrl: string;
    previousHistory: IframeHistorySnapshot;
    replaceFrameOnCancel: boolean;
  } | null>(
    initialUrl
      ? {
          requestedUrl: initialUrl,
          previousHistory: { entries: [], index: -1 },
          replaceFrameOnCancel: false,
        }
      : null,
  );
  // Invalidates async screenshot/fork work whenever its source document changes.
  const documentGenerationRef = useRef(0);
  // Declarative iframe request, deliberately separate from observed currentUrl.
  const [frameRequest, setFrameRequest] = useState({
    src: initialUrl,
    key: 0,
  });
  // Browser chrome state, including trusted cross-origin observations.
  const [state, setState] = useState<IframeWebviewState>(() => ({
    ...EMPTY_STATE,
    currentUrl: initialUrl,
    isLoading: Boolean(initialUrl),
  }));
  const faviconDataUrl = useBrowserTabFavicon(frameName);
  const currentUrlRef = useRef(state.currentUrl);
  currentUrlRef.current = state.currentUrl;

  const loadWaiters = useRef(new Set<() => void>());
  const updateState = useCallback((patch: Partial<IframeWebviewState>) => {
    setState((prev) => patchIframeWebviewState(prev, patch));
    if (patch.isLoading === false) {
      for (const resolve of loadWaiters.current) resolve();
      loadWaiters.current.clear();
    }
  }, []);
  useEffect(
    () => () => {
      for (const resolve of loadWaiters.current) resolve();
      loadWaiters.current.clear();
    },
    [],
  );
  const loadFailureRef = useRef<IframeLoadFailure | null>(null);
  const updateLoadFailure = useCallback(
    (event: IframeLoadFailureEvent) => {
      const next = nextIframeLoadFailure(loadFailureRef.current, event);
      if (next === loadFailureRef.current) return;
      loadFailureRef.current = next;
      updateState({ loadFailure: next });
    },
    [updateState],
  );

  const recomputeNav = useCallback(() => {
    updateState({
      canGoBack: indexRef.current > 0,
      canGoForward: indexRef.current < historyRef.current.length - 1,
    });
  }, [updateState]);

  useEffect(() => {
    updateState({ faviconDataUrl });
  }, [faviconDataUrl, updateState]);

  const [leaveAsk, setLeaveAsk] = useState<BrowserFrameLeaveAsk | null>(null);
  // Leave repeats its action, so a second click must find it gone already.
  const leaveAskRef = useRef<BrowserFrameLeaveAsk | null>(null);
  const showLeaveAsk = useCallback((ask: BrowserFrameLeaveAsk | null) => {
    leaveAskRef.current = ask;
    setLeaveAsk(ask);
  }, []);

  /** The page the frame never left, after a navigation that didn't happen. */
  const restoreCommittedPage = useCallback(
    (previous: IframeHistorySnapshot | undefined, observedUrl: string, title?: string) => {
      if (previous) {
        historyRef.current = previous.entries;
        indexRef.current = previous.index;
      }
      pendingFrameNavigationRef.current = null;
      const url = previous ? (historyRef.current[indexRef.current] ?? observedUrl) : observedUrl;
      if (frameName) beginBrowserTabFaviconNavigation(frameName, url);
      let host = "";
      if (url) {
        try {
          host = new URL(url).hostname || "Browser";
        } catch {
          host = "Browser";
        }
      }
      updateState({ currentUrl: url, title: title ?? host, isLoading: false });
      updateLoadFailure({ type: "navigated", url, loading: false, cancelled: true });
      recomputeNav();
      return url;
    },
    [frameName, recomputeNav, updateLoadFailure, updateState],
  );

  // Electron can observe top-level child-frame navigation without violating
  // cross-origin DOM rules. The iframe `name` makes those trusted events
  // unambiguous across multiple mounted Browser tabs.
  useEffect(() => {
    if (!frameName || !nativeReady) return;
    let disposed = false;
    const unsubscribers: Array<() => void> = [];
    const onNavigation = (payload: {
      frameName?: unknown;
      url?: unknown;
      title?: unknown;
      loading?: unknown;
      cancelled?: unknown;
      cancelledUrl?: unknown;
      inPage?: unknown;
    }) => {
      if (payload?.frameName !== frameName || typeof payload.url !== "string")
        return;

      if (payload.cancelled === true) {
        const pending = pendingFrameNavigationRef.current;
        if (pending) {
          let requestedUrl = pending.requestedUrl;
          try {
            const parsedRequestedUrl = new URL(requestedUrl);
            parsedRequestedUrl.username = "";
            parsedRequestedUrl.password = "";
            requestedUrl = parsedRequestedUrl.href;
          } catch {
            // Keep the renderer-normalized string for the comparison below.
          }
          // A detached iframe can report its abort just before the replacement
          // starts. Do not let that older request cancel the renderer's newer
          // explicit address/back/forward navigation.
          if (payload.cancelledUrl !== requestedUrl) return;
        }
        const restoredUrl = restoreCommittedPage(pending?.previousHistory, payload.url.trim());

        // Browser-only fallback address/back/forward navigation remounts the
        // iframe. If that new frame cancelled before commit, reload the restored
        // entry into a fresh frame; Electron controls its existing named frame.
        if (pending?.replaceFrameOnCancel) {
          setFrameRequest((prev) => ({
            src: restoredUrl,
            key: prev.key + 1,
          }));
        }
        return;
      }

      let parsed: URL;
      try {
        parsed = new URL(payload.url);
      } catch {
        return;
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return;
      parsed.username = "";
      parsed.password = "";

      const url = parsed.href;
      const loading = payload.loading === true;
      beginBrowserTabFaviconNavigation(frameName, url);
      if (loading) documentGenerationRef.current += 1;
      // `will-frame-navigate` is provisional: a redirect chain can report
      // several URLs. Commit only the finished/failure URL to Back history.
      if (!loading) {
        const reconciled = reconcileObservedIframeHistory(
          historyRef.current,
          indexRef.current,
          url,
          pendingFrameNavigationRef.current?.requestedUrl ?? null,
          payload.inPage === true,
        );
        historyRef.current = reconciled.entries;
        indexRef.current = reconciled.index;
        pendingFrameNavigationRef.current = null;
      }
      updateLoadFailure({ type: "navigated", url, loading });
      // Chromium's error page has its own title; a failed address keeps
      // naming its host.
      const failedHere = loadFailureRef.current?.url === url;
      const rawTitle =
        typeof payload.title === "string" && !failedHere
          ? payload.title.trim()
          : "";
      updateState({
        currentUrl: url,
        title:
          rawTitle.slice(0, 512) ||
          (failedHere ? parsed.host : parsed.hostname) ||
          "Browser",
        isLoading: loading,
      });
      recomputeNav();
      if (!loading) onNavigationRef.current?.(url);
    };
    const onFavicon = (payload: {
      frameName?: unknown;
      pageUrl?: unknown;
      faviconDataUrl?: unknown;
    }) => {
      if (
        disposed ||
        payload?.frameName !== frameName ||
        typeof payload.pageUrl !== "string" ||
        typeof payload.faviconDataUrl !== "string"
      ) {
        return;
      }
      publishBrowserTabFavicon(
        frameName,
        payload.pageUrl,
        payload.faviconDataUrl,
      );
    };
    const onLoadFailed = (payload: {
      frameName?: unknown;
      url?: unknown;
      errorCode?: unknown;
    }) => {
      if (
        disposed ||
        payload?.frameName !== frameName ||
        typeof payload.url !== "string" ||
        typeof payload.errorCode !== "number" ||
        !Number.isInteger(payload.errorCode)
      ) {
        return;
      }
      let url: string;
      try {
        const parsed = new URL(payload.url);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return;
        parsed.username = "";
        parsed.password = "";
        url = parsed.href;
      } catch {
        return;
      }
      updateLoadFailure({ type: "failed", url, errorCode: payload.errorCode });
    };
    const onLeaveAsk = (payload: unknown) => {
      const said = disposed ? null : parseFrameLeaveAsk(payload, frameName);
      if (!said) return;
      let ask: BrowserFrameLeaveAsk;
      if (said.action === "history") {
        // Without a card the page just stays; the toolbar's arrows know their way.
        const way = onlyHistoryStep(historyRef.current, indexRef.current, said);
        if (!way) return;
        ask = { action: way, fromPage: true };
      } else ask = said;
      const pending = pendingFrameNavigationRef.current;
      if (!ask.fromPage && ask.action !== "close") {
        // Main says the page's real title next; until then the tab keeps its own.
        if (ask.action !== "reload" && pending)
          restoreCommittedPage(pending.previousHistory, currentUrlRef.current, "");
        else updateState({ isLoading: false });
      }
      showLeaveAsk(ask);
      onLeaveAskRef.current?.(ask);
    };
    const onLeaveOver = (payload: { frameName?: unknown }) => {
      if (!disposed && payload?.frameName === frameName) showLeaveAsk(null);
    };
    // Install every subscription before asking main for a catch-up snapshot;
    // otherwise a cached iframe can publish its favicon between two effects.
    void Promise.all([
      nativeListen("browser-frame-navigated", onNavigation),
      nativeListen("browser-frame-favicon", onFavicon),
      nativeListen("browser-frame-load-failed", onLoadFailed),
      nativeListen("browser-frame-leave", onLeaveAsk),
      nativeListen("browser-frame-leave-settled", onLeaveOver),
      nativeListen("browser-frame-crashed", onLeaveOver),
    ]).then((off) => {
      if (disposed) {
        for (const unsubscribe of off) unsubscribe();
        return;
      }
      unsubscribers.push(...off);
      void nativeInvoke<{ ok: boolean }>("browser:reinject-picker", {
        frameName,
      }).catch(() => {});
    });
    return () => {
      disposed = true;
      for (const unsubscribe of unsubscribers) unsubscribe();
    };
  }, [
    frameName,
    nativeReady,
    updateState,
    updateLoadFailure,
    recomputeNav,
    restoreCommittedPage,
    showLeaveAsk,
  ]);

  // Load and error listeners attach through the `setIframeNode` callback ref, not
  // an effect: a fresh tab's iframe mounts later, an effect keyed on stable deps
  // never re-ran, and the missed first `load` left the reload spinner spinning.

  // Explicit navigation updates frameRequest and browser chrome; trusted
  // observations update chrome only, because binding src to an observed SPA URL
  // would reload on every pushState. reload and hardReload stay imperative since
  // the URL doesn't change.

  /** Browser-only/detached-frame fallback without coupling iframe src to the
   *  observed URL main reports for internal links and redirects. */
  const requestFrameNavigation = useCallback(
    (url: string, previousHistory: IframeHistorySnapshot) => {
      pendingFrameNavigationRef.current = {
        requestedUrl: url,
        previousHistory,
        replaceFrameOnCancel: true,
      };
      setFrameRequest((prev) => ({ src: url, key: prev.key + 1 }));
    },
    [],
  );

  const controlNativeFrame = useCallback(
    (
      action: "navigate" | "back" | "forward" | "reload" | "stop" | "form",
      url?: string,
      fallback?: () => void,
      leave = false,
    ): boolean => {
      if (!frameName || !isElectron()) return false;
      const generation = documentGenerationRef.current;
      const handleFailure = () => {
        if (documentGenerationRef.current !== generation) return;
        if (fallback) fallback();
        else
          updateState({
            isLoading: false,
            loadError: "Preview connection unavailable",
          });
      };
      void nativeInvoke<{ ok: boolean }>("browser:control-iframe", {
        frameName,
        action,
        ...(url ? { url } : {}),
        ...(leave ? { leave } : {}),
      })
        .then((result) => {
          if (!result.ok) handleFailure();
        })
        .catch(handleFailure);
      return true;
    },
    [frameName, updateState],
  );

  const loadUrl = useCallback(
    (url: string, leave: boolean) => {
      if (!url) return;
      const previousHistory = snapshotIframeHistory(
        historyRef.current,
        indexRef.current,
      );
      const cur = historyRef.current[indexRef.current];
      if (url !== cur) {
        historyRef.current = historyRef.current.slice(0, indexRef.current + 1);
        historyRef.current.push(url);
        indexRef.current = historyRef.current.length - 1;
      }
      documentGenerationRef.current += 1;
      if (frameName) beginBrowserTabFaviconNavigation(frameName, url);
      updateLoadFailure({ type: "navigate" });
      pendingFrameNavigationRef.current = {
        requestedUrl: url,
        previousHistory,
        replaceFrameOnCancel: false,
      };
      if (
        !controlNativeFrame("navigate", url, () =>
          requestFrameNavigation(
            url,
            pendingFrameNavigationRef.current?.previousHistory ??
              previousHistory,
          ),
          leave,
        )
      ) {
        requestFrameNavigation(url, previousHistory);
      }
      updateState({ currentUrl: url, isLoading: true, title: "" });
      recomputeNav();
    },
    [
      controlNativeFrame,
      frameName,
      requestFrameNavigation,
      updateState,
      updateLoadFailure,
      recomputeNav,
    ],
  );
  const navigate = useCallback((url: string) => loadUrl(url, false), [loadUrl]);

  const replace = useCallback(
    (url: string, options?: { preserveFrame?: boolean }) => {
      if (!url) return;
      const previousHistory = snapshotIframeHistory(
        historyRef.current,
        indexRef.current,
      );
      if (indexRef.current < 0) {
        historyRef.current = [url];
        indexRef.current = 0;
      } else {
        historyRef.current[indexRef.current] = url;
      }
      documentGenerationRef.current += 1;
      updateLoadFailure({ type: "navigate" });
      let completion: Promise<void> | undefined;
      if (options?.preserveFrame) {
        pendingFrameNavigationRef.current = { requestedUrl: url, previousHistory, replaceFrameOnCancel: false };
        completion = nativeInvoke<{ ok: boolean }>("browser:control-iframe", { frameName, action: "replace", url }).then(result => {
          if (!result.ok) throw new Error("admitted preview frame is unavailable");
        });
      } else requestFrameNavigation(url, previousHistory);
      updateState({ currentUrl: url, isLoading: true, title: "" });
      recomputeNav();
      return completion;
    },
    [frameName, requestFrameNavigation, updateState, updateLoadFailure, recomputeNav],
  );

  const step = useCallback((direction: "back" | "forward", leave: boolean) => {
    const index = indexRef.current + (direction === "back" ? -1 : 1);
    const url = historyRef.current[index];
    if (url === undefined) return false;
    const previousHistory = snapshotIframeHistory(
      historyRef.current,
      indexRef.current,
    );
    indexRef.current = index;
    documentGenerationRef.current += 1;
    if (frameName) beginBrowserTabFaviconNavigation(frameName, url);
    updateLoadFailure({ type: "navigate" });
    pendingFrameNavigationRef.current = {
      requestedUrl: url,
      previousHistory,
      replaceFrameOnCancel: false,
    };
    if (
      !controlNativeFrame(
        direction,
        undefined,
        () =>
          requestFrameNavigation(
            url,
            pendingFrameNavigationRef.current?.previousHistory ?? previousHistory,
          ),
        leave,
      )
    ) {
      requestFrameNavigation(url, previousHistory);
    }
    updateState({ currentUrl: url, isLoading: true, title: "" });
    recomputeNav();
    return true;
  }, [
    controlNativeFrame,
    frameName,
    requestFrameNavigation,
    updateState,
    updateLoadFailure,
    recomputeNav,
  ]);
  const back = useCallback(() => void step("back", false), [step]);
  const forward = useCallback(() => void step("forward", false), [step]);

  const reloadFrame = useCallback((leave: boolean) => {
    const iframe = ref.current;
    if (!iframe) return;
    documentGenerationRef.current += 1;
    updateState({ isLoading: true });
    updateLoadFailure({ type: "retry" });
    // Main can't reload a frame whose renderer process died (the crash card's
    // Reload): like navigate, load the current entry into a fresh frame.
    const current = historyRef.current[indexRef.current];
    const previousHistory = snapshotIframeHistory(historyRef.current, indexRef.current);
    if (
      controlNativeFrame(
        "reload",
        undefined,
        current ? () => requestFrameNavigation(current, previousHistory) : undefined,
        leave,
      )
    ) {
      return;
    }
    // Same-origin: reload() preserves form state; cross-origin
    // falls back to re-setting src (forces a fresh load).
    try {
      iframe.contentWindow?.location.reload();
    } catch {
      // Re-poke src — set to a transient blank then back, otherwise
      // assigning the same string is a no-op.
      const cur = historyRef.current[indexRef.current];
      if (cur) {
        iframe.src = "about:blank";
        // Two-tick deferral so the about:blank load actually
        // happens before we re-set.
        setTimeout(() => {
          if (ref.current) ref.current.src = cur;
        }, 0);
      }
    }
  }, [controlNativeFrame, requestFrameNavigation, updateState, updateLoadFailure]);
  const reload = useCallback(() => reloadFrame(false), [reloadFrame]);

  const stay = useCallback(() => showLeaveAsk(null), [showLeaveAsk]);
  const leave = useCallback(() => {
    const ask = leaveAskRef.current;
    showLeaveAsk(null);
    if (!ask || ask.action === "close") return;
    if (ask.action === "navigate") return loadUrl(ask.url, true);
    if (ask.action === "reload") return reloadFrame(true);
    if (ask.action !== "form" && step(ask.action, true)) return;
    // A form, or history only the page has: the tab hears where it leads.
    const url = ask.action === "form" ? ask.url : historyRef.current[indexRef.current];
    const previousHistory = snapshotIframeHistory(historyRef.current, indexRef.current);
    updateState({ isLoading: true });
    controlNativeFrame(
      ask.action,
      undefined,
      url ? () => requestFrameNavigation(url, previousHistory) : undefined,
      ask.action !== "form",
    );
  }, [controlNativeFrame, loadUrl, reloadFrame, requestFrameNavigation, showLeaveAsk, step, updateState]);

  const stop = useCallback(() => {
    // A pending navigation's cancel event restores the committed URL; the
    // browser-only fallback has nothing to stop but the spinner.
    controlNativeFrame("stop", undefined, () => undefined);
    updateState({ isLoading: false });
    updateLoadFailure({ type: "stopped" });
  }, [controlNativeFrame, updateState, updateLoadFailure]);

  const reloadAndWait = useCallback(() => {
    if (!ref.current) return Promise.resolve();
    const promise = new Promise<void>((resolve) =>
      loadWaiters.current.add(resolve),
    );
    reload();
    return promise;
  }, [reload]);

  const hardReload = useCallback(() => {
    const iframe = ref.current;
    if (!iframe) return;
    const cur = historyRef.current[indexRef.current];
    if (!cur) return;
    documentGenerationRef.current += 1;
    updateState({ isLoading: true });
    // A cache-buster query leaks into the visible URL/history and can alter app
    // routing. Electron can perform a real cache clear; reload only if the user
    // has not navigated elsewhere while that async operation was in flight.
    const reloadCurrent = () => {
      if (historyRef.current[indexRef.current] === cur) reload();
    };
    if (!isElectron()) {
      reloadCurrent();
      return;
    }
    void nativeInvoke("iframe:clear-cache").then(reloadCurrent, reloadCurrent);
  }, [reload, updateState]);

  const clearCache = useCallback(async () => {
    if (!isElectron()) return;
    await nativeInvoke("iframe:clear-cache");
  }, []);

  const clearCookies = useCallback(async () => {
    if (!isElectron()) return;
    await nativeInvoke("iframe:clear-cookies");
  }, []);

  // The picker is injected dormant on every iframe load (main's
  // did-frame-finish-load hook) and activates by postMessage. Only screenshot
  // capture needs IPC, since only main can call capturePage.

  const captureFrameRect = useCallback(
    (rect: SelectedElement["rect"], fit: boolean) => captureFramePart(ref.current, frameName, rect, fit),
    [frameName],
  );

  const trustedOriginRef = useRef(trustedPreviewOrigin);
  trustedOriginRef.current = trustedPreviewOrigin;
  const page = useMemo<PickerPage>(
    () => ({
      viewport: () => ({
        width: ref.current?.clientWidth ?? 0,
        height: ref.current?.clientHeight ?? 0,
      }),
      keys: () => ({
        windowFocused: document.hasFocus(),
        frameFocused: document.activeElement === ref.current,
      }),
      post: (message) => {
        if (!isPickerPageUrl(historyRef.current[indexRef.current] ?? "")) return;
        try {
          ref.current?.contentWindow?.postMessage(message, "*");
        } catch {
          /* Reading a cross-origin contentWindow throws on some browsers. */
        }
      },
      listen: (hear) => {
        const onMessage = (ev: MessageEvent) => {
          // Another window's or an extension's.
          if (ref.current && ev.source === ref.current.contentWindow && isPickerSenderOrigin(ev.origin)) hear(ev.data, ev.origin);
        };
        window.addEventListener("message", onMessage);
        return () => window.removeEventListener("message", onMessage);
      },
      inject: () => {
        if (isElectron()) void nativeInvoke("browser:reinject-picker", { frameName }).catch(() => {});
      },
      capture: captureFrameRect,
      isOwnApp: (origin) => isLocalDevelopmentPickerOrigin(origin, trustedOriginRef.current),
    }),
    [frameName, captureFrameRect],
  );
  const { pageLoaded, ...picker } = usePagePicker(page, documentGenerationRef, state.isLoading, opts);

  // The handler refs are reassigned every render, so the stable listeners below
  // always see current state without re-attaching.
  const handleLoadRef = useRef<() => void>(() => {});
  const handleErrorRef = useRef<() => void>(() => {});

  handleLoadRef.current = () => {
    const iframe = ref.current;
    const next: Partial<IframeWebviewState> = {
      isLoading: false,
      loadError: null,
    };
    if (iframe) {
      try {
        // Same-origin happy path — read canonical URL + title. Cross-
        // origin throws; we keep whatever navigate() set.
        const url = iframe.contentWindow?.location.href;
        const title = iframe.contentDocument?.title;
        if (url) next.currentUrl = url;
        if (title) next.title = title;
      } catch {
        /* cross-origin — keep the URL we navigated to */
      }
    }
    next.loadedUrl = next.currentUrl ?? state.currentUrl;
    updateState(next);
    pageLoaded();
  };

  handleErrorRef.current = () => {
    // A failed load (dev server down / connection refused with no error
    // document) fires `error`, not `load` — clear the spinner so it
    // doesn't hang. Most failures still render a Chromium error page
    // and fire `load`; this just covers the rest.
    updateState({
      isLoading: false,
      loadError: "Preview connection unavailable",
    });
  };

  // Stable listeners delegating to the live handlers above.
  const onFrameLoad = useCallback(() => handleLoadRef.current(), []);
  const onFrameError = useCallback(() => handleErrorRef.current(), []);

  // Callback ref: attach load/error the instant the iframe mounts —
  // synchronously during commit, so no async load can slip past before
  // the listener exists. Detaches on unmount / node swap.
  const setIframeNode = useCallback(
    (node: HTMLIFrameElement | null) => {
      const prev = ref.current;
      if (prev === node) return;
      if (prev) {
        prev.removeEventListener("load", onFrameLoad);
        prev.removeEventListener("error", onFrameError);
      }
      ref.current = node;
      if (node) {
        node.addEventListener("load", onFrameLoad);
        node.addEventListener("error", onFrameError);
      }
    },
    [onFrameLoad, onFrameError],
  );

  // Failsafe: never spin forever. If neither `load` nor `error` fires
  // within the window (a hung sub-resource, an unforeseen missed
  // event), force isLoading off. Re-armed whenever loading starts;
  // cleared the moment it ends.
  useEffect(() => {
    if (!state.isLoading || opts.active === false) return;
    const id = setTimeout(() => {
      updateState({ isLoading: false, loadError: "Preview load timed out" });
      updateLoadFailure({
        type: "timed-out",
        url: currentUrlRef.current,
      });
    }, 30_000);
    return () => clearTimeout(id);
  }, [state.isLoading, updateState, updateLoadFailure, opts.active]);

  return {
    ref: setIframeNode,
    frameSrc: frameRequest.src,
    frameNavigationKey: frameRequest.key,
    state,
    navigate,
    leaveAsk,
    leave,
    stay,
    replace,
    back,
    forward,
    reload,
    reloadAndWait,
    stop,
    hardReload,
    clearCache,
    clearCookies,
    ...picker,
  };
}

/** Capture a screenshot of the picked element via main process.
 *  Element rect comes from the picker in iframe-viewport CSS
 *  coords; we translate to main-window CSS coords by adding the
 *  iframe's bounding rect, then clamp to the visible iframe area
 *  so spillover (element scrolled partly off-screen) doesn't
 *  blow up capturePage. Main clamps again to the named iframe's
 *  on-screen bounds, because the rect is page-controlled. */
export async function captureFramePart(
  iframe: HTMLIFrameElement | null,
  frameName: string | undefined,
  rect: SelectedElement["rect"],
  fit: boolean,
): Promise<FrameCaptureShot<PickerCaptureRect>> {
  if (!isElectron() || !frameName) return {};
  if (!iframe || !iframe.isConnected || iframe.closest("[inert]"))
    return {};
  if (
    typeof iframe.checkVisibility === "function" &&
    !iframe.checkVisibility({ opacityProperty: true, visibilityProperty: true })
  )
    return {};
  const ifr = iframe.getBoundingClientRect();
  // Canvas frames can be panned beyond an overflow-hidden ancestor. Clamp
  // to every clipping ancestor as well as the iframe itself so capturePage
  // never screenshots browser chrome or a neighboring variant where the
  // selected element is not actually visible.
  const clips: Array<{
    left?: number;
    right?: number;
    top?: number;
    bottom?: number;
  }> = [];
  for (let ancestor = iframe.parentElement; ancestor; ) {
    const style = window.getComputedStyle(ancestor);
    const bounds = ancestor.getBoundingClientRect();
    const clipX = /(auto|hidden|scroll|clip)/.test(style.overflowX);
    const clipY = /(auto|hidden|scroll|clip)/.test(style.overflowY);
    if (clipX || clipY) {
      clips.push({
        ...(clipX ? { left: bounds.left, right: bounds.right } : {}),
        ...(clipY ? { top: bounds.top, bottom: bounds.bottom } : {}),
      });
    }
    ancestor = ancestor.parentElement;
  }
  const region = computePickerCaptureBox({
    frame: ifr,
    layout: { width: iframe.offsetWidth, height: iframe.offsetHeight },
    element: rect,
    window: { width: window.innerWidth, height: window.innerHeight },
    clips,
  });
  if (!region) return {};
  try {
    const res = await nativeInvoke<{ ok: boolean; dataUrl?: string; error?: string }>(
      "iframe-picker:capture-region",
      { frameName, ...region.window, ...(fit ? { fit: true } : {}) },
    );
    if (res.ok && typeof res.dataUrl === "string")
      return { dataUrl: res.dataUrl, box: region.viewport };
    return typeof res.error === "string" ? { error: res.error } : {};
  } catch {
    return {};
  }
}

/** A click on the picture that is shown in a page's place, in the page's CSS px. */
export interface PickerPress { x: number; y: number; shift: boolean; alt: boolean; /** The picture's number. What didn't stand there on it isn't picked. */ still: number }

/** The page a picker is in: a frame of this window, or a page that main has. What it is, and whom it hears, only this side
 * knows. An element it names still has to be of a page with an origin, unless it is `closedOff` (picker-message-guard.ts). */
export interface PickerPage {
  /** Its unscaled size, which clamps the geometry it reports. */
  viewport: () => PickerViewport;
  /** Whether what the person types goes to it. */
  keys: () => { windowFocused: boolean; frameFocused: boolean };
  /** Only to a page that may have a picker. */
  post: (message: Record<string, unknown>) => void;
  /** Whoever speaks for that page and nobody else. Everything it hears is page input. `behind`: a picture stands in the page's
   * place, so of what is picked only the places in the page may change, and nothing that is seen. */
  listen: (hear: (message: unknown, origin: string, behind?: boolean) => void) => () => void;
  /** Puts the newest picker in. */
  inject: () => void;
  /** Where the page lies over everything this window draws: how its picker paints a drag's size (`regionSizeLook`). */
  dragSize?: () => Record<string, string>;
  /** A picture of that part of it, in its CSS px. `still`: cut from that picture of it. */
  capture: (rect: PickerCaptureRect, fit: boolean, still?: number) => Promise<FrameCaptureShot<PickerCaptureRect>>;
  /** The person's own app, whose ⌥+click may write into a chat draft without a review. */
  isOwnApp: (origin: string) => boolean;
  /** A page of Zeros' own, in a frame without an origin. */
  closedOff?: true;
}

/** What a page says of its picks, as far as it has the say. An app can go on to another page without a load. Its picker then takes
 * another part there for what was picked before, so a pick of another page stays as this window knows it, `unchecked`. */
function picksOfTheirPage(said: string | undefined, shown: readonly SelectedElement[], picks: SelectedElement[]): SelectedElement[] {
  const page = said && annotatePageKey(said);
  if (!page) return picks;
  const elsewhere = new Map(shown.filter(({ href }) => annotatePageKey(href) !== page).map((pick) => [pick.mark, pick]));
  return picks.map((pick) => {
    const known = pick.mark === undefined ? undefined : elsewhere.get(pick.mark);
    // A number stands for one of them.
    elsewhere.delete(pick.mark);
    return known ? { ...known, unchecked: true } : pick;
  });
}

/** Picking on one page: its picks and their pictures, pins, regions and Fork. `documentGenerationRef` counts its documents. */
export function usePagePicker(
  page: PickerPage,
  documentGenerationRef: { current: number },
  isLoading: boolean,
  opts: PagePickerOptions,
) {
  const livePicksRef = useRef(opts.livePicks === true);
  livePicksRef.current = opts.livePicks === true;
  /** For a note, which belongs to its page. What Canvas or a page on the design canvas has picked follows the page. */
  const annotatesRef = useRef(false);
  annotatesRef.current = opts.livePicks ?? opts.onPinsStatus !== undefined;
  const onPinEventRef = useRef(opts.onPinEvent);
  onPinEventRef.current = opts.onPinEvent;
  const onPinsStatusRef = useRef(opts.onPinsStatus);
  onPinsStatusRef.current = opts.onPinsStatus;
  const onRegionDragRef = useRef(opts.onRegionDrag);
  onRegionDragRef.current = opts.onRegionDrag;
  const onPageScrollRef = useRef(opts.onPageScroll);
  onPageScrollRef.current = opts.onPageScroll;
  const onRegionsEscapeRef = useRef(opts.onRegionsEscape);
  onRegionsEscapeRef.current = opts.onRegionsEscape;
  const onRegionKeyRef = useRef(opts.onRegionKey);
  onRegionKeyRef.current = opts.onRegionKey;

  const [designModeActive, setDesignModeActive] = useState(false);
  // Synchronous mode mirror used to reject late async screenshot completions.
  const designModeActiveRef = useRef(false);
  const selectionGenerationRef = useRef(0);
  const [selectedElements, setSelectedElements] = useState<SelectedElement[]>(
    [],
  );
  const selectedElementsRef = useRef(selectedElements);
  selectedElementsRef.current = selectedElements;
  const [picksMeta, setPicksMeta] = useState<PickerPicksMeta>({
    reason: "reset",
    activeIndex: -1,
  });
  const [pageSpaceHeld, setPageSpaceHeld] = useState(false);
  const pinsRef = useRef<readonly AnnotatePinSpec[]>([]);
  const regionsRef = useRef<{ live: number; colors: readonly number[] }>({ live: 0, colors: [] });
  // The picks this page was asked for and hasn't answered yet: its picker may still be on its way.
  const soughtRef = useRef<readonly SelectedElement[] | null>(null);
  const pendingCapturesRef = useRef(
    new Map<string, (elements: PickerRegionElement[] | null) => void>(),
  );
  const [altClickedElement, setAltClickedElement] =
    useState<SelectedElement | null>(null);
  const [forkPending, setForkPending] = useState(false);
  const [lastForkError, setLastForkError] = useState<string | null>(null);
  const forkResolverRef = useRef<
    ((result: ForkSnapshotRequestResult) => void) | null
  >(null);
  const activeForkRequestIdRef = useRef<string | null>(null);
  // Document generation the active fork request belongs to.
  const activeForkGenerationRef = useRef<number | null>(null);
  const forkTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cancelPendingFork = useCallback((error = "cancelled") => {
    if (forkTimeoutRef.current) {
      clearTimeout(forkTimeoutRef.current);
      forkTimeoutRef.current = null;
    }
    const resolve = forkResolverRef.current;
    forkResolverRef.current = null;
    activeForkRequestIdRef.current = null;
    activeForkGenerationRef.current = null;
    if (resolve) resolve({ snapshot: null, error });
    setForkPending(false);
    setLastForkError(error);
  }, []);

  const loadingRef = useRef(isLoading);
  loadingRef.current = isLoading;
  const latePinsRef = useRef<{ tell: (() => void) | null; timer?: number }>({ tell: null });
  // A selection belongs to one document, and so does what it says of its pins.
  // Clear them as soon as navigation starts (not only after load) so stale
  // chips/fork results cannot cross pages.
  useEffect(() => {
    if (!isLoading) return;
    selectionGenerationRef.current += 1;
    soughtRef.current = null;
    latePinsRef.current.tell = null;
    setSelectedElements([]);
    setPicksMeta({ reason: "reset", activeIndex: -1 });
    setPageSpaceHeld(false);
    setAltClickedElement(null);
    if (forkResolverRef.current) cancelPendingFork();
  }, [isLoading, cancelPendingFork]);

  // Closing a Browser tab while capture is in flight must settle the caller and
  // clear its timer without scheduling state updates on the unmounted hook.
  useEffect(
    () => () => {
      selectionGenerationRef.current += 1;
      if (forkTimeoutRef.current) clearTimeout(forkTimeoutRef.current);
      forkTimeoutRef.current = null;
      activeForkRequestIdRef.current = null;
      activeForkGenerationRef.current = null;
      const resolve = forkResolverRef.current;
      forkResolverRef.current = null;
      if (resolve) resolve({ snapshot: null, error: "cancelled" });
      for (const settle of pendingCapturesRef.current.values()) settle(null);
      pendingCapturesRef.current.clear();
    },
    [],
  );

  /** Change picker mode as one transaction: every exit path (button, shortcut,
   *  iframe Escape, external navigation) clears selections and settles a fork. */
  const setDesignMode = useCallback(
    (active: boolean) => {
      designModeActiveRef.current = active;
      setDesignModeActive(active);
      if (!active) {
        documentGenerationRef.current += 1;
        soughtRef.current = null;
        setSelectedElements([]);
        setPicksMeta({ reason: "reset", activeIndex: -1 });
        setPageSpaceHeld(false);
        setAltClickedElement(null);
        if (forkResolverRef.current) cancelPendingFork();
      }
    },
    [cancelPendingFork, documentGenerationRef],
  );

  const tabActiveRef = useRef(opts.active !== false);
  tabActiveRef.current = opts.active !== false;

  /** Post a control message to the picker in the page. Fire-and-forget: a
   *  picker that isn't loaded yet drops it. The 'ready' event and
   *  `pageLoaded` re-sync it once it is. */
  const postToPicker = useCallback(
    (type: string, extra: Record<string, unknown> = {}) => {
      page.post({ type: MSG_PREFIX + type, ...extra });
    },
    [page],
  );

  /** Activate the picker and redraw this page's pins: a fresh document's
   *  picker starts with none, and deactivating clears them. */
  const activatePicker = useCallback(() => {
    postToPicker("activate", page.dragSize ? { dragSize: page.dragSize() } : {});
    if (!tabActiveRef.current) postToPicker("rest", { on: true });
    if (pinsRef.current.length > 0)
      postToPicker("set-pins", { pins: pinsRef.current });
    if (soughtRef.current) postToPicker("set-picks", { picks: soughtRef.current });
    const regions = regionsRef.current;
    if (regions.live > 0 || regions.colors.length > 0)
      postToPicker("set-regions", { live: regions.live, colors: regions.colors });
  }, [page, postToPicker]);

  /** Picks from before the page loaded again. It looks for them, and says which of them are gone. */
  const findPicks = useCallback((picks: readonly SelectedElement[]) => {
    if (!designModeActiveRef.current) return;
    // Its pictures are of the page that went.
    const sought = picks.map(({ screenshot: _old, ...pick }) => pick);
    selectionGenerationRef.current += 1;
    soughtRef.current = sought;
    setSelectedElements(sought);
    setPicksMeta({ reason: "sought", activeIndex: sought.length - 1 });
    postToPicker("set-picks", { picks: sought });
  }, [postToPicker]);

  /** The page takes the keys of Design Mode itself while it has the keyboard. */
  const toggleShortcut = useShortcutStates().get("browser-design-mode")!;
  const sendToggleKeys = useCallback(() => {
    const { now } = toggleShortcut;
    postToPicker("toggle-keys", { keys: now?.code ? shortcutPress(now) : now ? undefined : null });
  }, [postToPicker, toggleShortcut]);
  useEffect(sendToggleKeys, [sendToggleKeys]);

  /** Main takes one at a time, and a click asks twice: as a change of the picks,
   *  and as the pick. The same part shares one picture; another part waits. */
  const takingRef = useRef<{ part: string; shot: Promise<string | undefined> } | null>(null);
  const captureElementScreenshot = useCallback(
    (rect: SelectedElement["rect"]): Promise<string | undefined> => {
      const before = takingRef.current;
      const part = JSON.stringify([documentGenerationRef.current, rect]);
      if (before?.part === part) return before.shot;
      const shot = (async () => {
        await before?.shot;
        return (await page.capture(rect, false).catch(() => null))?.dataUrl;
      })();
      const taking = (takingRef.current = { part, shot });
      void shot.then(() => {
        if (takingRef.current === taking) takingRef.current = null;
      });
      return shot;
    },
    [page, documentGenerationRef],
  );
  /** A fresh document: drop stale picker selection + overlays and re-arm
   *  design mode (the picker re-injects dormant on every load). */
  const pageLoaded = () => {
    soughtRef.current = null;
    latePinsRef.current.tell = null;
    setSelectedElements([]);
    setPicksMeta({ reason: "reset", activeIndex: -1 });
    setPageSpaceHeld(false);
    setAltClickedElement(null);
    if (designModeActive) activatePicker();
  };
  const toggleGateRef = useRef(createPickerToggleGate());
  const selectionLimiterRef = useRef(createPickerRateLimiter());
  const picksLimiterRef = useRef(createPickerRateLimiter());
  const pinsLimiterRef = useRef(createPickerRateLimiter());
  useEffect(() => () => window.clearTimeout(latePinsRef.current.timer), []);
  // Out of sight, the page isn't looked at every so often.
  const restsRef = useRef(!tabActiveRef.current);
  useEffect(() => {
    const rests = opts.active === false;
    if (rests !== restsRef.current && designModeActiveRef.current) {
      postToPicker("rest", { on: rests });
      // It may have answered while nobody listened, and says a thing once.
      if (!rests && soughtRef.current) postToPicker("set-picks", { picks: soughtRef.current });
    }
    restsRef.current = rests;
  }, [opts.active, postToPicker]);

  /** Activate / deactivate picker + reinject latest script on enter. */
  useEffect(() => {
    if (designModeActive) {
      // During navigation the old document may already be gone while the new
      // picker is not injected yet. Re-arm after the committed load; the
      // picker's ready handshake is the complementary race-safe path.
      if (isLoading) return;
      page.inject();
      activatePicker();
      return;
    }
    postToPicker("deactivate");
  }, [designModeActive, page, isLoading, postToPicker, activatePicker]);

  /** Forward a Shift release to the picker. Keyboard events go to the focused
   *  window: after shift+clicking inside the iframe and moving to the React
   *  chrome, the keyup lands here and the iframe's batch would never flush. The
   *  picker's flush is idempotent, so a duplicate forward is a no-op. */
  useEffect(() => {
    if (!designModeActive) return;
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === "Shift") postToPicker("flush-batch");
    };
    window.addEventListener("keyup", onKeyUp);
    return () => window.removeEventListener("keyup", onKeyUp);
  }, [designModeActive, postToPicker]);

  /** Listen for messages FROM the picker. It shares its main world with the
   *  untrusted visited page, so neither where a message comes from nor any
   *  embedded secret can tell them apart. Every message is therefore handled as
   *  page input: picker-message-guard rebuilds selections from known,
   *  size-capped fields and clamps their geometry to the page; toggles need
   *  real focus in it; selections are rate-limited and ignored outside Design
   *  Mode. A forged message can only change this page's selection UI. */
  useEffect(() => {
    const onMessage = async (msg: unknown, origin: string, behind = false) => {
      if (!isPickerMessage(msg)) return;
      const op = msg.type.slice(MSG_PREFIX.length);
      const of = page.closedOff ? undefined : pickerPageAddress(msg);
      if (op === "ready") {
        // Picker booted (initial inject or post-navigation re-inject).
        // If design mode is supposed to be on, tell it to activate.
        sendToggleKeys();
        if (designModeActive) activatePicker();
        return;
      }
      if (op === "space-held") {
        if (!designModeActiveRef.current) return;
        const held = sanitizePickerSpaceHeld(msg);
        if (held !== null) setPageSpaceHeld(held);
        return;
      }
      if (op === "pin-hover" || op === "pin-click") {
        if (!designModeActiveRef.current || !tabActiveRef.current) return;
        const id = sanitizePickerPinEvent(msg);
        if (id === undefined || (op === "pin-click" && id === null)) return;
        // Only the pins this parent sent can be named.
        if (id !== null && !pinsRef.current.some((pin) => pin.id === id)) return;
        onPinEventRef.current?.({
          type: op === "pin-hover" ? "hover" : "click",
          id,
          rect: id === null ? null : sanitizePickerPinRect(msg, page.viewport()),
        });
        return;
      }
      if (op === "region-drag") {
        if (!designModeActiveRef.current || !tabActiveRef.current) return;
        const drag = sanitizePickerRegionDrag(msg, page.viewport());
        if (!drag) return;
        // An end starts a screenshot, so it is limited like a selection.
        if (drag.phase === "end" && !selectionLimiterRef.current(performance.now())) {
          onRegionDragRef.current?.({ ...drag, phase: "cancel" });
          return;
        }
        onRegionDragRef.current?.(drag);
        return;
      }
      if (op === "page-scroll") {
        if (!designModeActiveRef.current) return;
        const scroll = sanitizePickerScroll(msg);
        if (scroll) onPageScrollRef.current?.(scroll);
        return;
      }
      if (op === "capture-ready") {
        const ready = sanitizePickerCaptureReady(msg, (id) =>
          pendingCapturesRef.current.has(id),
        );
        if (!ready) return;
        const settle = pendingCapturesRef.current.get(ready.requestId);
        pendingCapturesRef.current.delete(ready.requestId);
        settle?.(ready.elements);
        return;
      }
      if (op === "regions-escape" || op === "region-key") {
        if (
          !designModeActiveRef.current ||
          !pickerPageKeyAllowed({
            tabActive: tabActiveRef.current,
            ...page.keys(),
          })
        )
          return;
      }
      if (op === "regions-escape") {
        onRegionsEscapeRef.current?.();
        return;
      }
      if (op === "region-key") {
        const key = sanitizePickerRegionKey(msg);
        if (key) onRegionKeyRef.current?.(key);
        return;
      }
      if (op === "pins-status") {
        // The page that is there after the load is asked itself.
        if (!designModeActiveRef.current || loadingRef.current) return;
        const pins = sanitizePickerPinsStatus(msg);
        if (!pins) return;
        const tell = () => {
          const known = new Set(pinsRef.current.map((pin) => pin.id));
          onPinsStatusRef.current?.(pins.filter((pin) => known.has(pin.id)), of);
        };
        const free = pinsLimiterRef.current(performance.now());
        // The page says a thing once, so its last word counts even when it says too much.
        latePinsRef.current.tell = free ? null : tell;
        if (free) return tell();
        latePinsRef.current.timer ??= window.setTimeout(() => {
          const { tell: late } = latePinsRef.current;
          latePinsRef.current = { tell: null };
          late?.();
        }, 1_000);
        return;
      }
      if (op === "exited") {
        setDesignMode(false);
        return;
      }
      if (op === "toggle-request") {
        if (
          !toggleGateRef.current({
            tabActive: tabActiveRef.current,
            ...page.keys(),
            now: performance.now(),
          })
        )
          return;
        setDesignMode(!designModeActive);
        return;
      }
      if (op === "single-selected") {
        if (!designModeActiveRef.current || !tabActiveRef.current) return;
        if (!selectionLimiterRef.current(performance.now())) return;
        const sanitized = sanitizePickerSelection(
          (msg as { payload?: unknown }).payload,
          { origin, viewport: page.viewport(), closedOff: page.closedOff },
        );
        if (!sanitized) return; // Drop a malformed or forged selection.
        // ⌥+click writes straight into a chat draft without the chip review
        // step; keep that to the user's own local or cloud preview app.
        // Elsewhere it opens the chip like a plain click.
        const payload =
          sanitized.altKey &&
          !page.isOwnApp(origin)
            ? { ...sanitized, altKey: false }
            : sanitized;
        const generation = documentGenerationRef.current;
        const selectionGeneration = ++selectionGenerationRef.current;
        if (!payload.altKey) {
          setSelectedElements([payload]);
          setPicksMeta({ reason: "single", activeIndex: 0 });
        }
        const screenshot = await captureElementScreenshot(payload.rect);
        if (
          generation !== documentGenerationRef.current ||
          selectionGeneration !== selectionGenerationRef.current ||
          !designModeActiveRef.current || !tabActiveRef.current
        )
          return;
        const enriched: SelectedElement = { ...payload, screenshot };
        if (enriched.altKey) {
          // ⌥+click: route through altClickedElement so the chat
          // composer can pick it up directly. Don't add to selectedElements — alt-click
          // is a separate flow.
          setAltClickedElement(enriched);
        } else {
          setSelectedElements([enriched]);
        }
        return;
      }
      if (op === "batch-selected") {
        if (!designModeActiveRef.current || !tabActiveRef.current) return;
        if (!selectionLimiterRef.current(performance.now())) return;
        // Bounded length; malformed entries are skipped.
        const batch = sanitizePickerBatch(
          (msg as { elements?: unknown }).elements,
          { origin, viewport: page.viewport(), closedOff: page.closedOff },
        );
        if (!batch || batch.length === 0) return;
        const valid = annotatesRef.current ? picksOfTheirPage(of, selectedElementsRef.current, batch) : batch;
        const generation = documentGenerationRef.current;
        const selectionGeneration = ++selectionGenerationRef.current;
        setSelectedElements(valid);
        setPicksMeta({ reason: "batch", activeIndex: valid.length - 1 });
        const enriched = await capturePickerSelection(valid, captureElementScreenshot, () =>
          selectionGeneration === selectionGenerationRef.current && generation === documentGenerationRef.current && designModeActiveRef.current && tabActiveRef.current);
        if (
          generation !== documentGenerationRef.current ||
          selectionGeneration !== selectionGenerationRef.current ||
          !designModeActiveRef.current || !tabActiveRef.current
        )
          return;
        setSelectedElements(enriched);
        return;
      }
      if (op === "picks-changed") {
        // The review chip opens on single-/batch-selected. While it is open,
        // this keeps it in step with picks the page changed itself (Escape,
        // ↑/↓, a re-rendered or vanished element). The page posts it before
        // the message that opens the chip, so an unopened chip ignores it.
        if (!designModeActiveRef.current || !tabActiveRef.current) return;
        if (!livePicksRef.current && selectedElementsRef.current.length === 0)
          return;
        if (!picksLimiterRef.current(performance.now())) return;
        const update = sanitizePickerPicks(msg, {
          origin,
          viewport: page.viewport(),
          closedOff: page.closedOff,
        });
        if (!update) return;
        const shown = selectedElementsRef.current;
        if (annotatesRef.current) update.picks = picksOfTheirPage(of, shown, update.picks);
        const same = update.reason === "resolved" && update.picks.length === shown.length &&
          update.picks.every((pick, i) => pick.tag === shown[i].tag && pick.colorIndex === shown[i].colorIndex && maybeSameMark(pick, shown[i]));
        if (behind && !same) return;
        soughtRef.current = null;
        const generation = documentGenerationRef.current;
        const selectionGeneration = ++selectionGenerationRef.current;
        const current = () =>
          selectionGeneration === selectionGenerationRef.current &&
          generation === documentGenerationRef.current &&
          designModeActiveRef.current &&
          tabActiveRef.current;
        const next = behind
          ? shown.map((pick, i) => ({ ...pick, selector: update.picks[i].selector, missing: update.picks[i].missing, unchecked: update.picks[i].unchecked }))
          : reusePickerScreenshots(shown, update.picks, update.reason === "resolved");
        setSelectedElements(next);
        setPicksMeta({ reason: update.reason, activeIndex: update.activeIndex });
        if (next.every((element) => element.screenshot || element.missing || element.unchecked))
          return;
        const enriched = await capturePickerSelection(
          next,
          captureElementScreenshot,
          current,
        );
        if (!current()) return;
        setSelectedElements(enriched);
        return;
      }
      if (op === "fork-result") {
        const m = msg as {
          requestId?: string;
          ok: boolean;
          snapshot?: ForkSnapshotPayload;
          error?: string;
        };
        // Rapid re-forks can leave an older capture resolving after a newer one
        // starts. Never let that stale result satisfy the current request.
        if (!m.requestId || m.requestId !== activeForkRequestIdRef.current)
          return;
        if (activeForkGenerationRef.current !== documentGenerationRef.current) {
          cancelPendingFork();
          return;
        }
        const snapshot = m.ok ? sanitizeForkSnapshot(m.snapshot) : null;
        const error = snapshot
          ? null
          : m.error === "element-not-found" ||
              m.error === "capture-failed" ||
              m.error === "capture-error"
            ? m.error
            : m.ok
              ? "invalid-payload"
              : "capture-failed";
        setForkPending(false);
        setLastForkError(error);
        if (forkTimeoutRef.current) {
          clearTimeout(forkTimeoutRef.current);
          forkTimeoutRef.current = null;
        }
        const resolve = forkResolverRef.current;
        forkResolverRef.current = null;
        activeForkRequestIdRef.current = null;
        activeForkGenerationRef.current = null;
        if (resolve) {
          resolve({
            snapshot,
            error,
          });
        }
        return;
      }
    };
    return page.listen((message, origin, behind) => void onMessage(message, origin, behind));
  }, [
    page,
    documentGenerationRef,
    designModeActive,
    setDesignMode,
    postToPicker,
    activatePicker,
    sendToggleKeys,
    captureElementScreenshot,
    cancelPendingFork,
  ]);

  const clearSelectedElements = useCallback(() => {
    selectionGenerationRef.current += 1;
    soughtRef.current = null;
    setSelectedElements([]);
    setPicksMeta({ reason: "clear", activeIndex: -1 });
    postToPicker("clear-selections");
  }, [postToPicker]);

  const removeSelectedElementAt = useCallback(
    (index: number) => {
      selectionGenerationRef.current += 1;
      soughtRef.current = soughtRef.current?.filter((_, i) => i !== index) ?? null;
      // If this was the last pill, send clear-selections instead so
      // the picker fully unfreezes (vs. just removing one overlay
      // and leaving the picker frozen with no chip and nothing to
      // dismiss). Read length before setState so we don't depend on
      // a closure that hasn't observed our update yet.
      const willBeEmpty = selectedElements.length === 1;
      setSelectedElements((prev) => prev.filter((_, i) => i !== index));
      setPicksMeta({ reason: willBeEmpty ? "clear" : "remove", activeIndex: -1 });
      if (willBeEmpty) {
        postToPicker("clear-selections");
      } else {
        postToPicker("remove-selection-at", { index });
      }
    },
    [selectedElements.length, postToPicker],
  );

  const pressAt = useCallback(
    (at: PickerPress) => {
      if (designModeActiveRef.current) postToPicker("press-at", { ...at });
    },
    [postToPicker],
  );

  const movePick = useCallback(
    (direction: "up" | "down", add: boolean) => {
      if (!designModeActiveRef.current) return;
      postToPicker("move-pick", { direction, add });
    },
    [postToPicker],
  );

  const holdSpace = useCallback(
    (held: boolean) => {
      if (!designModeActiveRef.current) return;
      postToPicker("space-hold", { held });
    },
    [postToPicker],
  );

  const lightPick = useCallback(
    (index: number | null) => {
      postToPicker("light-pick", { index });
    },
    [postToPicker],
  );

  const setPins = useCallback(
    (pins: readonly AnnotatePinSpec[], told = false) => {
      pinsRef.current = pins;
      if (designModeActiveRef.current && !told) postToPicker("set-pins", { pins });
    },
    [postToPicker],
  );

  const highlightPin = useCallback(
    (id: string | null) => {
      postToPicker("highlight-pin", { id });
    },
    [postToPicker],
  );

  const setRegions = useCallback(
    (live: number, colors: readonly number[]) => {
      const previous = regionsRef.current;
      if (
        previous.live === live &&
        previous.colors.length === colors.length &&
        previous.colors.every((color, index) => color === colors[index])
      )
        return;
      regionsRef.current = { live, colors: [...colors] };
      if (designModeActiveRef.current)
        postToPicker("set-regions", { live, colors: regionsRef.current.colors });
    },
    [postToPicker],
  );

  const captureRegion = useCallback(
    async (rect: PickerCaptureRect, still?: number): Promise<RegionCaptureResult | null> => {
      if (!designModeActiveRef.current) return null;
      const generation = documentGenerationRef.current;
      const requestId = `capture-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const ready = new Promise<PickerRegionElement[] | null>((resolve) => {
        pendingCapturesRef.current.set(requestId, resolve);
        setTimeout(() => {
          if (pendingCapturesRef.current.delete(requestId)) resolve(null);
        }, REGION_CAPTURE_READY_MS);
      });
      postToPicker("capture-prepare", { requestId, rect, ...(still && { still }) });
      if (still) {
        // The picture is there already: nothing has to be out of its way.
        const [elements, { dataUrl, box }] = await Promise.all([ready, page.capture(rect, true, still)]);
        return { screenshot: dataUrl, box, elements: elements ?? [] };
      }
      // The page answers after its overlays are off screen; this window's own
      // layer over the page needs its frames too.
      const [elements] = await Promise.all([ready, afterFrames(2)]);
      const current = () =>
        generation === documentGenerationRef.current && designModeActiveRef.current;
      if (!current()) {
        postToPicker("capture-done", { requestId });
        return null;
      }
      // A retry hides the page's overlays again: the page shows them by
      // itself a moment after a prepare that is never followed by a done.
      const shot = await captureRegionShot(
        () => page.capture(rect, true),
        current,
        async (ms) => {
          await new Promise((resolve) => setTimeout(resolve, ms));
          postToPicker("capture-prepare", { requestId, rect });
          await afterFrames(2);
        },
      );
      postToPicker("capture-done", { requestId });
      if (!current()) return null;
      return { screenshot: shot.dataUrl, box: shot.box, elements };
    },
    [postToPicker, page, documentGenerationRef],
  );

  const clearAltClickedElement = useCallback(() => {
    selectionGenerationRef.current += 1;
    setAltClickedElement(null);
  }, []);

  const requestForkSnapshot = useCallback(
    (
      selector: string,
      targetIndex?: number,
    ): Promise<ForkSnapshotRequestResult> => {
      if (forkResolverRef.current) cancelPendingFork("superseded");
      const requestId = `fork-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      setForkPending(true);
      setLastForkError(null);
      return new Promise((resolve) => {
        activeForkRequestIdRef.current = requestId;
        activeForkGenerationRef.current = documentGenerationRef.current;
        forkResolverRef.current = resolve;
        forkTimeoutRef.current = setTimeout(() => {
          if (activeForkRequestIdRef.current !== requestId) return;
          forkTimeoutRef.current = null;
          forkResolverRef.current = null;
          activeForkRequestIdRef.current = null;
          activeForkGenerationRef.current = null;
          setForkPending(false);
          setLastForkError("timeout");
          resolve({ snapshot: null, error: "timeout" });
        }, 20000);
        postToPicker("fork-request", {
          selector,
          index: targetIndex,
          requestId,
        });
      });
    },
    [cancelPendingFork, postToPicker, documentGenerationRef],
  );

  const pageHasKeys = useCallback(() => page.keys().frameFocused, [page]);

  return {
    pageLoaded,
    pageHasKeys,
    designModeActive,
    selectedElements,
    altClickedElement,
    setDesignMode,
    clearSelectedElements,
    removeSelectedElementAt,
    findPicks,
    clearAltClickedElement,
    requestForkSnapshot,
    forkPending,
    lastForkError,
    picksMeta,
    pageSpaceHeld,
    pressAt,
    movePick,
    holdSpace,
    lightPick,
    setPins,
    highlightPin,
    setRegions,
    captureRegion,
  };
}

/** Resolves after `count` frames, or soon anyway where frames are paused. */
function afterFrames(count: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 250);
    const step = (left: number) => {
      if (left <= 0 || typeof requestAnimationFrame !== "function") {
        resolve();
        return;
      }
      requestAnimationFrame(() => step(left - 1));
    };
    step(count);
  });
}
