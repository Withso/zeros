// Two browser panes share the workbench tab model: preview and Design tabs
// render an iframe, and conversation-owned agent tabs attach the isolated
// main-process WebContentsView that the browser tools use.

import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { IconButton } from "@/renderer/shared/ui/primitives/icon-button";
import { createPortal } from "react-dom";
import type { BrowserAppearance } from "@zeros/protocol/browser-tools";
import { browserIframeResizeFreezeProps } from "./browser-iframe-resize-freeze";
import { previewUnavailable, previewUnavailableWords, usePagesElsewhere, workspacePreviewAvailable } from "../../../platform/cloud-workspace-access";
import { isCloudWorkspace, parseCloudWorkspaceKey } from "../../../platform/bridge/cloud-workspace-key";
import { useCloudWorkspaceAccountAccess } from "../../../features/team/cloud-workspace-account-access";
import {
  AppWindow,
  Check,
  ChevronLeft,
  ChevronRight,
  CloudOff,
  Code,
  Cookie,
  Database,
  MoreHorizontal,
  Palette,
  PictureInPicture2,
  RotateCw,
  RotateCwSquare,
  ServerOff,
  ShieldAlert,
  Smartphone,
  Globe,
  GitFork,
  X,
} from "lucide-react";
import {
  BrowserDeviceToolbar,
  browserDeviceLayout,
  browserDevicePreset,
  browserDevicePresetForSize,
  browserDeviceResizeSize,
  clampBrowserDeviceSize,
  normalizeBrowserDevicePreset,
  type BrowserDevicePresetId,
  type BrowserDeviceZoom,
} from "../../../features/browser/browser-device-toolbar";
import { beginDesignPointerGesture } from "../../../features/design-workspace/design-pointer-gesture";
import {
  browserFloatKey,
  dockBrowserTab,
  floatBrowserTab,
  moveNodePreservingState,
  onBrowserFloatSlotRemoved,
  useBrowserFloatEntries,
  useBrowserFloatResting,
  useBrowserFloatSlot,
  useBrowserTabFloating,
} from "../../../features/browser/browser-float-store";
import {
  BROWSER_WINDOW_PREVIEW_UNSUPPORTED,
  browserDeviceToolbarUnavailableReason,
  browserDevToolsUnavailableReason,
  browserWindowUnavailableReason,
  inspectBrowserFrame,
  openBrowserWindow,
} from "../../../features/browser/browser-window-actions";
import { stageSelectedElementsInComposer } from "../../../features/browser/element-composer-staging";
import { isPickerPageUrl, type PickerPinStatus } from "../../../features/browser/picker-message-guard";
import {
  useIframeWebview,
  type SelectedElement,
} from "../../../features/browser/use-iframe-webview";
import { BrowserVariantFrame } from "../../../features/browser/browser-variant-frame";
import {
  CanvasKnobHandles,
  type CanvasKnobAxis,
} from "../../../features/browser/canvas-knob-handles";
import {
  BROWSER_VARIANT_GAP_PX,
  BROWSER_VARIANT_MIN_HEIGHT,
  BROWSER_VARIANT_MIN_WIDTH,
  browserCanvasStripWidth,
  type BrowserTabVariant,
  variantNeedsLiveLayer,
} from "../../../features/browser/variant-types";
import { applyForkManifestFields } from "../../../features/browser/variant-artifact";
import { BrowserAppearanceMenu } from "../../../features/browser/browser-appearance-menu";
import {
  BrowserAddressAtRest,
  browserAddressParts,
} from "../../../features/browser/browser-address-display";
import { cn } from "@/renderer/shared/ui/cn";
import {
  BrowserClearDataDialog,
  type BrowserClearDataKind,
} from "../../../features/browser/browser-clear-data-dialog";
import { describeBrowserLoadFailure } from "../../../features/browser/browser-load-failure";
import { useBrowserTabNoticeHost } from "../../../features/browser/browser-frame-notices";
import {
  browserElementCardName,
  showElementAddedToChat,
  showElementWithoutChat,
} from "../../../features/browser/browser-element-chat-notice";
import { useBrowserNoticeLayout } from "../../../features/browser/browser-notice-store";
import {
  describeNativeBrowserLoadFailure,
  useBrowserOfflineNotice,
  useBrowserTabFeedback,
  useIframeBrowserTabNotices,
  useNativeBrowserTabNotices,
  useRemoteBrowserTabNotices,
} from "../../../features/browser/browser-tab-notices";
import {
  browserFramePermissionPolicy,
  useBrowserLeaveAsk,
  useIframeFrameAsks,
} from "../../../features/browser/browser-frame-asks";
import { browserShortcutAllowed } from "../../../features/browser/browser-shortcuts";
import { askRemotePage, usePageComputer, useRemotePage, useRemotePagePicture, useRemotePagePlace, useRemotePageStill } from "../../../features/browser/use-remote-page";
import { insteadOfPage, type InsteadOfPage, type PageComputer } from "../../../features/browser/remote-page-words";
import { openPage } from "../open-page";
import { forgetBrowserTabFavicon, showBrowserTabFavicon } from "../../../features/browser/browser-tab-favicon-store";
import { browserFrameName } from "../../../features/browser/browser-frame-name";
import { publishBrowserTabLoading } from "../../../features/browser/browser-tab-loading-store";
import {
  AnnotateFrameLayer,
  AnnotateToggleButton,
  AnnotateToolbar,
  useAnnotateCardNotice,
} from "../../../features/browser/annotate-ui";
import { useDesignModeKeys } from "../../../features/browser/use-design-mode-keys";
import type { AnnotatePoint } from "../../../features/browser/annotate-region";
import { useRemotePicker, useStillPin, useStillPress, type StandingPicture } from "../../../features/browser/use-remote-picker";
import { RemotePageMarks, RemotePageStillPicture } from "../../../features/browser/remote-page-still";
import { useAddsToChat } from "../../../features/remote-hosts/adds-to-chat";
import {
  useAnnotateSession,
  type AnnotateRegionHandlers,
} from "../../../features/browser/use-annotate-session";
import type { AnnotatePinEvent } from "../../../features/browser/use-iframe-webview";
import { EmptyState } from "../../../shared/ui/layout/empty-state";
import {
  useWorkspaceStore,
  useWorkspaceDispatch,
  type PendingComposerAppend,
} from "../../../state/store";
import { isShortcut, shortcutText, useShortcutText } from "../../../state/shortcuts";
import {
  isExpectedElectron,
  nativeInvoke,
  useNativeRuntime,
} from "../../../platform/runtime";
import { useAgentSessions } from "../../../features/agent/sessions-hooks";
import {
  BROWSER_DEFAULT_HEIGHT,
  BROWSER_DEFAULT_WIDTH,
  BROWSER_MIN_HEIGHT,
  BROWSER_MIN_WIDTH,
  BROWSER_VIEWPORT_PRESETS,
  canonicalBrowsableHttpUrl,
  type WorkbenchTab,
} from "../tab-model";
import { Button } from "../../../shared/ui";
import {
  isLoopbackUrl,
  normalizeBrowserUrl,
  resolveBrowserAddressInput,
} from "./localhost-url";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Tooltip,
} from "../../../shared/ui/primitives";
import { toast } from "../../../shared/ui/primitives/elements";
import { ZerosSpinner } from "@/renderer/shared/ui/loading";
import { AgentBrowserStartPage, BrowserStartPage, type BrowserStartPageNav } from "./browser-start-page";
import { requestWorkbenchCollapse } from "../workbench-visibility-controller";
import {
  clearPreviewRuntimeForTab,
  consumePreviewNavigation,
  isPreviewRuntimeUrlForTab,
  previewLogicalUrlForTab,
  previewNavigationForTab,
  previewNavigationDescriptor,
  previewRuntimeStateForTab,
  reconcilePreviewRuntimeUrlForTab,
  redactPreviewRuntimeTextForTab,
  stagePreviewNavigation,
} from "../../../features/browser/preview-navigation";
import {
  currentBrowserSessionActivity,
  dismissBrowserSession,
  publishBrowserSessionActivity,
  useBrowserSessionAgentPresence,
} from "@/renderer/features/browser/browser-session-activity-store";
import {
  conversationBrowserTabOpen,
  restoreConversationBrowser,
} from "@/renderer/features/browser/browser-session-restore";
import {
  AgentBrowserReopenPrompt,
  AgentBrowserTabCards,
  AgentBrowserUnavailableChat,
  agentBrowserChatUnavailable,
} from "@/renderer/features/browser/agent-browser-tab-chrome";
import { cloudFolderForChatId } from "@/renderer/state/boot-active-chat";
import {
  nativeBrowserOverlayCoversSurface,
  nativeBrowserOverlayShouldParkSurface,
  NativeBrowserSurfaceCommandQueue,
  requestImmediateNativeBrowserSurfacePark,
} from "@/renderer/features/browser/native-browser-overlay";
import { listenForNativeSurfaceOverlayIntent } from "@/renderer/shared/ui/native-surface-overlay";
import { PanelHeader } from "@/renderer/shared/ui/primitives/panel-header";
import {
  WorkbenchTabToolbar,
  useWorkbenchStatusSource,
} from "../tab-status";
import { WorkbenchConditionError } from "../tab-status-model";

// URL normalization lives in ./localhost-url. Browser navigation accepts
// ordinary http(s) sites; Design/Canvas are gated separately to loopback URLs.

const EMPTY_BROWSER_VARIANTS: BrowserTabVariant[] = [];
const PREVIEW_RENEW_AHEAD_MS = 5 * 60_000;
const PREVIEW_RENEW_RETRY_MS = 15_000;

interface BrowserTabProps {
  tab: WorkbenchTab;
  active: boolean;
  /** Persisted workbench scope; required when this iframe is retained while a
   * different workspace is active. */
  scope?: string;
}

export function BrowserTab(props: BrowserTabProps) {
  const previewFolder = useWorkspaceStore((state) =>
    props.tab.previewSource
      ? state.chats.find((chat) => chat.id === props.tab.previewSource?.chatId)
          ?.folder
      : undefined,
  );
  const folder = props.scope ?? previewFolder ?? "";
  const cloudPreviews = useCloudWorkspaceAccountAccess(parseCloudWorkspaceKey(folder)?.organizationId);
  const elsewhere = usePagesElsewhere(folder);
  if (!props.tab.browserConversationId && elsewhere !== false) {
    // Before anything is known of its computer, nobody can tell where its pages belong.
    return elsewhere ? <RemoteBrowserTab key={`${folder}/${props.tab.id}`} {...props} scope={folder} /> : <div className="bg-bg1 min-h-0 flex-1" />;
  }
  if (!props.tab.browserConversationId && (props.tab.previewSource || isLoopbackUrl(normalizeBrowserUrl(props.tab.url ?? "") ?? "")) && isCloudWorkspace(folder) && !cloudPreviews) return null;
  if (
    !props.tab.browserConversationId &&
    (props.tab.previewSource ||
      isLoopbackUrl(normalizeBrowserUrl(props.tab.url ?? "") ?? "")) &&
    !workspacePreviewAvailable(props.scope ?? previewFolder ?? "")
  ) {
    return <UnavailableBrowser folder={folder} />;
  }
  return props.tab.browserConversationId ? (
    <NativeAgentBrowserTab {...props} />
  ) : (
    <IframeBrowserTab {...props} scope={folder} />
  );
}

/** A local page or preview of a workspace elsewhere: nothing to retry, so a
 * plain state, not an error. Public sites still open in its tabs. */
function UnavailableBrowser({ folder }: { folder: string }) {
  return (
    <div className="bg-bg1 flex min-h-0 flex-1 flex-col">
      <PreviewsUnavailable title={previewUnavailable(folder)} />
    </div>
  );
}

function PreviewsUnavailable({ title }: { title: string | null }) {
  return (
    <EmptyState icon={CloudOff} title={title}>
      Local pages open in a Local workspace.
    </EmptyState>
  );
}

/** Why a page of another computer isn't there, in the place of the page. */
function InsteadOfRemotePage({ instead, computer, slow, retrying, onRetry }: {
  instead: InsteadOfPage;
  computer: PageComputer;
  /** It has been asked for, and comes from that computer. */
  slow: boolean;
  retrying: boolean;
  onRetry: () => void;
}) {
  if (instead === "nothing") return slow ? <StillLoading name={computer.name} /> : null;
  if ("failure" in instead) return <BrowserLoadFailureState copy={instead.failure} retrying={retrying} onRetry={onRetry} />;
  return (
    <div data-remote-page-state={instead.why} className="bg-bg1 absolute inset-0 flex flex-col">
      {instead.why === "unavailable" ? <PreviewsUnavailable title={previewUnavailableWords(false)} /> : <EmptyState icon={Globe} role="status">{instead.words}</EmptyState>}
    </div>
  );
}

const SLOW_MS = 5_000;

function StillLoading({ name }: { name: string }) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), SLOW_MS);
    return () => clearTimeout(timer);
  }, []);
  return slow ? (
    <div className="absolute inset-0 flex flex-col">
      <EmptyState icon={Globe} role="status">{`Still loading from ${name}…`}</EmptyState>
    </div>
  ) : null;
}

