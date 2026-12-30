// Words for every Browser tab card, kept apart from the stack so each one
// can be tested on its own.

import * as React from "react";
import {
  History,
  Unplug,
  type LucideIcon,
  type LucideProps,
} from "lucide-react";
import { cn } from "@/renderer/shared/ui/cn";
import type {
  BrowserSessionCloseReason,
  BrowserSessionNotice,
} from "@zeros/protocol/browser-tools";

import {
  downloadQuestion,
  downloadSiteName,
  downloadSubject,
  type DownloadState,
  type DownloadView,
} from "../../../../shared/browser-downloads";
import { ZerosSpinner } from "@/renderer/shared/ui/loading/zeros-spinner";
import type { WorkbenchStatus } from "../../shell/workbench/tab-status-model";
import type { BrowserBottomCardTone } from "./browser-bottom-card";

/** The app's own loader in place of a glyph, for a card that goes away on
 * its own (frame 4, "Starting the Zeros engine…"). The card's title already
 * says what is loading, so the loader stays out of the accessibility tree.
 * ZerosSpinner rests when motion is reduced. */
const BrowserCardSpinner = React.forwardRef<HTMLSpanElement, LucideProps>(
  function BrowserCardSpinner({ className }, ref) {
    return React.createElement(
      "span",
      { ref, "aria-hidden": true, className: cn("inline-flex", className) },
      React.createElement(ZerosSpinner, { size: 16 }),
    );
  },
) as unknown as LucideIcon;

export interface BrowserCardCopy {
  tone: BrowserBottomCardTone;
  title: string;
  description?: string;
  whole?: boolean;
  /** A glyph of its own instead of the tone's (frames 4, 5 and 12). */
  icon?: LucideIcon;
}

function trimSentence(message: string): string {
  return message.trim().replace(/\.$/, "");
}

