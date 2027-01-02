import { ChatHeader, type ChatHeaderProps } from "../../chat-header";

/** The top of the new agent chat. Today's until the new one is here. */
export function NextChatHeader(props: ChatHeaderProps) {
  return <ChatHeader {...props} />;
}
