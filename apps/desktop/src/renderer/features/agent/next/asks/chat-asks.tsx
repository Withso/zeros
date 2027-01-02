import type { ChatAsksProps } from "../../chat-asks";
import { LocalCommandChatApprovals } from "../../local-command-approvals";
import { PlanReviewCard } from "../../plan-review-card";
import { QuestionCard } from "../../question-card";
import { HandoutApproval } from "../../../remote-hosts/handout-approval";
import { PermissionAsk } from "./permission-ask";

/** What the agent asks in the new agent chat. A question and a plan are today's until the new ones are here. */
export function NextChatAsks({ chatId, surfaceActive, agentName, onSay, permission, handouts, question, codexPlan, claudePlan }: ChatAsksProps) {
  return (
    <>
      {permission && <PermissionAsk key={permission.permissionId ?? permission.request.toolCall.toolCallId} asked={permission} agent={agentName} onSay={onSay} />}
      <LocalCommandChatApprovals chatId={chatId} active={surfaceActive} agentName={agentName} onSay={onSay} />
      {handouts && <HandoutApproval {...handouts} agentName={agentName} onSay={onSay} />}
      {question && <QuestionCard key={question.id} {...question.card} />}
      {codexPlan && <PlanReviewCard {...codexPlan} />}
      {claudePlan && <PlanReviewCard {...claudePlan} />}
    </>
  );
}