/** A page of a workspace on another computer. Its own `localhost` is that computer: nothing in this tab ever leads to this Mac's. */
function RemoteBrowserTab({ tab, active, scope = "" }: BrowserTabProps) {
  const dispatch = useWorkspaceDispatch();
  const updateTab = useCallback(
    (updates: Partial<Omit<WorkbenchTab, "id" | "type">>) => {
      dispatch({ type: "UPDATE_WORKBENCH_TAB", id: tab.id, scope, updates });
    },
    [dispatch, scope, tab.id],
  );
  const electron = useNativeRuntime().ready;
  const frameName = browserFrameName(tab.id, scope);
  const computer = usePageComputer(scope);
  const openLink = useCallback((url: string) => { openPage(scope, { url }); }, [scope]);
  const { state, navigate, tell, signIn } = useRemotePage({
    tab: frameName, folder: scope, url: normalizeBrowserUrl(tab.url ?? "") ?? "", reach: computer.reach, appearance: tab.appearance, openLink,
  });
  const { url, title, favicon, loading, arriving, stands } = state;
  const floatKey = browserFloatKey(scope, tab.id);
  const floatRequested = useBrowserTabFloating(floatKey);
  const floatSlot = useBrowserFloatSlot(floatKey);
  const floating = floatRequested && floatSlot !== null;
  const floatResting = useBrowserFloatResting(floatKey);
  const floatViewport = useBrowserFloatEntries(scope).find((entry) => entry.key === floatKey)?.viewport ?? { width: BROWSER_DEFAULT_WIDTH, height: BROWSER_DEFAULT_HEIGHT };
  const noticeLayout = useBrowserNoticeLayout(useBrowserTabNoticeHost() ?? "");
  const instead = url ? insteadOfPage(state, computer) : null;
  const failure = instead && instead !== "nothing" && "failure" in instead ? instead.failure : null;

  // Annotate begins on a page that is there, and is for somebody who may write in the chat its notes go to. As in this Mac's own
  // tabs it stays on, and a note open, while the page is away.
  const pageRef = useRef<HTMLDivElement>(null), rootRef = useRef<HTMLDivElement>(null);
  const activeChatId = useWorkspaceStore((state) => state.activeChatId);
  const annotates = useAddsToChat(activeChatId, "file", active);
  const annotatable = isPickerPageUrl(url) && stands && instead === null, pickable = annotates && isPickerPageUrl(url) && !floating;
  const pins = useRef({ event: (_event: AnnotatePinEvent) => {}, status: (_pins: PickerPinStatus[], _page?: string) => {} });
  const regions = useRef<AnnotateRegionHandlers | null>(null), standsStill = useRef<StandingPicture | null>(null), lastBare = useRef(0), scrolled = useRef<AnnotatePoint | null>(null);
  const picker = useRemotePicker(frameName, pageRef, state, standsStill, {
    active, onPinEvent: (event) => pins.current.event(event), onPinsStatus: (found, page) => pins.current.status(found, page),
    onRegionDrag: (drag) => regions.current?.onRegionDrag(drag), onPageScroll: (scroll) => { scrolled.current = scroll; if (!standsStill.current) regions.current?.onPageScroll(scroll); },
    onRegionsEscape: () => regions.current?.onRegionsEscape(), onRegionKey: (key) => regions.current?.onRegionKey(key),
  });
  const annotating = pickable && picker.designModeActive;
  const annotate = useAnnotateSession({
    scope, active, annotating, pageUrl: url, webview: picker, dispatch, onNavigate: navigate, keepsEdits: true,
    tabFrame: () => rootRef.current?.closest("[data-workbench-frame]") ?? rootRef.current,
  });
  regions.current = annotate;
  useAnnotateCardNotice(annotate);
  const { designModeActive, setDesignMode } = picker, { closePinPreviewSoon } = annotate;
  // A page that is gone doesn't say any more that the pointer left a pin.
  useEffect(() => { if (!annotatable) closePinPreviewSoon(); }, [annotatable, closePinPreviewSoon]);
  useEffect(() => { if (!pickable && designModeActive) setDesignMode(false); }, [pickable, designModeActive, setDesignMode]);
  useDesignModeKeys({ enabled: active && pickable && (annotatable || annotating), on: picker.designModeActive, toggle: () => picker.setDesignMode(!picker.designModeActive), root: () => rootRef.current, escape: annotate.escape });

  // The page lies above everything the window draws, so it steps aside for whatever of the app is in its place, and stands
  // still under a note and under what is drawn on it.
  const { note, pinPreview, onRegionDrag, onPageScroll } = annotate, [holds, hold] = useReducer((count: number, by: 1 | -1) => count + by, 0);
  const noted = annotating && annotatable && !annotate.spaceHeld && (note?.open === true || pinPreview !== null || annotate.regions.length > 0 || holds > 0);
  const visible = !!url && instead === null && (floating ? floatResting : active);
  const { ready, picture: stillPicture, number, marks, scroll, stood, bare } = useRemotePageStill({ tab: frameName, wanted: noted, seen: visible, held: holds > 0 || annotate.regionMoving, hostRef: pageRef, onMarks: picker.onMarks });
  const { shown, stood: still } = useRemotePagePlace({ tab: frameName, shown: visible && (floating || !noticeLayout.spread), aside: ready, hostRef: pageRef, width: floating ? floatViewport.width : undefined });
  // A note stays open while its computer is away. What is moved in it then is cut from the last picture that the person saw.
  if (still && marks) lastBare.current = number; else if (shown) lastBare.current = 0;
  standsStill.current = still ? { number, bare } : instead && lastBare.current ? { number: 0, bare: async () => lastBare.current } : null;
  useEffect(() => { if (still) stood(); }, [still, stood]);
  // What is drawn over the picture is as far down as that is, and a drag that the page can't end any more is over.
  useLayoutEffect(() => {
    const now = still ? scroll : scrolled.current;
    if (now) onPageScroll(now);
  }, [still, scroll, onPageScroll]);
  const idle = useRef(true);
  idle.current = holds === 0;
  useEffect(() => { if (still && idle.current) onRegionDrag({ phase: "cancel", rect: { x: 0, y: 0, width: 0, height: 0 }, scroll: { x: 0, y: 0 } }); }, [still, onRegionDrag]);
  const lastPicture = useRemotePagePicture({ tab: frameName, page: stands && !arriving ? `${url}\u0000${loading}` : null, shown: shown || still });
  const onPin = useStillPin({ hostRef: pageRef, rect: pinPreview?.rect ?? null, still: still && pinPreview !== null, stay: annotate.keepPinPreview, leave: annotate.closePinPreviewSoon });
  pins.current = { event: annotate.onPinEvent, status: annotate.onPinsStatus };

  const reload = useCallback(() => void tell("reload"), [tell]);
  useRemoteBrowserTabNotices({
    loadFailure: failure,
    asks: state.signIn,
    signIn,
    trust: useCallback(() => void tell("trust").then((trusted) => { if (trusted) reload(); }), [reload, tell]),
  });
  useIframeFrameAsks({ electron, frameName, scope, pageUrl: url, reload, answer: answerRemotePagePermission });
  useBrowserLeaveAsk(
    state.holds !== false,
    () => {
      void tell("leave");
      if (state.holds !== "tab") return;
      forgetBrowserTabFavicon(frameName);
      dispatch({ type: "REMOVE_WORKBENCH_TAB", id: tab.id, scope });
    },
    () => void tell("stay"),
  );
  useBrowserOfflineNotice({ active, remotePage: stands && !isLoopbackUrl(url), failedOffline: failure?.kind === "offline", retry: reload });
  const feedback = useBrowserTabFeedback();
  // What is missing, and why, this tab says itself.
  useWorkbenchStatusSource({ error: null, pending: loading, primary: true, hasContent: true }, url);

  useEffect(() => {
    publishBrowserTabLoading(frameName, loading);
  }, [frameName, loading]);
  useEffect(() => () => publishBrowserTabLoading(frameName, false), [frameName]);
  useEffect(() => {
    if (url) showBrowserTabFavicon(frameName, url, favicon);
  }, [favicon, frameName, url]);
  useEffect(() => {
    if (!loading && url && url !== tab.url) updateTab({ url });
  }, [loading, tab.url, updateTab, url]);
  useEffect(() => {
    if (!loading && title && title !== tab.title) updateTab({ title });
  }, [loading, tab.title, title, updateTab]);
  useEffect(() => () => dockBrowserTab(floatKey), [floatKey]);

  const bodyRef = useRef<HTMLDivElement>(null);
  const toggleFloat = () => {
    if (floatRequested) {
      dockBrowserTab(floatKey);
      return;
    }
    const body = bodyRef.current;
    floatBrowserTab({ scope, tabId: tab.id, viewport: body ? { width: body.clientWidth, height: body.clientHeight } : null });
    requestWorkbenchCollapse();
  };
  const startPageNavRef = useRef<BrowserStartPageNav | null>(null);
  const covered = () => { if (visible && !shown && !still) dismissNativeBrowserOverlay(); };
  const stillPress = useStillPress({ hostRef: pageRef, page: state.loaded, gone: !noted, hold, onRegionDrag, pageScroll: annotate.pageScroll, pressAt: picker.pressAt });
  const pressed = (at: React.PointerEvent) => {
    // Its picture also takes a press in the moment in which the page comes or goes.
    if (!ready && (!shown || !stillPicture || annotate.spaceHeld)) return covered();
    if (at.button !== 0 || !number) return;
    if (pinPreview && onPin(at)) annotate.startEdit(pinPreview.note, pinPreview.rect);
    else stillPress(at);
  };
  const page = (
    <div
      ref={pageRef}
      className={cn("bg-bg1 absolute", floating ? "top-0 left-0" : annotating ? "inset-0.5" : "inset-0")}
      style={floating ? { ...floatViewport, transform: "scale(var(--zeros-browser-float-scale, 1))", transformOrigin: "top left" } : undefined}
      aria-label={tab.title}
      onPointerDown={pressed}
      onWheel={covered}
    >
      {instead !== null ? null : stillPicture ? <RemotePageStillPicture picture={stillPicture} still={still} />
        : !shown && lastPicture ? <img data-browser-page-picture="" src={lastPicture} alt="" className={cn("absolute inset-0 size-full object-fill", still && "cursor-crosshair")} draggable={false} /> : null}
      {stillPicture && marks && instead === null ? <RemotePageMarks marks={marks} /> : null}
      {annotating ? <AnnotateFrameLayer session={annotate} around /> : null}
      {instead ? <InsteadOfRemotePage instead={instead} computer={computer} slow={arriving && computer.reach === "here" && isLoopbackUrl(url)} retrying={arriving} onRetry={reload} /> : null}
    </div>
  );
  const cardBand = visible && !floating ? noticeLayout.height : 0;

  return (
    <div ref={rootRef} className="bg-bg1 flex h-full min-h-0 flex-col">
      <WorkbenchTabToolbar>
        {annotating ? (
          <AnnotateToolbar
            session={annotate}
            pageUrl={url}
            electron={electron}
            onLeave={() => picker.setDesignMode(false)}
            canvasUnavailable="Canvas works on local pages"
            onCanvas={() => {}}
            canFloat={electron}
            floating={false}
            onFloat={toggleFloat}
            onReload={reload}
            deviceToolbar={false}
            deviceToolbarUnavailable={BROWSER_WINDOW_PREVIEW_UNSUPPORTED}
            onToggleDeviceToolbar={() => {}}
            appearance={tab.appearance}
            onAppearanceChange={(appearance) => updateTab({ appearance })}
          />
        ) : (
        <BrowserChrome
          webview={{
            state: { currentUrl: url, canGoBack: state.back, canGoForward: state.forward, isLoading: loading, faviconDataUrl: favicon },
            back: () => void tell("back"), forward: () => void tell("forward"), reload, stop: () => void tell("stop"), hardReload: () => void tell("hard-reload"),
            designModeActive: picker.designModeActive, setDesignMode: picker.setDesignMode,
          }}
          elsewhere={{ name: url ? computer.name : null, reconnecting: computer.reach === "soon", annotates }}
          displayUrl={url}
          onNavigate={navigate}
          electron={electron}
          designModeAvailable={annotatable}
          annotateNoteCount={annotate.notes.length}
          localToolsEnabled={false}
          canvasMode={false}
          onToggleCanvasMode={() => {}}
          floating={floatRequested}
          canFloat={electron && !!url}
          onToggleFloat={toggleFloat}
          deviceToolbar={false}
          deviceToolbarUnavailable={BROWSER_WINDOW_PREVIEW_UNSUPPORTED}
          onToggleDeviceToolbar={() => {}}
          windowUnavailable={browserWindowUnavailableReason({ url, scope })}
          onOpenWindow={() => {}}
          devToolsUnavailable={browserDevToolsUnavailableReason(url)}
          onOpenDevTools={() => void askRemotePage({ do: "inspect", tab: frameName }).then((opened) => { if (!opened) feedback.error("Couldn't open DevTools for this page."); })}
          appearance={tab.appearance}
          onAppearanceChange={(appearance) => updateTab({ appearance })}
          startPageNav={url ? undefined : startPageNavRef}
          onRequestClear={() => {}}
        />
        )}
      </WorkbenchTabToolbar>
      <div ref={bodyRef} className="relative min-h-0 flex-1 overflow-hidden">
        {url ? null : <BrowserStartPage scope={scope} active={active} onOpen={navigate} navRef={startPageNavRef} />}
        {floating ? <FloatingPreviewPlaceholder onDock={() => dockBrowserTab(floatKey)} /> : null}
        {url ? (floating ? createPortal(page, floatSlot) : page) : null}
      </div>
      {cardBand > 0 ? <div aria-hidden="true" data-browser-card-band="" className="bg-bg1 shrink-0" style={{ height: cardBand }} /> : null}
    </div>
  );
}

const answerRemotePagePermission = (answer: { id: string; allow: boolean; kinds: readonly string[] }) => askRemotePage({ do: "permission", ...answer });

/** The workbench and agent share one Electron WebContentsView. Attaching moves
 * that view from its hidden parking window into this exact rectangle; it does
 * not reload, copy cookies, or create a second page. */
