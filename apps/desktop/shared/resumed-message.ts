const RESUMED = /^resume-(\d{1,6})-/;
export const isResumedMessageId = (id: string): boolean => RESUMED.test(id);
/** The same id on every device: the server keeps one message for each id, so two devices can't both resume a turn. */
export function resumedMessageId(turnId: string): string {
  const [prefix, count] = RESUMED.exec(turnId) ?? [];
  return prefix ? `resume-${Number(count) + 1}-${turnId.slice(prefix.length)}` : `resume-1-${turnId}`;
}
