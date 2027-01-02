import { useContext, useEffect, useReducer } from "react";
import { Clock } from "lucide-react";

import { ActivityScope } from "@/renderer/shared/ui/loading/activity-scope";
import { Tooltip } from "@/renderer/shared/ui/primitives/tooltip";
import { cn } from "../../shared/ui/cn";

/** How close to the end of the wait the countdown becomes visible. A clock
 *  ticking for the whole wait would read as pressure; the final 5 minutes is
 *  the "answer now or it goes on without you" window. */
const ANSWER_CLOCK_WINDOW_MS = 5 * 60_000;
export const STOPS_AT_EXPIRY = "Stops the agent when it runs out";

export function formatCountdown(ms: number): string {
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

/** Remaining ms until `expiresAt`; null without a deadline and before its last
 *  minutes. It re-renders once a second there, and once when they begin. Read
 *  from the clock at every render: one card stays mounted for the requests that
 *  follow each other. A hidden chat's card rests. */
export function useAnswerCountdown(expiresAt: number | undefined): number | null {
  const hidden = useContext(ActivityScope) === false;
  const [, tick] = useReducer((ticks: number) => ticks + 1, 0);
  useEffect(() => {
    if (expiresAt === undefined || hidden) return;
    let timer: ReturnType<typeof setTimeout>;
    const next = () => {
      const left = expiresAt - Date.now();
      if (left <= 0) return;
      timer = setTimeout(() => { tick(); next(); }, left > ANSWER_CLOCK_WINDOW_MS ? left - ANSWER_CLOCK_WINDOW_MS : Math.min(left, 1_000));
    };
    next();
    return () => clearTimeout(timer);
  }, [expiresAt, hidden]);
  const left = expiresAt === undefined ? null : expiresAt - Date.now();
  return left !== null && left <= ANSWER_CLOCK_WINDOW_MS ? left : null;
}

/** The time left on a card, with what happens then. Nothing outside the last minutes. */
export function AnswerClock({ expiresAt, verb, title }: {
  expiresAt: number | undefined;
  verb: "Stops" | "Skips" | "Denies";
  title: string;
}) {
  const remaining = useAnswerCountdown(expiresAt);
  if (remaining === null || remaining <= 0) return null;
  return (
    <Tooltip label={title}>
      <span
        className={cn(
          "text-xxs flex shrink-0 items-center gap-1 pt-0.5 font-mono tracking-wide uppercase tabular-nums",
          remaining <= 60_000 ? "text-yellow-text" : "text-fg2",
        )}
        role="timer"
        aria-live="off"
      >
        <Clock className="size-2.5" aria-hidden="true" />
        {verb} in {formatCountdown(remaining)}
      </span>
    </Tooltip>
  );
}
