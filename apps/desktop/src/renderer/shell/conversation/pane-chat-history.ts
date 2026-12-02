// Which chats each pane showed, most recent last, so closing a chat returns to
// the one viewed before it. Session-only memory, bounded per pane and in total.

const MAX_PER_PANE = 16;
const MAX_PANES = 128;
const history = new Map<string, string[]>();
const keyOf = (folder: string, paneId: string) => `${folder}\0${paneId}`;

export function recordPaneChat(folder: string, paneId: string, chatId: string): void {
  const key = keyOf(folder, paneId);
  const list = history.get(key) ?? [];
  if (list[list.length - 1] === chatId && history.has(key)) return;
  const next = [...list.filter((id) => id !== chatId), chatId].slice(-MAX_PER_PANE);
  history.delete(key);
  history.set(key, next);
  while (history.size > MAX_PANES) history.delete(history.keys().next().value!);
}

/** The newest chat this pane showed before `closingId` that is still open in it. */
export function previousPaneChat(
  folder: string,
  paneId: string,
  closingId: string,
  openIds: readonly string[],
): string | null {
  const list = history.get(keyOf(folder, paneId));
  if (!list) return null;
  const open = new Set(openIds);
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i] !== closingId && open.has(list[i])) return list[i];
  }
  return null;
}

export function resetPaneChatHistoryForTests(): void {
  history.clear();
}
