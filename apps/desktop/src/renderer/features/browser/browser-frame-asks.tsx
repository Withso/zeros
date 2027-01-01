// A preview tab's cards for what its page asked of the Mac: camera and
// microphone (Deny / Allow; main holds the page's request until then),
// location and notifications (blocked, said once), a popup (Open in a new
// tab), a crashed page (Reload) and unsaved changes (Leave / Stay). Main
// names the Browser frames each event is for (ipc/iframe-frame-asks.ts,
// ipc/iframe-leave-asks.ts); a tab shows it only for its own frame.

import { useCallback, useEffect, useRef, useState } from "react";
import { AppWindow, Bell, Camera, MapPin, Mic } from "lucide-react";

import { nativeInvoke, nativeListen } from "../../platform/runtime";
import { previewUnavailable, workspacePreviewAvailable } from "../../platform/cloud-workspace-access";
import { defaultScopeFor } from "../../shell/workbench/tab-model";
import { planServerPreviewOpen } from "../../shell/workbench/tabs/browser-start-page";
import { useWorkspaceStore } from "../../state/store";
import {
  BROWSER_FRAME_CRASH_COPY,
  BROWSER_FRAME_LEAVE_COPY,
  describeBrowserPopup,
  describeFramePermissionAsk,
  describeFramePermissionBlocked,
  type BrowserFrameBlockedKind,
  type BrowserFrameMediaKind,
} from "./browser-notice-copy";
import {
  dismissBrowserNotice,
  dismissBrowserNotices,
  showBrowserNotice,
  useBrowserNotice,
} from "./browser-notice-store";
import { useBrowserTabNoticeHost } from "./browser-frame-notices";
import { BROWSER_ACTION_FAILED_NOTICE } from "./browser-tab-notices";

const MAX_FRAME_NAMES = 64;
const MAX_TEXT = 2_048;

function boundedString(value: unknown, max = MAX_TEXT): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}

function frameNamesOf(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > MAX_FRAME_NAMES) return null;
  return value.every((name) => boundedString(name, 320)) ? (value as string[]) : null;
}

function httpOriginOf(value: unknown): string | null {
  if (!boundedString(value)) return null;
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && url.origin === value
      ? value
      : null;
  } catch {
    return null;
  }
}

function httpUrlOf(value: unknown): string | null {
  if (!boundedString(value)) return null;
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password
      ? url.href
      : null;
  } catch {
    return null;
  }
}

const MEDIA_ORDER: readonly BrowserFrameMediaKind[] = ["camera", "microphone"];
const BLOCKED_KINDS: readonly BrowserFrameBlockedKind[] = [
  "camera",
  "microphone",
  "location",
  "notifications",
];

function kindsOf<K extends string>(value: unknown, allowed: readonly K[]): K[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > allowed.length) return null;
  if (!value.every((kind) => allowed.includes(kind as K))) return null;
  return allowed.filter((kind) => value.includes(kind));
}

export interface BrowserFramePermissionAsk {
  id: string;
  origin: string;
  kinds: BrowserFrameMediaKind[];
  frameNames: string[];
}

export function parseFramePermissionAsk(payload: unknown): BrowserFramePermissionAsk | null {
  if (!payload || typeof payload !== "object") return null;
  const value = payload as Record<string, unknown>;
  const origin = httpOriginOf(value.origin);
  const kinds = kindsOf(value.kinds, MEDIA_ORDER);
  const frameNames = frameNamesOf(value.frameNames);
  if (!boundedString(value.id, 128) || !origin || !kinds || !frameNames) return null;
  return { id: value.id, origin, kinds, frameNames };
}

export interface BrowserFramePermissionBlocked {
  origin: string;
  kinds: BrowserFrameBlockedKind[];
  reason: "system" | "page";
  frameNames: string[];
}

export function parseFramePermissionBlocked(
  payload: unknown,
): BrowserFramePermissionBlocked | null {
  if (!payload || typeof payload !== "object") return null;
  const value = payload as Record<string, unknown>;
  const origin = httpOriginOf(value.origin);
  const kinds = kindsOf(value.kinds, BLOCKED_KINDS);
  const frameNames = frameNamesOf(value.frameNames);
  if (!origin || !kinds || !frameNames) return null;
  if (value.reason !== "system" && value.reason !== "page") return null;
  return { origin, kinds, reason: value.reason, frameNames };
}

export function parseFramePopup(payload: unknown): { url: string; frameNames: string[] } | null {
  if (!payload || typeof payload !== "object") return null;
  const value = payload as Record<string, unknown>;
  const url = httpUrlOf(value.url);
  const frameNames = frameNamesOf(value.frameNames);
  return url && frameNames ? { url, frameNames } : null;
}

