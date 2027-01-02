import { ChatBox, type ChatBoxProps } from "../../chat-box";

/** The message box of the new agent chat. Today's until the new one is here. */
export function NextChatBox(props: ChatBoxProps) {
  return <ChatBox {...props} />;
}
