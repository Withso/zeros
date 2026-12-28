import type { RemoteAgentUpdate } from "@zeros/protocol/remote-agents";

export const HOST_REPLY_TOO_LARGE_TEXT = "The reply grew too large, so this turn was stopped.";
// Reserved on the host. Earlier apps still see a separate, ordinary reply message.
export const HOST_NOTICE_PREFIX = "host-notice:";

export function hostTurnNotice(turnId: string, text: string) {
  return { kind: "update", turnId, update: {
    sessionUpdate: "agent_message_chunk", messageId: HOST_NOTICE_PREFIX + turnId, text,
  } } as const;
}

export function remoteTurnNoticeText(turnId: string, update: RemoteAgentUpdate): string | null {
  return update.sessionUpdate === "agent_message_chunk" && !update.parentToolId && update.messageId === HOST_NOTICE_PREFIX + turnId
    ? update.text : null;
}
