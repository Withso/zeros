// @vitest-environment jsdom

import { act, createElement, Profiler, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { AgentChat } from "../../../features/agent/agent-chat";
import { BLANK } from "../../../features/agent/sessions-store";
import { DEFAULT_PANE_LAYOUT, paneForChat } from "../../../state/chat-panes";
import { useWorkspaceStore, type ChatThread } from "../../../state/store";
import { ChatDeck } from "../chat-deck";
import { usePanePortalsStore } from "../pane-portal-store";

const commits = vi.fn();
const target = "11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";

vi.mock("@xterm/xterm", () => ({}));
vi.mock("../../../features/agent/sessions-hooks", () => ({
  useAgentSessions: () => ({ setRetainedChatIds: vi.fn() }),
  useOptionalAgentSessions: () => null,
}));
// Keep the real transcript and its store subscriptions without starting a provider.
vi.mock("../chat-view", () => ({
  ChatView: ({ chatId, surfaceActive }: { chatId: string; surfaceActive: boolean }) => {
    if (chatId !== "a") return chatId;
    const session = {
      ...BLANK, cwd: useWorkspaceStore.getState().newAgentFolder, status: "ready", transcriptState: "resident",
    } as ComponentProps<typeof AgentChat>["session"];
    return createElement(Profiler, { id: chatId, onRender: commits },
      createElement(AgentChat, { chatId, surfaceActive, readOnly: true, session, onBack: vi.fn() }));
  },
}));

it.each(["/tree", `cloud://${target}`, `remote://${target}`])(
  "keeps an unrelated chat mounted without rerendering it in %s",
  (folder) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const scrollTo = HTMLElement.prototype.scrollTo;
    HTMLElement.prototype.scrollTo = vi.fn();
    const initial = useWorkspaceStore.getState();
    const chats = ["a", "b", "c"].map(id => ({ id, title: id, folder, agentId: "codex" } as ChatThread));
    const pane = paneForChat(DEFAULT_PANE_LAYOUT, "a");
    const slots = usePanePortalsStore.getState();
    const host = slots.getOrCreateHost(pane)!;
    const root = createRoot(document.createElement("div"));
    const select = (id: string) => act(() => {
      useWorkspaceStore.setState({ activeChatId: id });
      slots.setSlot(pane, { activeChatId: id });
    });
    try {
      useWorkspaceStore.setState({ chats, activePage: "workspace", newAgentFolder: folder });
      select("a");
      act(() => root.render(createElement(ChatDeck)));
      const first = host.firstElementChild;
      select("b");
      expect(first?.getAttribute("aria-hidden")).toBe("true");
      commits.mockClear();
      select("c");
      expect(commits).not.toHaveBeenCalled();

      act(() => useWorkspaceStore.setState({ chats: [{ ...chats[0], title: "Renamed" }, ...chats.slice(1)] }));
      expect(commits).toHaveBeenCalled();
      commits.mockClear();
      select("a");
      expect(host.querySelector('[aria-hidden="false"]')).toBe(first);
      expect(commits).toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      slots.clearSlot(pane);
      useWorkspaceStore.setState(initial, true);
      HTMLElement.prototype.scrollTo = scrollTo;
      vi.unstubAllGlobals();
    }
  },
);