function NativeAgentBrowserTab({ tab, active, scope }: BrowserTabProps) {
  const dispatch = useWorkspaceDispatch();
  const conversationId = tab.browserConversationId;
  const presence = useBrowserSessionAgentPresence(conversationId, active);
  const activity = presence.activity;
  // Attach found no page behind this published session: main destroyed the
  // view without a close this renderer saw. It reopens like a closed page.
  const [lostSessionId, setLostSessionId] = useState<string | null>(null);
  const publishedSessionId =
    activity && activity.status !== "closed"
      ? activity.browserSessionId
      : undefined;
  const browserSessionId =
    publishedSessionId !== lostSessionId ? publishedSessionId : undefined;
  const conversationFolder = useWorkspaceStore((state) =>
    conversationId
      ? state.chats.find((chat) => chat.id === conversationId)?.folder
      : undefined,
  );
  // The tab persists across a closed window, reload or relaunch; its native
  // page does not. A Local conversation's tab reopens its last address so the
  // user can take over without the agent. Cloud workspaces have no browser.
  const restoreAvailable =
    conversationFolder !== undefined &&
    !isCloudWorkspace(conversationFolder) &&
    !isCloudWorkspace(scope ?? "");
  const restoreUrl = restoreAvailable ? canonicalBrowsableHttpUrl(tab.url) : "";
  const surfaceIdRef = useRef(`workbench:${tab.id}`);
  const hostRef = useRef<HTMLDivElement>(null);
  const addressInputRef = useRef<HTMLInputElement>(null);
  const attachedSessionRef = useRef<string | null>(null);
  const navigationSequenceRef = useRef(0);
  const submittedAddressRef = useRef<string | null>(null);
  const restoreGenerationRef = useRef(0);
  const autoRestoreKeyRef = useRef<string | null>(null);
  const tabClosedRef = useRef(false);
  const [address, setAddress] = useState(tab.url ?? "");
  const [editingAddress, setEditingAddress] = useState(false);
  const agentAddressAtRest = editingAddress
    ? null
    : browserAddressParts(address);
  const [restoring, setRestoring] = useState(false);
  const [restorePending, setRestorePending] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [surfaceError, setSurfaceError] = useState<string | null>(null);
  const retryAttach = useRef<(() => Promise<void>) | null>(null);

  const restorePage = useCallback(
    async (url: string): Promise<boolean> => {
      if (!conversationId) return false;
      const generation = ++restoreGenerationRef.current;
      setRestorePending(true);
      setRestoreError(null);
      try {
        const state = await restoreConversationBrowser(conversationId, url);
        if (tabClosedRef.current) {
          // The tab closed while main reopened its page: close that page as
          // the tab's own close would, before its state recreates the tab.
          dismissBrowserSession(state.browserSessionId);
          void nativeInvoke("browser_session_close", {
            browserSessionId: state.browserSessionId,
          }).catch(() => undefined);
          return false;
        }
        if (restoreGenerationRef.current !== generation) return true;
        // Main publishes the same state; this reply never replaces a newer one.
        if (!currentBrowserSessionActivity(state.browserSessionId)) {
          publishBrowserSessionActivity(state);
        }
        // Any page this tab lost is superseded by the one main now holds.
        setLostSessionId(null);
        return true;
      } catch (error) {
        if (
          restoreGenerationRef.current === generation &&
          !tabClosedRef.current
        ) {
          setRestoreError(
            error instanceof Error && error.message
              ? error.message
              : "The page could not be reopened.",
          );
        }
        return false;
      } finally {
        if (restoreGenerationRef.current === generation) {
          setRestorePending(false);
        }
      }
    },
    [conversationId],
  );

  useEffect(() => {
    tabClosedRef.current = false;
    return () => {
      // Deck eviction unmounts too; only a tab gone from every scope abandons
      // a reopen still in flight.
      if (conversationId && !conversationBrowserTabOpen(conversationId)) {
        tabClosedRef.current = true;
      }
    };
  }, [conversationId]);

  // Why the page is missing: the published session attach lost, or the
  // closed one. A lost id that is no longer published is stale.
  const missingSessionId =
    publishedSessionId !== undefined && publishedSessionId === lostSessionId
      ? lostSessionId
      : activity?.status === "closed"
        ? activity.browserSessionId
        : "";
  // A failed load leaves Electron's page blank; the tab shows the failure
  // over the parked page instead.
  const loadFailure = useMemo(
    () => describeNativeBrowserLoadFailure(browserSessionId ? activity : null),
    [activity, browserSessionId],
  );
  // A page main closed in the background (idle, room for another chat, a
  // crash) says why on a card and waits for Reopen instead of coming back
  // on its own.
  const { closedInBackground } = useNativeBrowserTabNotices({
    activity,
    conversationId,
    browserSessionId,
    loadFailure,
    reopen: restoreUrl ? () => void restorePage(restoreUrl) : null,
  });
  const feedback = useBrowserTabFeedback();
  const noticeLayout = useBrowserNoticeLayout(useBrowserTabNoticeHost() ?? "");
  // Layout timing replaces the placeholder before the first paint. Each
  // page this run lost reopens once per visible interval; Reload and Retry
  // repeat it. With no page at all since launch, the tab asks first (10A).
  const askBeforeReopen = !activity && !browserSessionId && !!restoreUrl;
  useLayoutEffect(() => {
    if (!active) {
      autoRestoreKeyRef.current = null;
      return;
    }
    if (browserSessionId || !conversationId || !restoreUrl) return;
    // 10A asks first; a background close waits for its card's Reopen.
    if (askBeforeReopen || closedInBackground) return;
    const key = `${conversationId}\u0000${restoreUrl}\u0000${missingSessionId}`;
    if (autoRestoreKeyRef.current === key) return;
    autoRestoreKeyRef.current = key;
    void restorePage(restoreUrl);
  }, [
    active,
    askBeforeReopen,
    browserSessionId,
    closedInBackground,
    conversationId,
    missingSessionId,
    restorePage,
    restoreUrl,
  ]);

  // A reopen failure names a condition the user can act on, so its copy is
  // the status; attach failures keep the tab's generic copy.
  const conditionError = browserSessionId ? null : restoreError;
  const statusError = useMemo(
    () =>
      surfaceError ??
      (conditionError ? new WorkbenchConditionError(conditionError) : null),
    [conditionError, surfaceError],
  );
  const managed = useWorkbenchStatusSource(
    {
      error: statusError,
      pending: restoring || restorePending,
      primary: true,
      hasContent:
        attachedSessionRef.current === browserSessionId && !!browserSessionId,
      retry: () =>
        !active
          ? undefined
          : browserSessionId
            ? retryAttach.current?.()
            : restoreUrl
              ? restorePage(restoreUrl).then(() => undefined)
              : undefined,
    },
    browserSessionId,
  );
  const [blockingOverlayOpen, setBlockingOverlayOpen] = useState(false);
  const [overlayCapture, setOverlayCapture] = useState<string | null>(null);
  const lastOverlayCaptureRef = useRef<string | null>(null);
  const lastOverlayCaptureSessionRef = useRef<string | null>(null);
  const lastOverlayCaptureUrlRef = useRef<string | null>(null);
  const [surfaceCommands] = useState(
    () => new NativeBrowserSurfaceCommandQueue(),
  );
  if (
    submittedAddressRef.current &&
    activity?.url === submittedAddressRef.current
  ) {
    submittedAddressRef.current = null;
  }
  useEffect(() => {
    if (editingAddress) return;
    const confirmedAddress = activity?.url || tab.url || "";
    if (
      submittedAddressRef.current &&
      confirmedAddress !== submittedAddressRef.current
    ) {
      return;
    }
    submittedAddressRef.current = null;
    setAddress(confirmedAddress);
  }, [activity?.url, editingAddress, tab.url]);

  useEffect(() => {
    if (!active || !browserSessionId) {
      setBlockingOverlayOpen(false);
      return;
    }
    // 14A: the page freezes only while an overlay crosses its rectangle.
    const covered = () => {
      const host = hostRef.current;
      return host
        ? nativeBrowserOverlayCoversSurface(
            document,
            () => host.getBoundingClientRect(),
            { width: window.innerWidth, height: window.innerHeight },
          )
        : false;
    };
    const refresh = () => {
      const next = covered();
      setBlockingOverlayOpen((current) => (current === next ? current : next));
    };
    refresh();
    const observer = new MutationObserver(refresh);
    // `style`: a popper places its menu after mounting it.
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["data-state", "role", "style", "aria-hidden"],
    });
    window.addEventListener("resize", refresh);
    const unlistenIntent = listenForNativeSurfaceOverlayIntent((open) => {
      requestImmediateNativeBrowserSurfacePark(
        {
          overlayOpening: open,
          browserSessionId,
          surfaceId: surfaceIdRef.current,
        },
        (request) => {
          // Main handles this non-async command synchronously, before the
          // portal's first renderer paint. The layout effect cleanup repeats
          // the ordinary detach as an acknowledged, serialized fallback.
          void nativeInvoke<boolean>("browser_session_park", request).catch(
            () => false,
          );
          return true;
        },
      );
      setBlockingOverlayOpen(open || covered());
    });
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", refresh);
      unlistenIntent();
    };
  }, [active, browserSessionId]);

  useEffect(() => {
    if (!browserSessionId) {
      setOverlayCapture(null);
      lastOverlayCaptureRef.current = null;
      lastOverlayCaptureSessionRef.current = null;
      lastOverlayCaptureUrlRef.current = null;
      return;
    }
    const captureUrl = activity?.url ?? tab.url ?? "";
    if (lastOverlayCaptureSessionRef.current !== browserSessionId) {
      lastOverlayCaptureSessionRef.current = browserSessionId;
      lastOverlayCaptureUrlRef.current = null;
      lastOverlayCaptureRef.current = null;
      setOverlayCapture(null);
    }
    // Keep one same-session snapshot warm while the native guest is live. A
    // portal can then park it before its first paint; the refresh below updates
    // that retained image after each overlay intent without exposing a blank.
    if (
      !blockingOverlayOpen &&
      lastOverlayCaptureRef.current &&
      lastOverlayCaptureUrlRef.current === captureUrl
    ) {
      return;
    }
    let disposed = false;
    void nativeInvoke<{ dataUrl?: string | null }>("browser_session_capture", {
      browserSessionId,
    })
      .then((result) => {
        if (disposed) return;
        const captured = result?.dataUrl ?? null;
        if (captured) {
          lastOverlayCaptureRef.current = captured;
          lastOverlayCaptureUrlRef.current = captureUrl;
        }
        setOverlayCapture(captured ?? lastOverlayCaptureRef.current);
      })
      .catch(() => {
        if (!disposed) setOverlayCapture(lastOverlayCaptureRef.current);
      })
      .finally(() => undefined);
    return () => {
      disposed = true;
    };
  }, [activity?.url, blockingOverlayOpen, browserSessionId, tab.url]);

  // An approval's card sits in the card band below the page (3A), so only
  // overlays park it.
  const parkForOverlay = nativeBrowserOverlayShouldParkSurface({
    overlayOpen: blockingOverlayOpen,
  });
  // The page sits above every DOM layer: a spread card stack shows over its
  // snapshot, and a failed load over nothing.
  const parkSurface = parkForOverlay || noticeLayout.spread;
  const parkForFailure = loadFailure !== null;

  useLayoutEffect(() => {
    const host = hostRef.current;
    const detach = (id: string | null) => {
      if (!id) return;
      void surfaceCommands
        .enqueue(() =>
          nativeInvoke("browser_session_detach", {
            browserSessionId: id,
            surfaceId: surfaceIdRef.current,
          }),
        )
        .catch(() => undefined);
      if (attachedSessionRef.current === id) attachedSessionRef.current = null;
    };
    if (
      !active ||
      parkSurface ||
      parkForFailure ||
      !host ||
      !browserSessionId
    ) {
      detach(attachedSessionRef.current);
      setRestoring(false);
      return;
    }

    if (
      attachedSessionRef.current &&
      attachedSessionRef.current !== browserSessionId
    ) {
      detach(attachedSessionRef.current);
    }
    let disposed = false;
    let frame = 0;
    let request: Promise<unknown> | null = null;
    let rerun = false;
    const retryWaiters = new Set<() => void>();
    const attach = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (disposed || !host.isConnected) return;
        const rect = host.getBoundingClientRect();
        if (rect.width < 1 || rect.height < 1) return;
        if (request) {
          rerun = true;
          return;
        }
        setRestoring(true);
        request = surfaceCommands
          .enqueue(() =>
            nativeInvoke("browser_session_attach", {
              browserSessionId,
              surfaceId: surfaceIdRef.current,
              bounds: {
                x: Math.round(rect.left),
                y: Math.round(rect.top),
                width: Math.round(rect.width),
                height: Math.round(rect.height),
              },
            }),
          )
          .then((state) => {
            if (disposed) return;
            attachedSessionRef.current = state ? browserSessionId : null;
            setRestoring(false);
            if (state) {
              setSurfaceError(null);
              return;
            }
            setLostSessionId(browserSessionId);
          })
          .catch((error) => {
            if (disposed) return;
            attachedSessionRef.current = null;
            setRestoring(false);
            setSurfaceError(
              error instanceof Error
                ? error.message
                : "The live browser could not be attached.",
            );
          })
          .finally(() => {
            request = null;
            if (!disposed && rerun) {
              rerun = false;
              attach();
            }
            for (const resolve of retryWaiters) resolve();
            retryWaiters.clear();
          });
      });
    };
    const retry = () =>
      new Promise<void>((resolve) => {
        retryWaiters.add(resolve);
        attach();
      });
    retryAttach.current = retry;
    const observer = new ResizeObserver(attach);
    observer.observe(host);
    window.addEventListener("resize", attach);
    window.addEventListener("scroll", attach, true);
    attach();
    return () => {
      disposed = true;
      if (retryAttach.current === retry) retryAttach.current = null;
      for (const resolve of retryWaiters) resolve();
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener("resize", attach);
      window.removeEventListener("scroll", attach, true);
      detach(browserSessionId);
    };
  }, [active, browserSessionId, parkForFailure, parkSurface, surfaceCommands]);

  const control = useCallback(
    async (
      tool: "open" | "back" | "forward" | "reload",
      argumentsValue: Record<string, unknown> = {},
    ) => {
      if (!browserSessionId) {
        feedback.error("The live browser session is unavailable");
        return false;
      }
      try {
        const result = (await nativeInvoke("browser_session_control", {
          browserSessionId,
          tool,
          arguments: argumentsValue,
        })) as {
          success?: boolean;
          content?: Array<{ type?: string; text?: string }>;
        };
        if (result?.success === false) {
          throw new Error(
            result.content?.find((item) => item.type === "text")?.text ||
              "Browser action failed.",
          );
        }
        setSurfaceError(null);
        return true;
      } catch (error) {
        feedback.error(
          "Browser action failed",
          error instanceof Error ? error.message : undefined,
        );
        return false;
      }
    },
    [browserSessionId, feedback],
  );

  const navigate = useCallback(() => {
    const url = resolveBrowserAddressInput(address);
    if (!url) {
      feedback.error("Enter a web address or search");
      return;
    }
    const sequence = ++navigationSequenceRef.current;
    submittedAddressRef.current = url;
    setAddress(url);
    addressInputRef.current?.blur();
    const confirmedAddress = activity?.url || tab.url || "";
    const opened = browserSessionId
      ? control("open", { url })
      : restorePage(url);
    void opened.then((succeeded) => {
      if (!succeeded && navigationSequenceRef.current === sequence) {
        submittedAddressRef.current = null;
        setAddress(confirmedAddress);
      }
    });
  }, [
    activity?.url,
    address,
    browserSessionId,
    control,
    feedback,
    restorePage,
    tab.url,
  ]);

  const changeAppearance = useCallback(
    (appearance: BrowserAppearance | undefined) => {
      dispatch({
        type: "UPDATE_WORKBENCH_TAB",
        id: tab.id,
        scope,
        updates: { appearance },
      });
      if (!browserSessionId) return;
      // The browser session controller resends on the session's next state.
      void nativeInvoke("browser_session_appearance", {
        browserSessionId,
        appearance: appearance ?? "system",
      }).catch(() => undefined);
    },
    [browserSessionId, dispatch, scope, tab.id],
  );

  const awaitingConfirmation = activity?.status === "awaiting-confirmation";
  const closed = activity?.status === "closed";
  const browserLocked = presence.active || awaitingConfirmation;
  // Without a live page, the address bar and Reload reopen one as the user.
  const addressDisabled = browserSessionId
    ? browserLocked
    : !restoreAvailable || restorePending;
  const reloadDisabled = browserSessionId
    ? browserLocked
    : !restoreUrl || restorePending;
  const reload = () =>
    void (browserSessionId ? control("reload") : restorePage(restoreUrl));
  const retryOffline = useCallback(() => {
    if (browserSessionId) void control("reload");
  }, [browserSessionId, control]);
  useBrowserOfflineNotice({
    active,
    remotePage: Boolean(
      browserSessionId &&
        activity?.url &&
        !loadFailure &&
        !isLoopbackUrl(activity.url),
    ),
    failedOffline: loadFailure?.kind === "offline",
    retry: retryOffline,
  });
  // Stop takes Reload's place while the person's own load runs; the agent's
  // loads stop with the agent. Main's stop also cancels the page's downloads.
  const stoppable = Boolean(browserSessionId && activity?.loading && !browserLocked);
  const stop = () => {
    if (!browserSessionId) return;
    void nativeInvoke("browser_session_stop", { browserSessionId }).catch(
      () => undefined,
    );
  };
  const visibleError = surfaceError ?? conditionError;
  const placeholder = blockingOverlayOpen
    ? null
    : visibleError
      ? // In a tab the failure is its card or empty state, with its Retry;
        // the page area doesn't repeat it.
        managed
        ? null
        : visibleError
      : browserSessionId
        ? restoring
          ? "Connecting to the live browser…"
          : null
        : restorePending
          ? "Reopening the page…"
          : closedInBackground
            ? null
            : restoreUrl
              ? askBeforeReopen
                ? null
                : "Reload to open this page again."
              : closed
                ? "This browser session has closed. The agent can open it again."
                : lostSessionId
                  ? "The live browser session is no longer available."
                  : null;
  // D11 A: archived chats keep their browser; a chat that can't be found
  // says so instead of offering servers it can't use.
  const unavailableChat = agentBrowserChatUnavailable({
    hasPage: Boolean(browserSessionId) || !conversationId,
    chatFound: conversationFolder !== undefined,
    cloudChat:
      cloudFolderForChatId(conversationId ?? null) !== null ||
      isCloudWorkspace(scope ?? ""),
  });
  const showReopenPrompt =
    askBeforeReopen && !restorePending && !visibleError && !unavailableChat;
  // Before the agent opens a page, the tab shows the workspace's servers.
  // A page closed in the background also comes back to them; its card says
  // why and offers Reopen.
  const showServers =
    !unavailableChat &&
    !blockingOverlayOpen &&
    !visibleError &&
    !browserSessionId &&
    !restorePending &&
    (closedInBackground || (!restoreUrl && !closed && !lostSessionId));
  // While the page is attached the cards get a band of their own below it.
  // It stays while the stack spreads over the parked snapshot, so the page
  // doesn't jump.
  const cardBand = browserSessionId && !parkForFailure ? noticeLayout.height : 0;

  return (
    <div className="bg-bg1 relative flex min-h-0 flex-1 flex-col overflow-hidden">
      <WorkbenchTabToolbar>
        <PanelHeader size="window" className="px-1.5">
          <Tooltip label="Back">
            <IconButton
              size="standard"
              disabled={
                !browserSessionId ||
                browserLocked ||
                activity?.canGoBack === false
              }
              onClick={() => void control("back")}
              label="Back"
            >
              <ChevronLeft size={14} />
            </IconButton>
          </Tooltip>
          <Tooltip label="Forward">
            <IconButton
              size="standard"
              disabled={
                !browserSessionId ||
                browserLocked ||
                activity?.canGoForward === false
              }
              onClick={() => void control("forward")}
              label="Forward"
            >
              <ChevronRight size={14} />
            </IconButton>
          </Tooltip>
          {stoppable ? (
            <Tooltip label="Stop">
              <IconButton size="standard" onClick={stop} label="Stop">
                <X size={14} />
              </IconButton>
            </Tooltip>
          ) : (
            <Tooltip label="Reload">
              <IconButton
                size="standard"
                disabled={reloadDisabled}
                onClick={reload}
                label="Reload"
              >
                <RotateCw size={14} />
              </IconButton>
            </Tooltip>
          )}
          <form
            className="min-w-0 flex-1"
            onSubmit={(event) => {
              event.preventDefault();
              navigate();
            }}
          >
            <div className="bg-bg2 focus-within:border-accent flex h-7 items-center rounded-md border border-transparent px-2">
              {activity?.faviconDataUrl ? (
                <img
                  src={activity.faviconDataUrl}
                  alt=""
                  className="mr-1.5 size-3.5 shrink-0 rounded-[2px]"
                />
              ) : (
                <Globe
                  className="text-fg3 mr-1.5 size-3.5 shrink-0"
                  aria-hidden="true"
                />
              )}
              <span className="relative flex min-w-0 flex-1">
  <input
                  ref={addressInputRef}
                  aria-label="Browser URL"
                  value={address}
                  onChange={(event) => setAddress(event.target.value)}
                  onFocus={(event) => {
                    setEditingAddress(true);
                    event.currentTarget.select();
                  }}
                  onBlur={() => setEditingAddress(false)}
                  disabled={addressDisabled}
                  spellCheck={false}
                  autoCorrect="off"
                  autoCapitalize="off"
                  placeholder="Search or enter URL"
                  className={cn(
                    "text-fg1 placeholder:text-fg3 w-full min-w-0 border-0 bg-transparent p-0 text-xs leading-4.5 outline-none disabled:cursor-not-allowed",
                    agentAddressAtRest && "text-transparent",
                  )}
                />
                {agentAddressAtRest && (
                  <BrowserAddressAtRest parts={agentAddressAtRest} />
                )}
              </span>
            </div>
          </form>
          {/* Appearance is a tab preference, so the menu stays available while
              the agent drives or before it opens a page. */}
          <DropdownMenu>
            <Tooltip label="More">
              <DropdownMenuTrigger asChild>
                <IconButton
                  size="standard"
                  label="More browser actions"
                >
                  <MoreHorizontal size={14} />
                </IconButton>
              </DropdownMenuTrigger>
            </Tooltip>
            <DropdownMenuContent align="end" className="min-w-[180px]">
              <DropdownMenuItem onClick={reload} disabled={reloadDisabled}>
                <RotateCw aria-hidden="true" />
                Reload
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <BrowserAppearanceMenu
                appearance={tab.appearance}
                onAppearanceChange={changeAppearance}
              />
            </DropdownMenuContent>
          </DropdownMenu>
        </PanelHeader>
      </WorkbenchTabToolbar>
      <div
        ref={hostRef}
        className="bg-bg1 relative min-h-0 flex-1"
        aria-label="Shared agent browser content"
        onPointerDown={() => {
          if (blockingOverlayOpen) dismissNativeBrowserOverlay();
        }}
        onWheel={() => {
          if (blockingOverlayOpen) dismissNativeBrowserOverlay();
        }}
      >
        {parkSurface && overlayCapture && !loadFailure ? (
          <img
            src={overlayCapture}
            alt="Current browser page"
            className="absolute inset-0 size-full object-fill"
            draggable={false}
          />
        ) : null}
        {unavailableChat ? (
          <div className="absolute inset-0 flex">
            <AgentBrowserUnavailableChat
              onClose={() =>
                dispatch({ type: "REMOVE_WORKBENCH_TAB", id: tab.id, scope })
              }
            />
          </div>
        ) : showReopenPrompt ? (
          <div className="absolute inset-0 flex">
            <AgentBrowserReopenPrompt
              url={restoreUrl}
              pending={restorePending}
              onReopen={() => void restorePage(restoreUrl)}
            />
          </div>
        ) : placeholder ? (
          <div className="text-fg2 absolute inset-0 flex items-center justify-center p-8 text-center text-sm">
            {placeholder}
          </div>
        ) : null}
        {showServers && conversationId ? (
          <AgentBrowserStartPage
            conversationId={conversationId}
            scope={scope}
            active={active}
            addressAvailable={restoreAvailable}
          />
        ) : null}
        {loadFailure && !blockingOverlayOpen ? (
          <BrowserLoadFailureState
            copy={loadFailure}
            retrying={false}
            onRetry={reload}
          />
        ) : null}
      </div>
      {cardBand > 0 ? (
        <div
          aria-hidden="true"
          data-browser-card-band=""
          className="bg-bg1 shrink-0"
          style={{ height: cardBand }}
        />
      ) : null}
      {/* The pill keeps the tab's bottom edge, under the card stack. */}
      {active && conversationId && browserSessionId ? (
        <AgentBrowserTabCards
          conversationId={conversationId}
          activity={activity}
          parked={parkForOverlay}
        />
      ) : null}
    </div>
  );
}

