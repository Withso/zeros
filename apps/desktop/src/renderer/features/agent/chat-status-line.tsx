import { cn } from "../../shared/ui/cn";
import { useStatusNotes } from "./chat-status-note";

/** The agent's own words as the chat's last line, never a row of its history. */
export function ChatStatusLine({ chatId }: { chatId: string }) {
  const note = useStatusNotes().get(chatId);
  if (!note) return null;
  return (
    <p className={cn("m-0 text-sm", note.waiting ? "text-orange-text" : "text-fg3")} data-chat-status-line={note.waiting ? "waiting" : "working"}>
      {note.waiting && <span className="sr-only">Waits for you: </span>}{note.text}
    </p>
  );
}
