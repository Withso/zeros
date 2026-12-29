import { useEffect } from "react";
import { noteAttention, startNotifyUser } from "../../platform/notify-user";
import { useAuth } from "../auth/use-auth";
import { setAttentionHandler } from "./sessions-store";

/** notify-user-v1 for the signed-in app: unread marks, main's notification
 * decision, and opening a clicked notification's chat. Renders nothing. */
export function NotifyUserHost(): null {
  const { userId } = useAuth();
  useEffect(() => {
    setAttentionHandler((chatId, update) => { noteAttention(chatId, update); });
    const stop = startNotifyUser(userId);
    return () => { setAttentionHandler(null); stop(); };
  }, [userId]);
  return null;
}
