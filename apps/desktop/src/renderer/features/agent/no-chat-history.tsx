import { useRemoteMessagesWait } from "../remote-hosts/use-remote-messages-wait";
import { TRANSCRIPT_STATUS_ROW_CLS } from "./composer-shell";

/** An empty chat says so, unless a message of it still waits. `waits`: in a Local or Cloud chat, as another computer's are kept apart from it. */
export function NoChatHistory({ chat, waits, active }: { chat: { id: string; folder: string }; waits: boolean; active: boolean }) {
  const waitsThere = useRemoteMessagesWait(chat, active);
  return waits || waitsThere ? null : <p className={TRANSCRIPT_STATUS_ROW_CLS}>No chat history.</p>;
}
