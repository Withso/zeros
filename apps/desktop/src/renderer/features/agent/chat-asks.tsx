import type { ComponentProps } from "react";
import { HandoutApproval } from "../remote-hosts/handout-approval";
import { LocalCommandChatApprovals } from "./local-command-approvals";
import { PermissionCard } from "./permission-card";
import { PlanReviewCard } from "./plan-review-card";
import { QuestionCard } from "./question-card";

/** What the agent asks, each with its answers. null: not asked, or not now. */
export interface ChatAsksProps {
  chatId: string | undefined;
  surfaceActive: boolean;
  permission: ComponentProps<typeof PermissionCard> | null;
  /** What a cloud agent asks of this person's other computers. null: not a cloud chat. */
  handouts: ComponentProps<typeof HandoutApproval> | null;
  question: { id: string; card: ComponentProps<typeof QuestionCard> } | null;
  /** A plan Codex wrote as its answer. */
  codexPlan: ComponentProps<typeof PlanReviewCard> | null;
  /** A plan Claude waits with. */
  claudePlan: ComponentProps<typeof PlanReviewCard> | null;
}

/** The cards above the composer that wait for an answer. */
export function ChatAsks({ chatId, surfaceActive, permission, handouts, question, codexPlan, claudePlan }: ChatAsksProps) {
  return (
    <>
      {/* The only permission gate: it docks above the still-usable composer.
          Claude's plan review is not a gate and uses PlanReviewCard. */}
      {permission && <PermissionCard {...permission} />}
      {/* A cloud agent's command for this Mac; main holds the decision. */}
      <LocalCommandChatApprovals chatId={chatId} active={surfaceActive} />
      {handouts && <HandoutApproval {...handouts} />}
      {/* Shared question card. Blocking asks resolve a parked turn;
        optional answers follow the ordinary prompt/steering path. */}
      {question && <QuestionCard key={question.id} {...question.card} />}
      {codexPlan && <PlanReviewCard {...codexPlan} />}
      {/* Plan review (Claude's ExitPlanMode): a standalone card above the
        still-live composer. Approve allows the gate + exits
        Plan mode; typing a follow-up below refines the plan (see
        AgentChat's handleSend, plan-review branch). */}
      {claudePlan && <PlanReviewCard {...claudePlan} />}
    </>
  );
}
