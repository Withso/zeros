import {
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleSlash,
  CircleStop,
  CircleX,
  Clock,
  type LucideIcon,
} from "lucide-react";

import { cn } from "../../shared/ui/cn";
import { ZerosSpinner } from "../../shared/ui/loading/zeros-spinner";
import type { RunState } from "./automation-types";

export const RUN_STATE_LABEL: Record<RunState, string> = {
  waiting: "Waiting",
  working: "Working",
  needs_you: "Needs you",
  done: "Done",
  failed: "Failed",
  stopped: "Stopped",
  missed: "Missed",
  skipped: "Skipped",
};

const GLYPH: Record<Exclude<RunState, "working">, { icon: LucideIcon; className: string }> = {
  waiting: { icon: Clock, className: "text-fg3" },
  needs_you: { icon: CircleAlert, className: "text-orange-text" },
  done: { icon: CircleCheck, className: "text-fg3" },
  failed: { icon: CircleX, className: "text-red-text" },
  stopped: { icon: CircleStop, className: "text-fg3" },
  missed: { icon: CircleDashed, className: "text-fg2" },
  skipped: { icon: CircleSlash, className: "text-fg3" },
};

/** How a run stands: a sign and the exact word. Only what needs somebody has a color. */
export function RunStateLabel({ state, className }: { state: RunState; className?: string }) {
  const glyph = state === "working" ? null : GLYPH[state];
  return (
    <span
      data-run-state={state}
      className={cn("inline-flex shrink-0 items-center gap-2 text-xs leading-4.5 whitespace-nowrap", className)}
    >
      {/* The word beside it says the same. */}
      <span aria-hidden className="inline-flex size-3.5 items-center justify-center">
        {glyph ? (
          <glyph.icon strokeWidth={1.5} className={cn("size-3.5", glyph.className)} />
        ) : (
          <ZerosSpinner size={18} variant="glass" label="Working" />
        )}
      </span>
      <span
        className={state === "needs_you" ? "text-orange-text" : state === "failed" ? "text-red-text" : "text-fg2"}
      >
        {RUN_STATE_LABEL[state]}
      </span>
    </span>
  );
}
