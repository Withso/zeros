import { toast } from "../../../../shared/ui/primitives/elements/toast";
import { backgroundChatToast } from "../../../../platform/notify-user";
import { isInternalFeatureActive } from "../../../settings/internal-features";
import { sayInChat, showsNotes, type ChatNote } from "./chat-notes";

/** A message that didn't go out is said in its chat, and while somebody is somewhere else in the corner too, with the way to it. `note`: null when the message that waits says it itself. */
export function sayNotSent(chatId: string | null | undefined, note: ChatNote | null, today: () => void): void {
  if (!chatId || !isInternalFeatureActive("agentChat")) { today(); return; }
  if (note) sayInChat(chatId, note);
  if (showsNotes(chatId)) return;
  const where = backgroundChatToast(chatId, {});
  if (where.action) toast.error("Message not sent", { ...where, id: `not-sent:${chatId}` });
  else today();
}
