// Find's way to a chat's older messages: the same reads, fences and lock as
// scrolling up in agent-chat.tsx, which never wake a cloud machine.

import { useMemo, type RefObject } from "react";

import { useSessionsStore } from "../sessions-store";
import { canApplyHistoryPage, prependHistoryPage } from "../transcript-paging";
import type { AgentMessage, AgentSessionState } from "../use-agent-session";
import type { FindHistoryHost } from "./find-history";

const PAGE_SIZE = 200;

type CachedPage = Pick<AgentSessionState, "leadingPrompt">;

export function useFindHistory({ chatId, surfaceActiveRef, requestRef, epochRef, readPage }: {
  chatId: string | null | undefined;
  surfaceActiveRef: RefObject<boolean>;
  /** Held while a page that scrolling asked for loads. */
  requestRef: RefObject<object | null>;
  /** Moves on when the chat, its session or the copy it reads from changes. */
  epochRef: RefObject<number>;
  readPage: (chatId: string, slot: AgentSessionState, before: string, limit: number) =>
    Promise<{ older: AgentMessage[]; cachedPage: CachedPage | null }>;
}): FindHistoryHost<CachedPage> {
  return useMemo(() => {
    const session = () => {
      const slot = chatId && surfaceActiveRef.current ? useSessionsStore.getState().sessions[chatId] : undefined;
      return slot?.messages[0] && canApplyHistoryPage(slot, slot) ? slot : null;
    };
    return {
      loaded: () => {
        const slot = session();
        return slot && { oldestId: slot.messages[0].id, source: epochRef.current };
      },
      read: async (before) => {
        const slot = session();
        if (!chatId || !slot) return null;
        // A full chat drops its oldest message for each new one, and what find
        // read would no longer follow on. It stays whole until the bar closes.
        if (!slot.historyExpanded) useSessionsStore.getState().patchSession(chatId, { historyExpanded: true });
        try {
          const { older, cachedPage } = await readPage(chatId, slot, before, PAGE_SIZE);
          // An empty page of this Mac's copy says nothing about the chat.
          if (!older.length && slot.transcriptState === "loading") return null;
          // What the chat holds and what is saved can differ in order.
          const loaded = new Set(slot.messages.map(({ id }) => id));
          return { messages: older.filter(({ id }) => !loaded.has(id)), cached: cachedPage };
        } catch (error) {
          console.warn("[Zeros] find could not read older messages:", error);
          return null;
        }
      },
      busy: () => requestRef.current !== null,
      publish: (older, cached) => {
        const slot = session();
        if (!chatId || !slot) return;
        const messages = prependHistoryPage(slot.messages, older);
        if (messages === slot.messages) return;
        useSessionsStore.getState().patchSession(chatId, {
          messages,
          // A cached page keeps saying that it is one.
          ...(cached ? { leadingPrompt: cached.leadingPrompt, transcriptState: slot.transcriptState,
            transcriptPresentation: slot.transcriptPresentation, transcriptDirty: slot.transcriptDirty } : {}),
          historyExpanded: true,
        });
      },
    };
  }, [chatId, surfaceActiveRef, requestRef, epochRef, readPage]);
}