function typographic(text: string): string {
  return text.replace(/'/g, "’");
}

/** A Browser tab's frame status (engine, preview, attach, reopen) as a card. */
export function describeBrowserFrameStatus(
  status: WorkbenchStatus,
  agentTab: boolean,
  agentName?: string,
): BrowserCardCopy {
  const tone: BrowserBottomCardTone =
    status.tone === "error" ? "error" : "neutral";
  const message = typographic(trimSentence(status.message));
  if (/^Can’t reach the Zeros engine$/.test(message)) {
    return {
      tone,
      title: message,
      description: "Local previews pause until it’s back.",
      icon: Unplug,
    };
  }
  if (/^Starting the Zeros engine/.test(message)) {
    return { tone, title: message, icon: BrowserCardSpinner };
  }
  if (message === "Couldn’t load the preview") {
    return agentTab
      ? {
          tone,
          title: "Couldn’t connect to the browser",
          icon: Unplug,
          description: `Try again, or ask ${agentName?.trim() || "the agent"} to open the page again.`,
        }
      : { tone, title: message, description: "Try again in a moment." };
  }
  if (message === "The preview took too long to load") {
    return { tone, title: message, description: "Check the page, then try again." };
  }
  return { tone, title: message };
}

const CLOSE_COPY: Record<
  Exclude<BrowserSessionCloseReason, "chat-deleted">,
  (agent: string) => BrowserCardCopy & { action: string }
> = {
  idle: (agent) => ({
    tone: "neutral",
    title: "Closed after 20 minutes in the background",
    description: `Reopen to pick up where ${agent} left off.`,
    action: "Reopen",
    icon: History,
  }),
  evicted: () => ({
    tone: "neutral",
    title: "Closed to make room for another chat’s browser",
    description: "Up to 8 agent browsers stay open.",
    action: "Reopen",
    icon: History,
  }),
  crashed: (agent) => ({
    tone: "error",
    title: "This page crashed",
    description: `${agent} can open it again, or you can reload it.`,
    action: "Reload",
  }),
};

/** Why an agent's page closed without the person closing its tab; null when
 * the tab goes with it (its chat was deleted). */
export function describeBrowserClose(
  reason: BrowserSessionCloseReason | undefined,
  agent: string,
): (BrowserCardCopy & { action: string }) | null {
  if (!reason || reason === "chat-deleted") return null;
  return CLOSE_COPY[reason](agent);
}

const CARD_ELEMENT_NAME_MAX = 40;
const CARD_CHAT_TITLE_MAX = 48;

/** Page or chat text for one card line: no control or direction-override
 * characters (a page names its own components), one space between words,
 * and an ellipsis past `max` characters. */
export function browserCardText(text: string, max: number): string {
  const clean = text
    .replace(/\s/g, " ")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const characters = Array.from(clean);
  if (characters.length <= max) return clean;
  return `${characters.slice(0, max - 1).join("").trimEnd()}…`;
}

/** An element ⌥clicked into a chat's composer. */
export function describeElementAddedToChat(
  elementName: string,
  chatTitle: string | null,
): BrowserCardCopy {
  const name = browserCardText(elementName, CARD_ELEMENT_NAME_MAX) || "the element";
  const chat = chatTitle ? browserCardText(chatTitle, CARD_CHAT_TITLE_MAX) : "";
  return { tone: "ok", title: `Added ${name} to ${chat || "the chat"}` };
}

export const ELEMENT_WITHOUT_CHAT_COPY: BrowserCardCopy = {
  tone: "neutral",
  title: "Open a chat to add this element",
};

/** Stop didn't reach the agent's browser (frames 6 and 12). */
export function browserStopFailedCopy(agent: string): BrowserCardCopy {
  return {
    tone: "error",
    title: `Couldn’t stop ${agent.trim() || "the agent"}`,
    description: "Try again, or press esc in the page.",
  };
}

export const CHAT_UNAVAILABLE_COPY: BrowserCardCopy = {
  tone: "neutral",
  title: "This chat isn’t available",
};

export function formatBrowserBytes(bytes: number): string {
  if (bytes < 1_000) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1_000;
  let unit = 0;
  while (value >= 1_000 && unit < units.length - 1) {
    value /= 1_000;
    unit += 1;
  }
  return `${value >= 10 ? Math.round(value) : Math.round(value * 10) / 10} ${units[unit]}`;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** A popup's address without its scheme, as the card's one line. */
export function popupDisplayAddress(url: string): string {
  try {
    const parsed = new URL(url);
    const path = parsed.pathname === "/" ? "" : parsed.pathname;
    return `${parsed.host}${path}`;
  } catch {
    return url;
  }
}

export type BrowserFrameMediaKind = "camera" | "microphone";
export type BrowserFrameBlockedKind = BrowserFrameMediaKind | "location" | "notifications";

/** Devices by name, never "media". */
function mediaWords(kinds: readonly BrowserFrameMediaKind[]): string {
  const camera = kinds.includes("camera");
  const microphone = kinds.includes("microphone");
  if (camera && microphone) return "camera and microphone";
  return camera ? "camera" : "microphone";
}

/** A preview page asking for the camera and/or microphone. */
export function describeFramePermissionAsk(
  origin: string,
  kinds: readonly BrowserFrameMediaKind[],
): BrowserCardCopy {
  return { tone: "warn", title: `${hostOf(origin)} wants to use your ${mediaWords(kinds)}` };
}

/** What a preview page asked for and didn't get. `system`: macOS doesn't let
 * Zeros use the device, so the card says where to turn it on. */
export function describeFramePermissionBlocked(
  origin: string,
  kinds: readonly BrowserFrameBlockedKind[],
  reason: "system" | "page",
): BrowserCardCopy {
  const host = hostOf(origin);
  if (kinds.includes("location")) {
    return {
      tone: "neutral",
      title: `Location was blocked for ${host}`,
      description: "Pages in Zeros can’t use your location.",
    };
  }
  if (kinds.includes("notifications")) {
    return {
      tone: "neutral",
      title: `Notifications were blocked for ${host}`,
      description: "Pages in Zeros can’t show notifications.",
    };
  }
  const media = kinds.filter(
    (kind): kind is BrowserFrameMediaKind => kind === "camera" || kind === "microphone",
  );
  const words = mediaWords(media);
  return reason === "system"
    ? {
        tone: "warn",
        title: `${host} wants to use your ${words}`,
        description: `Turn on ${words} access for Zeros in System Settings.`,
      }
    : { tone: "neutral", title: `${words[0]!.toUpperCase()}${words.slice(1)} was blocked for ${host}` };
}

/** A preview page's window.open or target=_blank link. */
export function describeBrowserPopup(pageUrl: string, url: string): BrowserCardCopy {
  return {
    tone: "neutral",
    title: `${hostOf(pageUrl) || "This page"} tried to open a new window`,
    description: popupDisplayAddress(url),
  };
}

/** A preview page whose renderer process died. */
export const BROWSER_FRAME_CRASH_COPY: BrowserCardCopy & { action: string } = {
  tone: "error",
  title: "This page crashed",
  description: "The agent can open it again, or you can reload it.",
  action: "Reload",
};

/** The page held back what would leave it (Reload, Back, a new address, a
 * link, closing its tab). */
export const BROWSER_FRAME_LEAVE_COPY: BrowserCardCopy & { leave: string; stay: string } = {
  tone: "warn",
  title: "This page may have changes that aren’t saved",
  leave: "Leave",
  stay: "Stay",
};

const DIALOG_ANSWER: Record<"alert" | "confirm" | "prompt", string> = {
  alert: "OK",
  confirm: "Cancel",
  prompt: "Cancel",
};

/** A download's card, in the person's tab and in an agent's. */
export function describeDownload(
  download: Omit<DownloadView, "id" | "state"> & { state: Exclude<DownloadState, "gone"> },
): BrowserCardCopy {
  const { count, folder, receivedBytes, totalBytes } = download;
  const subject = downloadSubject(download.fileName, count);
  const site = download.site ? downloadSiteName(download.site) : "this page";
  switch (download.state) {
    case "ask":
      return { tone: "neutral", title: downloadQuestion(download, download.site ?? "this page"), whole: true };
    case "progress":
      return {
        tone: "neutral",
        title: `Downloading ${subject}`,
        description:
          totalBytes > 0
            ? `${formatBrowserBytes(receivedBytes)} of ${formatBrowserBytes(totalBytes)}`
            : formatBrowserBytes(receivedBytes),
      };
    case "done":
      return {
        tone: "ok",
        title: `Downloaded ${subject}`,
        description: `${formatBrowserBytes(receivedBytes)} · saved to ${folder}`,
      };
    case "failed":
      return {
        tone: "error",
        title: `Didn’t download ${subject}`,
        description: {
          "too-large": "Files over 100 MB aren’t downloaded in the agent’s browser.",
          "timed-out": "It took longer than 5 minutes.",
          "not-saved": `${count > 1 ? "They" : "It"} couldn’t be saved to ${folder}.`,
          interrupted: "The download stopped.",
        }[download.failure ?? "interrupted"],
      };
    case "off":
      return { tone: "neutral", title: "Downloads are turned off" };
    case "limit":
      return { tone: "neutral", title: `Stopped more downloads from ${site}`, whole: true };
  }
}

/** Copy for a notice from the agent's page. `pageUrl` names the site that
 * opened a popup. */
export function describeBrowserSessionNotice(
  notice: BrowserSessionNotice,
  input: {
    agent: string;
    pageUrl: string;
    /** How many requests the "approvals-denied" card counts, this one included. */
    deniedCount?: number;
  },
): BrowserCardCopy | null {
  switch (notice.kind) {
    case "download":
      return notice.state === "cancelled"
        ? null
        : describeDownload({
            ...notice,
            state: notice.state,
            count: notice.count ?? 1,
            folder: notice.folder ?? "Downloads",
            site: notice.site ?? null,
          });
    case "popup":
      return describeBrowserPopup(input.pageUrl, notice.url);
    case "dialog":
      return {
        tone: "neutral",
        title: notice.message
          ? `The page asked: “${notice.message}”`
          : "The page showed a dialog",
        description:
          notice.dialog === "alert"
            ? `${input.agent}’s browser closed it.`
            : `${input.agent}’s browser answered ${DIALOG_ANSWER[notice.dialog]}.`,
      };
    case "sign-in":
      return {
        tone: "warn",
        title: `${hostOf(notice.origin)} needs a username and password`,
      };
    case "approval-timed-out":
      return {
        tone: "warn",
        title: "Approval timed out",
        description: `${input.agent} was told no after 4 minutes. It can ask again.`,
      };
    case "approvals-denied": {
      const count = Math.max(1, Math.floor(input.deniedCount ?? 1));
      return {
        tone: "warn",
        title: `Denied ${count} browser ${count === 1 ? "request" : "requests"}`,
        description: `Too many were waiting. ${input.agent} can ask again.`,
      };
    }
  }
}
