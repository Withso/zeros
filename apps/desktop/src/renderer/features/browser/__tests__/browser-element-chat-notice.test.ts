// @vitest-environment jsdom
import { MessageSquare } from "lucide-react";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useWorkspaceStore, type Action } from "../../../state/workspace-store";
import {
  ELEMENT_TO_CHAT_NOTICE,
  browserElementCardName,
  openChatFromBrowserCard,
  showElementAddedToChat,
  showElementWithoutChat,
} from "../browser-element-chat-notice";
import { BrowserNoticeStack } from "../browser-notice-stack";
import {
  BROWSER_FEEDBACK_MS,
  browserNoticeTabHost,
  browserNotices,
  resetBrowserNoticesForTests,
  runBrowserNoticeAction,
  showBrowserNotice,
} from "../browser-notice-store";

const HOST = browserNoticeTabHost("/Users/dev/app", "tab-1");
const OTHER_HOST = browserNoticeTabHost("/Users/dev/other", "tab-1");

function elementCards(host = HOST) {
  return browserNotices(host).filter((notice) =>
    notice.id.startsWith(`${ELEMENT_TO_CHAT_NOTICE}:`),
  );
}

let dispatch: ReturnType<typeof vi.fn<(action: Action) => void>>;

beforeEach(() => {
  resetBrowserNoticesForTests();
  dispatch = vi.fn<(action: Action) => void>();
  useWorkspaceStore.setState({
    chats: [{ id: "chat-1", title: "Fix login redirect" }],
  } as never);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    callback(0);
    return 0;
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("element added to chat card", () => {
  it("names the element the way its pill or chip does", () => {
    expect(browserElementCardName({ componentName: "LoginForm", tag: "form" })).toBe("LoginForm");
    expect(browserElementCardName({ componentName: null, tag: "button" })).toBe("button");
    expect(browserElementCardName({ componentName: "  ", tag: "div" })).toBe("div");
  });

  it("confirms the add with the chat's title and Open chat, for 4 s", () => {
    showElementAddedToChat(HOST, { chatId: "chat-1", elementName: "LoginForm", dispatch });
    const [card] = elementCards();
    expect(card).toMatchObject({
      tone: "ok",
      title: "Added LoginForm to Fix login redirect",
      autoDismissMs: BROWSER_FEEDBACK_MS,
    });
    expect(card!.closable).not.toBe(false);
    expect(card!.actions?.map((action) => action.label)).toEqual(["Open chat"]);
  });

  it("asks for a chat when none is open", () => {
    showElementWithoutChat(HOST);
    const [card] = elementCards();
    expect(card).toMatchObject({
      tone: "neutral",
      icon: MessageSquare,
      title: "Open a chat to add this element",
      autoDismissMs: BROWSER_FEEDBACK_MS,
    });
    expect(card!.actions).toBeUndefined();
  });

  it("replaces its card on every ⌥click instead of stacking, with a fresh timer", () => {
    showBrowserNotice(HOST, { id: "annotate:1", tone: "ok", title: "Added to the chat" });
    showElementWithoutChat(HOST);
    const first = elementCards()[0]!;
    showElementAddedToChat(HOST, { chatId: "chat-1", elementName: "h2", dispatch });
    showElementAddedToChat(HOST, { chatId: "chat-1", elementName: "LoginForm", dispatch });
    const cards = elementCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.title).toBe("Added LoginForm to Fix login redirect");
    // A new id remounts the card, so its 4 s start again.
    expect(cards[0]!.id).not.toBe(first.id);
    // Other cards of the tab stay.
    expect(browserNotices(HOST).map((notice) => notice.id)).toContain("annotate:1");
  });

  it("does not show the card again after its 4 s ran out with the tab hidden", () => {
    vi.useFakeTimers();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const stack = (hidden: boolean) => React.createElement(BrowserNoticeStack, { host: HOST, hidden });
    const shownIds = () =>
      [...container.querySelectorAll("[data-browser-notice]")].map((card) =>
        card.getAttribute("data-browser-notice"),
      );
    try {
      act(() => root.render(stack(false)));
      act(() => showElementAddedToChat(HOST, { chatId: "chat-1", elementName: "h2", dispatch }));
      act(() => vi.advanceTimersByTime(1_000));
      act(() => root.render(stack(true)));
      act(() => vi.advanceTimersByTime(10_000));
      act(() => root.render(stack(false)));
      expect(shownIds()).toEqual([]);
      expect(elementCards()).toHaveLength(0);
      // A new ⌥click shows a fresh card for its full 4 s.
      act(() => showElementAddedToChat(HOST, { chatId: "chat-1", elementName: "h2", dispatch }));
      act(() => vi.advanceTimersByTime(BROWSER_FEEDBACK_MS - 1));
      expect(shownIds()).toEqual([elementCards()[0]!.id]);
      act(() => vi.advanceTimersByTime(1));
      expect(elementCards()).toHaveLength(0);
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it("keeps each tab's card to its own tab", () => {
    showElementAddedToChat(HOST, { chatId: "chat-1", elementName: "h2", dispatch });
    showElementWithoutChat(OTHER_HOST);
    expect(elementCards()).toHaveLength(1);
    expect(elementCards(OTHER_HOST)).toHaveLength(1);
    expect(elementCards()[0]!.tone).toBe("ok");
  });

  it("shows nothing outside a tab frame", () => {
    showElementAddedToChat(null, { chatId: "chat-1", elementName: "h2", dispatch });
    showElementWithoutChat(null);
    expect(elementCards()).toHaveLength(0);
  });

  it("opens and focuses the chat from Open chat, then leaves", () => {
    showElementAddedToChat(HOST, { chatId: "chat-1", elementName: "h2", dispatch });
    runBrowserNoticeAction(HOST, elementCards()[0]!.id, 0);
    expect(dispatch).toHaveBeenCalledWith({ type: "SET_ACTIVE_CHAT", id: "chat-1" });
    expect(elementCards()).toHaveLength(0);
  });

  it("says the chat is gone when it was deleted before Open chat", () => {
    showElementAddedToChat(HOST, { chatId: "chat-1", elementName: "h2", dispatch });
    const card = elementCards()[0]!;
    useWorkspaceStore.setState({ chats: [] } as never);
    runBrowserNoticeAction(HOST, card.id, 0);
    expect(dispatch).not.toHaveBeenCalled();
    const [gone] = elementCards();
    expect(gone).toMatchObject({ tone: "neutral", title: "This chat isn’t available" });
    expect(gone!.actions).toBeUndefined();
  });

  it("falls back to 'the chat' for a chat without a title", () => {
    useWorkspaceStore.setState({ chats: [{ id: "chat-2", title: "" }] } as never);
    showElementAddedToChat(HOST, { chatId: "chat-2", elementName: "h2", dispatch });
    expect(elementCards()[0]!.title).toBe("Added h2 to the chat");
  });

  it("opens only a chat that still exists", () => {
    expect(openChatFromBrowserCard(dispatch, "missing")).toBe(false);
    expect(dispatch).not.toHaveBeenCalled();
    expect(openChatFromBrowserCard(dispatch, "chat-1")).toBe(true);
  });
});
