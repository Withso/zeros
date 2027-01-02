import { ChatTurns, type ChatTurnsProps } from "../../chat-turns";

/** The conversation in the new agent chat. Today's until the new one is here. */
export function NextChatTurns(props: ChatTurnsProps) {
  return <ChatTurns {...props} />;
}