function dismissNativeBrowserOverlay() {
  document.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "Escape",
      code: "Escape",
      bubbles: true,
      cancelable: true,
    }),
  );
}

interface CloudBrowserPlace {
  entries: Array<{ url: string; source: WorkbenchTab["previewSource"] }>;
  index: number;
  url: string;
  source: WorkbenchTab["previewSource"];
}

function IframeBrowserTab({ tab, active, scope }: BrowserTabProps) {
  const dispatch = useWorkspaceDispatch();
  const sessions = useAgentSessions();
  const previewAvailable = workspacePreviewAvailable(scope ?? "");
  const updateTab = useCallback(
    (updates: Partial<Omit<WorkbenchTab, "id" | "type">>) => {
      dispatch({ type: "UPDATE_WORKBENCH_TAB", id: tab.id, scope, updates });
    },
    [dispatch, scope, tab.id],
  );
  // Reactive, so a late preload bridge (build race, HMR, stale dist-electron)
  // unblocks the URL bar without a reload.
  const electron = useNativeRuntime().ready;
  // The retained Browser deck hides inactive tabs without unmounting the iframe,
  // preserving history, scroll, form input and JS heap. Persisted URLs are
  // untrusted input: only canonical http(s) pages are restored.
  const safeTabUrl = normalizeBrowserUrl(tab.url ?? "") ?? "";
  const cloudBrowser = isCloudWorkspace(scope ?? "");
  const nativeCloudPreview = cloudBrowser && Boolean(tab.previewSource || isLoopbackUrl(safeTabUrl));
  const [, setCloudNavigationVersion] = useState(0);
  // Chromium history contains volatile grant origins. Cloud toolbar history
  // instead retains logical URLs and opaque owners, then re-admits each entry.
  const logicalHistory = useRef<{
    owner: string;
    entries: Array<{ url: string; source: WorkbenchTab["previewSource"] }>;
    index: number;
  }>({
    owner: `${scope}/${tab.id}`,
    entries: safeTabUrl ? [{ url: safeTabUrl, source: tab.previewSource }] : [],
    index: safeTabUrl ? 0 : -1,
  });
  if (logicalHistory.current.owner !== `${scope}/${tab.id}`)
    logicalHistory.current = {
      owner: `${scope}/${tab.id}`,
      entries: safeTabUrl ? [{ url: safeTabUrl, source: tab.previewSource }] : [],
      index: safeTabUrl ? 0 : -1,
    };
  const recordLogicalHistory = useCallback((url: string, source: WorkbenchTab["previewSource"]) => {
    const history = logicalHistory.current;
    const current = history.entries[history.index];
    if (url === current?.url &&
      source?.chatId === current.source?.chatId &&
      source?.port === current.source?.port &&
      source?.executionId === current.source?.executionId &&
      source?.portId === current.source?.portId) return;
    history.entries = [
      ...history.entries.slice(0, history.index + 1), { url, source },
    ].slice(-128);
    history.index = history.entries.length - 1;
  }, []);
  // The cloud tab's place before and after its latest toolbar navigation: the
  // page may hold it back, and Leave then goes there after all.
  const cloudMove = useRef<{ from: CloudBrowserPlace; to: CloudBrowserPlace } | null>(null);
  const cloudPlace = (): CloudBrowserPlace => ({
    entries: logicalHistory.current.entries,
    index: logicalHistory.current.index,
    url: safeTabUrl,
    source: tab.previewSource,
  });
  const showCloudPlace = ({ entries, index, url, source }: CloudBrowserPlace) => {
    logicalHistory.current = { ...logicalHistory.current, entries, index };
    updateTab({ url, previewSource: source });
    setCloudNavigationVersion((value) => value + 1);
  };
  const [previewRuntime, setPreviewRuntime] = useState(() => {
    const runtime = previewRuntimeStateForTab(tab.id, safeTabUrl);
    return runtime && runtime.expiresAt > Date.now() ? runtime : null;
  });
  const [previewRenewRetryAt, setPreviewRenewRetryAt] = useState(0);
  const previewRenewingRef = useRef(false);
  const [previewRenewFailure, setPreviewRenewFailure] = useState<{
    key: string;
    error: unknown;
  } | null>(null);
  const [previewRenewPending, setPreviewRenewPending] = useState(false);
  const retryRenew = useRef<(() => Promise<void>) | null>(null);
  // Preview admission capabilities never enter the persisted WorkbenchTab.
  // Peek is render-pure/idempotent for React Strict Mode; consume only after
  // this mount commits. Later remounts use the safe URL + established cookie.
  const [initialFrameUrl] = useState(
    () =>
      previewNavigationForTab(tab.id, safeTabUrl) ??
      (tab.previewSource || nativeCloudPreview ? "about:blank" : safeTabUrl),
  );
  useEffect(() => {
    consumePreviewNavigation(tab.id);
  }, [tab.id]);
  // A floated tab is visible over the chat even while its workbench body is
  // hidden, so page-lifecycle work follows `live`. Shortcuts, focus and
  // Design/Canvas stay tied to the docked, active body.
  const floatKey = browserFloatKey(scope ?? "", tab.id);
  const floatRequested = useBrowserTabFloating(floatKey);
  const floatSlot = useBrowserFloatSlot(floatKey);
  const floating = floatRequested && floatSlot !== null;
  const floatViewport = useBrowserFloatEntries(scope ?? "").find(
    (entry) => entry.key === floatKey,
  )?.viewport;
  const live = active || floating;
  const frameName = browserFrameName(tab.id, scope);
  // Annotate (features/browser/use-annotate-session.ts) is set up below, once
  // Canvas mode is known; these refs hand it the page's pin messages.
  const annotateLiveRef = useRef(false);
  const annotatePinRef = useRef<(event: AnnotatePinEvent) => void>(() => {});
  const annotatePinsStatusRef = useRef<(pins: PickerPinStatus[], page?: string) => void>(() => {});
  const annotateRegionRef = useRef<AnnotateRegionHandlers | null>(null);
  const webview = useIframeWebview({
    initialUrl: initialFrameUrl,
    active: live,
    frameName,
    trustedPreviewOrigin: previewRuntime?.origin,
    livePicks: annotateLiveRef.current,
    onPinEvent: (event) => annotatePinRef.current(event),
    // A preview says its runtime's address. The notes know the tab's.
    onPinsStatus: (pins, page) => annotatePinsStatusRef.current(pins, page && (previewLogicalUrlForTab(tab.id, page) ?? page)),
    onRegionDrag: (drag) => annotateRegionRef.current?.onRegionDrag(drag),
    onPageScroll: (scroll) => annotateRegionRef.current?.onPageScroll(scroll),
    onRegionsEscape: () => annotateRegionRef.current?.onRegionsEscape(),
    onRegionKey: (key) => annotateRegionRef.current?.onRegionKey(key),
    onNavigation: (url) => {
      if (!cloudBrowser) return;
      const current = logicalHistory.current.entries[logicalHistory.current.index];
      const logicalUrl = reconcilePreviewRuntimeUrlForTab(tab.id, current?.url ?? safeTabUrl, url);
      if (logicalUrl) {
        recordLogicalHistory(logicalUrl, current?.source);
        if (logicalUrl !== safeTabUrl) updateTab({ url: logicalUrl });
        return;
      }
      // The old frame can finish while a toolbar admission is pending. It
      // cannot replace the newer logical intent before its grant arrives.
      if (nativeCloudPreview && !previewRuntimeStateForTab(tab.id, current?.url ?? safeTabUrl)) return;
      recordLogicalHistory(url, undefined);
      clearPreviewRuntimeForTab(tab.id);
      setPreviewRuntime(null);
      void nativeInvoke("browser:revoke-preview-origin", { frameName }).catch(() => undefined);
      if (url !== tab.url || tab.previewSource)
        updateTab({ url, previewSource: undefined });
    },
    onLeaveAsk: (ask) => {
      if (ask.fromPage || ask.action !== "navigate") cloudMove.current = null;
      else if (cloudMove.current) showCloudPlace(cloudMove.current.from);
    },
  });
  // A local server that is down or slow, or a site that can't be found, gets
  // the tab's own state over the page instead of Chromium's error page; the
  // banner then has nothing to repeat. Anything else keeps today's banner.
  const loadFailure = webview.state.loadFailure;
  const failureCopy =
    electron && loadFailure && loadFailure.url === webview.state.currentUrl
      ? describeBrowserLoadFailure(loadFailure)
      : null;
  // Certificate, sign-in and offline cards for this frame.
  useIframeBrowserTabNotices({
    active,
    electron,
    pageUrl: webview.state.currentUrl,
    loadFailure: failureCopy,
    failedUrl: failureCopy && loadFailure ? loadFailure.url : null,
    reload: webview.reload,
  });
  // Camera, microphone, location, popup and crash cards for this frame.
  useIframeFrameAsks({
    electron,
    frameName,
    scope,
    pageUrl: webview.state.currentUrl,
    reload: webview.reload,
  });
  useBrowserLeaveAsk(
    webview.leaveAsk !== null,
    () => {
      if (webview.leaveAsk?.action === "close") {
        forgetBrowserTabFavicon(frameName);
        dispatch({ type: "REMOVE_WORKBENCH_TAB", id: tab.id, scope });
        return;
      }
      if (cloudMove.current) showCloudPlace(cloudMove.current.to);
      webview.leave();
    },
    webview.stay,
  );
  const loadedUrl = webview.state.loadedUrl;
  useBrowserOfflineNotice({
    active,
    remotePage: Boolean(
      electron && loadedUrl && !failureCopy && !isLoopbackUrl(loadedUrl),
    ),
    failedOffline: failureCopy?.kind === "offline",
    retry: webview.reload,
  });
  const feedback = useBrowserTabFeedback();
  const noticeHost = useBrowserTabNoticeHost();
  useWorkbenchStatusSource(
    {
      error: failureCopy ? null : webview.state.loadError,
      pending: webview.state.isLoading,
      primary: true,
      hasContent:
        !!webview.state.loadedUrl &&
        webview.state.loadedUrl === webview.state.currentUrl,
      retry: webview.reloadAndWait,
    },
    safeTabUrl,
  );
  useWorkbenchStatusSource(
    {
      error:
        previewRenewFailure?.key === safeTabUrl
          ? previewRenewFailure.error
          : null,
      pending: previewRenewPending,
      retry: () => retryRenew.current?.(),
    },
    "preview-renewal",
  );
  // The tab pill shows this frame's spinner; a closed tab stops loading.
  const pageLoading = webview.state.isLoading;
  useEffect(() => {
    publishBrowserTabLoading(frameName, pageLoading);
  }, [frameName, pageLoading]);
  useEffect(() => () => publishBrowserTabLoading(frameName, false), [frameName]);
  const tabRootRef = useRef<HTMLDivElement | null>(null);
  const [clearRequest, setClearRequest] = useState<BrowserClearDataKind | null>(null);
  const previewFrameRef = useRef<HTMLIFrameElement | null>(null);
  const attachWebviewFrame = webview.ref;
  const attachPreviewFrame = useCallback((node: HTMLIFrameElement | null) => {
    previewFrameRef.current = node;
    attachWebviewFrame(node);
  }, [attachWebviewFrame]);
  const replacePreviewUrl = webview.replace;
  const navigateFrame = webview.navigate;
  const navigateLogicalCloud = (
    url: string,
    source: WorkbenchTab["previewSource"],
    historyIndex?: number,
  ) => {
    if (!previewAvailable && isLoopbackUrl(url)) return;
    const from = cloudPlace();
    if (historyIndex === undefined) recordLogicalHistory(url, source);
    else logicalHistory.current.index = historyIndex;
    cloudMove.current = { from, to: { ...cloudPlace(), url, source } };
    clearPreviewRuntimeForTab(tab.id);
    setPreviewRuntime(null);
    if (electron)
      void nativeInvoke("browser:revoke-preview-origin", { frameName }).catch(() => undefined);
    updateTab({ url, previewSource: source });
    setCloudNavigationVersion(value => value + 1);
    if (!isLoopbackUrl(url)) navigateFrame(url);
  };
  const navigateAddress = (url: string) => {
    if (cloudBrowser) {
      navigateLogicalCloud(url, undefined);
      return;
    }
    clearPreviewRuntimeForTab(tab.id);
    setPreviewRuntime(null);
    if (electron) void nativeInvoke("browser:revoke-preview-origin", { frameName }).catch(() => undefined);
    updateTab({ previewSource: undefined });
    webview.navigate(url);
  };
  const navigateHistory = (offset: number) => {
    const history = logicalHistory.current;
    const index = history.index + offset;
    const entry = history.entries[index];
    if (entry) navigateLogicalCloud(entry.url, entry.source, index);
  };
  const reloadCloudPreview = () =>
    navigateLogicalCloud(safeTabUrl, tab.previewSource, logicalHistory.current.index);
  const chromeWebview = cloudBrowser ? {
    ...webview,
    state: {
      ...webview.state,
      canGoBack: logicalHistory.current.index > 0,
      canGoForward: logicalHistory.current.index < logicalHistory.current.entries.length - 1,
    },
    back: () => navigateHistory(-1),
    forward: () => navigateHistory(1),
    reload: nativeCloudPreview ? reloadCloudPreview : webview.reload,
    hardReload: nativeCloudPreview ? reloadCloudPreview : webview.hardReload,
  } : webview;

  // Browser credentials are deliberately volatile. Re-exchange the safe
  // chat/display-port identity before the one-hour inner cookie (or provider
  // signed origin) expires. Hidden retained tabs stay inert; becoming active
  // performs an immediate catch-up when their prior grant elapsed.
  useEffect(() => {
    const source = tab.previewSource;
    if (!live || nativeCloudPreview || !source || !safeTabUrl) return;
    const current = previewRuntimeStateForTab(tab.id, safeTabUrl);
    const now = Date.now();
    const dueAt = Math.max(
      previewRenewRetryAt,
      current ? current.expiresAt - PREVIEW_RENEW_AHEAD_MS : now,
    );
    let cancelled = false;
    const renew = async () => {
      if (cancelled || previewRenewingRef.current) return;
      previewRenewingRef.current = true;
      setPreviewRenewPending(true);
      try {
        const owner = sessions.getSession(source.chatId);
        const livePort = owner?.boundaryPorts?.ports.find(
          (port) => port.port === source.port,
        );
        if (!livePort) {
          throw new Error("preview listener is not active");
        }
        const opened = await sessions.openBoundaryPort(
          source.chatId,
          livePort.id,
        );
        const descriptor = previewNavigationDescriptor(opened);
        if (descriptor.volatileOrigin) {
          if (!electron) {
            throw new Error("native preview authorization is unavailable");
          }
          const authorized = await nativeInvoke<{ ok: boolean }>(
            "browser:authorize-preview-origin",
            {
              frameName,
              origin: descriptor.runtimeOrigin,
              expiresAt: descriptor.expiresAt,
            },
          );
          if (!authorized.ok) {
            throw new Error("preview origin was not authorized");
          }
        }
        if (cancelled) return;
        const staged = stagePreviewNavigation(tab.id, opened);
        setPreviewRuntime({
          origin: staged.runtimeOrigin,
          expiresAt: staged.expiresAt,
          volatileOrigin: staged.volatileOrigin,
        });
        consumePreviewNavigation(tab.id);
        replacePreviewUrl(opened.admissionUrl);
        setPreviewRenewFailure(null);
        setPreviewRenewRetryAt(
          staged.expiresAt - Date.now() <= PREVIEW_RENEW_AHEAD_MS
            ? Date.now() + PREVIEW_RENEW_RETRY_MS
            : 0,
        );
      } catch (error) {
        if (cancelled) return;
        if (!current || current.expiresAt <= Date.now()) {
          setPreviewRuntime(null);
        }
        setPreviewRenewFailure({ key: safeTabUrl, error });
        setPreviewRenewRetryAt(Date.now() + PREVIEW_RENEW_RETRY_MS);
      } finally {
        previewRenewingRef.current = false;
        if (!cancelled) setPreviewRenewPending(false);
      }
    };
    retryRenew.current = renew;
    const timer = window.setTimeout(
      () => void renew(),
      Math.max(0, dueAt - now),
    );
    return () => {
      cancelled = true;
      if (retryRenew.current === renew) retryRenew.current = null;
      window.clearTimeout(timer);
    };
  }, [
    live,
    nativeCloudPreview,
    electron,
    frameName,
    previewRenewRetryAt,
    previewRuntime?.expiresAt,
    safeTabUrl,
    sessions,
    tab.id,
    tab.previewSource,
    replacePreviewUrl,
  ]);

  const observedUrl =
    webview.state.currentUrl === "about:blank" && (tab.previewSource || nativeCloudPreview)
      ? safeTabUrl
      : webview.state.currentUrl || initialFrameUrl || safeTabUrl;
  const previewRuntimeActive = isPreviewRuntimeUrlForTab(
    tab.id,
    safeTabUrl,
    observedUrl,
  );
  const effectiveUrl = nativeCloudPreview || previewRuntimeActive
    ? safeTabUrl
    : webview.state.currentUrl || safeTabUrl;
  // Canvas, forks and ⌥+click stay loopback-only (cloud previews keep their
  // logical localhost URL here). Design Mode works on any http(s) page; the
  // picker runs in the page's own world, so its messages are untrusted input
  // (see picker-message-guard.ts).
  const localToolsEnabled = isLoopbackUrl(effectiveUrl);
  const designModeAvailable = isPickerPageUrl(effectiveUrl);
  const designModeEnabled = designModeAvailable && !floating;
  const chipVisible = designModeEnabled && webview.selectedElements.length > 0;
  const designModeActive = webview.designModeActive;
  const setWebviewDesignMode = webview.setDesignMode;

  // Mirror iframe picker selection to workspace store for MCP + @selection.
  useEffect(() => {
    if (!active || !designModeEnabled) return;
    const primary = webview.selectedElements[0];
    if (!primary) {
      dispatch({ type: "SET_BROWSER_PICKER_SELECTION", selection: null });
    } else {
      dispatch({
        type: "SET_BROWSER_PICKER_SELECTION",
        selection: {
          selector: primary.selector,
          tag: primary.tag,
          componentName: primary.componentName,
          styles: primary.styles,
        },
      });
    }
    // Switching to another Browser/File/system tab must not leave a stale
    // element globally available to @selection or MCP consumers.
    return () => {
      dispatch({ type: "SET_BROWSER_PICKER_SELECTION", selection: null });
    };
  }, [active, designModeEnabled, webview.selectedElements, dispatch]);

  // Design Mode exits on a non-web page and while the page floats over the
  // chat (the float is for viewing; picks there would have no chip).
  useEffect(() => {
    if (!designModeEnabled && designModeActive) setWebviewDesignMode(false);
  }, [designModeEnabled, designModeActive, setWebviewDesignMode]);

  // Leaving loopback immediately exits Canvas. Persisting it off prevents an
  // external page from retaining an invisible canvas state that unexpectedly
  // reappears on a later localhost navigation.
  useEffect(() => {
    if (!localToolsEnabled && tab.canvasMode) updateTab({ canvasMode: false });
  }, [localToolsEnabled, tab.canvasMode, updateTab]);

  // ⌥+click lands in a one-shot slot (`altClickedElement`), never the chip.
  // Format it as one compact block and append it to the active chat's composer
  // via pendingComposerAppend; a card confirms it (D15). No active chat → a
  // card; never spawn one.
  useEffect(() => {
    if (!active) return;
    const el = webview.altClickedElement;
    if (!el) return;
    if (!localToolsEnabled) {
      webview.clearAltClickedElement();
      return;
    }
    const activeChatId = useWorkspaceStore.getState().activeChatId;
    if (!activeChatId) {
      showElementWithoutChat(noticeHost);
      webview.clearAltClickedElement();
      return;
    }
    const append: PendingComposerAppend = {
      id: `elemAppend-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      text: formatElementForComposer(el, effectiveUrl),
      chatId: activeChatId,
      source: "element-picker",
    };
    dispatch({ type: "ENQUEUE_COMPOSER_APPEND", append });
    showElementAddedToChat(noticeHost, {
      chatId: activeChatId,
      elementName: browserElementCardName(el),
      dispatch,
    });
    webview.clearAltClickedElement();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, webview.altClickedElement]);

  // Mirror the webview's canonical URL and title into the tab, so the strip label
  // updates and a reload restores the right URL. Cloud URLs persist from
  // committed native observations above, so an optimistic frame URL cannot
  // overwrite a pending admission.
  useEffect(() => {
    if (nativeCloudPreview || (cloudBrowser && electron)) return;
    const url = webview.state.currentUrl;
    if (url === "about:blank" && (tab.previewSource || nativeCloudPreview)) return;
    if (url && isPreviewRuntimeUrlForTab(tab.id, safeTabUrl, url)) return;
    if (!webview.state.isLoading && url && url !== tab.url) {
      clearPreviewRuntimeForTab(tab.id);
      setPreviewRuntime(null);
      if (electron) {
        void nativeInvoke("browser:revoke-preview-origin", { frameName }).catch(
          () => undefined,
        );
      }
      updateTab({ url, previewSource: undefined });
    }
  }, [
    electron,
    frameName,
    webview.state.currentUrl,
    webview.state.isLoading,
    safeTabUrl,
    tab.id,
    tab.previewSource,
    nativeCloudPreview,
    cloudBrowser,
    tab.url,
    updateTab,
  ]);

  useEffect(
    () => () => {
      clearPreviewRuntimeForTab(tab.id);
      void nativeInvoke("browser:revoke-preview-origin", { frameName }).catch(
        () => undefined,
      );
    },
    [frameName, tab.id],
  );

  useEffect(() => {
    const t = webview.state.title;
    const safeTitle = redactPreviewRuntimeTextForTab(tab.id, safeTabUrl, t);
    if (!webview.state.isLoading && safeTitle && safeTitle !== tab.title) {
      updateTab({ title: safeTitle });
    }
  }, [
    safeTabUrl,
    tab.id,
    tab.title,
    updateTab,
    webview.state.isLoading,
    webview.state.title,
  ]);

  const annotateEscapeRef = useRef<() => void>(() => {});
  useDesignModeKeys({
    enabled: active && designModeEnabled,
    on: webview.designModeActive,
    toggle: () => webview.setDesignMode(!webview.designModeActive),
    root: () => tabRootRef.current,
    escape: () => {
      // ElementChip stops propagation on its own Escape, so if
      // this fires the chip is already gone (or was never up).
      // Annotate steps back one layer at a time: note, picks, mode.
      if (annotateLiveRef.current) annotateEscapeRef.current();
      else webview.setDesignMode(false);
    },
  });

  const hasUrl = Boolean(webview.state.currentUrl || safeTabUrl);
  const frameSrc = hasUrl
    ? nativeCloudPreview && (!webview.frameSrc || isLoopbackUrl(webview.frameSrc))
      ? "about:blank"
      : webview.frameSrc || safeTabUrl || ""
    : "about:blank";

  // Canvas (⌘\) turns the iframe into a centered, resizable frame. The iframe
  // must stay mounted across modes, so it keeps one JSX position and only wrapper
  // styles change; the chip is its sibling so click positioning holds. Canvas,
  // the device toolbar and the float are exclusive layouts of that frame; a float
  // wins and the others resume after.
  const canvasMode = localToolsEnabled && !floating && (tab.canvasMode ?? false);
  const deviceMode =
    hasUrl && !floating && !canvasMode && tab.deviceToolbar === true;
  const persistedW = tab.viewportWidth ?? BROWSER_DEFAULT_WIDTH;
  const persistedH = tab.viewportHeight ?? BROWSER_DEFAULT_HEIGHT;
  // Live size during a pointer drag, persisted on pointerup via
  // UPDATE_WORKBENCH_TAB; null otherwise.
  const [dragDims, setDragDims] = useState<{
    w: number;
    h: number;
    axis: CanvasKnobAxis;
  } | null>(null);
  const effW = dragDims?.w ?? persistedW;
  const effH = dragDims?.h ?? persistedH;
  const isResizing = dragDims !== null;

  const persistViewport = useCallback(
    (w: number, h: number) => {
      updateTab({ viewportWidth: w, viewportHeight: h });
    },
    [updateTab],
  );

  // Device toolbar: a fixed-size viewport, top-aligned and centered, scaled by the
  // zoom menu ("Fit" never enlarges). It shares Canvas's persisted viewport size;
  // measurement runs only while visible.
  const devicePresetId = normalizeBrowserDevicePreset(tab.devicePreset);
  const deviceSize = clampBrowserDeviceSize(effW, effH);
  const [deviceZoom, setDeviceZoom] = useState<BrowserDeviceZoom>("fit");
  const viewportWrapperRef = useRef<HTMLDivElement>(null);
  const [deviceBody, setDeviceBody] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const el = viewportWrapperRef.current;
    if (!active || !deviceMode || !el) return;
    const update = () => {
      const width = el.clientWidth;
      const height = el.clientHeight;
      setDeviceBody((current) =>
        current.width === width && current.height === height
          ? current
          : { width, height },
      );
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, [active, deviceMode]);
  // The drag renders the same layout it will persist, so "Fit" stays live
  // and releasing a knob never rescales the frame.
  const deviceLayout = browserDeviceLayout({
    bodyWidth: deviceBody.width,
    bodyHeight: deviceBody.height,
    width: deviceSize.width,
    height: deviceSize.height,
    zoom: deviceZoom,
  });

  const setDeviceToolbar = useCallback(
    (next: boolean) => {
      updateTab(
        next ? { deviceToolbar: true, canvasMode: false } : { deviceToolbar: false },
      );
    },
    [updateTab],
  );
  const setDeviceSize = useCallback(
    (width: number, height: number) => {
      const next = clampBrowserDeviceSize(width, height);
      const presetId = browserDevicePresetForSize(
        devicePresetId,
        next.width,
        next.height,
      );
      updateTab({
        viewportWidth: next.width,
        viewportHeight: next.height,
        devicePreset: presetId === "custom" ? undefined : presetId,
      });
    },
    [devicePresetId, updateTab],
  );
  const setDevicePreset = useCallback(
    (presetId: BrowserDevicePresetId) => {
      const preset = browserDevicePreset(presetId);
      updateTab(
        preset
          ? {
              devicePreset: preset.id,
              viewportWidth: preset.width,
              viewportHeight: preset.height,
            }
          : { devicePreset: undefined },
      );
    },
    [updateTab],
  );
  const rotateDevice = useCallback(() => {
    setDeviceSize(deviceSize.height, deviceSize.width);
  }, [deviceSize.height, deviceSize.width, setDeviceSize]);

  // One knob drag at a time. Escape, window blur and lost capture cancel it
  // back to the start size, and leaving device mode mid-drag cancels it so the
  // frame never stays stuck in a resizing state.
  const deviceGestureCancelRef = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    if (!active || !deviceMode) deviceGestureCancelRef.current?.();
  }, [active, deviceMode]);
  useLayoutEffect(() => () => deviceGestureCancelRef.current?.(), []);
  // A knob drag also scrolls the body to keep the knob under the pointer.
  // The scroll waits for the commit that resizes the scroll area; set any
  // earlier, the browser would clamp it to the old size.
  const pendingDeviceScrollRef = useRef<{ left: number; top: number } | null>(
    null,
  );
  useLayoutEffect(() => {
    const pending = pendingDeviceScrollRef.current;
    const el = viewportWrapperRef.current;
    pendingDeviceScrollRef.current = null;
    if (!pending || !el) return;
    el.scrollLeft = pending.left;
    el.scrollTop = pending.top;
  }, [dragDims]);

  const startDeviceResize = useCallback(
    (e: React.PointerEvent, axis: CanvasKnobAxis, handle: HTMLElement) => {
      if (!e.isPrimary || e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      deviceGestureCancelRef.current?.();
      const body = viewportWrapperRef.current;
      const start = {
        axis,
        width: deviceSize.width,
        height: deviceSize.height,
        zoom: deviceZoom,
        bodyWidth: deviceBody.width,
        bodyHeight: deviceBody.height,
        scrollLeft: body?.scrollLeft ?? 0,
        scrollTop: body?.scrollTop ?? 0,
      };
      const startX = e.clientX;
      const startY = e.clientY;
      let last = { width: start.width, height: start.height };
      setDragDims({ w: last.width, h: last.height, axis });
      const settle = (commit: boolean) => {
        deviceGestureCancelRef.current = null;
        // Persist before clearing the live size so no frame shows the old one.
        if (
          commit &&
          (last.width !== start.width || last.height !== start.height)
        ) {
          setDeviceSize(last.width, last.height);
        } else {
          pendingDeviceScrollRef.current = {
            left: start.scrollLeft,
            top: start.scrollTop,
          };
        }
        setDragDims(null);
      };
      deviceGestureCancelRef.current = beginDesignPointerGesture({
        target: handle,
        pointerId: e.pointerId,
        cursor: axis === "bottom" ? "ns-resize" : "ew-resize",
        onMove: (move) => {
          const next = browserDeviceResizeSize(
            start,
            move.clientX - startX,
            move.clientY - startY,
          );
          last = { width: next.width, height: next.height };
          pendingDeviceScrollRef.current = {
            left: next.scrollLeft,
            top: next.scrollTop,
          };
          setDragDims({ w: last.width, h: last.height, axis });
        },
        onFinish: () => settle(true),
        onCancel: () => settle(false),
      });
    },
    [
      deviceSize.width,
      deviceSize.height,
      deviceZoom,
      deviceBody.width,
      deviceBody.height,
      setDeviceSize,
    ],
  );

  // Pan and zoom (0.2–2) are not persisted; the frame's size is. Space + drag
  // pans, ⌘/Ctrl + wheel zooms around the cursor, and each entry into canvas mode
  // recenters the frame at zoom 1.
  const [canvasViewport, setCanvasViewport] = useState({
    x: 0,
    y: 0,
    zoom: 1,
  });
  const [spaceHeld, setSpaceHeld] = useState(false);
  const [isPanning, setIsPanning] = useState(false);
  const canvasBodyRef = useRef<HTMLDivElement>(null);
  // viewport.zoom snapshot at resize-drag start. Pointer deltas
  // are in screen px; logical (frame) deltas are screen / zoom.
  const dragZoomRef = useRef(1);

  const startResize = useCallback(
    (e: React.PointerEvent, axis: CanvasKnobAxis, handle: HTMLElement) => {
      e.preventDefault();
      e.stopPropagation();
      handle.setPointerCapture(e.pointerId);
      const startX = e.clientX;
      const startY = e.clientY;
      const startW = effW;
      const startH = effH;
      const zoom = canvasViewport.zoom;
      dragZoomRef.current = zoom;
      let lastW = startW;
      let lastH = startH;
      setDragDims({ w: startW, h: startH, axis });

      const onMove = (ev: PointerEvent) => {
        const dx = (ev.clientX - startX) / zoom;
        const dy = (ev.clientY - startY) / zoom;
        let newW = startW;
        let newH = startH;
        if (axis === "right") newW = startW + dx;
        if (axis === "left") newW = startW - dx;
        if (axis === "bottom") newH = startH + dy;
        lastW = Math.max(BROWSER_MIN_WIDTH, Math.round(newW));
        lastH = Math.max(BROWSER_MIN_HEIGHT, Math.round(newH));
        setDragDims({ w: lastW, h: lastH, axis });
      };
      const onUp = () => {
        handle.releasePointerCapture(e.pointerId);
        handle.removeEventListener("pointermove", onMove);
        handle.removeEventListener("pointerup", onUp);
        handle.removeEventListener("pointercancel", onUp);
        setDragDims(null);
        persistViewport(lastW, lastH);
      };
      handle.addEventListener("pointermove", onMove);
      handle.addEventListener("pointerup", onUp);
      handle.addEventListener("pointercancel", onUp);
    },
    [effW, effH, persistViewport, canvasViewport.zoom],
  );

  // Center the frame and zoom out only as needed to show it and its preset rail;
  // never zoom past 1.
  const centerFrame = useCallback(() => {
    const el = canvasBodyRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const PADDING = 40;
    const variants = tab.variants ?? EMPTY_BROWSER_VARIANTS;
    const totalW = browserCanvasStripWidth(effW, variants);
    const totalH = effH;
    const zoomW = (rect.width - PADDING * 2) / totalW;
    const zoomH = (rect.height - PADDING * 2) / totalH;
    const zoom = Math.max(0.2, Math.min(1, zoomW, zoomH));
    const x = (rect.width - totalW * zoom) / 2;
    const y = (rect.height - effH * zoom) / 2;
    setCanvasViewport({ x, y, zoom });
  }, [effW, effH, tab.variants]);

  // Recenter only on the false → true transition, not after the user pans.
  const wasCanvasModeRef = useRef(false);
  useEffect(() => {
    // A retained browser can first mount while its workspace is hidden. Wait
    // until it has real layout bounds before calculating the initial framing.
    if (!active) return;
    if (canvasMode && !wasCanvasModeRef.current) {
      // Defer one tick so the canvas body has its layout rect.
      const t = window.setTimeout(centerFrame, 0);
      wasCanvasModeRef.current = true;
      return () => window.clearTimeout(t);
    }
    if (!canvasMode) {
      wasCanvasModeRef.current = false;
    }
  }, [active, canvasMode, centerFrame]);

  // Space-key tracking — only when this tab is active AND canvas
  // mode is on, so we don't fight global app shortcuts.
  useEffect(() => {
    if (!active || !canvasMode) return;
    const onKeyDown = (e: KeyboardEvent) => {
      // Don't hijack space when the user is typing in the URL bar
      // or any input. matches() lets us check by tag.
      const t = e.target as HTMLElement | null;
      if (t && t.matches("input, textarea, [contenteditable]")) return;
      if (e.code === "Space" && !e.repeat) {
        e.preventDefault();
        setSpaceHeld(true);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === "Space") setSpaceHeld(false);
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
    };
  }, [active, canvasMode]);

  // Wheel listener for ⌘/Ctrl + wheel zoom. Plain wheel passes
  // through so the iframe content still scrolls normally when
  // the cursor is over it.
  useEffect(() => {
    if (!active || !canvasMode) return;
    const el = canvasBodyRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const cx = e.clientX - rect.left;
      const cy = e.clientY - rect.top;
      setCanvasViewport((v) => {
        // Anchor zoom at cursor: keep the logical point under the
        // cursor at the same screen position before and after.
        const delta = -e.deltaY * 0.005;
        const newZoom = Math.max(0.2, Math.min(2, v.zoom * (1 + delta)));
        if (newZoom === v.zoom) return v;
        const k = newZoom / v.zoom;
        return {
          x: cx - (cx - v.x) * k,
          y: cy - (cy - v.y) * k,
          zoom: newZoom,
        };
      });
    };
    // passive:false is required to call preventDefault on wheel
    // in modern browsers.
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [active, canvasMode]);

  // Space + drag = pan. Attached to the canvas body so any
  // pointer-down in the body (over the frame, the background,
  // or empty space) starts a pan when space is held.
  const onCanvasPointerDown = useCallback(
    (e: React.PointerEvent) => {
      if (!spaceHeld) return;
      const hit = e.target as HTMLElement;
      if (
        hit.closest(
          "[data-zeros-browser-variant], [data-zeros-canvas-chrome], [data-zeros-element-chip]",
        )
      ) {
        return;
      }
      e.preventDefault();
      const target = e.currentTarget as HTMLElement;
      target.setPointerCapture(e.pointerId);
      setIsPanning(true);
      const startX = e.clientX;
      const startY = e.clientY;
      const startVX = canvasViewport.x;
      const startVY = canvasViewport.y;
      const onMove = (ev: PointerEvent) => {
        setCanvasViewport((v) => ({
          ...v,
          x: startVX + (ev.clientX - startX),
          y: startVY + (ev.clientY - startY),
        }));
      };
      const onUp = () => {
        target.releasePointerCapture(e.pointerId);
        target.removeEventListener("pointermove", onMove);
        target.removeEventListener("pointerup", onUp);
        target.removeEventListener("pointercancel", onUp);
        setIsPanning(false);
      };
      target.addEventListener("pointermove", onMove);
      target.addEventListener("pointerup", onUp);
      target.addEventListener("pointercancel", onUp);
    },
    [spaceHeld, canvasViewport.x, canvasViewport.y],
  );

  const setCanvasMode = useCallback(
    (next: boolean) => {
      updateTab(
        next ? { canvasMode: true, deviceToolbar: false } : { canvasMode: false },
      );
    },
    [updateTab],
  );

  useEffect(() => {
    if (!active || !localToolsEnabled || floating) return;
    const handler = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "\\") {
        // Text fields keep the chord.
        if (!browserShortcutAllowed(e)) return;
        e.preventDefault();
        setCanvasMode(!canvasMode);
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [active, localToolsEnabled, floating, canvasMode, setCanvasMode]);

  const applyPresetWidth = useCallback(
    (width: number) => {
      persistViewport(width, persistedH);
    },
    [persistViewport, persistedH],
  );

  const resetHeight = useCallback(() => {
    persistViewport(persistedW, BROWSER_DEFAULT_HEIGHT);
  }, [persistViewport, persistedW]);

  const tabVariants = tab.variants ?? EMPTY_BROWSER_VARIANTS;

  const deleteVariant = useCallback(
    (variantId: string) => {
      updateTab({
        variants: tabVariants.filter((v) => v.id !== variantId),
      });
    },
    [tabVariants, updateTab],
  );

  const renameVariant = useCallback(
    (variantId: string, name: string) => {
      updateTab({
        variants: tabVariants.map((v) =>
          v.id === variantId ? { ...v, name } : v,
        ),
      });
    },
    [tabVariants, updateTab],
  );

  const resizeVariant = useCallback(
    (variantId: string, width: number, contentHeight: number) => {
      updateTab({
        variants: tabVariants.map((v) =>
          v.id === variantId
            ? {
                ...v,
                sourceViewportWidth: width,
                sourceContentHeight: contentHeight,
              }
            : v,
        ),
      });
    },
    [tabVariants, updateTab],
  );

  const moveVariant = useCallback(
    (variantId: string, offsetX: number, offsetY: number) => {
      updateTab({
        variants: tabVariants.map((v) =>
          v.id === variantId ? { ...v, offsetX, offsetY } : v,
        ),
      });
    },
    [tabVariants, updateTab],
  );

  /** Nudge canvas pan so the full strip (live frame + variants) stays in view. */
  const panToRevealStrip = useCallback(
    (variants: BrowserTabVariant[]) => {
      const el = canvasBodyRef.current;
      if (!el || !canvasMode) return;
      const PADDING = 40;
      const bodyW = el.clientWidth;
      setCanvasViewport((prev) => {
        const stripLogicalW = browserCanvasStripWidth(effW, variants);
        const stripScreenW = stripLogicalW * prev.zoom;
        let x = prev.x;
        if (x + stripScreenW > bodyW - PADDING) {
          x = bodyW - PADDING - stripScreenW;
        }
        if (x > PADDING) x = PADDING;
        return { ...prev, x };
      });
    },
    [canvasMode, effW],
  );

  const handleForkVariant = useCallback(async () => {
    if (!canvasMode || !webview.designModeActive) return;
    const elements = webview.selectedElements;
    if (elements.length === 0) return;

    const anchorIndex = elements.length - 1;
    const anchor = elements[anchorIndex];
    const result = await webview.requestForkSnapshot(
      anchor.selector,
      anchorIndex,
    );
    const snapshot = result.snapshot;
    if (!snapshot) {
      const reason = result.error;
      if (reason === "cancelled" || reason === "superseded") return;
      const designModeKeys = shortcutText("browser-design-mode");
      const description =
        reason === "element-not-found"
          ? "The selected element is no longer in the page. Click it again in design mode."
          : reason === "timeout"
            ? "Fork timed out — the page may be large. Reload the tab and try again."
            : reason === "capture-failed" || reason === "capture-error"
              ? "Capture failed. Reload the browser tab, re-enter design mode, and select the element again."
              : `Reload the browser tab, enter design mode${designModeKeys ? ` (${designModeKeys})` : ""}, and select the element again.`;
      toast.error("Could not fork this element.", { description });
      return;
    }

    const forkWidth = Math.max(BROWSER_VARIANT_MIN_WIDTH, Math.round(effW));
    const forkHeight = Math.max(BROWSER_VARIANT_MIN_HEIGHT, Math.round(effH));

    const variantName = anchor.componentName
      ? `${anchor.componentName} Fork ${tabVariants.length + 1}`
      : `Component Fork ${tabVariants.length + 1}`;

    const variant: BrowserTabVariant = {
      id: `bvar-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      name: variantName,
      html: snapshot.html,
      css: snapshot.css,
      sourceSelector: snapshot.sourceSelector,
      sourceUrl: effectiveUrl || anchor.href || "",
      componentName: snapshot.componentName ?? anchor.componentName,
      sourceViewportWidth: forkWidth,
      sourceContentHeight: forkHeight,
      offsetX: 0,
      offsetY: 0,
      createdAt: Date.now(),
      ...applyForkManifestFields({
        name: variantName,
        behaviorManifest: snapshot.behaviorManifest,
      }),
    };

    const nextVariants = [...tabVariants, variant];

    updateTab({ variants: nextVariants });

    if (snapshot.cssTruncated) {
      toast.warning("Variant forked with truncated CSS", {
        description:
          "Stylesheet was large — some rules were omitted. Preview may differ slightly.",
      });
    } else if (variantNeedsLiveLayer(variant)) {
      const count = variant.behaviorManifest?.behaviors.length ?? 0;
      toast.success("Variant forked (static + live catalog)", {
        description: `${count} JS behavior${count === 1 ? "" : "s"} catalogued for future .tsx live layer.`,
      });
    } else if (snapshot.extractionMode === "precision-local") {
      toast.success("Variant forked (precision)", {
        description: "Full localhost stylesheets captured.",
      });
    } else {
      toast.success("Variant forked");
    }

    requestAnimationFrame(() => {
      panToRevealStrip(nextVariants);
    });
  }, [
    canvasMode,
    webview,
    effectiveUrl,
    tabVariants,
    effW,
    effH,
    updateTab,
    panToRevealStrip,
  ]);

  // React renders the viewport into a detached host that moves between the docked
  // slot and the float slot with an atomic DOM move, so floating and docking never
  // reload the page.
  const [viewportHost] = useState<HTMLDivElement | null>(() => {
    if (typeof document === "undefined") return null;
    const host = document.createElement("div");
    host.dataset.zerosBrowserViewport = "";
    Object.assign(host.style, {
      position: "absolute",
      inset: "0",
      overflow: "hidden",
    });
    return host;
  });
  const dockSlotRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!viewportHost) return;
    const target = floating ? floatSlot : dockSlotRef.current;
    if (target && viewportHost.parentElement !== target) {
      moveNodePreservingState(target, viewportHost);
    }
  }, [viewportHost, floating, floatSlot]);
  // A float slot can unmount before this tab re-renders (owner switch, chat
  // column unmount); the rescue runs while that slot is still connected.
  useLayoutEffect(() => {
    if (!viewportHost) return;
    return onBrowserFloatSlotRemoved(floatKey, (slot) => {
      const dock = dockSlotRef.current;
      if (dock && viewportHost.parentElement === slot) {
        moveNodePreservingState(dock, viewportHost);
      }
    });
  }, [floatKey, viewportHost]);
  useLayoutEffect(
    () => () => {
      viewportHost?.remove();
    },
    [viewportHost],
  );
  useEffect(() => () => dockBrowserTab(floatKey), [floatKey]);
  const renderInViewportHost = (node: React.ReactNode) =>
    viewportHost ? createPortal(node, viewportHost) : node;

  const toggleFloat = () => {
    if (floatRequested) {
      dockBrowserTab(floatKey);
      return;
    }
    // The float keeps the page's current layout size and scales it down, so
    // responsive pages do not reflow into a phone layout.
    const body = canvasBodyRef.current;
    floatBrowserTab({
      scope: scope ?? "",
      tabId: tab.id,
      viewport: deviceMode
        ? deviceSize
        : canvasMode
          ? { width: effW, height: effH }
          : body
            ? { width: body.clientWidth, height: body.clientHeight }
            : null,
    });
    // The float sits over the chat; "Open in right panel" brings the column back.
    requestWorkbenchCollapse();
  };

  const windowInput = {
    frameName,
    url: effectiveUrl,
    scope,
    title: tab.title,
    agentPreview: Boolean(tab.previewSource),
    previewRuntimeActive,
  };
  const windowUnavailable = browserWindowUnavailableReason(windowInput);
  const openWindow = () => {
    void openBrowserWindow(windowInput).then((result) => {
      if (!result.ok) feedback.error(result.message);
    });
  };
  const devToolsUnavailable = browserDevToolsUnavailableReason(effectiveUrl);
  const openDevTools = () => {
    void inspectBrowserFrame({ frameName, frame: previewFrameRef.current }).then(
      (result) => {
        if (!result.ok) feedback.error(result.message);
      },
    );
  };

  // In the app, the start page draws its own skeleton until the bridge is ready.
  const showStartPage = !hasUrl && (electron || isExpectedElectron());
  const startPageNavRef = useRef<BrowserStartPageNav | null>(null);
  const viewportLayout = floating
    ? "float"
    : canvasMode
      ? "canvas"
      : deviceMode
        ? "device"
        : "fill";
  const floatFrame = floatViewport ?? {
    width: BROWSER_DEFAULT_WIDTH,
    height: BROWSER_DEFAULT_HEIGHT,
  };

  // Annotate is Design mode outside Canvas: the page keeps its picks live and
  // notes go to the chat. Canvas keeps today's chip and Fork (D8).
  const annotating = designModeEnabled && webview.designModeActive && !canvasMode;
  annotateLiveRef.current = !canvasMode;
  const annotate = useAnnotateSession({
    scope: scope ?? "",
    active,
    annotating,
    pageUrl: effectiveUrl,
    webview,
    tabFrame: () => {
      const root = tabRootRef.current;
      return root?.closest("[data-workbench-frame]") ?? root;
    },
    dispatch,
    onNavigate: navigateAddress,
  });
  annotatePinRef.current = annotate.onPinEvent;
  annotatePinsStatusRef.current = annotate.onPinsStatus;
  annotateRegionRef.current = annotate;
  annotateEscapeRef.current = annotate.escape;
  useAnnotateCardNotice(annotate);
  // Turning Canvas on or off leaves picking; Annotate's notes stay.
  const wasCanvasRef = useRef(canvasMode);
  useEffect(() => {
    if (wasCanvasRef.current === canvasMode) return;
    wasCanvasRef.current = canvasMode;
    if (webview.designModeActive) webview.setDesignMode(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canvasMode]);

  return (
    <div ref={tabRootRef} className="bg-bg1 flex h-full min-h-0 flex-col">
      <BrowserClearDataDialog
        kind={clearRequest}
        onOpenChange={(open) => {
          if (!open) setClearRequest(null);
        }}
        clear={(kind) =>
          kind === "cookies" ? webview.clearCookies() : webview.clearCache()
        }
      />
      <WorkbenchTabToolbar>
        {annotating ? (
          <AnnotateToolbar
            session={annotate}
            pageUrl={effectiveUrl}
            electron={electron}
            onLeave={() => webview.setDesignMode(false)}
            canvasUnavailable={localToolsEnabled ? null : "Canvas works on local pages"}
            onCanvas={() => setCanvasMode(true)}
            canFloat={electron && hasUrl}
            floating={floatRequested}
            onFloat={toggleFloat}
            onReload={webview.reload}
            deviceToolbar={tab.deviceToolbar === true}
            deviceToolbarUnavailable={browserDeviceToolbarUnavailableReason({
              hasPage: hasUrl,
              floating: floatRequested,
            })}
            onToggleDeviceToolbar={setDeviceToolbar}
            appearance={tab.appearance}
            onAppearanceChange={(appearance) => updateTab({ appearance })}
          />
        ) : (
        <BrowserChrome
          webview={chromeWebview}
          displayUrl={effectiveUrl}
          onNavigate={(url) => {
            if (!previewAvailable && isLoopbackUrl(url)) {
              feedback.error(previewUnavailable(scope ?? "")!);
              return;
            }
            navigateAddress(url);
          }}
          electron={electron}
          designModeAvailable={designModeAvailable}
          annotateNoteCount={annotate.notes.length}
          localToolsEnabled={localToolsEnabled}
          canvasMode={canvasMode}
          onToggleCanvasMode={() => setCanvasMode(!canvasMode)}
          floating={floatRequested}
          canFloat={electron && hasUrl}
          onToggleFloat={toggleFloat}
          deviceToolbar={tab.deviceToolbar === true && !canvasMode}
          deviceToolbarUnavailable={browserDeviceToolbarUnavailableReason({
            hasPage: hasUrl,
            floating: floatRequested,
          })}
          onToggleDeviceToolbar={setDeviceToolbar}
          windowUnavailable={windowUnavailable}
          onOpenWindow={openWindow}
          devToolsUnavailable={devToolsUnavailable}
          onOpenDevTools={openDevTools}
          appearance={tab.appearance}
          onAppearanceChange={(appearance) => updateTab({ appearance })}
          startPageNav={showStartPage ? startPageNavRef : undefined}
          onRequestClear={setClearRequest}
        />
        )}
        {deviceMode && (
          <BrowserDeviceToolbar
            presetId={browserDevicePresetForSize(
              devicePresetId,
              deviceSize.width,
              deviceSize.height,
            )}
            width={deviceSize.width}
            height={deviceSize.height}
            zoom={deviceZoom}
            effectiveZoom={deviceLayout.zoom}
            onPresetChange={setDevicePreset}
            onSizeChange={setDeviceSize}
            onRotate={rotateDevice}
            onZoomChange={setDeviceZoom}
            onClose={() => setDeviceToolbar(false)}
          />
        )}
      </WorkbenchTabToolbar>
      {/* The sandbox grants what local dev pages need: allow-same-origin keeps
          cookies and localStorage for the dev server, and
          allow-popups-to-escape-sandbox lets OAuth window.open flows reach a real
          window. Main strips X-Frame-Options and CSP frame-ancestors for http(s)
          responses (electron/iframe-headers.ts). */}
      <div
        ref={canvasBodyRef}
        className="relative min-h-0 flex-1 overflow-hidden"
        onPointerDown={canvasMode ? onCanvasPointerDown : undefined}
        style={
          canvasMode
            ? {
                cursor: spaceHeld
                  ? isPanning
                    ? "grabbing"
                    : "grab"
                  : "default",
              }
            : undefined
        }
      >
        {/* Holds the viewport host while docked; React never renders into it. */}
        <div ref={dockSlotRef} className="absolute inset-0" />
        {showStartPage && (
          <BrowserStartPage
            scope={scope ?? ""}
            active={active}
            onOpen={navigateAddress}
            navRef={startPageNavRef}
          />
        )}
        {floating && (
          <FloatingPreviewPlaceholder onDock={() => dockBrowserTab(floatKey)} />
        )}
        {renderInViewportHost(
          showStartPage ? null : (
          <>
            {canvasMode && (
              <div
                className="pointer-events-none absolute inset-0"
                style={{
                  backgroundImage:
                    "radial-gradient(circle, var(--border1) 1px, transparent 1px)",
                  backgroundSize: `${24 * canvasViewport.zoom}px ${24 * canvasViewport.zoom}px`,
                  backgroundPosition: `${canvasViewport.x}px ${canvasViewport.y}px`,
                  opacity: 0.6,
                }}
              />
            )}
            {/* One tree position in every layout, so navigation, scroll and JS heap
                survive mode toggles; only the style differs. */}
            <div
              ref={viewportWrapperRef}
              className={
                VIEWPORT_WRAPPER_CLASSES[
                  viewportLayout === "device" && deviceZoom !== "fit"
                    ? "deviceFixedZoom"
                    : viewportLayout
                ]
              }
              style={
                canvasMode
                  ? {
                      left: canvasViewport.x,
                      top: canvasViewport.y,
                      transform: `scale(${canvasViewport.zoom})`,
                      transformOrigin: "top left",
                      gap: BROWSER_VARIANT_GAP_PX,
                    }
                  : undefined
              }
            >
              <div
                className={VIEWPORT_FRAME_CLASSES[viewportLayout]}
                style={
                  viewportLayout === "canvas"
                    ? { width: effW, height: effH }
                    : viewportLayout === "device"
                      ? {
                          left: deviceLayout.left,
                          top: deviceLayout.top,
                          width: deviceSize.width,
                          height: deviceSize.height,
                          transform: `scale(${deviceLayout.zoom})`,
                          transformOrigin: "top left",
                        }
                      : viewportLayout === "float"
                        ? {
                            width: floatFrame.width,
                            height: floatFrame.height,
                            transform:
                              "scale(var(--zeros-browser-float-scale, 1))",
                            transformOrigin: "top left",
                          }
                        : undefined
                }
                data-zeros-canvas-chrome
              >
                <iframe
                  key={webview.frameNavigationKey}
                  ref={attachPreviewFrame}
                  name={frameName}
                  // Never clipboard-read. A web page may ask for the camera
                  // and microphone, which main holds for the tab's card, and
                  // for location, which main blocks with a card. Set before
                  // src so a new address navigates under its policy.
                  allow={browserFramePermissionPolicy(frameSrc)}
                  src={frameSrc}
                  // The accessible name. Not a Tooltip: the iframe swallows pointerleave, so a
                  // tooltip could stick open.
                  title={tab.title}
                  // Retained Local frames and Cloud previews stay pinned during seam drags; the
                  // live Local page follows the pane. Canvas zoom is normalized by the freeze.
                  {...browserIframeResizeFreezeProps({ cloudBrowser, live })}
                  className="bg-bg1 absolute inset-0 block size-full border-0"
                  // No pointer events during a resize drag, Space+pan, or while the chip is open:
                  // Electron's sibling overlays don't always win hit testing over iframes.
                  // colorScheme is the page's live prefers-color-scheme; unset, it follows Zeros.
                  style={{
                    pointerEvents:
                      isResizing || (chipVisible && canvasMode) || spaceHeld ? "none" : "auto",
                    colorScheme: tab.appearance,
                  }}
                  sandbox="allow-same-origin allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-pointer-lock allow-presentation allow-storage-access-by-user-activation allow-downloads"
                  // Under the failure state, Chromium's error page stays out
                  // of Tab order and the accessibility tree.
                  {...(failureCopy ? { inert: "" } : {})}
                />
                {failureCopy && (
                  <BrowserLoadFailureState
                    copy={failureCopy}
                    retrying={loadFailure?.retrying === true}
                    onRetry={webview.reload}
                  />
                )}
                {annotating && <AnnotateFrameLayer session={annotate} />}
                {chipVisible && canvasMode && (
                  <ElementChip
                    elements={webview.selectedElements}
                    onDismiss={webview.clearSelectedElements}
                    onRemoveAt={webview.removeSelectedElementAt}
                    forkEnabled={
                      canvasMode &&
                      webview.designModeActive &&
                      webview.selectedElements.length > 0
                    }
                    forkPending={webview.forkPending}
                    onFork={() => void handleForkVariant()}
                    onSubmit={(text) => {
                      const staged = stageSelectedElementsInComposer({
                        elements: webview.selectedElements,
                        prompt: text,
                        tabUrl: effectiveUrl || "",
                        activeChatId: useWorkspaceStore.getState().activeChatId,
                      });
                      if (staged.ok) webview.clearSelectedElements();
                    }}
                  />
                )}
                {(canvasMode || deviceMode) && (
                  <CanvasKnobHandles
                    axes={["left", "right", "bottom"]}
                    activeAxis={dragDims?.axis ?? null}
                    scale={deviceMode ? deviceLayout.zoom : undefined}
                    onStart={canvasMode ? startResize : startDeviceResize}
                  />
                )}
                {canvasMode && (
                  <CanvasHeightIndicator
                    height={effH}
                    isResizing={isResizing}
                    onReset={resetHeight}
                  />
                )}
                {canvasMode && (
                  <CanvasPresetRail
                    width={effW}
                    onApplyWidth={applyPresetWidth}
                  />
                )}
              </div>
              {deviceMode && (
                // Sizes the scroll area: the scaled frame plus its padding.
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute top-0 left-0"
                  style={{
                    width: deviceLayout.contentWidth,
                    height: deviceLayout.contentHeight,
                  }}
                />
              )}
              {canvasMode &&
                tabVariants.map((variant) => (
                  <BrowserVariantFrame
                    key={variant.id}
                    variant={variant}
                    appearance={tab.appearance}
                    canvasZoom={canvasViewport.zoom}
                    onDelete={deleteVariant}
                    onRename={renameVariant}
                    onResize={resizeVariant}
                    onMove={moveVariant}
                  />
                ))}
            </div>
          </>
          ),
        )}
      </div>
    </div>
  );
}

