import { useEffect, useState } from "react";
import { Clock } from "lucide-react";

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

/** Remaining ms until `expiresAt`, ticking once per second — but only inside
 *  the countdown window. Until then a single timeout sleeps (no 25 minutes of
 *  1s re-renders); null = no deadline / not yet in the window. */
export function useAnswerCountdown(expiresAt: number | undefined): number | null {
  const [remaining, setRemaining] = useState<number | null>(() => {
    if (typeof expiresAt !== "number") return null;
    const left = expiresAt - Date.now();
    return left <= ANSWER_CLOCK_WINDOW_MS ? left : null;
  });
  useEffect(() => {
    if (typeof expiresAt !== "number") return;
    let interval: ReturnType<typeof setInterval> | null = null;
    let starter: ReturnType<typeof setTimeout> | null = null;
    const start = () => {
      setRemaining(expiresAt - Date.now());
      interval = setInterval(() => setRemaining(expiresAt - Date.now()), 1000);
    };
    const untilWindow = expiresAt - ANSWER_CLOCK_WINDOW_MS - Date.now();
    if (untilWindow <= 0) start();
    else starter = setTimeout(start, untilWindow);
    return () => {
      if (starter) clearTimeout(starter);
      if (interval) clearInterval(interval);
    };
  }, [expiresAt]);
  return remaining;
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
