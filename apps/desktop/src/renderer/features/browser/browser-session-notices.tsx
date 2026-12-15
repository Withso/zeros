// Routes what an agent's page did (downloads, popups, dialogs, sign-in,
// approval timeouts) into its conversation's notices, so the agent tab shows
// them as bottom cards even if it wasn't mounted when they happened.

import { useEffect } from "react";
import { AppWindow, Clock, Download, MessageSquare } from "lucide-react";
import {
  parseBrowserSessionNoticeEvent,
  type BrowserSessionNoticeEvent,
} from "@zeros/protocol/browser-tools";

import { nativeInvoke, nativeListen } from "../../platform/runtime";
import { defaultScopeFor } from "../../shell/workbench/tab-model";
import { useWorkspaceStore } from "../../state/store";
import { workbenchScopeForFolder } from "../../state/workspace-store";
import { openSession } from "../../state/open-session";
import { planServerPreviewOpen } from "../../shell/workbench/tabs/browser-start-page";
import { currentBrowserSessionActivity } from "./browser-session-activity-store";
import { describeBrowserSessionNotice } from "./browser-notice-copy";
import {
  browserNoticeConversationHost,
  browserNotices,
  dismissBrowserNotice,
  showBrowserNotice,
  type BrowserNotice,
} from "./browser-notice-store";
import { showBrowserSignInNotice } from "./browser-sign-in-card";

function agentNameFor(conversationId: string): string {
  return (
    useWorkspaceStore
      .getState()
      .chats.find((chat) => chat.id === conversationId)?.agentName ?? "The agent"
  );
}

/** Opens a popup's address in a preview tab of the chat's workspace: the
 * person's own session, never the agent's. */
function openInPreviewTab(conversationId: string, url: string): boolean {
  const state = useWorkspaceStore.getState();
  const chat = state.chats.find((candidate) => candidate.id === conversationId);
  if (!chat) return false;
  const scope = workbenchScopeForFolder(chat.folder || null);
  const current = state.workbenchByScope[scope] ?? defaultScopeFor(scope);
  const action = planServerPreviewOpen(current.tabs, url);
  if (!action) return false;
  state.dispatch({ ...action, scope });
  return true;
}

/** Downloads whose progress card the person closed: later progress stays
 * quiet, the result still shows. Bounded, oldest first out. */
const closedDownloadProgress = new Set<string>();
const MAX_CLOSED_DOWNLOADS = 64;

function closeDownloadProgress(downloadId: string): void {
  closedDownloadProgress.delete(downloadId);
  closedDownloadProgress.add(downloadId);
  while (closedDownloadProgress.size > MAX_CLOSED_DOWNLOADS) {
    const oldest = closedDownloadProgress.values().next().value as string | undefined;
    if (oldest === undefined) break;
    closedDownloadProgress.delete(oldest);
  }
}

const APPROVALS_DENIED_NOTICE = "approvals-denied";
/** Requests counted by each conversation's "Denied N" card while it shows. */
const deniedCounts = new Map<string, number>();
const MAX_DENIED_COUNTS = 64;

export function presentBrowserSessionNotice(event: BrowserSessionNoticeEvent): void {
  const { notice, conversationId, browserSessionId } = event;
  const host = browserNoticeConversationHost(conversationId);
  const agent = agentNameFor(conversationId);
  if (notice.kind === "download" && notice.state !== "progress") {
    closedDownloadProgress.delete(notice.downloadId);
    if (notice.state === "cancelled") {
      // Stop or a closed page ended it on purpose: its progress card goes.
      dismissBrowserNotice(host, `download:${notice.downloadId}`);
      return;
    }
  } else if (
    notice.kind === "download" &&
    closedDownloadProgress.has(notice.downloadId)
  ) {
    return;
  }
  if (notice.kind === "sign-in") {
    showBrowserSignInNotice(host, notice.origin, (username, password) =>
      nativeInvoke<boolean>("browser_session_sign_in", {
        browserSessionId,
        origin: notice.origin,
        username,
        password,
      }).then((accepted) => accepted === true),
    );
    return;
  }
  // One card counts every request denied while it shows; once it's gone the
  // count starts again.
  const deniedCount =
    notice.kind === "approvals-denied"
      ? (browserNotices(host).some((shown) => shown.id === APPROVALS_DENIED_NOTICE)
          ? (deniedCounts.get(host) ?? 0)
          : 0) + 1
      : undefined;
  const copy = describeBrowserSessionNotice(notice, {
    agent,
    pageUrl: currentBrowserSessionActivity(browserSessionId)?.url ?? "",
    deniedCount,
  });
  if (!copy) return;
  let shown: BrowserNotice;
  switch (notice.kind) {
    case "download": {
      const id = `download:${notice.downloadId}`;
      shown = {
        id,
        ...copy,
        icon: notice.state === "failed" ? undefined : Download,
        onClose:
          notice.state === "progress"
            ? () => closeDownloadProgress(notice.downloadId)
            : undefined,
        actions:
          notice.state === "done"
            ? [
                {
                  label: "Show in Finder",
                  onClick: () =>
                    void nativeInvoke("browser_session_reveal_download", {
                      downloadId: notice.downloadId,
                    }).catch(() => undefined),
                },
              ]
            : undefined,
      };
      break;
    }
    case "popup": {
      const id = `popup:${notice.url}`;
      shown = {
        id,
        ...copy,
        icon: AppWindow,
        actions: [
          {
            label: "Open in a new tab",
            onClick: () => {
              if (openInPreviewTab(conversationId, notice.url)) {
                dismissBrowserNotice(host, id);
              }
            },
          },
        ],
      };
      break;
    }
    case "dialog":
      shown = {
        id: `dialog:${notice.dialog}:${notice.message}`,
        ...copy,
        icon: MessageSquare,
      };
      break;
    case "approval-timed-out":
      shown = {
        id: "approval-timed-out",
        ...copy,
        icon: Clock,
        actions: [
          {
            label: "Open chat",
            onClick: () => {
              openSession(useWorkspaceStore.getState().dispatch, conversationId);
              dismissBrowserNotice(host, "approval-timed-out");
            },
          },
        ],
      };
      break;
    case "approvals-denied":
      deniedCounts.delete(host);
      deniedCounts.set(host, deniedCount ?? 1);
      while (deniedCounts.size > MAX_DENIED_COUNTS) {
        const oldest = deniedCounts.keys().next().value as string | undefined;
        if (oldest === undefined) break;
        deniedCounts.delete(oldest);
      }
      shown = { id: APPROVALS_DENIED_NOTICE, ...copy };
      break;
    default:
      return;
  }
  showBrowserNotice(host, shown);
}

/** Mounted once beside the browser session controller. */
export function BrowserSessionNoticeController() {
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void nativeListen<unknown>("browser-session-notice", (payload) => {
      const event = parseBrowserSessionNoticeEvent(payload);
      if (event) presentBrowserSessionNotice(event);
    }).then((dispose) => {
      if (disposed) dispose();
      else unlisten = dispose;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);
  return null;
}

