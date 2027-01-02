import { useEffect, useMemo, useRef } from "react";
import { Wallet } from "lucide-react";
import type { ChatTurnsProps } from "../../chat-turns";
import { turnKey } from "../../turn-grouping";
import { InFrame, Notice, useFrame } from "../look";
import { NotesAbove } from "./chat-notes-view";
import { noteAnswer } from "./chat-notes";
import { close, extraUsage, useClosed } from "./extra-usage";
import { usePassed } from "./ending-view";

/** What concerns the whole chat and not only its last answer, above its box. */
export function ChatNotices({ chatId, chat, turns, transcriptReadOnly, interactive, surfaceActive }: Pick<ChatTurnsProps, "chatId" | "chat" | "turns" | "transcriptReadOnly" | "interactive" | "surfaceActive">) {
  const { hasBox } = useFrame(), last = turns.at(-1), newest = last && turnKey(last);
  useNewAnswer(chatId, newest);
  if (!chatId || transcriptReadOnly) return null;
  return (<>
    {hasBox && <NotesAbove key={chatId} chatId={chatId} looks={surfaceActive} />}
    {interactive && chat?.agentId === "claude" && <ExtraUsage key={`extra:${chatId}`} turns={turns} />}
  </>);
}

/** What was said about the next answer is over once it begins. Older answers that are loaded don't count. */
function useNewAnswer(chatId: string | null | undefined, newest: string | undefined) {
  const before = useRef({ chatId, newest });
  useEffect(() => {
    if (chatId && before.current.chatId === chatId && before.current.newest && newest && before.current.newest !== newest) noteAnswer(chatId);
    before.current = { chatId, newest };
  }, [chatId, newest]);
}

/** From here on it costs extra. That stays until somebody closes it. */
function ExtraUsage({ turns }: Pick<ChatTurnsProps, "turns">) {
  const extra = useMemo(() => extraUsage(turns, Date.now()), [turns]);
  const over = usePassed(extra?.until ?? Number.MAX_SAFE_INTEGER), closed = useClosed(extra?.ids ?? NO_IDS);
  if (!extra || over || closed) return null;
  return (
    <InFrame id="extra-usage" rank="information" button={{ say: "Extra usage", sign: Wallet }}>
      {() => <Notice sign={Wallet} title="Extra usage" more="Costs extra from now on" onClose={() => close(extra.ids)} />}
    </InFrame>
  );
}
const NO_IDS: readonly string[] = [];
