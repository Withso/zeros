import type { PermissionAsked } from "../../chat-asks";
import { newPolicyId } from "../../policies";
import { Frame } from "../look";
import { permissionAnswers, type Answer } from "./answers";
import { askId } from "./ask-desk";
import { permissionView } from "./ask-view";
import { YesAsk, YesCard } from "./yes-ask";

/** What it remembers in this chat is the same as in permission-card.tsx, once the answer counts. */
function respond({ request, chatId, onRecordPolicy, onRespond }: PermissionAsked, { id, no }: Answer, accepted?: () => void) {
  const option = request.options.find(({ optionId }) => optionId === id);
  if (!option) return;
  onRespond({ outcome: { outcome: "selected", optionId: id } }, () => {
    if (!no && !request.requiresExplicitApproval && request.allowLocalPolicies !== false && chatId && option.kind === "allow_always") {
      onRecordPolicy?.({ id: newPolicyId(), chatId, toolKind: request.toolCall.kind ?? undefined, toolTitle: request.toolCall.title, decision: "allow", createdAt: Date.now() });
    }
    accepted?.();
  });
}
const card = ({ permissionId, request, cwd, native, chatId }: PermissionAsked) => ({ id: askId(chatId ?? "", "permission", permissionId ?? request.toolCall.toolCallId), view: permissionView(request, { cwd, native }), answers: permissionAnswers(request) });

/** Its computer can't be reached: what the box says. */
export const OFFLINE = "Offline";

/** What the agent wants to do, in the frame around the box. */
export function PermissionAsk({ asked, agent, onSay }: { asked: PermissionAsked; agent: string; /** Sends a text once this request is gone. */ onSay: (text: string) => void }) {
  const { request, expiryStops, disabledReason, from, waiting = 1 } = asked;
  return <YesAsk {...card(asked)} agent={agent} from={from} count={waiting > 1 ? `1 of ${waiting}` : undefined} runsOut={{ at: request.expiresAt, verb: expiryStops ? "Stops" : "Denies" }} closed={disabledReason && OFFLINE}
    onAnswer={(answer, text, taken) => respond(asked, answer, () => { taken(); if (text) onSay(text); })} />;
}

/** The same where there is no box: in the tab of an agent of the agent. */
export const PermissionAlone = (asked: PermissionAsked) => <Frame top={<YesCard {...card(asked)} answer={answer => respond(asked, answer)} />}>{null}</Frame>;
