import { useCloudLiveTurn } from "../../shell/sidebar-cloud-live";
import { useRemoteActivity } from "../remote-hosts/remote-activity";
import { AWAITING_WORDS } from "./awaiting-words";
import { useChatAwaitingKind } from "./sessions-store";

/** What one chat waits for from the person, in the words of its row in the sidebar: by its id, here, on another computer or in Cloud,
 * also while it isn't open. It comes from what this app hears anyway: no computer and no server is asked for it. Null while nothing
 * waits, and where nobody can say. */
export function useChatWaits(chatId: string | null): string | null {
  const own = useChatAwaitingKind(chatId), live = useCloudLiveTurn(chatId ?? ""), there = useRemoteActivity(chatId ?? "");
  const kind = own ?? (live === "waiting" ? "input" : there === "working" ? null : there);
  return kind && AWAITING_WORDS[kind];
}
