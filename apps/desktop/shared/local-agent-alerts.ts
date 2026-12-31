import type { AgentNotificationKind } from "./notify-user";

const QUESTION_GRACE_MS = 60_000;
const BURST_MS = 3_000;

/** Providers can complete the request while a limit prevented the reply. */
export function isFailedTurnStop(reason: string | null | undefined): boolean {
  return reason === "blocking_limit" || reason === "prompt_too_long";
}

/** Stamp the request once so a replacement window inherits the original deadline. */
export function localQuestionAlertAt(openedAt: number): number {
  return openedAt + QUESTION_GRACE_MS;
}

/** Null means the result goes to the follower alone. Older engines send neither hint. */
export function localAgentAlertDelay(kind: AgentNotificationKind, hints: {
  reportsToAgent?: boolean;
  localAlertAt?: number;
}): number | null {
  if (kind === "finished" || kind === "failed") return hints.reportsToAgent ? null : 0;
  return kind === "answer" && hints.localAlertAt !== undefined ? Math.max(0, hints.localAlertAt - Date.now()) : 0;
}

export function localAlertBurstKind(kind: AgentNotificationKind, agentStarted: boolean, followedQuestion: boolean): AgentNotificationKind | undefined {
  if (!agentStarted) return;
  if (kind === "finished" || kind === "failed" || (kind === "answer" && followedQuestion)) return kind;
}

/** Only eligible banners join a burst. The first chat keeps its click target. */
export function localAlertBursts() {
  const first = new Map<AgentNotificationKind, { chatId: string; at: number }>();
  return {
    clear: () => first.clear(),
    joins(kind: AgentNotificationKind, chatId: string) {
      const previous = first.get(kind);
      const at = Date.now();
      if (previous && previous.chatId !== chatId && at - previous.at < BURST_MS) return true;
      first.set(kind, { chatId, at });
      return false;
    },
  };
}
