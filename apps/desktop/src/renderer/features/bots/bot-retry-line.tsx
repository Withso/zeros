// One recovery line for every Bots read or write that failed: an icon, the
// short cause and the single action that fixes it.

import type { ReactNode } from "react";
import { CircleAlert, RotateCw } from "lucide-react";

import { cn } from "../../shared/ui/cn";
import { Button } from "../../shared/ui/primitives/button";

export function BotRetryLine({
  cause,
  onRetry,
  action,
  tone = "red",
  small = false,
  className,
}: {
  cause: string;
  onRetry?: () => void;
  /** Replaces Retry when another action fixes the cause. */
  action?: ReactNode;
  tone?: "red" | "yellow";
  small?: boolean;
  className?: string;
}) {
  return (
    <div
      role="status"
      data-bot-retry=""
      className={cn("flex min-h-8 w-full min-w-0 items-center gap-2", small ? "px-2" : "", className)}
    >
      <CircleAlert
        aria-hidden="true"
        strokeWidth={1.5}
        className={cn("size-3.5 shrink-0", tone === "red" ? "text-red-text" : "text-yellow-text")}
      />
      <span className={cn("text-fg2 min-w-0 flex-1 truncate", small ? "text-3xxs leading-4" : "text-xs leading-4.5")}>{cause}</span>
      {action ?? (onRetry && (
        <Button type="button" variant="ghost" size={small ? "compact" : "standard"} onClick={onRetry}>
          <RotateCw strokeWidth={1.5} />
          Retry
        </Button>
      ))}
    </div>
  );
}
