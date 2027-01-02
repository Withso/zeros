import { useMemo, useRef } from "react";
import { ChatTurns, type ChatTurnsProps } from "../../chat-turns";
import { ChatNotices } from "../around/chat-notices";
import { NextChat } from "../next-chat";
import { sameKnown, StepsKnownContext, stepsKnown } from "./steps/step-known";

/** The conversation in the new agent chat. It's the same list of turns; what a turn draws asks useNextChat(). */
export function NextChatTurns(props: ChatTurnsProps) {
  const now = useMemo(() => stepsKnown(props.turns), [props.turns]), held = useRef(now);
  if (!sameKnown(held.current, now)) held.current = now;
  return (
    <NextChat.Provider value>
      <StepsKnownContext.Provider value={held.current}><ChatTurns {...props} /></StepsKnownContext.Provider>
      <ChatNotices {...props} />
    </NextChat.Provider>
  );
}
