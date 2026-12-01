import { ClipboardList, MessageCircleQuestionMark } from "lucide-react";

import { cn } from "../../shared/ui/cn";
import { Tooltip } from "../../shared/ui/primitives/tooltip";

import type { ChatAwaitingKind } from "./sessions-store";

type AwaitingKind = Exclude<ChatAwaitingKind, null>;

export const AGENT_AWAITING_LABEL: Record<AwaitingKind, string> = {
  plan: "Plan ready for review",
  input: "Agent awaiting your input",
  approval: "Agent awaiting your approval",
};

const AWAITING_ICON = { plan: ClipboardList, input: MessageCircleQuestionMark };

export function AgentAwaitingIcon({
  kind,
  className,
  strokeWidth,
}: {
  kind: AwaitingKind;
  className?: string;
  strokeWidth?: number;
}) {
  if (kind === "approval") {
    return (
      <svg className={className} width={24} height={24} viewBox="0 0 256 256" fill="currentColor"
        aria-hidden="true" data-agent-awaiting={kind}>
        {/* Phosphor Icons 2.1.1, shield regular, MIT (third_party/phosphor-icons/LICENSE). */}
        <path d="M208,40H48A16,16,0,0,0,32,56v56c0,52.72,25.52,84.67,46.93,102.19,23.06,18.86,46,25.27,47,25.53a8,8,0,0,0,4.2,0c1-.26,23.91-6.67,47-25.53C198.48,196.67,224,164.72,224,112V56A16,16,0,0,0,208,40Zm0,72c0,37.07-13.66,67.16-40.6,89.42A129.3,129.3,0,0,1,128,223.62a128.25,128.25,0,0,1-38.92-21.81C61.82,179.51,48,149.3,48,112l0-56,160,0Z" />
      </svg>
    );
  }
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
