// Cards for downloads of the person's own Browser tabs. Main holds each file
// until the card is answered and says how it went; the cards live here, above
// the tabs, so they go on while a tab isn't on screen. A download outlives its
// tab: without a card to show it in, its end is a toast.

import { useEffect } from "react";
import { Download } from "lucide-react";

import {
  parseTabDownload,
  downloadSubject,
  type DownloadFailure,
  type TabDownload,
} from "../../../../shared/browser-downloads";
import { isLoopbackUrl } from "../../../../shared/loopback-url";
import { nativeInvoke, nativeListen } from "../../platform/runtime";
import { toast } from "../../shared/ui/primitives/elements";
import { showSaved } from "../../shell/media-saved-toast";
import { useWorkspaceStore } from "../../state/store";
import { requestUserSettingsSection } from "../settings/settings-navigation";
import type { BrowserBottomCardAction } from "./browser-bottom-card";
import { describeDownload } from "./browser-notice-copy";
import { browserNoticeTabHost, dismissBrowserNotice, showBrowserNotice, type BrowserNotice } from "./browser-notice-store";

const FRAME_PREFIX = "zeros-browser-";

/** Downloads that wait for an answer or load, by id. */
const running = new Map<string, TabDownload>();
/** Those whose tab is gone. A failed part comes after its question's end, so
 * they stay for a while. */
const left = new Set<string>();
const MAX_LEFT = 64;
/** Those whose progress card the person closed. */
const quiet = new Set<string>();

const cardId = (id: string) => `download:${id}`;

function openDownloadSettings(): void {
  requestUserSettingsSection("browser-use");
  useWorkspaceStore.getState().dispatch({ type: "SET_ACTIVE_PAGE", page: "settings" });
}

/** The button of a card that says how a download ended. */
export function downloadEndActions(
  { state, failure }: { state: string; failure?: DownloadFailure },
  reveal: () => void,
): readonly [BrowserBottomCardAction] | undefined {
  if (state === "done") return [{ label: "Show in Finder", onClick: reveal }];
  if (state === "off" || (state === "failed" && failure === "not-saved")) {
    return [{ label: "Open Settings", onClick: openDownloadSettings }];
  }
  return undefined;
}

/** A frame is named after its tab's id. A word and a colon before the id say
 * that its workspace runs elsewhere. */
function tabOf(frameName: string): { scope: string; tabId: string; url: string | undefined } | null {
  if (!frameName.startsWith(FRAME_PREFIX)) return null;
  const name = frameName.slice(FRAME_PREFIX.length);
  for (const [scope, { tabs }] of Object.entries(useWorkspaceStore.getState().workbenchByScope)) {
    const tab = tabs.find(({ id }) => name === id || name.endsWith(`:${id}`));
    if (tab) return { scope, tabId: tab.id, url: tab.url };
  }
  return null;
}

const quietly = (sent: Promise<unknown>) => void sent.catch(() => undefined);
const reveal = (id: string) => nativeInvoke("browser:download-reveal", { id });

function leaveTabs(downloads: readonly TabDownload[]): void {
  if (downloads.length === 0) return;
  for (const { id, frameName } of downloads) {
    left.add(id);
    while (left.size > MAX_LEFT) left.delete(left.values().next().value!);
    const tab = tabOf(frameName);
    if (tab) dismissBrowserNotice(browserNoticeTabHost(tab.scope, tab.tabId), cardId(id));
  }
  const frameNames = [...new Set(downloads.map(({ frameName }) => frameName))];
  quietly(nativeInvoke("browser:download-tabs-closed", { frameNames }));
}

/** The workspace was archived: its tabs stay for a restore, and nobody sees
 * their cards. */
export function leaveWorkspaceDownloads(owns: (folder: string) => boolean): void {
  leaveTabs(
    [...running.values()].filter(({ id, frameName }) => {
      const tab = tabOf(frameName);
      return !left.has(id) && tab !== null && owns(tab.scope);
    }),
  );
}

function leaveClosedTabs(): void {
  leaveTabs([...running.values()].filter(({ id, frameName }) => !left.has(id) && !tabOf(frameName)));
}

