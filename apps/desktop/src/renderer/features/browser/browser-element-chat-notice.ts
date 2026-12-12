// The card that confirms an element ⌥clicked in Annotate went to a chat's
// composer (D15), or says a chat must be open first. One at a time per tab:
// each ⌥click replaces the card the last one left, and its 4 s start again.

import { MessageSquare } from "lucide-react";

import { openSession } from "../../state/open-session";
import { useWorkspaceStore, type Action } from "../../state/workspace-store";
import { focusLiveChatComposer } from "../agent/composer-file-attachment-delivery";
import {
  CHAT_UNAVAILABLE_COPY,
  ELEMENT_WITHOUT_CHAT_COPY,
  describeElementAddedToChat,
} from "./browser-notice-copy";
import {
  BROWSER_FEEDBACK_MS,
  dismissBrowserNotices,
  showBrowserNotice,
  type BrowserNotice,
} from "./browser-notice-store";
import type { SelectedElement } from "./use-iframe-webview";

export const ELEMENT_TO_CHAT_NOTICE = "element-to-chat";

let shown = 0;

/** How the card names an element: the component the page names, else its
 * tag. */
export function browserElementCardName(
  element: Pick<SelectedElement, "componentName" | "tag">,
): string {
  return element.componentName?.trim() || element.tag;
}

/** A chat's title as cards show it; null when it has none (or is gone). */
export function browserChatTitle(chatId: string): string | null {
  const chat = useWorkspaceStore.getState().chats.find((row) => row.id === chatId) as
    | { title?: unknown }
    | undefined;
  return typeof chat?.title === "string" && chat.title.trim() ? chat.title.trim() : null;
}

/** Shows the chat and focuses its composer; false when the chat is gone. */
export function openChatFromBrowserCard(
  dispatch: (action: Action) => void,
  chatId: string,
): boolean {
  if (!useWorkspaceStore.getState().chats.some((chat) => chat.id === chatId)) return false;
  openSession(dispatch, chatId);
  requestAnimationFrame(() => focusLiveChatComposer(chatId));
  return true;
}

function replaceElementCard(host: string, notice: Omit<BrowserNotice, "id">): void {
  dismissBrowserNotices(host, (id) => id.startsWith(`${ELEMENT_TO_CHAT_NOTICE}:`));
  shown += 1;
  showBrowserNotice(host, {
    ...notice,
    id: `${ELEMENT_TO_CHAT_NOTICE}:${shown}`,
    autoDismissMs: BROWSER_FEEDBACK_MS,
  });
}

export function showElementAddedToChat(
  host: string | null,
  input: {
    chatId: string;
    elementName: string;
    dispatch: (action: Action) => void;
  },
): void {
  if (!host) return;
  const { chatId, dispatch } = input;
  const copy = describeElementAddedToChat(input.elementName, browserChatTitle(chatId));
  replaceElementCard(host, {
    ...copy,
    actions: [
      {
        label: "Open chat",
        onClick: () => {
          if (openChatFromBrowserCard(dispatch, chatId)) {
            dismissBrowserNotices(host, (id) => id.startsWith(`${ELEMENT_TO_CHAT_NOTICE}:`));
          } else {
            replaceElementCard(host, { ...CHAT_UNAVAILABLE_COPY, icon: MessageSquare });
          }
        },
      },
    ],
  });
}

export function showElementWithoutChat(host: string | null): void {
  if (!host) return;
  replaceElementCard(host, { ...ELEMENT_WITHOUT_CHAT_COPY, icon: MessageSquare });
}
