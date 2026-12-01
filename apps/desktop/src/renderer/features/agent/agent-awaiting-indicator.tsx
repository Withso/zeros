import { ClipboardList, MessageCircleQuestionMark, Shield } from "lucide-react";

import { cn } from "../../shared/ui/cn";
import { Tooltip } from "../../shared/ui/primitives/tooltip";

import type { ChatAwaitingKind } from "./sessions-store";

type AwaitingKind = Exclude<ChatAwaitingKind, null>;

export const AGENT_AWAITING_LABEL: Record<AwaitingKind, string> = {
  plan: "Plan ready for review",
  input: "Agent awaiting your input",
  approval: "Agent awaiting your approval",
};

const AWAITING_ICON = { plan: ClipboardList, input: MessageCircleQuestionMark, approval: Shield };

export function AgentAwaitingIcon({
  kind,
  className,
  strokeWidth,
}: {
  kind: AwaitingKind;
  className?: string;
  strokeWidth?: number;
}) {
  const Icon = AWAITING_ICON[kind];
  return (
    <Icon
      className={className}
      strokeWidth={strokeWidth}
      aria-hidden="true"
      data-agent-awaiting={kind}
    />
  );
}

/** The labelled mark for a chat tab's trailing slot, sized like
 *  ComposerDraftIndicator, which it outranks there. */
export function AgentAwaitingIndicator({
  kind,
  className,
}: {
  kind: AwaitingKind;
  className?: string;
}) {
  return (
    <Tooltip label={AGENT_AWAITING_LABEL[kind]} side="bottom">
      <span
        className={cn(
          "text-fg2 inline-flex size-3 shrink-0 items-center justify-center",
          className,
        )}
        role="img"
        aria-label={AGENT_AWAITING_LABEL[kind]}
      >
        <AgentAwaitingIcon kind={kind} className="size-3" />
      </span>
    </Tooltip>
  );
}