function presentInTab(download: TabDownload, tab: NonNullable<ReturnType<typeof tabOf>>): void {
  const { id, state, count } = download;
  const host = browserNoticeTabHost(tab.scope, tab.tabId);
  if (state === "gone") {
    dismissBrowserNotice(host, cardId(id));
    return;
  }
  if (state === "progress" && quiet.has(id)) return;
  // Main doesn't name the address behind a Cloud preview. The person knows the
  // preview by a local one, and any other in the tab isn't the preview's.
  const own = tab.url && isLoopbackUrl(tab.url) ? tab.url : null;
  const copy = describeDownload({ ...download, state, site: download.site ?? own });
  const answer = (allow: boolean) => () => quietly(nativeInvoke("browser:download-answer", { id, allow, count }));
  const card: BrowserNotice = {
    id: cardId(id),
    ...copy,
    icon: state === "failed" ? undefined : Download,
    ...(state === "ask"
      ? {
          actions: [
            { label: "Don’t download", onClick: answer(false) },
            { label: "Download", variant: "primary", onClick: answer(true) },
          ] as const,
          asks: true,
          onClose: answer(false),
        }
      : state === "progress"
        ? {
            actions: [{ label: "Stop", onClick: () => quietly(nativeInvoke("browser:download-stop", { id })) }] as const,
            onClose: () => quiet.add(id),
          }
        : { actions: downloadEndActions(download, () => quietly(reveal(id))) }),
  };
  showBrowserNotice(host, card);
}

function presentWithoutTab(download: TabDownload): void {
  const { id, state, fileName, count } = download;
  if (state === "done") {
    showSaved(downloadSubject(fileName, count), () => reveal(id));
  } else if (state === "failed") {
    const { title, description } = describeDownload({ ...download, state });
    const [action] = downloadEndActions(download, () => undefined) ?? [];
    toast.error(title, { description, ...(action ? { action: { label: action.label, onClick: action.onClick } } : {}) });
  }
}

export function presentTabDownload(download: TabDownload): void {
  const { id, frameName, state } = download;
  // A failed part of a question whose other files were saved has an id of its
  // own, and its question's place.
  const question = id.replace(/:failed$/, "");
  const tab = left.has(question) ? null : tabOf(frameName);
  const isRunning = state === "ask" || state === "progress";
  if (isRunning) running.set(id, download);
  if (tab) presentInTab(download, tab);
  else if (isRunning) leaveClosedTabs();
  else presentWithoutTab(download);
  if (!isRunning) {
    running.delete(id);
    quiet.delete(id);
  }
}

/** What main tells a window that loads. A failure is from before it, and so is
 * the card it would have ended. */
export function presentMissedDownload(download: TabDownload): void {
  if (download.state === "failed") presentWithoutTab(download);
  else if (!running.has(download.id)) presentTabDownload(download);
}

/** Mounted once beside the browser session controller. */
export function TabDownloadController() {
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    const present = (payload: unknown) => {
      const download = parseTabDownload(payload);
      if (download) presentTabDownload(download);
    };
    void nativeListen<unknown>("browser-download", present).then(async (dispose) => {
      if (disposed) return dispose();
      unlisten = dispose;
      const open = await nativeInvoke<unknown>("browser:downloads", {}).catch(() => []);
      if (disposed || !Array.isArray(open)) return;
      for (const payload of open) {
        const download = parseTabDownload(payload);
        if (download) presentMissedDownload(download);
      }
    });
    let known = useWorkspaceStore.getState().workbenchByScope;
    const unsubscribe = useWorkspaceStore.subscribe((state) => {
      if (state.workbenchByScope === known) return;
      known = state.workbenchByScope;
      if (running.size > 0) leaveClosedTabs();
    });
    return () => {
      disposed = true;
      unlisten?.();
      unsubscribe();
    };
  }, []);
  return null;
}

/** Tests only. */
export function resetTabDownloadsForTests(): void {
  running.clear();
  left.clear();
  quiet.clear();
}
