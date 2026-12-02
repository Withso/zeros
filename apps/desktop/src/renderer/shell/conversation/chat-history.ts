/** Format closed-chat activity as compact menu metadata. Persisted histories
 * can predate the current schema, so invalid/out-of-range dates degrade to an
 * em dash instead of throwing while the History menu is opening. */
export function formatChatHistoryTime(timestamp: number, now: number): string {
  if (!Number.isFinite(timestamp) || !Number.isFinite(now)) return "—";
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return "—";

  const delta = Math.max(0, now - timestamp);
  const seconds = Math.floor(delta / 1000);
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return date.toISOString().slice(0, 10);
}

/** When a closed chat was last used. Closing stamps updatedAt with the close
 *  time, so prefer the transcript's last message time when it is known. */
export function chatHistoryActivityAt(
  chat: { id: string; updatedAt: number },
  summaries: readonly { chatId: string; lastMessageAt: number }[],
): number {
  // 0 means the summary has no visible message time.
  const at = summaries.find((row) => row.chatId === chat.id)?.lastMessageAt;
  return at !== undefined && Number.isFinite(at) && at > 0 ? at : chat.updatedAt;
}