/** The Permissions Policy a preview iframe declares. Only a web page gets
 * camera, microphone and location: main still asks the person (or blocks
 * location), but without the policy Chromium refuses before anyone hears of
 * it. `*` follows the page as it navigates inside the frame. */
export function browserFramePermissionPolicy(src: string): string {
  let web = false;
  try {
    const protocol = new URL(src).protocol;
    web = protocol === "http:" || protocol === "https:";
  } catch {
    web = false;
  }
  return web
    ? "clipboard-write; fullscreen; camera *; microphone *; geolocation *"
    : "clipboard-write; fullscreen";
}

export function browserFramePermissionNoticeId(origin: string): string {
  return `frame-permission:${origin}`;
}

const CRASH_NOTICE = "frame-crashed";

function listen<T>(
  event: string,
  handler: (payload: T) => void,
): () => void {
  let disposed = false;
  let unlisten: (() => void) | undefined;
  void nativeListen<T>(event, handler).then((dispose) => {
    if (disposed) dispose();
    else unlisten = dispose;
  });
  return () => {
    disposed = true;
    unlisten?.();
  };
}

const answerFramePermission = (answer: { id: string; allow: boolean; kinds: readonly BrowserFrameMediaKind[] }) =>
  nativeInvoke<boolean>("browser:frame-permission-answer", { ...answer });

/** Opens a popup's address in a preview tab of `scope`, reusing one already
 * showing it. Nothing opens where Browser is unavailable (cloud). */
function openPopupInPreviewTab(scope: string, url: string): boolean {
  if (!workspacePreviewAvailable(scope)) return false;
  const state = useWorkspaceStore.getState();
  const current = state.workbenchByScope[scope] ?? defaultScopeFor(scope);
  const action = planServerPreviewOpen(current.tabs, url);
  if (!action) return false;
  state.dispatch({ ...action, scope });
  return true;
}

/** Preview tab: the page's camera, microphone, location and notification
 * asks, popups and crash, as bottom cards. Electron only. */