/** Wrapper and frame classes per viewport layout. The frame element is the
 * same node in every layout so the iframe never remounts. The app's
 * scrollbars take layout space, so a device-body scrollbar appearing mid-drag
 * would narrow the body and shift the centered frame. */
const VIEWPORT_WRAPPER_CLASSES = {
  fill: "absolute inset-0",
  canvas: "absolute flex items-start",
  // Fit frames do not overflow, so no bar takes width from the centering.
  device:
    "bg-bg1 absolute inset-0 overflow-auto [&::-webkit-scrollbar-corner]:bg-transparent",
  // A fixed zoom always reserves the vertical bar, so a frame that starts or
  // stops overflowing mid-drag cannot shift the centering. Not
  // `scrollbar-gutter`: Chromium drops the gutter width from the horizontal
  // scroll range, which clips the frame's right padding.
  deviceFixedZoom:
    "bg-bg1 absolute inset-0 overflow-x-auto overflow-y-scroll [&::-webkit-scrollbar-corner]:bg-transparent",
  float: "absolute inset-0",
} as const;

const VIEWPORT_FRAME_CLASSES = {
  fill: "absolute inset-0",
  canvas: "relative shrink-0",
  device: "ring-border2 absolute ring-1",
  float: "absolute top-0 left-0",
} as const;

