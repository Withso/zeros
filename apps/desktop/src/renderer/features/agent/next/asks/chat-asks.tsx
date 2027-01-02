import { ChatAsks, type ChatAsksProps } from "../../chat-asks";

/** What the agent asks in the new agent chat. Today's until the new one is here. */
export function NextChatAsks(props: ChatAsksProps) {
  return <ChatAsks {...props} />;
}
