// The cards each kind of Browser tab adds to its stack, kept out of the tab
// components: why an agent's page closed, "Continue anyway" for a local
// certificate, HTTP sign-in for a preview frame, going offline, and the
// feedback that used to be window toasts.

import { useCallback, useEffect, useRef, useState } from "react";
import { Shield, Unplug } from "lucide-react";
import type { BrowserSessionState } from "@zeros/protocol/browser-tools";

import { nativeInvoke, nativeListen } from "../../platform/runtime";
import { useWorkspaceStore } from "../../state/store";
import { describeBrowserClose } from "./browser-notice-copy";
import {
  BROWSER_FEEDBACK_MS,
  dismissBrowserNotice,
  showBrowserNotice,
  useBrowserNotice,
  type BrowserNotice,
} from "./browser-notice-store";
import { useBrowserTabNoticeHost } from "./browser-frame-notices";
import { browserSessionClosedInBackground } from "./browser-session-routing";
import {
  browserNetErrorCode,
  describeBrowserLoadFailure,
  type BrowserLoadFailureCopy,
} from "./browser-load-failure";
import { browserSignInNoticeId, showBrowserSignInNotice } from "./browser-sign-in-card";

export const BROWSER_ACTION_FAILED_NOTICE = "action-failed";

/** Feedback and action errors that used to be window toasts. Outside a tab
 * frame (a test, a detached host) nothing shows. */
export function useBrowserTabFeedback(): {
  error: (title: string, description?: string) => void;
  done: (title: string, description?: string) => void;
} {
  const host = useBrowserTabNoticeHost();
  const error = useCallback(
    (title: string, description?: string) => {
      if (!host) return;
      showBrowserNotice(host, {
        id: BROWSER_ACTION_FAILED_NOTICE,
        tone: "error",
        title,
        description,
      });
    },
    [host],
  );
  const done = useCallback(
    (title: string, description?: string) => {
      if (!host) return;
      showBrowserNotice(host, {
        id: `done:${title}`,
        tone: "ok",
        title,
        description,
        autoDismissMs: BROWSER_FEEDBACK_MS,
      });
    },
    [host],
  );
  return { error, done };
}

/** The agent tab's load failure as its page-area state, from main's net
 * error name. Electron paints nothing for a failed load, so every error gets
 * a state. */
export function describeNativeBrowserLoadFailure(
  activity: Pick<BrowserSessionState, "url" | "loadError" | "loading"> | null,
): BrowserLoadFailureCopy | null {
  if (!activity?.loadError || activity.loading) return null;
  return describeBrowserLoadFailure(
    { url: activity.url, errorCode: browserNetErrorCode(activity.loadError) },
    { fallback: true },
  );
}

const LOCAL_CERTIFICATE_NOTICE = "local-certificate";
const CLOSED_NOTICE = "closed-in-background";
const OFFLINE_NOTICE = "offline";

function localCertificateNotice(
  failure: BrowserLoadFailureCopy | null,
  onContinue: () => void,
): BrowserNotice | null {
  if (failure?.kind !== "certificate" || !failure.localCertificate) return null;
  return {
    id: LOCAL_CERTIFICATE_NOTICE,
    tone: "warn",
    icon: Shield,
    title: `${failure.localCertificate.host} uses a certificate Zeros doesn’t trust`,
    description: "Common for local HTTPS dev servers.",
    actions: [{ label: "Continue anyway", onClick: onContinue }],
  };
}

/** Agent tab: why main closed its page (with Reopen or Reload), and
 * "Continue anyway" for a local HTTPS page. */
export function useNativeBrowserTabNotices(input: {
  activity: BrowserSessionState | null;
  conversationId: string | undefined;
  browserSessionId: string | undefined;
  loadFailure: BrowserLoadFailureCopy | null;
  /** Reopens the tab's last page as the person; null when it can't. */
  reopen: (() => void) | null;
}): { closedInBackground: boolean } {
  const host = useBrowserTabNoticeHost();
  const { activity, conversationId, browserSessionId, loadFailure, reopen } = input;
  const agent = useWorkspaceStore(
    (state) =>
      state.chats.find((chat) => chat.id === conversationId)?.agentName ?? "The agent",
  );
  const closedInBackground = Boolean(
    activity?.status === "closed" && browserSessionClosedInBackground(activity),
  );
  const close = closedInBackground
    ? describeBrowserClose(activity?.closeReason, agent)
    : null;
  useBrowserNotice(
    host,
    close
      ? {
          // One per closed page: a later close says it again.
          id: `${CLOSED_NOTICE}:${activity?.browserSessionId}`,
          tone: close.tone,
          title: close.title,
          description: close.description,
          icon: close.icon,
          actions: reopen ? [{ label: close.action, onClick: reopen }] : undefined,
        }
      : null,
  );
  const continueAnyway = useCallback(() => {
    if (!browserSessionId || !activity?.url) return;
    void nativeInvoke<boolean>("browser_session_continue_certificate", {
      browserSessionId,
      url: activity.url,
    }).catch(() => false);
  }, [activity?.url, browserSessionId]);
  useBrowserNotice(host, localCertificateNotice(loadFailure, continueAnyway));
  return { closedInBackground };
}

