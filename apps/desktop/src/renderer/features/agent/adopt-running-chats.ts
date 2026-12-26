/**
 * A Local chat can work without having been opened in this window: another chat's agent began it, or the window was closed and
 * opened again meanwhile. The Agents panel, the sidebar, "next chat that needs you" and the alerts all read the chat's slot, so
 * it gets one as soon as its turn runs. The slot attaches to the session that is there, without the transcript, and starts none.
 */
export function createRunningChatAdoption<Chat extends { agentId: string | null; archived?: boolean }>(deps: {
  /** Whether the chat's slot has this session, or is just getting one. */
  attached: (chatId: string, executionId: string) => boolean;
  /** Null while this window doesn't know the chat, or if it isn't a Local one. */
  chat: (chatId: string) => Chat | null;
  /** False if it couldn't. A window that was just opened may still be waiting for its settings. */
  adopt: (chat: Chat) => Promise<boolean>;
  later?: (retry: () => void) => void;
}) {
  const { later = retry => void setTimeout(retry, 2_000) } = deps;
  /** Turns that run without a slot here. The engine tells of a new chat's turn before the list of chats has it. */
  const running = new Map<string, { agentId: string; executionId: string; tries: number; busy: boolean }>();
  const attach = async (chatId: string) => {
    const turn = running.get(chatId);
    if (!turn || turn.busy) return;
    const chat = deps.chat(chatId);
    if (deps.attached(chatId, turn.executionId) || chat && (chat.archived || chat.agentId !== turn.agentId)) return void running.delete(chatId);
    if (!chat) return;
    turn.busy = true;
    const done = await deps.adopt(chat).catch(() => false);
    turn.busy = false;
    if (running.get(chatId) !== turn) return;
    if (done || ++turn.tries >= 5) running.delete(chatId);
    else later(() => { void attach(chatId); });
  };
  return {
    turn(chatId: string, agentId: string, executionId: string, state: string) {
      if (state !== "running") return void running.delete(chatId);
      if (running.get(chatId)?.executionId !== executionId) running.set(chatId, { agentId, executionId, tries: 0, busy: false });
      void attach(chatId);
    },
    chatsChanged() { for (const chatId of running.keys()) void attach(chatId); },
  };
}
