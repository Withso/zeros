import { useMemo, useState } from "react";
import { Wallet } from "lucide-react";
import type { ChatTurnsProps } from "../../chat-turns";
import { InFrame, Notice } from "../look";
import { close, extraUsage, isClosed } from "./extra-usage";
import { usePassed } from "./ending-view";

/** What concerns the whole chat and not only its last answer, above its box. */
export function ChatNotices({ chatId, chat, turns, transcriptReadOnly, interactive }: Pick<ChatTurnsProps, "chatId" | "chat" | "turns" | "transcriptReadOnly" | "interactive">) {
  if (!chatId || transcriptReadOnly || !interactive || chat?.agentId !== "claude") return null;
  return <ExtraUsage key={chatId} turns={turns} />;
}

/** From here on it costs extra. That stays until somebody closes it. */
function ExtraUsage({ turns }: Pick<ChatTurnsProps, "turns">) {
  const extra = useMemo(() => extraUsage(turns, Date.now()), [turns]), [, setClosed] = useState(0);
  const over = usePassed(extra?.until ?? Number.MAX_SAFE_INTEGER);
  if (!extra || over || isClosed(extra.ids)) return null;
  return (
    <InFrame id="extra-usage" rank="information" button={{ say: "Extra usage", sign: Wallet }}>
      {() => <Notice sign={Wallet} title="Extra usage" more="Costs extra from now on" onClose={() => { close(extra.ids); setClosed((n) => n + 1); }} />}
    </InFrame>
  );
}
