import { useState } from "react";
import type { PlaceCommandsAsked } from "../../local-command-approvals";
import type { LocalCommandDecision } from "../../local-command-card";
import { Frame, Round } from "../look";
import { placeCommandAnswers, type Answer } from "./answers";
import { askId } from "./ask-desk";
import { placeCommandView } from "./far-view";
import { YesAsk, YesCard } from "./yes-ask";

/** The one in front: how it reads, and what an answer does. */
function useFirst({ asked, chatId, where }: PlaceCommandsAsked, skip?: ReadonlySet<string>) {
  const [chosen, setChosen] = useState<{ id: string; answer: string; lost?: boolean }>();
  const line = skip ? asked.filter(({ request }) => !skip.has(request.requestId)) : asked, first = line[0];
  if (!first) return null;
  const { request, deciding, decide } = first, mine = chosen?.id === request.requestId ? chosen : undefined;
  const choose = (answer: Answer, taken?: () => void) => {
    if (deciding) return;
    setChosen({ id: request.requestId, answer: answer.id });
    decide(answer.id as LocalCommandDecision).then(taken, () => setChosen({ id: request.requestId, answer: answer.id, lost: true }));
  };
  return {
    request, choose,
    card: {
      id: askId(chatId ?? "", "place", request.requestId), view: placeCommandView(request, where === "corner" ? request.chatTitle : undefined), answers: placeCommandAnswers(!request.target),
      count: line.length > 1 ? `1 of ${line.length}` : undefined, sending: deciding ? mine?.answer ?? "" : undefined, red: mine?.lost && !deciding ? "Not confirmed, try again" : undefined,
    },
  };
}

/** A command for this Mac, another computer or another workspace, in the chat whose agent asks. */
export function PlaceAsk(asked: PlaceCommandsAsked) {
  const first = useFirst(asked);
  return first && <YesAsk key={first.card.id} {...first.card} agent={asked.agentName ?? "the agent"} onAnswer={(answer, text, taken) => first.choose(answer, () => { taken(); if (text) asked.onSay?.(text); })} />;
}

/** The same in the corner, when its chat isn't open. Folded it stays there as its small button. */
export function PlaceCorner(asked: PlaceCommandsAsked) {
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set()), first = useFirst(asked, folded), small = asked.asked.filter(({ request }) => folded.has(request.requestId));
  return (
    <div aria-label="Local command requests" role="region" className="z-toast fixed right-4 bottom-4 flex w-105 flex-col items-end gap-2">
      {small.length > 0 && <Round say="Needs approval" needsYou onClick={() => setFolded(now => { const next = new Set(now); next.delete(small[0]!.request.requestId); return next; })} />}
      {first && <Frame top={<YesCard key={first.card.id} {...first.card} fold={() => setFolded(now => new Set(now).add(first.request.requestId))} answer={answer => first.choose(answer)} />}>{null}</Frame>}
    </div>
  );
}
