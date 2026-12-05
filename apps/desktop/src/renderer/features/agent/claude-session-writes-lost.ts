import { CLAUDE_SESSION_WRITES_LOST_CODE } from "@zeros/protocol/provider-notice-policy";

/** Live delivery only: a replayed notice carries its original `at`. One toast
 *  per execution, so a run of failed saves doesn't stack toasts. */
export function claudeSessionWritesLostToast(
  update: { sessionUpdate?: string; code?: string; at?: number },
  execution: string,
  cloud: boolean,
  shown: Set<string>,
): { title: string; description: string } | null {
  if (update.sessionUpdate !== "error_notice" || update.code !== CLAUDE_SESSION_WRITES_LOST_CODE || update.at !== undefined)
    return null;
  if (shown.has(execution)) return null;
  shown.add(execution);
  while (shown.size > 200) shown.delete(shown.values().next().value!);
  return {
    title: "Claude couldn't save its session",
    description: cloud
      ? "The workspace disk is full. Free up space so this chat can be resumed later."
      : "Your disk is full. Free up space so this chat can be resumed later.",
  };
}