export function useIframeFrameAsks(input: {
  electron: boolean;
  frameName: string;
  /** The tab's workbench scope; popups open their tab there. */
  scope: string | undefined;
  pageUrl: string;
  reload: () => void;
  /** Hands main the answer about camera and microphone. */
  answer?: (ask: { id: string; allow: boolean; kinds: readonly BrowserFrameMediaKind[] }) => Promise<unknown>;
}): void {
  const host = useBrowserTabNoticeHost();
  const { electron, frameName, scope, pageUrl, reload, answer: tell = answerFramePermission } = input;
  const latest = useRef({ scope, pageUrl, tell });
  useEffect(() => {
    latest.current = { scope, pageUrl, tell };
  });

  useEffect(() => {
    if (!host || !electron) return;
    // The card id is per site, so the ask each site's card shows now: a late
    // reply or settle for an older ask must not close a newer ask's card.
    const showing = new Map<string, string>();
    const dismissAsk = (askId: string, origin: string) => {
      if (showing.get(origin) !== askId) return;
      showing.delete(origin);
      dismissBrowserNotice(host, browserFramePermissionNoticeId(origin));
    };
    const answer = (ask: BrowserFramePermissionAsk, allow: boolean) => {
      if (allow) show(ask, true);
      void latest.current.tell({ id: ask.id, allow, kinds: ask.kinds })
        .catch(() => false)
        // Main settles the ask (and every tab's card) itself; an ask that was
        // already gone leaves nothing to answer here either.
        .finally(() => dismissAsk(ask.id, ask.origin));
    };
    const show = (ask: BrowserFramePermissionAsk, answering = false) => {
      showing.set(ask.origin, ask.id);
      const copy = describeFramePermissionAsk(ask.origin, ask.kinds);
      showBrowserNotice(host, {
        id: browserFramePermissionNoticeId(ask.origin),
        ...copy,
        icon: ask.kinds.includes("camera") ? Camera : Mic,
        actions: [
          { label: "Deny", disabled: answering, onClick: () => answer(ask, false) },
          {
            label: "Allow",
            variant: "primary",
            loading: answering,
            onClick: () => answer(ask, true),
          },
        ],
        // Closing the card is a Deny: the page's request never waits on a
        // card nobody can see.
        closable: !answering,
        onClose: () => answer(ask, false),
      });
    };
    const shownAsks = new Map<string, string>();
    const disposers = [
      listen<unknown>("browser-frame-permission", (payload) => {
        const ask = parseFramePermissionAsk(payload);
        if (!ask) return;
        if (ask.frameNames.includes(frameName)) {
          shownAsks.set(ask.id, ask.origin);
          show(ask);
        } else if (shownAsks.has(ask.id)) {
          shownAsks.delete(ask.id);
          dismissAsk(ask.id, ask.origin);
        }
      }),
      listen<{ id?: unknown }>("browser-frame-permission-settled", (payload) => {
        const origin = typeof payload?.id === "string" ? shownAsks.get(payload.id) : undefined;
        if (origin === undefined) return;
        shownAsks.delete(payload.id as string);
        dismissAsk(payload.id as string, origin);
      }),
      listen<unknown>("browser-frame-permission-blocked", (payload) => {
        const blocked = parseFramePermissionBlocked(payload);
        if (!blocked?.frameNames.includes(frameName)) return;
        const copy = describeFramePermissionBlocked(blocked.origin, blocked.kinds, blocked.reason);
        const icon = blocked.kinds.includes("location")
          ? MapPin
          : blocked.kinds.includes("notifications")
            ? Bell
            : blocked.kinds.includes("camera")
              ? Camera
              : Mic;
        if (blocked.reason === "system") {
          showing.delete(blocked.origin);
          dismissBrowserNotice(host, browserFramePermissionNoticeId(blocked.origin));
        }
        showBrowserNotice(host, {
          id: `frame-blocked:${blocked.reason}:${blocked.origin}:${blocked.kinds.join(",")}`,
          ...copy,
          icon,
        });
      }),
      listen<{ frameName?: unknown }>("browser-frame-elsewhere", (payload) => {
        const title = previewUnavailable(latest.current.scope ?? "");
        if (payload?.frameName === frameName && title) showBrowserNotice(host, { id: BROWSER_ACTION_FAILED_NOTICE, tone: "error", title });
      }),
      listen<unknown>("browser-frame-popup", (payload) => {
        const popup = parseFramePopup(payload);
        if (!popup?.frameNames.includes(frameName)) return;
        const id = `frame-popup:${popup.url}`;
        const target = latest.current.scope;
        const canOpen = target !== undefined && workspacePreviewAvailable(target);
        showBrowserNotice(host, {
          id,
          ...describeBrowserPopup(latest.current.pageUrl, popup.url),
          icon: AppWindow,
          actions: canOpen
            ? [
                {
                  label: "Open in a new tab",
                  onClick: () => {
                    if (openPopupInPreviewTab(target, popup.url)) dismissBrowserNotice(host, id);
                  },
                },
              ]
            : undefined,
        });
      }),
    ];
    return () => {
      for (const dispose of disposers) dispose();
      // An unmounted tab's frame is gone, and main denies its asks.
      dismissBrowserNotices(
        host,
        (id) => id.startsWith("frame-permission:") || id.startsWith("frame-blocked:") ||
          id.startsWith("frame-popup:"),
      );
    };
  }, [electron, frameName, host]);

  // The crash card lasts until the page loads again: Reload, or the person
  // going somewhere else from the address bar.
  const [crash, setCrash] = useState<{ url: string; count: number } | null>(null);
  const crashes = useRef(0);
  useEffect(() => {
    if (!electron) return;
    return listen<{ frameName?: unknown }>("browser-frame-crashed", (payload) => {
      if (payload?.frameName !== frameName) return;
      crashes.current += 1;
      setCrash({ url: latest.current.pageUrl, count: crashes.current });
    });
  }, [electron, frameName]);
  const reloadCrashed = useCallback(() => {
    setCrash(null);
    reload();
  }, [reload]);
  useBrowserNotice(
    host,
    crash !== null && crash.url === pageUrl
      ? {
          // A new crash shows again even after the last card was closed.
          id: `${CRASH_NOTICE}:${crash.count}`,
          tone: BROWSER_FRAME_CRASH_COPY.tone,
          title: BROWSER_FRAME_CRASH_COPY.title,
          description: BROWSER_FRAME_CRASH_COPY.description,
          actions: [{ label: BROWSER_FRAME_CRASH_COPY.action, onClick: reloadCrashed }],
        }
      : null,
  );
}

/** Preview tab: its page may have unsaved changes and held back an action. The
 * question stays until it is answered or the page goes. */
export function useBrowserLeaveAsk(asking: boolean, leave: () => void, stay: () => void): void {
  useBrowserNotice(
    useBrowserTabNoticeHost(),
    asking
      ? {
          id: "frame-leave",
          tone: BROWSER_FRAME_LEAVE_COPY.tone,
          title: BROWSER_FRAME_LEAVE_COPY.title,
          closable: false,
          actions: [
            { label: BROWSER_FRAME_LEAVE_COPY.leave, onClick: leave },
            { label: BROWSER_FRAME_LEAVE_COPY.stay, variant: "primary", onClick: stay },
          ],
        }
      : null,
  );
}
