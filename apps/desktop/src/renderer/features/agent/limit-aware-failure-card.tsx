import type { ComponentProps } from "react";
import { TurnFailureCard } from "./turn-failure-card";
import { useLimitResume } from "./use-limit-resume";

/** The failure card of a turn, with Resume when it is the chat's last one and stopped at a usage limit. */
export function LimitAwareFailureCard({ resumeChatId, ...card }: Omit<ComponentProps<typeof TurnFailureCard>, "resume"> & {
  /** The chat, for its last turn only. */
  resumeChatId?: string;
}) {
  const resume = useLimitResume(resumeChatId ?? "", card.failure.limitResetsAt, !!resumeChatId && !!card.onRetry);
  return <TurnFailureCard {...card} resume={resume} />;
}