/** Docked body while the page floats over the chat column. */
function FloatingPreviewPlaceholder({ onDock }: { onDock: () => void }) {
  return (
    <div className="bg-bg1 absolute inset-0 flex flex-col items-center justify-center gap-3 px-10 text-center">
      <PictureInPicture2
        className="text-fg3 size-6"
        strokeWidth={1.5}
        aria-hidden="true"
      />
      <p className="text-fg2 m-0 text-xs">This page is floating over the chat.</p>
      <Button variant="secondary" onClick={onDock}>
        Show here
      </Button>
    </div>
  );
}

const BROWSER_LOAD_FAILURE_ICONS: Record<
  NonNullable<ReturnType<typeof describeBrowserLoadFailure>>["kind"],
  typeof Globe
> = {
  "not-found": Globe,
  "not-responding": ServerOff,
  "timed-out": ServerOff,
  certificate: ShieldAlert,
  offline: CloudOff,
  failed: Globe,
};

/** Covers Chromium's error page (an agent tab's blank page) for a server that
 * is down or slow, a site that can't be found, an untrusted certificate or
 * no network, with one way forward. It sits over the frame in
 * every layout, so a floating or Canvas page shows it too. */
function BrowserLoadFailureState({
  copy,
  retrying,
  onRetry,
}: {
  copy: NonNullable<ReturnType<typeof describeBrowserLoadFailure>>;
  retrying: boolean;
  onRetry: () => void;
}) {
  return (
    <div
      data-browser-load-failure={copy.kind}
      className="bg-bg1 absolute inset-0 flex flex-col"
    >
      <EmptyState
        icon={BROWSER_LOAD_FAILURE_ICONS[copy.kind]}
        title={copy.title}
        action={
          <Button variant="secondary" loading={retrying} onClick={onRetry}>
            Try again
          </Button>
        }
      >
        {copy.detail}
      </EmptyState>
    </div>
  );
}