/** Preview tab: "Continue anyway" for a local HTTPS frame, and HTTP sign-in
 * for its site. Main cancels the frame's sign-in and reports the origin; the
 * card shows in each mounted tab on that origin. */
export function useIframeBrowserTabNotices(input: {
  active: boolean;
  electron: boolean;
  pageUrl: string;
  loadFailure: BrowserLoadFailureCopy | null;
  failedUrl: string | null;
  reload: () => void;
}): void {
  const host = useBrowserTabNoticeHost();
  const { active, electron, pageUrl, loadFailure, failedUrl, reload } = input;
  const continueAnyway = useCallback(() => {
    if (!failedUrl) return;
    void nativeInvoke<boolean>("browser:frame-continue-certificate", {
      url: failedUrl,
    })
      .then((allowed) => {
        if (allowed === true) reload();
      })
      .catch(() => undefined);
  }, [failedUrl, reload]);
  useBrowserNotice(host, localCertificateNotice(loadFailure, continueAnyway));

  let origin: string | null = null;
  try {
    const parsed = new URL(pageUrl);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      origin = parsed.origin;
    }
  } catch {
    origin = null;
  }
  useEffect(() => {
    if (!host || !origin || !electron || !active) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void nativeListen<{ origin?: unknown }>("browser-frame-sign-in", (payload) => {
      if (payload?.origin !== origin) return;
      showBrowserSignInNotice(host, origin, (username, password) =>
        nativeInvoke<boolean>("browser:frame-sign-in", {
          origin,
          username,
          password,
        }).then((accepted) => {
          if (accepted !== true) return false;
          reload();
          return true;
        }),
      );
    }).then((dispose) => {
      if (disposed) dispose();
      else unlisten = dispose;
    });
    return () => {
      disposed = true;
      unlisten?.();
      dismissBrowserNotice(host, browserSignInNoticeId(origin));
    };
  }, [active, electron, host, origin, reload]);
}

/** The same two for a page of another computer, whose own answer says which site asks. */
export function useRemoteBrowserTabNotices(input: {
  loadFailure: BrowserLoadFailureCopy | null;
  /** The site that wants a name and a password. */
  asks: string | null;
  signIn: (origin: string, username: string, password: string) => Promise<boolean>;
  trust: () => void;
}): void {
  const host = useBrowserTabNoticeHost();
  const { loadFailure, asks, signIn, trust } = input;
  useBrowserNotice(host, localCertificateNotice(loadFailure, trust));
  useEffect(() => {
    if (!host || !asks) return;
    showBrowserSignInNotice(host, asks, (username, password) => signIn(asks, username, password));
    return () => dismissBrowserNotice(host, browserSignInNoticeId(asks));
  }, [asks, host, signIn]);
}

/** Going offline over a loaded page says so; a load that failed offline
 * reloads when the Mac is back. */
export function useBrowserOfflineNotice(input: {
  active: boolean;
  /** A remote page is showing (local servers work offline). */
  remotePage: boolean;
  failedOffline: boolean;
  retry: () => void;
}): void {
  const host = useBrowserTabNoticeHost();
  const { active, remotePage, failedOffline, retry } = input;
  const [online, setOnline] = useState(() =>
    typeof navigator === "undefined" ? true : navigator.onLine !== false,
  );
  useEffect(() => {
    const update = () => setOnline(navigator.onLine !== false);
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    return () => {
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
    };
  }, []);
  // Only the move back online retries, once, in the tab on screen.
  const latest = useRef({ active, failedOffline, retry });
  useEffect(() => {
    latest.current = { active, failedOffline, retry };
  });
  const wasOnline = useRef(online);
  useEffect(() => {
    const back = online && !wasOnline.current;
    wasOnline.current = online;
    const current = latest.current;
    if (back && current.active && current.failedOffline) current.retry();
  }, [online]);
  useBrowserNotice(
    host,
    !online && remotePage && !failedOffline
      ? {
          id: OFFLINE_NOTICE,
          tone: "error",
          icon: Unplug,
          title: "You’re offline",
          description: "Links on this page won’t load until you’re back.",
        }
      : null,
  );
}
