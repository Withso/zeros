import { useState } from "react";
import type { FarPermissionAsked } from "../../../remote-hosts/remote-approvals";
import { permissionAnswers, type Answer } from "./answers";
import { askId } from "./ask-desk";
import { farView, pullRequestView } from "./far-view";
import { OFFLINE } from "./permission-ask";
import { YesAsk } from "./yes-ask";

/** What an agent on another computer wants to do. That computer keeps the rules, and says whether the answer counted. */
export function FarAsk({ chatId, prompt, request, waiting, disabledReason, agentName, onSay, give }: FarPermissionAsked) {
  const [sending, setSending] = useState<string>(), [red, setRed] = useState<string>(), { publish, options } = prompt;
  const answer = async ({ id, no }: Answer, text: string, taken: () => void) => {
    setSending(id);
    const became = await give(prompt, options ? { optionId: id } : { decision: no ? "deny" : "allow" });
    setSending(undefined);
    if (became === "taken") { taken(); if (text) onSay(text); }
    else setRed(typeof became === "object" ? became.why.replace(/\.$/, "") : became === "again" || became === "offline" ? "Not confirmed, try again" : undefined);
  };
  return (
    <YesAsk id={askId(chatId, "permission", prompt.requestId)} agent={agentName} view={publish ? pullRequestView(publish, prompt.workspaceId) : farView(prompt.title)} answers={permissionAnswers(request)}
      count={waiting > 1 ? `1 of ${waiting}` : undefined} runsOut={{ at: request.expiresAt, verb: publish ? "Denies" : "Stops" }} closed={disabledReason && OFFLINE} sending={sending} red={sending === undefined ? red : undefined}
      onAnswer={(chosen, text, taken) => void answer(chosen, text, taken)} />
  );
}
