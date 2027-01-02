import type { ComponentProps } from "react";
import type { RequestPermissionResponse } from "../../platform/bridge/agent-events";
import { HandoutApproval } from "../remote-hosts/handout-approval";
import { LocalCommandChatApprovals } from "./local-command-approvals";
import { PermissionCard } from "./permission-card";
import { PlanReviewCard } from "./plan-review-card";
import { QuestionCard } from "./question-card";

/** A permission with what the chat knows about it. */
export interface PermissionAsked extends Omit<ComponentProps<typeof PermissionCard>, "onRespond"> {
  /** `onAccepted`: the answer counts. */
  onRespond: (response: RequestPermissionResponse, onAccepted?: () => void) => void;
  /** The app itself asks, for its browser or a simulator. */
  native?: boolean;
  /** How many wait, this one included. */
  waiting?: number;
  /** An agent of the agent wants it. */
  from?: { agent: string; name: string };
}

/** What the agent asks, each with its answers. null: not asked, or not now. */
export interface ChatAsksProps {
  chatId: string | undefined;
  surfaceActive: boolean;
  /** As people call the agent. */
  agentName: string;
  /** Sends a text as a message, once what is asked now is gone. */
  onSay: (text: string) => void;
  permission: PermissionAsked | null;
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
