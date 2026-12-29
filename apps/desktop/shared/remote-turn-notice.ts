import type { RemoteAgentUpdate } from "@zeros/protocol/remote-agents";

// Reserved on the host. Earlier apps still see a separate, ordinary reply message.
export const HOST_NOTICE_PREFIX = "host-notice:";

export function remoteTurnNoticeText(turnId: string, update: RemoteAgentUpdate): string | null {
  return update.sessionUpdate === "agent_message_chunk" && !update.parentToolId && update.messageId === HOST_NOTICE_PREFIX + turnId
    ? update.text : null;
}