type BrowserChromePage = Pick<ReturnType<typeof useIframeWebview>, "back" | "forward" | "reload" | "stop" | "hardReload" | "designModeActive" | "setDesignMode"> & {
  state: Pick<ReturnType<typeof useIframeWebview>["state"], "currentUrl" | "canGoBack" | "canGoForward" | "isLoading" | "faviconDataUrl">;
};

interface BrowserChromeProps {
  webview: BrowserChromePage;
  /** The page is another computer's: its name stands in the address field, and what this Mac alone can do is left out. */
  elsewhere?: { name: string | null; reconnecting: boolean; annotates: boolean };
  displayUrl: string;
  onNavigate: (url: string) => void;
  electron: boolean;
  /** Any http(s) page can host Annotate (Design) mode. */
  designModeAvailable: boolean;
  /** Saved Annotate notes in this workspace; the button shows the count. */
  annotateNoteCount: number;
  /** Loopback pages also get Canvas. */
  localToolsEnabled: boolean;
  canvasMode: boolean;
  onToggleCanvasMode: () => void;
  floating: boolean;
  canFloat: boolean;
  onToggleFloat: () => void;
  deviceToolbar: boolean;
  /** Why the device toolbar can't show, or null when it can. */
  deviceToolbarUnavailable: string | null;
  onToggleDeviceToolbar: (next: boolean) => void;
  /** Why the page cannot open in its own window, or null when it can. */
  windowUnavailable: string | null;
  onOpenWindow: () => void;
  /** Why DevTools has nothing to inspect, or null when it does. */
  devToolsUnavailable: string | null;
  /** Inspects the tab's own iframe; never opens a preview window. */
  onOpenDevTools: () => void;
  /** The page's color scheme; undefined follows Zeros. */
  appearance: BrowserAppearance | undefined;
  onAppearanceChange: (appearance: BrowserAppearance | undefined) => void;
  /** Ask before clearing the shared session's cookies or cache. */
  onRequestClear: (kind: BrowserClearDataKind) => void;
  /** While the start page shows, the empty address field's ↑ ↓ ↵ drive its
   * server list (frame 02). */
  startPageNav?: React.MutableRefObject<BrowserStartPageNav | null>;
}

