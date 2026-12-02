import type { ComponentPropsWithoutRef } from "react";
import { ArrowUpRight } from "lucide-react";
import { sanitizeProviderDisplayText } from "@zeros/protocol/scrub";
import { modelRejectionDisplayText } from "@zeros/protocol/model-rejection";
import { cn } from "@/renderer/shared/ui/cn";
import { PROMPT_SURFACE_RADIUS } from "./composer-shell";

/** Ghost-button text actions on the notice surface (Retry, Sign in). Hover
 *  drops the ghost fill and pops the label + icon instead (lighter on dark,
 *  deeper in Light — semantic-tokens.css). The button keeps its 6px side and
 *  4px bottom padding for the focus ring and hit area; -mx-1.5 -mb-1 cancels
 *  them in layout, so the label aligns with the message text and the notice
 *  keeps even space above and below. */
export const AGENT_NOTICE_ACTION =
  "text-accent-on-bg hover:bg-transparent hover:text-(--agent-notice-action-hover) -mx-1.5 -mb-1";

/** Provider prose is plain text; only explicit web URLs become links. */
export function AgentNoticeText({ message }: { message: string }) {
  const parts = modelRejectionDisplayText(sanitizeProviderDisplayText(message)).split(
    /(https?:\/\/[^\s<>"\]]+[^\s<>"\].,;)])/g,
  );
  return (
    <div className="wrap-anywhere whitespace-pre-wrap select-text">
      {parts.map((part, index) =>
        /^https?:\/\//.test(part) ? (
          <a
            key={index}
            href={part}
            target="_blank"
            rel="noopener noreferrer"
            className="text-accent-text underline underline-offset-2"
          >
            {part}
            <ArrowUpRight className="ml-1 inline size-3.5" aria-hidden="true" />
          </a>
        ) : (
          part
        ),
      )}
    </div>
  );
}

/** Wears the sent user message's shape: sans text, 12px corners and 8px
 *  vertical / 12px horizontal padding. No outer margin: the working feed and
 *  TurnContainer space it with their gaps, and a caller in a gapless stack
 *  (TurnFailureCard) adds its own. */
export function AgentNotice({
  message,
  heading,
  children,
  className,
  ...props
}: ComponentPropsWithoutRef<"div"> & { message: string; heading?: string }) {
  return (
    <div
      role="status"
      data-agent-notice
      {...props}
      className={cn(
        "bg-accent-bg text-fg1 min-w-0 px-3 py-2 text-reading",
        PROMPT_SURFACE_RADIUS,
        className,
      )}
    >
      {heading && <div className="font-medium select-text">{heading}</div>}
      <AgentNoticeText message={message} />
      {children}
    </div>
  );
}
