import { backgroundChatToast } from "../../../../platform/notify-user";
import { isInternalFeatureActive } from "../../../settings/internal-features";
import { sayInChat, showsNotes, type ChatNote } from "./chat-notes";
import { sayInCorner } from "./corner";

/** A message that didn't go out is said in its chat, and while somebody is somewhere else in the corner too, with the way to it. `note`: null when the message that waits says it itself. */
export function sayNotSent(chatId: string | null | undefined, note: ChatNote | null, today: () => void): void {
  if (!chatId || !isInternalFeatureActive("agentChat")) { today(); return; }
  if (note) sayInChat(chatId, note);
  if (showsNotes(chatId)) return;
  // Without an action it is the chat in front, which has no place for it.
  const { action, description } = backgroundChatToast(chatId, {});
  if (action) sayInCorner({ id: `not-sent:${chatId}`, red: true, title: "Message not sent", more: description, main: action });
  else today();
}
