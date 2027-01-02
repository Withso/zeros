import { ChatBeside, type ChatBesideProps } from "../../chat-beside";

/** What goes on beside the conversation in the new agent chat. Today's until the new one is here. */
export function NextChatBeside(props: ChatBesideProps) {
  return <ChatBeside {...props} />;
}
