import { useEffect, useState } from "react";
import { handoverParts } from "../../../../../../shared/agent-handover";
import { HANDOUT_LIMITS, type HandoutCard, type HandoutGoOn, type HandoutPressed } from "../../../../../../shared/agent-handout";
import type { HandoutAsked } from "../../../remote-hosts/handout-approval";
import { handoverOf, isCard, pressHandout, useChatName, useHandout, workAsked } from "../../../remote-hosts/handouts";
import { GO_ON_ANSWERS, handoverAnswers, type Answer } from "./answers";
import { askId } from "./ask-desk";
import { goOnView, handoverView } from "./far-view";
import { OFFLINE } from "./permission-ask";
import { sayOver } from "./say-over";
import { YesAsk } from "./yes-ask";

/** Why the other computer didn't take the answer. */
const REFUSED: Record<NonNullable<HandoutCard["refused"]>, string> = { document: "The question changed, read again", time: "Wrong clock on one device", signature: "Not confirmed, try again", app: "Can’t allow it on this device" };

/** What became of the answer that was given here last. `id`: of the first question for the same work. `asked`: it is asked again. `back`: Zeros took the question back while connections are paused, and asks it again after that. */
interface Given { id: string; ask: HandoutCard | HandoutGoOn; answer: string; is: "sending" | "again" | "asked" | "paused" | "back" | "settled" }
const sameWork = (one: Given["ask"], other: Given["ask"]) => isCard(one) && isCard(other) && JSON.stringify(one.draft) === JSON.stringify(other.draft);

function useGiven(chatId: string) {
  const now = useHandout(chatId), [given, setGiven] = useState<Given>(), away = given?.is === "sending" || given?.is === "paused" || given?.is === "back";
  // The same work can come back under another ID. It stays the same card, with the text that is written for it.
  const mine = given && (now ? now.askId === given.ask.askId || away && sameWork(now, given.ask) : away) ? given : undefined;
  useEffect(() => {
    if (given?.is === "paused" && !now) setGiven({ ...given, is: "back" });
    if (given?.is === "back" && now) setGiven(sameWork(now, given.ask) || now.askId === given.ask.askId ? { ...given, ask: now, is: "asked" } : undefined);
  }, [given, now]);
  useEffect(() => {
    if (given?.is !== "back") return;
    const { ask } = given, timer = setTimeout(() => setGiven(undefined), isCard(ask) ? Math.max(0, ask.until - Date.now()) : HANDOUT_LIMITS.cardMs);
    return () => clearTimeout(timer);
  }, [given]);
  const give = async (ask: Given["ask"], answer: Answer): Promise<HandoutPressed> => {
    const paused = mine?.is === "back", before = mine?.id ?? ask.askId;
    const is = (next: Given["is"], to = ask, id = before) => setGiven(held => held?.ask.askId === ask.askId ? { id, ask: to, answer: answer.id, is: next } : held);
    setGiven({ id: before, ask, answer: answer.id, is: "sending" });
    const pressed = await pressHandout(ask.askId, !answer.no, answer.id === "always"), next = workAsked(chatId);
    // It was taken and turned down: the same work is asked about again, under another ID.
    if (pressed === "taken" && next?.refused && next.askId !== ask.askId) { is("asked", next, sameWork(next, ask) ? before : next.askId); return "again"; }
    // While connections are paused nobody knows the question.
    if (pressed === "over" && paused) { is("back"); return "paused"; }
    is(pressed === "again" || pressed === "paused" ? pressed : "settled");
    if (pressed === "over") sayOver(ask.askId);
    return pressed;
  };
  return { ask: mine?.is === "settled" ? null : mine?.ask && !now ? mine.ask : now, given: mine, give };
}

/** Work that an agent wants to hand to another place, and whether agents may go on without the person. One at a time. */
export function HandoutAsk({ chatId, active, disabledReason, agentName = "the agent", onSay }: HandoutAsked) {
  const { ask, given, give } = useGiven(chatId), work = ask && isCard(ask) ? ask : null, chat = useChatName(active ? work : null);
  if (!active || !ask) return null;
  const id = given?.id ?? ask.askId, parts = work && handoverParts(...handoverOf(work, chat)), here = work?.refused === "app";
  return (
    <YesAsk key={id} id={askId(chatId, "handout", id)} agent={agentName} view={parts ? handoverView(parts) : goOnView((ask as HandoutGoOn).times)} answers={parts ? handoverAnswers(parts.always) : GO_ON_ANSWERS}
      sending={given?.is === "sending" ? given.answer : undefined} closed={disabledReason ? OFFLINE : here ? "Answer on another device" : undefined}
      red={given?.is === "again" ? REFUSED.signature : given?.is === "paused" || given?.is === "back" ? "Paused, comes back by itself" : work?.refused && given?.is !== "sending" ? REFUSED[work.refused] : undefined}
      onAnswer={(answer, text, taken) => void give(ask, answer).then(pressed => { if (pressed === "taken") { taken(); if (text) onSay?.(text); } })} />
  );
}