export function BrowserChrome({
  webview,
  elsewhere,
  displayUrl,
  onNavigate,
  electron,
  designModeAvailable,
  annotateNoteCount,
  localToolsEnabled,
  canvasMode,
  onToggleCanvasMode,
  floating,
  canFloat,
  onToggleFloat,
  deviceToolbar,
  deviceToolbarUnavailable,
  onToggleDeviceToolbar,
  windowUnavailable,
  onOpenWindow,
  devToolsUnavailable,
  onOpenDevTools,
  appearance,
  onAppearanceChange,
  onRequestClear,
  startPageNav,
}: BrowserChromeProps) {
  const {
    state,
    back,
    forward,
    reload,
    stop,
    hardReload,
    designModeActive,
    setDesignMode,
  } = webview;
  const inputRef = useRef<HTMLInputElement>(null);
  const feedback = useBrowserTabFeedback();
  const [address, setAddress] = useState(() => displayUrl);
  const [focused, setFocused] = useState(false);
  const addressAtRest =
    !focused && address === displayUrl ? browserAddressParts(address) : null;
  const needed = elsewhere ? browserAddressParts(displayUrl) : null;

  // Sync the address to the webview's canonical URL when the user isn't editing.
  // Without this guard, an internal navigation would yank the cursor
  // out mid-typing.
  useEffect(() => {
    if (!focused) setAddress(displayUrl);
  }, [displayUrl, focused]);

  const handleSubmit = useCallback(
    (e: React.FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      // ↵ in the empty field opens the start page's highlighted server.
      const openedServer = !address.trim() && startPageNav?.current?.openHighlighted() === true;
      if (!openedServer) {
        const url = resolveBrowserAddressInput(address);
        if (!url) {
          feedback.error("Enter a web address or search");
          return;
        }
        setAddress(url);
        if (url === displayUrl && state.currentUrl !== displayUrl) reload();
        else onNavigate(url);
      }
      inputRef.current?.blur();
    },
    [address, displayUrl, feedback, onNavigate, reload, startPageNav, state.currentUrl],
  );

  const field = (
    <>
      <input
        ref={inputRef}
        type="text"
        value={address}
        onChange={(e) => setAddress(e.target.value)}
        onFocus={(e) => {
          setFocused(true);
          e.currentTarget.select();
        }}
        onBlur={() => {
          setFocused(false);
        }}
        onKeyDown={(e) => {
          // ↑ ↓ move the start page's highlighted server (frame 02).
          if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
          if (address.trim() || e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return;
          if (startPageNav?.current?.move(e.key === "ArrowDown" ? 1 : -1)) e.preventDefault();
        }}
        placeholder={electron ? "Search or enter URL" : "Mac app only"}
        disabled={!electron}
        spellCheck={false}
        autoCorrect="off"
        autoCapitalize="off"
        aria-label="Browser URL"
        className={cn(
          "text-fg1 placeholder:text-fg3 w-full min-w-0 border-0 bg-transparent p-0 text-xs leading-4.5 outline-none disabled:cursor-not-allowed",
          addressAtRest && "text-transparent",
        )}
      />
      {addressAtRest && <BrowserAddressAtRest parts={addressAtRest} />}
    </>
  );

  return (
    <PanelHeader size="window" className="px-1.5">
      <Tooltip label="Back">
        <IconButton
          size="standard"
          disabled={!state.canGoBack}
          onClick={back}
          label="Back"
        >
          <ChevronLeft size={14} />
        </IconButton>
      </Tooltip>
      <Tooltip label="Forward">
        <IconButton
          size="standard"
          disabled={!state.canGoForward}
          onClick={forward}
          label="Forward"
        >
          <ChevronRight size={14} />
        </IconButton>
      </Tooltip>
      {/* Stop takes Reload's place while the page loads; the tab pill shows
          the spinner, so the toolbar has no progress of its own. */}
      {state.isLoading && electron ? (
        <Tooltip label="Stop">
          <IconButton size="standard" onClick={stop} label="Stop">
            <X size={14} />
          </IconButton>
        </Tooltip>
      ) : (
        <Tooltip label="Reload">
          <IconButton size="standard" onClick={reload} label="Reload">
            <RotateCw size={14} />
          </IconButton>
        </Tooltip>
      )}

      {/* URL omnibox — accepts canonical or scheme-less http(s) addresses. */}
      <form onSubmit={handleSubmit} className="min-w-0 flex-1">
        <div
          className={[
            "bg-bg2 flex h-7 w-full items-center rounded-md border border-transparent px-2 transition-colors",
            electron ? "focus-within:border-accent" : "opacity-60",
          ].join(" ")}
          onMouseDown={(e) => {
            // Clicking anywhere in the bar routes focus to the address.
            if (e.target !== inputRef.current) {
              e.preventDefault();
              inputRef.current?.focus();
            }
          }}
        >
          {state.faviconDataUrl ? (
            <img
              src={state.faviconDataUrl}
              alt=""
              className="mr-1.5 size-3.5 shrink-0 rounded-[2px]"
            />
          ) : (
            <Globe
              className="text-fg3 mr-1.5 size-3.5 shrink-0"
              aria-hidden="true"
            />
          )}
          {elsewhere ? (
            // The port and the start of the path come first. A name that doesn't fit beside them
            // goes to a second line, which isn't seen. That it reconnects always is.
            <span className={cn("-mr-1 flex h-5 min-w-0 flex-1 overflow-hidden", !elsewhere.reconnecting && "flex-wrap")}>
              <span className="relative h-5 min-w-0 grow">
                <span
                  aria-hidden="true"
                  className="invisible flex min-w-24 text-xs whitespace-nowrap"
                >
                  <span className="shrink-0">{needed?.host}</span>
                  <span className="max-w-16 truncate">{needed?.path}</span>
                </span>
                <span className="absolute inset-0 flex items-center">
                  <span className="relative flex min-w-0 flex-1">{field}</span>
                </span>
              </span>
              {elsewhere.name ? (
                <span className={cn("flex pl-2", elsewhere.reconnecting ? "max-w-full shrink-0" : "max-w-max min-w-0 grow-999 basis-12")}>
                  <span
                    role="status"
                    data-browser-computer=""
                    className={cn(
                      "bg-selected-bg max-w-40 min-w-0 truncate rounded-sm px-1.5 text-3xxs leading-5",
                      elsewhere.reconnecting ? "text-yellow-text" : "text-fg3",
                    )}
                  >
                    {elsewhere.reconnecting ? "Reconnecting" : elsewhere.name}
                  </span>
                </span>
              ) : null}
            </span>
          ) : (
            <span className="relative flex min-w-0 flex-1">{field}</span>
          )}
        </div>
      </form>

      {/* Both toggles stay in place (disabled) while the page floats, so the float
          button does not shift. */}
      {/* Annotate (Design mode outside Canvas): unavailable without a web page,
          with the reason as its tooltip. */}
      {elsewhere?.annotates === false ? null : (
        <AnnotateToggleButton
          active={designModeActive}
          available={designModeAvailable}
          disabled={!electron || floating}
          noteCount={annotateNoteCount}
          onToggle={() => setDesignMode(!designModeActive)}
        />
      )}
      {localToolsEnabled && (
        <Tooltip label="Canvas mode" shortcut={"⌘\\"}>
          <IconButton
            size="standard"
            className="focus-visible:border-transparent focus-visible:ring-0"
            onClick={onToggleCanvasMode}
            disabled={floating}
            aria-pressed={canvasMode}
            label="Toggle Canvas Mode"
          >
            <Palette size={14} />
          </IconButton>
        </Tooltip>
      )}
      <Tooltip label={floating ? "Stop floating" : "Float preview"}>
        <IconButton
          size="standard"
          onClick={onToggleFloat}
          disabled={!canFloat}
          aria-pressed={floating}
          label="Float preview over chat"
        >
          <PictureInPicture2 size={14} />
        </IconButton>
      </Tooltip>

      {/* The whole menu needs the Mac app, so outside it the trigger is
          disabled instead of every row. Unavailable rows stay in place, dimmed,
          and give their reason only as a tooltip. */}
      <DropdownMenu>
        <Tooltip label="More">
          <DropdownMenuTrigger asChild>
            <IconButton
              size="standard"
              disabled={!electron}
              label="More browser actions"
            >
              <MoreHorizontal size={14} />
            </IconButton>
          </DropdownMenuTrigger>
        </Tooltip>
        <DropdownMenuContent align="end" className="min-w-[220px]">
          <DropdownMenuItem onClick={reload}>
            <RotateCw aria-hidden="true" />
            Reload
          </DropdownMenuItem>
          {/* Clears the cache every Browser tab shares, then reloads this
              tab: a frame can't bypass the cache on its own. */}
          <DropdownMenuItem onClick={hardReload}>
            <RotateCwSquare aria-hidden="true" />
            Hard reload
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            onClick={onOpenDevTools}
            disabledReason={devToolsUnavailable}
          >
            <Code aria-hidden="true" />
            Open DevTools
          </DropdownMenuItem>
          <DropdownMenuItem
            onClick={onOpenWindow}
            disabledReason={windowUnavailable}
          >
            <AppWindow aria-hidden="true" />
            Open in a separate window
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          {/* A toggle among icon rows: its icon keeps the icon column and the
              check sits at the end, the row's one thing on the right. */}
          <DropdownMenuItem
            role="menuitemcheckbox"
            aria-checked={deviceToolbar}
            disabledReason={deviceToolbarUnavailable}
            onSelect={() => onToggleDeviceToolbar(!deviceToolbar)}
          >
            <Smartphone aria-hidden="true" />
            <span className="flex-1">Device toolbar</span>
            {deviceToolbar ? <Check className="text-fg1" aria-hidden="true" /> : null}
          </DropdownMenuItem>
          <BrowserAppearanceMenu
            appearance={appearance}
            onAppearanceChange={onAppearanceChange}
          />
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => onRequestClear("cookies")} disabledReason={elsewhere ? BROWSER_WINDOW_PREVIEW_UNSUPPORTED : null}>
            <Cookie aria-hidden="true" />
            Clear cookies…
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => onRequestClear("cache")} disabledReason={elsewhere ? BROWSER_WINDOW_PREVIEW_UNSUPPORTED : null}>
            <Database aria-hidden="true" />
            Clear cache…
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </PanelHeader>
  );
}

interface ElementChipProps {
  elements: SelectedElement[];
  onSubmit: (text: string) => void;
  onDismiss: () => void;
  onRemoveAt: (index: number) => void;
  forkEnabled?: boolean;
  forkPending?: boolean;
  onFork?: () => void;
}

interface CanvasPresetRailProps {
  width: number;
  onApplyWidth: (width: number) => void;
}

/** Viewport preset rail on the frame's right edge. It sits inside the frame
 *  wrapper, so it pans and zooms with the frame. A preset within ±20px of the
 *  width is active. */
function CanvasPresetRail({ width, onApplyWidth }: CanvasPresetRailProps) {
  return (
    <div
      className="pointer-events-none absolute top-1/2 z-20 ml-6 flex -translate-y-1/2 flex-col items-end gap-1"
      style={{ left: "100%" }}
    >
      <div className="border-border1 bg-bg2 text-fg2 pointer-events-auto rounded-sm border px-2.5 py-0.5 text-xs font-medium tabular-nums shadow-[var(--shadow-dropdown)]">
        {width}px
      </div>
      {BROWSER_VIEWPORT_PRESETS.map((p) => {
        const active = Math.abs(width - p.width) < 20;
        return (
          <Tooltip key={p.label} label={`${p.label} (${p.width}px)`}>
            <button
              type="button"
              onClick={() => onApplyWidth(p.width)}
              className={[
                "pointer-events-auto rounded-sm px-2.5 py-1 text-xs font-medium transition-colors",
                active
                  ? "bg-bg2-hover text-fg1"
                  : "text-fg2 hover:bg-bg1-hover hover:text-fg1",
              ].join(" ")}
            >
              {p.label}
            </button>
          </Tooltip>
        );
      })}
    </div>
  );
}

interface CanvasHeightIndicatorProps {
  height: number;
  isResizing: boolean;
  onReset: () => void;
}

/** Below-iframe pill showing the current height and a Reset
 *  button when it's not the default. Fades in during a drag so
 *  the user has live feedback even while at the default. */
function CanvasHeightIndicator({
  height,
  isResizing,
  onReset,
}: CanvasHeightIndicatorProps) {
  const isDefault = height === BROWSER_DEFAULT_HEIGHT;
  const visible = isResizing || !isDefault;
  return (
    <div
      className="absolute top-full left-1/2 z-10 mt-3 flex -translate-x-1/2 items-center gap-2 transition-opacity duration-base"
      style={{
        opacity: visible ? 1 : 0,
        pointerEvents: visible ? "auto" : "none",
      }}
    >
      {!isDefault && (
        <Tooltip label="Reset height">
          <button
            type="button"
            onClick={onReset}
            className="bg-fg1 text-primary-button-fg hover:bg-fg1/90 rounded-sm px-2.5 py-1 text-xs font-medium shadow-[var(--shadow-dropdown)]"
          >
            Reset ({BROWSER_DEFAULT_HEIGHT}px)
          </button>
        </Tooltip>
      )}
      <div className="border-border1 bg-bg2 text-fg2 rounded-sm border px-2.5 py-0.5 text-xs font-medium tabular-nums shadow-[var(--shadow-dropdown)]">
        {height}px
      </div>
    </div>
  );
}

// Approximate chip size, for clamping it inside the viewport near a window edge.
const CHIP_WIDTH = 340;
const CHIP_HEIGHT_BASE = 76; // base row (tags) + (input row when expanded)
const CHIP_GAP = 12;

/** Popover anchored to the most recently clicked element. Picker coordinates
 *  are iframe-local CSS px, already in this container's space because the iframe
 *  sits at inset:0. Flips at the right and bottom edges. Submitting stages every
 *  selected element in the active chat's composer (a screenshot pill each plus a
 *  details .txt pill); it never sends. */
function ElementChip({
  elements,
  onSubmit,
  onDismiss,
  onRemoveAt,
  forkEnabled = false,
  forkPending = false,
  onFork,
}: ElementChipProps) {
  const [text, setText] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  // Anchor to the LAST element clicked (most recent intent).
  const anchor = elements[elements.length - 1];

  // rAF: plain autoFocus or a synchronous focus() in an effect races layout and
  // intermittently misses.
  useEffect(() => {
    const raf = requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => cancelAnimationFrame(raf);
  }, [anchor?.selector, anchor?.click.x, anchor?.click.y]);

  // Outside-click dismiss. Capture phase on document so we beat
  // the canvas pan handler. Use composedPath so slotted/shadow
  // targets still count as inside the chip.
  useEffect(() => {
    const onDocPointerDown = (e: PointerEvent) => {
      const chip = containerRef.current;
      if (!chip) return;
      const path = e.composedPath();
      if (path.includes(chip)) return;
      onDismiss();
    };
    const t = window.setTimeout(() => {
      document.addEventListener("pointerdown", onDocPointerDown, true);
    }, 0);
    return () => {
      window.clearTimeout(t);
      document.removeEventListener("pointerdown", onDocPointerDown, true);
    };
  }, [onDismiss]);

  const addKeys = useShortcutText("add-selection-to-chat");
  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onDismiss();
      return;
    }
    // ⌘L stages the selection in the active chat's composer, and so does Enter.
    const isEnter =
      e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing;
    if (isEnter || isShortcut(e.nativeEvent, "add-selection-to-chat")) {
      e.preventDefault();
      onSubmit(text);
    }
  };

  // Position the chip near the LAST clicked element. Edge-flip if
  // it would overflow right or bottom of the placeholder.
  const placeholder = containerRef.current?.parentElement;
  const placeW = placeholder?.clientWidth ?? 800;
  const placeH = placeholder?.clientHeight ?? 600;
  let left = (anchor?.click.x ?? 8) + CHIP_GAP;
  let top = (anchor?.click.y ?? 8) + CHIP_GAP;
  if (left + CHIP_WIDTH > placeW - 8) {
    left = Math.max(8, (anchor?.click.x ?? 8) - CHIP_WIDTH - CHIP_GAP);
  }
  if (top + CHIP_HEIGHT_BASE > placeH - 8) {
    top = Math.max(8, (anchor?.click.y ?? 8) - CHIP_HEIGHT_BASE - CHIP_GAP);
  }

  if (!anchor) return null;

  const anyShadow = elements.some((e) => e.hasShadowRoot);

  return (
    <div
      ref={containerRef}
      data-zeros-element-chip
      className="pointer-events-auto absolute z-dropdown"
      style={{ left, top, width: CHIP_WIDTH }}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="border-border1 bg-bg3 flex flex-col gap-1.5 rounded-lg border p-2 shadow-[var(--shadow-dropdown)]">
        <div className="flex flex-wrap items-center gap-1">
          {elements.map((el, i) => (
            <Tooltip key={`${el.selector}-${i}`} label={`${el.selector}`}>
              <span className="bg-bg3-hover text-fg1 inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-xs">
                {/* Mono only on the <tag> fallback, so component names read as text. */}
                {el.componentName ? (
                  <span className="font-medium">{el.componentName}</span>
                ) : (
                  <span>{`<${el.tag}>`}</span>
                )}
                <button
                  type="button"
                  onClick={() => onRemoveAt(i)}
                  className="text-fg2 hover:bg-bg4 hover:text-fg1 -mr-0.5 inline-flex size-3 items-center justify-center rounded-sm"
                  aria-label={`Remove ${el.componentName || el.tag}`}
                >
                  <X size={9} />
                </button>
              </span>
            </Tooltip>
          ))}
        </div>
        <div className="flex items-center gap-2">
          <input
            ref={inputRef}
            type="text"
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={
              elements.length === 1
                ? `Describe the change${addKeys ? ` or ${addKeys} to add to chat` : ""}`
                : `Describe (${elements.length} elements)${addKeys ? ` or ${addKeys}` : ""}`
            }
            spellCheck={false}
            autoFocus
            className="text-fg1 placeholder:text-fg3 min-w-0 flex-1 bg-transparent text-sm outline-none"
          />
          {onFork && (
            <Tooltip label={forkEnabled ? "Fork variant" : "Canvas mode only"}>
              <button
                type="button"
                aria-disabled={!forkEnabled || forkPending}
                onClick={() => {
                  if (!forkEnabled || forkPending) return;
                  onFork();
                }}
                className={`text-fg2 hover:bg-bg2-hover hover:text-fg1 inline-flex size-7 items-center justify-center rounded-sm ${
                  !forkEnabled || forkPending
                    ? "cursor-not-allowed opacity-40"
                    : ""
                }`}
                aria-label="Fork variant"
              >
                {forkPending ? (
                  <ZerosSpinner size={12} />
                ) : (
                  <GitFork size={12} />
                )}
              </button>
            </Tooltip>
          )}
          <button
            type="button"
            onClick={onDismiss}
            className="text-fg2 hover:bg-bg2-hover hover:text-fg1 inline-flex size-7 items-center justify-center rounded-sm"
            aria-label="Dismiss"
          >
            <X size={12} />
          </button>
        </div>
      </div>
      {anyShadow && (
        <p className="text-fg2 mt-1 ml-1 text-xs">
          {elements.length === 1
            ? "Inside shadow-DOM — selector may be brittle."
            : "One or more elements are inside shadow-DOM — selectors may be brittle."}
        </p>
      )}
    </div>
  );
}

/** Format an element capture for inline insertion into a composer
 *  draft (⌥+click flow). The chip's staged details file uses a richer
 *  multi-line block; this one targets a single compact paragraph
 *  the user can comfortably edit around. */
function formatElementForComposer(el: SelectedElement, tabUrl: string): string {
  const url = tabUrl || el.href;
  const styleSummary = el.styles
    ? Object.entries(el.styles)
        .filter(
          ([, v]) =>
            v && v !== "auto" && v !== "normal" && v !== "none" && v !== "0px",
        )
        .slice(0, 5)
        .map(([k, v]) => `${k}=${v}`)
        .join(", ")
    : "";
  // Lead with component name when known; fall back to bare tag.
  const ident = el.componentName
    ? `${el.componentName} <${el.tag}>`
    : `<${el.tag}>`;
  const head = `[${ident} ${el.selector}${url ? ` @ ${url}` : ""}]`;
  return styleSummary ? `${head} { ${styleSummary} }` : head;
}
